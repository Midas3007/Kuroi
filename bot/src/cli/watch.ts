// The live process. By default it only watches: it needs no key, no contract and no money.
//
//   pnpm watch                        record gaps, who takes them, and timing
//   pnpm watch --minutes 5            same, then print a summary and stop
//
// Trading needs KUROI_MODE=live and the settings listed in .env.example.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import { ARB_FILTERS, findArbs, type Log } from "../arbs.ts";
import { WinRates } from "../bid.ts";
import { ROUTES } from "../config.ts";
import { Engine } from "../engine.ts";
import { HeadRace, type Head } from "../feed.ts";
import { Ledger } from "../ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall, type Snapshot } from "../lens.ts";
import { fetchMonUsd, fetchScales, hex, must } from "../market.ts";
import { Endpoint, fastest, host, runAll } from "../rpc.ts";
import { Safety } from "../safety.ts";
import { loadSettings } from "../settings.ts";

const { values } = parseArgs({ options: { minutes: { type: "string" } } });
const cfg = loadSettings(process.env);
const nodes = cfg.http.map((u) => new Endpoint(u, 8));
const logNodes = cfg.logs.map((u) => new Endpoint(u, 4));
const ledger = new Ledger(cfg.dataDir, "watch");
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

/** Longest outage to fill in. Older blocks are recorded as missed. */
const MAX_CATCH_UP = 3000;
/** Blocks per sweep for rival trades, and how far behind the head to stay so every node has the logs. */
const SWEEP = 100;
const SWEEP_LAG = 10;

const scales = await fetchScales(nodes);
let monUsd = await fetchMonUsd(nodes);

let engine: Engine | null = null;
if (cfg.live) {
  const ratesPath = join(cfg.dataDir, "winrates.json");
  mkdirSync(cfg.dataDir, { recursive: true });
  const rates = new WinRates(existsSync(ratesPath) ? JSON.parse(readFileSync(ratesPath, "utf8")) : {});
  const safety = new Safety(cfg.live, join(cfg.dataDir, "safety.json"), join(cfg.dataDir, "STOP"));
  const account = privateKeyToAccount(cfg.live.key);
  engine = await Engine.create(
    {
      live: cfg.live, account, nodes, scales, safety, rates,
      sendNodes: cfg.send.map((u) => new Endpoint(u, 20)),
      ledger: new Ledger(cfg.dataDir, "trades"),
      saveRates: (r) => writeFileSync(ratesPath, JSON.stringify(r)),
    },
    monUsd,
  );
  log(`LIVE as ${account.address}, routes ${engine.routeNames.join(" ")}, daily loss limit $${cfg.live.dailyLossUsd}`);
  if (safety.snapshot.halted) log(`stopped: ${safety.snapshot.halted}. Delete ${join(cfg.dataDir, "safety.json")} to clear.`);
} else log("watching only: nothing can be sent");

const call = scanCall(ROUTES, cfg.live ? { maxIn: BigInt(Math.floor(cfg.live.maxTradeUsd * 1e6)) } : {});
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
  const res = await runAll(nodes, blocks.map((b) => ({ method: "eth_call", params: [call, hex(b), LENS_OVERRIDE] })), {
    batchSize: 20,
    perEndpoint: 2,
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
  const req = { method: "eth_call", params: [call, hex(head.number), LENS_OVERRIDE] };
  // The node we ask can be a moment behind the one that announced the block.
  for (let i = 0; i < 6; i++) {
    const r = await fastest(nodes, req).catch(() => null);
    if (typeof r === "string") {
      const ms = Date.now() - head.at;
      totals.scanMs.push(ms);
      const snapshot = decodeScan(r as `0x${string}`);
      if (engine && head.number === newest) {
        const hash = await engine.onSnapshot(snapshot, head.baseFee);
        if (hash) log(`sent ${hash}`);
      }
      record(snapshot, head, ms);
      return;
    }
    await new Promise((ok) => setTimeout(ok, 40));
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
  const receipts = await must(nodes, arbs.map((a) => ({ method: "eth_getTransactionReceipt", params: [a.hash] })));
  arbs.forEach((a, i) => {
    const r = receipts[i];
    const gwei = Number(r.effectiveGasPrice) / 1e9;
    const gas = Number(r.gasUsed);
    const fee = gas * gwei * 1e-9 * monUsd;
    totals.arbs++;
    totals.arbUsd += a.gross;
    ledger.write({ type: "arb", ...a, from: r.from, to: r.to, gas, gwei, idx: Number(r.transactionIndex), fee });
    log(`arb  ${a.route} ${a.dir}  $${a.gross.toFixed(4)}, paid $${fee.toFixed(4)}  by ${r.to.slice(0, 10)}  block ${a.block}`);
  });
}

const background = (name: string, p: Promise<unknown>) =>
  p.catch((e) => {
    ledger.write({ type: "error", where: name, message: String(e).slice(0, 200) });
    log(`${name}: ${String(e).slice(0, 120)}`);
  });

let newest = 0;
const feed = new HeadRace(cfg.ws, (head) => {
  newest = head.number;
  // After a restart, also look up who traded while we were away.
  swept ||= last > 0 ? Math.max(last, head.number - MAX_CATCH_UP) : head.number - SWEEP_LAG - 1;
  if (last > 0 && head.number > last + 1) background("catch-up", catchUp(last + 1, head.number - 1));
  last = head.number;
  background("scan", scanHead(head));
  if (engine) background("settle", engine.onHead(head.number));
  if (head.number % SWEEP === 0) {
    writeFileSync(statePath, String(last));
    background("sweep", sweep(head.number - SWEEP_LAG));
    background("price", fetchMonUsd(nodes).then((p) => {
      monUsd = p;
      if (engine) engine.monUsd = p;
    }));
  }
});

function summary(): void {
  const ms = totals.scanMs.sort((a, b) => a - b);
  const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] ?? 0;
  log(
    `${totals.blocks} blocks (${totals.late} caught up, ${totals.missed} missed), ${totals.gaps} gaps, ` +
      `${totals.arbs} rival arbs worth $${totals.arbUsd.toFixed(2)}, scan p50 ${q(0.5)} ms p95 ${q(0.95)} ms`,
  );
  totals.scanMs = [];
  for (const [name, s] of feed.stats)
    log(`  ${name}: first ${s.first}, ${s.copies ? `else ${(s.lagMs / s.copies).toFixed(0)} ms behind` : "no copies"}, reopened ${s.reconnects}`);
  ledger.write({ type: "feed", at: Date.now(), nodes: Object.fromEntries(feed.stats) });
}

const every = setInterval(summary, 10 * 60_000);
function stop(): void {
  clearInterval(every);
  feed.stop();
  if (last) writeFileSync(statePath, String(last));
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
feed.start();
