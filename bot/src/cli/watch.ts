// The live process. By default it only watches: it needs no key, no contract and no money.
//
//   pnpm watch                        record gaps, who takes them, and timing
//   pnpm watch --minutes 5            same, then print a summary and stop
//
// KUROI_MODE=live trades, once KUROI_OWNER names the wallet that gets the money. See .env.example.
// KUROI_MODE=retire sends everything to that wallet and stops.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ARB_FILTERS, findArbs, type Log } from "../arbs.ts";
import { WinRates } from "../bid.ts";
import { bundle, unbundle } from "../bundle.ts";
import { ROUTES } from "../config.ts";
import { Engine } from "../engine.ts";
import { HeadRace, type Head } from "../feed.ts";
import { LiquidationHunter, RfqHunter, type Desk } from "../hunters.ts";
import { Kyber } from "../kyber.ts";
import { Ledger } from "../ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall, type Snapshot } from "../lens.ts";
import { LoanBook, type BookState } from "../loans.ts";
import { fetchScales, hex, must } from "../market.ts";
import { TOKENS } from "../plan.ts";
import { Prices } from "../prices.ts";
import { Endpoint, fastest, host, runAll } from "../rpc.ts";
import { Safety } from "../safety.ts";
import { loadSettings } from "../settings.ts";
import { ensureContract, executorAccount, retire, save } from "../setup.ts";
import { Shadow } from "../shadow.ts";

const { values } = parseArgs({ options: { minutes: { type: "string" } } });
const cfg = loadSettings(process.env);
// Free nodes answer about 12 calls a second each. Work that can wait has its own small share of that, so it can
// never hold up what has to happen inside a block.
const nodes = cfg.http.map((u) => new Endpoint(u, 8, true));
const slow = cfg.http.map((u) => new Endpoint(u, 4, true));
const logNodes = cfg.logs.map((u) => new Endpoint(u, 4, true));
const ledger = new Ledger(cfg.dataDir, "watch");
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

/** Longest outage to fill in. Older blocks are recorded as missed. */
const MAX_CATCH_UP = 1500;
/** Blocks per sweep for rival trades, and how far behind the head to stay so every node has the logs. */
const SWEEP = 100;
const SWEEP_LAG = 10;

mkdirSync(cfg.dataDir, { recursive: true });
if (cfg.mode === "retire") {
  await retire(cfg, nodes, executorAccount(cfg), [...Object.values(TOKENS).filter((t) => BigInt(t) !== 0n)], log);
  log("retired. Set KUROI_MODE=watch or remove the service");
  // Stay up, so the host does not restart us in a loop.
  await new Promise((ok) => {
    process.once("SIGTERM", ok);
    process.once("SIGINT", ok);
  });
  process.exit(0);
}

const scales = await fetchScales(slow);
const prices = new Prices(slow);
await prices.start();

let engine: Engine | null = null;
let starting = false;
/** Deploys the contract if there is none yet, then starts trading. Called again each minute until it works. */
async function goLive(): Promise<void> {
  if (engine || starting) return;
  starting = true;
  try {
    const account = executorAccount(cfg);
    const c = await ensureContract(cfg, nodes, account, log);
    if ("waiting" in c) return log(`WAITING FOR MONEY: ${c.waiting}. Watching meanwhile`);
    const ratesPath = join(cfg.dataDir, "winrates.json");
    const rates = new WinRates(existsSync(ratesPath) ? JSON.parse(readFileSync(ratesPath, "utf8")) : {});
    const safety = new Safety(cfg.limits, join(cfg.dataDir, "safety.json"), join(cfg.dataDir, "STOP"));
    if (cfg.resume && safety.resume(cfg.resume)) log("resumed by KUROI_RESUME");
    engine = await Engine.create({
      live: { ...cfg.limits, contract: c.address, key: "0x" }, account, nodes, prices, safety, rates,
      sendNodes: cfg.send.map((u) => new Endpoint(u, 20)),
      ledger: new Ledger(cfg.dataDir, "trades"),
      saveRates: (r) => save(ratesPath, JSON.stringify(r)),
    });
    desk.shadow = new Shadow(nodes, c.address);
    log(`LIVE: contract ${c.address}, wallet ${account.address}, owner ${cfg.owner}, daily loss limit $${cfg.limits.dailyLossUsd}`);
    if (safety.snapshot.halted) log(`stopped: ${safety.snapshot.halted}. Set KUROI_RESUME to any new value to start again`);
  } finally {
    starting = false;
  }
}

let newest = 0;
let baseFee = 0n;
const desk: Desk = {
  nodes, logNodes, prices, ledger, log,
  shadow: new Shadow(nodes, null),
  kyber: new Kyber(),
  head: () => newest,
  fire: async (kind, o) => (engine ? engine.onOutcome(kind, o, newest, baseFee) : null),
};

const loansPath = join(cfg.dataDir, "loans.json");
let hunter: LiquidationHunter | null = null;
let book: LoanBook | null = null;
if (cfg.strategies.has("liquidations")) {
  const read = (p: string | URL): BookState => JSON.parse(readFileSync(p, "utf8"));
  book = new LoanBook(nodes, slow, prices, read(existsSync(loansPath) ? loansPath : new URL("../../seed/aave-borrowers.json", import.meta.url)));
  hunter = new LiquidationHunter(desk, book);
}
const rfq = cfg.strategies.has("rfq") ? new RfqHunter(desk, cfg.limits.maxTradeUsd) : null;

if (cfg.mode === "watch") log("watching only: nothing can be sent");

const call = scanCall(ROUTES, cfg.mode === "live" ? { maxIn: BigInt(Math.floor(cfg.limits.maxTradeUsd * 1e6)) } : {});
const statePath = join(cfg.dataDir, "last-block.json");
let last = existsSync(statePath) ? Number(JSON.parse(readFileSync(statePath, "utf8"))) : 0;
let swept = 0;
const totals = { blocks: 0, late: 0, missed: 0, gaps: 0, arbs: 0, arbUsd: 0, scanMs: [] as number[] };
const open = new Map<string, { since: number; best: number }>();

function record(s: Snapshot, head: Head | null, scanMs: number | null): void {
  totals.blocks++;
  const g = s.routes.flatMap((r, ri) =>
    r.sides.flatMap((x, d) => (x.bestProfit > 0n ? [[ri, d, Number(x.bestIn), Number(x.bestProfit), x.probeBps]] : [])),
  );
  ledger.write({
    b: s.block,
    t: s.timestamp,
    ...(head && { at: head.at, from: head.from, ms: scanMs }),
    ...(g.length > 0 && { g }),
    ...((g.length > 0 || s.block % 100 === 0) && { p: s.routes.map((x) => x.sides.map((y) => y.probeBps)) }),
  });
  if (!head) return;
  const seen = new Set<string>();
  for (const [ri, d, size, profit] of g as number[][]) {
    const key = `${ROUTES[ri!]!.name} ${d === 0 ? "kuru>v4" : "v4>kuru"}`;
    seen.add(key);
    const o = open.get(key);
    if (o) o.best = Math.max(o.best, profit!);
    else {
      totals.gaps++;
      open.set(key, { since: s.block, best: profit! });
      log(`gap  ${key}  $${(profit! / 1e6).toFixed(4)} on $${(size! / 1e6).toFixed(0)}  block ${s.block}`);
    }
  }
  for (const [key, o] of open) {
    if (seen.has(key)) continue;
    open.delete(key);
    log(`gone ${key}  best $${(o.best / 1e6).toFixed(4)}, lasted ${s.block - o.since} blocks`);
  }
}

/** Reads blocks we were not told about: after a restart, an outage, or a skipped notification. */
async function catchUp(from: number, to: number): Promise<void> {
  const start = Math.max(from, to - MAX_CATCH_UP + 1);
  if (start > from) {
    totals.missed += start - from;
    ledger.write({ type: "missed", from, to: start - 1 });
  }
  const blocks = Array.from({ length: to - start + 1 }, (_, i) => start + i);
  const res = await runAll(slow, blocks.map((b) => ({ method: "eth_call", params: [call, hex(b), LENS_OVERRIDE] })), {
    batchSize: 4,
    perEndpoint: 1,
  });
  res.forEach((r, i) => {
    if (typeof r.result === "string") record(decodeScan(r.result as `0x${string}`), null, null);
    else {
      totals.missed++;
      ledger.write({ type: "missed", from: blocks[i], to: blocks[i] });
    }
  });
  totals.late += blocks.length;
}

async function scanHead(head: Head): Promise<void> {
  const loans = book?.hotChecks();
  const req = bundle([call, ...(loans?.reads ?? [])], hex(head.number));
  // The node we ask can be a moment behind the one that announced the block.
  for (let i = 0; i < 6; i++) {
    const r = await fastest(nodes, req).catch(() => null);
    if (typeof r === "string") {
      const [scan, ...health] = unbundle(r);
      if (loans && loans.reads.length > 0) {
        // Loans first: one liquidation is worth days of arbitrage.
        const under = loans.decode(health);
        background("loans", hunter!.onUnder(under, head.number));
      }
      if (!scan) throw new Error("the price scan reverted");
      const ms = Date.now() - head.at;
      totals.scanMs.push(ms);
      const snapshot = decodeScan(scan);
      if (engine && cfg.strategies.has("dex") && head.number === newest) {
        const hash = await engine.onSnapshot(snapshot, head.baseFee);
        if (hash) log(`sent ${hash}`);
      }
      record(snapshot, head, ms);
      return;
    }
    await new Promise((ok) => setTimeout(ok, 40));
    if (newest > head.number + 2) break;
  }
  await catchUp(head.number, head.number);
}

/** Who took the gaps, and what they paid: every Kuru/v4 arbitrage in the last blocks. */
let sweeping = false;
async function sweep(to: number): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await sweepTo(to);
    swept = to; // only once it has worked, so a failed sweep is repeated by the next one
  } finally {
    sweeping = false;
  }
}

async function sweepTo(to: number): Promise<void> {
  const from = Math.max(swept + 1, to - MAX_CATCH_UP);
  const ranges: [number, number][] = [];
  for (let b = from; b <= to; b += SWEEP) ranges.push([b, Math.min(b + SWEEP - 1, to)]);
  const logs = (
    await must(
      logNodes,
      ranges.flatMap(([a, b]) =>
        ARB_FILTERS.map((f) => ({ method: "eth_getLogs", params: [{ ...f, fromBlock: hex(a), toBlock: hex(b) }] })),
      ),
      { batchSize: 2 },
    )
  ).flat() as Log[];
  const arbs = findArbs(logs, scales);
  const receipts = await must(slow, arbs.map((a) => ({ method: "eth_getTransactionReceipt", params: [a.hash] })), { batchSize: 4 });
  arbs.forEach((a, i) => {
    const r = receipts[i];
    const gwei = Number(r.effectiveGasPrice) / 1e9;
    const gas = Number(r.gasUsed);
    const fee = gas * gwei * 1e-9 * prices.monUsd;
    totals.arbs++;
    totals.arbUsd += a.gross;
    ledger.write({ type: "arb", ...a, from: r.from, to: r.to, gas, gwei, idx: Number(r.transactionIndex), fee });
    log(`arb  ${a.route} ${a.dir}  $${a.gross.toFixed(4)}, paid $${fee.toFixed(4)}  by ${r.to.slice(0, 10)}  block ${a.block}`);
  });
}

const lastError = new Map<string, number>();
const background = (name: string, p: Promise<unknown>) =>
  p.catch((e) => {
    ledger.write({ type: "error", where: name, message: String(e).slice(0, 200) });
    // Work repeats every block, so an outage would otherwise fill the log with one line.
    if (Date.now() - (lastError.get(name) ?? 0) < 30_000) return;
    lastError.set(name, Date.now());
    log(`${name}: ${String(e).slice(0, 120)}`);
  });

/** Blocks between full looks at every loan: about a minute. */
const RERANK = 200;
/** Morpho's list of positions, about every 20 minutes. */
const RELIST = 4000;
let started = false;

async function startLoans(block: number): Promise<void> {
  if (!book || !hunter) return;
  await book.loadMorpho();
  await hunter.refresh(block);
  log(`${book.total} open loans over $10, ${book.hot.length} close to the line`);
  await hunter.catchUp(block - SWEEP_LAG);
  await hunter.refresh(block);
}

const feed = new HeadRace(cfg.ws, (head) => {
  newest = head.number;
  baseFee = head.baseFee;
  // After a restart, also look up who traded while we were away.
  swept ||= last > 0 ? Math.max(last, head.number - MAX_CATCH_UP) : head.number - SWEEP_LAG - 1;
  if (last > 0 && head.number > last + 1) background("catch-up", catchUp(last + 1, head.number - 1));
  last = head.number;
  background("scan", scanHead(head));
  if (engine) background("settle", engine.onHead(head.number));
  if (!started) {
    started = true;
    background("loans", startLoans(head.number));
    if (rfq) background("rfq", rfq.run());
  }
  if (head.number % SWEEP === 0) {
    save(statePath, String(last));
    background("sweep", sweep(head.number - SWEEP_LAG));
    background("price", prices.refresh());
  }
  if (head.number % RERANK === 0) {
    if (cfg.mode === "live" && !engine) background("setup", goLive());
    if (hunter && book) {
      const b = book;
      background("loans", hunter.catchUp(head.number - SWEEP_LAG).then(() => hunter!.refresh(head.number)).then(() => save(loansPath, JSON.stringify(b))));
    }
  }
  if (book && head.number % RELIST === 0) background("morpho", book.loadMorpho());
});

function summary(): void {
  const ms = totals.scanMs.sort((a, b) => a - b);
  const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] ?? 0;
  log(
    `${totals.blocks} blocks (${totals.late} caught up, ${totals.missed} missed), ${totals.gaps} gaps, ` +
      `${totals.arbs} rival arbs worth $${totals.arbUsd.toFixed(2)}, scan p50 ${q(0.5)} ms p95 ${q(0.95)} ms`,
  );
  totals.scanMs = [];
  if (hunter && book) {
    const h = hunter.totals;
    log(`  loans: ${book.total} open, ${book.hot.length} watched closely; ${h.seen} went under, ${h.profitable} worth taking ($${h.usd.toFixed(2)}), ${h.sent} sent`);
  }
  if (rfq) {
    const q = rfq.totals;
    const top = [...q.best].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, b]) => `${n} ${b.toFixed(1)} bps`);
    log(`  quotes: ${q.checks} checked, ${q.failed} unanswered, ${q.above} above cost, ${q.profitable} worth taking ($${q.usd.toFixed(2)}), ${q.sent} sent; best ${top.join(", ")}`);
  }
  for (const [name, s] of feed.stats)
    log(`  ${name}: first ${s.first}, ${s.copies ? `else ${(s.lagMs / s.copies).toFixed(0)} ms behind` : "no copies"}, reopened ${s.reconnects}`);
  ledger.write({ type: "feed", at: Date.now(), nodes: Object.fromEntries(feed.stats) });
}

const every = setInterval(summary, 10 * 60_000);
function stop(): void {
  clearInterval(every);
  feed.stop();
  rfq?.stop();
  if (last) save(statePath, String(last));
  if (book && book.total > 0) save(loansPath, JSON.stringify(book));
  // Let the last reads finish before leaving.
  setTimeout(() => {
    summary();
    process.exit(0);
  }, 1500);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (values.minutes) setTimeout(stop, Number(values.minutes) * 60_000);

log(`${ROUTES.length} routes, ${cfg.ws.length} block feeds (${cfg.ws.map(host).join(", ")})`);
if (cfg.mode === "live") await goLive().catch((e) => log(`setup: ${String(e).slice(0, 200)}`));
feed.start();
