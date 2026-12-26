// The live process. By default it only watches: it needs no key, no contract and no money.
//
//   pnpm watch                        record gaps, who takes them, and timing
//   pnpm watch --minutes 5            same, then print a summary and stop
//
// KUROI_MODE=live trades, once KUROI_OWNER names the wallet that gets the money. See .env.example.
// KUROI_MODE=retire pays everything out and stops.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ARB_FILTERS, findArbs, type Log } from "../arbs.ts";
import { WinRates } from "../bid.ts";
import { bundle, unbundle } from "../bundle.ts";
import { Changes } from "../changes.ts";
import { ROUTES } from "../config.ts";
import { Engine } from "../engine.ts";
import { Exchange } from "../exchange.ts";
import { FEEDS } from "../forecast.ts";
import { HeadRace, type Head } from "../feed.ts";
import { LiquidationHunter, RfqHunter, type Desk } from "../hunters.ts";
import { Kyber } from "../kyber.ts";
import { CHAIN_WEI, MARKER_GAS } from "../ladder.ts";
import { Ledger } from "../ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall, type Snapshot } from "../lens.ts";
import { LoanBook, loanKey, type BookState, type Loan } from "../loans.ts";
import { fetchScales, hex, must } from "../market.ts";
import { TOKENS } from "../plan.ts";
import { Alerts, daily, paidText, paidToYou, span, type MoneyView, type PaidOut, type View } from "../panel.ts";
import { holdings, hostingDue, payOut } from "../payout.ts";
import { Prices } from "../prices.ts";
import { probe } from "../probe.ts";
import { refuel } from "../refuel.ts";
import { Endpoint, fastest, host, runAll } from "../rpc.ts";
import { Safety } from "../safety.ts";
import { loadSettings } from "../settings.ts";
import { ensureContract, ensureHelpers, executorAccount, retire, save } from "../setup.ts";
import { Shadow } from "../shadow.ts";
import { budgets, SWITCHES, Switches, type SwitchName } from "../switches.ts";
import { Telegram } from "../telegram.ts";
import { Today } from "../today.ts";
import { Forecaster, type TriesState } from "../tries.ts";

const { values } = parseArgs({ options: { minutes: { type: "string" } } });
const cfg = loadSettings(process.env);
// Free nodes answer about 12 calls a second each. Work that can wait has its own small share of that, so it can
// never hold up what has to happen inside a block.
const nodes = cfg.http.map((u) => new Endpoint(u, 8, true));
const slow = cfg.http.map((u) => new Endpoint(u, 4, true));
const historyNodes = cfg.history.map((u) => new Endpoint(u, 4, true));
const eventNodes = cfg.events.map((u) => new Endpoint(u, 2, true));
const privateNode = cfg.privateNode ? new Endpoint(cfg.privateNode, 20) : null;
const sendNodes = [...(privateNode ? [privateNode] : []), ...cfg.send.map((u) => new Endpoint(u, 20))];
const ledger = new Ledger(cfg.dataDir, "watch", true);
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${s}`);

/** Longest outage to fill in. Older blocks are recorded as missed. */
const MAX_CATCH_UP = 1500;
/** Blocks per sweep for rival trades, and how far behind the head to stay so every node has the logs. */
const SWEEP = 100;
const SWEEP_LAG = 10;

mkdirSync(cfg.dataDir, { recursive: true });
const switches = new Switches(join(cfg.dataDir, "switches.json"));
const safety = new Safety(cfg.limits, join(cfg.dataDir, "safety.json"), join(cfg.dataDir, "STOP"));
/** Puts the budget that was picked in Telegram to work. One that is no longer offered gives way to the settings. */
function useBudget(): void {
  const b = budgets(cfg.limits).find((x) => x.usd === switches.triesUsd);
  if (cfg.limits.dailyTriesUsd > 0) safety.setDaily(b?.lossUsd ?? cfg.limits.dailyLossUsd, b?.usd ?? cfg.limits.dailyTriesUsd);
}
useBudget();
const today = new Today(join(cfg.dataDir, "today.json"));
const alerts = new Alerts();
const telegram = cfg.telegramToken === null ? null : new Telegram({
  token: cfg.telegramToken, path: join(cfg.dataDir, "telegram.json"), log,
  members: (cfg.split ?? []).map((s) => s.wallet).filter((w) => w !== cfg.owner),
  controls: {
    view, money,
    set: (name, on) => {
      switches.set(name, on);
      log(`telegram: ${name} switched ${on ? "on" : "off"}`);
      return switches.saved;
    },
    budget: (usd) => {
      switches.budget(usd);
      useBudget();
      log(`telegram: early tries may spend $${safety.daily.triesUsd} a day, daily loss limit $${safety.daily.lossUsd}`);
      return switches.saved;
    },
    pause: () => {
      switches.pause(true);
      log("telegram: trading paused");
      return switches.saved;
    },
    start: () => {
      if (safety.snapshot.halted) safety.startAgain();
      switches.pause(false);
      log("telegram: trading started again");
      return switches.saved;
    },
  },
});

if (cfg.mode === "retire") {
  for (;;) {
    try {
      await retire(cfg, nodes, executorAccount(cfg), Object.values(TOKENS), log);
      break;
    } catch (e) {
      log(`${String(e).slice(0, 200)}. Trying again in 10 minutes`);
      await new Promise((ok) => setTimeout(ok, 600_000));
    }
  }
  log("retired. Set KUROI_MODE=watch or remove the service");
  await telegram?.sayAndWait("Kuroi has shut down for good. All profit and its leftover MON have been paid out. The panel no longer works.");
  // Stay up, so the host does not restart us in a loop.
  await new Promise((ok) => {
    process.once("SIGTERM", ok);
    process.once("SIGINT", ok);
  });
  process.exit(0);
}

const scales = await fetchScales(slow);
await ensureHelpers(slow, null, 0, log);
const prices = new Prices(slow);
await prices.start();

const ratesPath = join(cfg.dataDir, "winrates.json");
const rates = new WinRates(existsSync(ratesPath) ? JSON.parse(readFileSync(ratesPath, "utf8")) : {});
/** For files the bot can do without. A full disk must not stop it. */
function keep(path: string, text: string): void {
  try {
    save(path, text);
  } catch (e) {
    ledger.write({ type: "error", where: "save", message: String(e).slice(0, 200) });
  }
}

const trades = new Ledger(cfg.dataDir, "trades");
for (const l of [ledger, trades]) l.onError = (where) => today.error(where);
let engine: Engine | null = null;
let contract: `0x${string}` | null = null;
let split: `0x${string}` | null = null;
let wallet: `0x${string}` | null = null;
let starting = false;
/** Set while the bot needs MON before it can deploy. */
let waitingFor: string | null = null;
/** Deploys the contract if there is none yet, then starts trading. Called again each minute until it works. */
async function goLive(): Promise<void> {
  if (engine || starting) return;
  starting = true;
  try {
    const account = executorAccount(cfg);
    const c = await ensureContract(cfg, nodes, account, log);
    if ("waiting" in c) {
      waitingFor = c.waiting;
      return log(`WAITING FOR MONEY: ${c.waiting}. Watching meanwhile`);
    }
    waitingFor = null;
    if (cfg.resume && safety.resume(cfg.resume)) log("resumed by KUROI_RESUME");
    await ensureHelpers(nodes, account, cfg.limits.minBalanceMon, log);
    engine = await Engine.create({
      live: { ...cfg.limits, contract: c.address, key: "0x" }, account, nodes, sendNodes: [...feed.lines, ...sendNodes], privateNode, prices, safety, rates,
      ledger: trades,
      refuse: (kind) => switches.refuse(kind),
      saveRates: (r) => keep(ratesPath, JSON.stringify(r)),
      onLanded: (r) => {
        if (r.lane === "try") forecaster?.onLanded(r.blocksWaited);
        today.landed(r);
        if (r.lane === "trade") log(`${r.won ? "won " : "lost"} ${r.route}  $${r.grossUsd.toFixed(4)}, gas $${r.feeUsd.toFixed(4)}, landed ${r.blocksWaited} blocks after the one it was for`);
        if (r.won && r.lane !== "payout") alerts.won(r.route, r.grossUsd - r.feeUsd);
      },
    });
    contract = c.address;
    split = c.split;
    wallet = account.address;
    desk.shadow = new Shadow(nodes, c.address);
    log(`LIVE: contract ${c.address}, wallet ${account.address}, owner ${cfg.owner}, profit ${c.split ? `shared between ${cfg.split!.length} wallets by ${c.split}` : "to the owner"} once a day, daily loss limit $${safety.daily.lossUsd}, of it $${safety.daily.triesUsd} for early tries`);
    if (safety.snapshot.halted) log(`stopped: ${safety.snapshot.halted}. Start it again from Telegram, or set KUROI_RESUME to any new value`);
  } finally {
    starting = false;
  }
}

const payoutPath = join(cfg.dataDir, "payout.json");
const utcDay = () => new Date().toISOString().slice(0, 10);
/** The last day whose profit went out. A new bot starts with today, so its first payout is after midnight UTC. */
let paidDay: string = existsSync(payoutPath) ? JSON.parse(readFileSync(payoutPath, "utf8")).day : utcDay();
if (cfg.mode === "live") keep(payoutPath, JSON.stringify({ day: paidDay }));
let paying = false;
let lastRefill = 0;
let payTries = 0;
const lastPaidPath = join(cfg.dataDir, "last-payout.json");
let lastPaid: PaidOut | null = null;
try {
  if (existsSync(lastPaidPath)) lastPaid = JSON.parse(readFileSync(lastPaidPath, "utf8"));
} catch {
  // Only shown to people.
}
/**
 * Once a day, soon after midnight UTC, or as soon as the bot is back if it was down then. Never while a trade is in flight.
 * Also when half the gas is gone: a busy day can use a tank in hours, and that is the worst time to run dry.
 */
async function payDay(): Promise<void> {
  const day = utcDay();
  if (!engine?.idle || !contract || paying) return;
  const low = split !== null && engine.mon < cfg.costs.gasTargetMon / 2 && Date.now() - lastRefill > 3600_000;
  if (day === paidDay && !low) return;
  if (low) lastRefill = Date.now();
  paying = true;
  try {
    const e = engine;
    const sum: PaidOut = { at: Date.now(), gasUsd: 0, hostingUsd: 0, sharedUsd: 0, to: {} };
    const fine = await payOut({
      sum, owner: cfg.owner!,
      nodes, contract, split, tokens: Object.values(TOKENS), minUsd: cfg.payoutMinUsd, usd: (t, x) => prices.usd(t, x),
      run: (to, data) => e.errand(to, data), log,
    });
    if (sum.sharedUsd + sum.gasUsd + sum.hostingUsd > 0) {
      lastPaid = sum;
      keep(lastPaidPath, JSON.stringify(sum));
      telegram?.say(paidText(sum), { group: true, silent: true, members: (mine) => paidToYou(sum, mine) });
    }
    if (!fine) today.error("payout");
    if (split && wallet) await refuel({ nodes, kyber: desk.kyber, wallet, usd: (t, x) => prices.usd(t, x), run: (to, data) => e.errand(to, data), log });
    if (day === paidDay) return;
    // Whatever keeps failing waits for tomorrow, still safe in the contracts.
    if (!fine && ++payTries < 3) return;
    payTries = 0;
    paidDay = day;
    keep(payoutPath, JSON.stringify({ day }));
  } finally {
    paying = false;
  }
}

/** Everything the panel shows, as it is right now. */
function view(): View {
  tally();
  const s = safety.snapshot;
  const stop = safety.stopped();
  const shown = SWITCHES.filter((x) => (x === "tries" ? cfg.strategies.has("liquidations") && cfg.limits.dailyTriesUsd > 0 : cfg.strategies.has(x)));
  const live = cfg.mode === "live";
  return {
    now: Date.now(), live, blockAt, halted: live ? s.halted : null, blocked: live && stop !== s.halted ? stop : null,
    restUntil: s.restUntil ?? 0, waitingFor, ready: engine !== null, paused: switches.paused,
    switches: Object.fromEntries(shown.map((x) => [x, switches.on(x)])) as Partial<Record<SwitchName, boolean>>,
    mon: engine?.mon ?? null, minMon: cfg.limits.minBalanceMon, gasTarget: split ? cfg.costs.gasTargetMon || null : null,
    lossUsed: Math.max(0, safety.daily.lossUsd - safety.leftUsd()), lossLimit: safety.daily.lossUsd,
    budget: live && shown.includes("tries") ? { usd: safety.daily.triesUsd, options: budgets(cfg.limits) } : null, today: today.state,
  };
}

let moneyRead: { at: number; waitingUsd: number | null; hostingDueUsd: number | null } | null = null;
async function money(): Promise<MoneyView> {
  if (contract && (!moneyRead || Date.now() - moneyRead.at > 30_000)) {
    const [held, due] = await Promise.allSettled([
      holdings({ nodes: slow, contract, split, tokens: Object.values(TOKENS) }), split ? hostingDue(slow, split) : Promise.resolve(null),
    ]);
    moneyRead = {
      at: Date.now(),
      waitingUsd: held.status === "fulfilled" ? held.value.reduce((n, h) => n + (prices.usd(h.token, h.here + h.kuru + h.waiting) ?? 0), 0) : null,
      hostingDueUsd: due.status === "fulfilled" ? due.value : null,
    };
  }
  const parts = cfg.split?.reduce((n, s) => n + s.parts, 0) ?? 0;
  return {
    waitingUsd: moneyRead?.waitingUsd ?? null, hostingDueUsd: moneyRead?.hostingDueUsd ?? null, minUsd: cfg.payoutMinUsd, owner: cfg.owner,
    ...(wallet && { wallet }),
    shares: cfg.split?.map((s) => ({ wallet: s.wallet, pct: (s.parts / parts) * 100 })) ?? [], last: lastPaid,
  };
}

/** Brings the day's numbers up to date with the totals kept elsewhere. */
function tally(): void {
  today.follow("blocks", totals.blocks);
  today.follow("rivals", totals.arbs);
  today.follow("rivalUsd", totals.arbUsd);
  if (forecaster) today.follow("tries", engine ? forecaster.totals.sent : forecaster.totals.tries);
  if (rfq) today.follow("quotes", rfq.totals.checks);
}

/** Every few seconds, on its own clock, so that it also notices when blocks stop. */
function lookAround(): void {
  tally();
  const done = today.roll();
  if (done) telegram?.say(daily(done, cfg.mode === "live"), { group: true, silent: true, members: true });
  for (const a of alerts.check(view())) telegram?.say(a.text, { members: a.members });
}

function keepToday(): void {
  tally();
  try {
    today.save();
  } catch {
    today.error("save");
  }
}

let newest = 0;
/** When the last block arrived. */
let blockAt: number | null = null;
let baseFee = 0n;
const paper = { day: "", usd: 0 };
const desk: Desk = {
  nodes, historyNodes, eventNodes, prices, ledger, log,
  shadow: new Shadow(nodes, null),
  kyber: new Kyber(),
  head: () => newest,
  wentUnder: (l) => today.wentUnder(loanKey(l)),
  fire: async (kind, o, prepared) => (engine ? engine.onOutcome(kind, o, newest, baseFee, prepared) : null),
  blind: async (chain) => {
    if (switches.refuse("tries")) return "refused";
    if (engine) return (await engine.onForecast(chain, newest)) ?? "refused";
    const wei = chain.reduce((sum, x) => sum + (x.sale?.gas ?? MARKER_GAS) * x.priceWei, 0n);
    paper.usd += (Number(wei) / 1e18) * prices.monUsd;
    return null;
  },
  room: () => {
    if (engine) return engine.tryRoom();
    // Only watching. The same budget applies, or the log would promise more than the bot could do.
    const day = new Date().toISOString().slice(0, 10);
    if (paper.day !== day) Object.assign(paper, { day, usd: 0 });
    const left = Math.max(0, (safety.daily.triesUsd - paper.usd) / prices.monUsd) || 0;
    return left > Number(CHAIN_WEI) / 1e18 ? CHAIN_WEI : BigInt(Math.floor(left * 1e9)) * 10n ** 9n;
  },
  prepared: (l) => forecaster?.planFor(l) ?? null,
};

const loansPath = join(cfg.dataDir, "loans.json");
let hunter: LiquidationHunter | null = null;
let book: LoanBook | null = null;
const triesPath = join(cfg.dataDir, "tries.json");
let forecaster: Forecaster | null = null;
const exchange = new Exchange(FEEDS.map((f) => f.symbol));
if (cfg.strategies.has("liquidations")) {
  const read = (p: string | URL): BookState => JSON.parse(readFileSync(p, "utf8"));
  book = new LoanBook(nodes, slow, prices, read(existsSync(loansPath) ? loansPath : new URL("../../seed/aave-borrowers.json", import.meta.url)));
  hunter = new LiquidationHunter(desk, book);
  if (cfg.limits.dailyTriesUsd > 0) {
    const saved: TriesState | undefined = existsSync(triesPath) ? JSON.parse(readFileSync(triesPath, "utf8")) : undefined;
    forecaster = new Forecaster(desk, book, rates, saved);
    exchange.start();
  }
}
const rfq = cfg.strategies.has("rfq") ? new RfqHunter(desk, cfg.limits.maxTradeUsd) : null;

if (cfg.mode === "watch") log("watching only: nothing can be sent");

const scanOptions = cfg.mode === "live" ? { maxIn: BigInt(Math.floor(cfg.limits.maxTradeUsd * 1e6)) } : {};
const call = scanCall(ROUTES, scanOptions);
/** While only watching, wait this long before asking a second node: it nearly halves the traffic we pay for. */
const WATCH_HEDGE_MS = 200;
/**
 * Asking two nodes at once is about 11 ms faster (63 against 74) but doubles the traffic, which the host bills. Loans whose
 * price just moved are worth that. For the rest the second is only asked when the first is slower than usual.
 */
const CALM_HEDGE_MS = 80;
const statePath = join(cfg.dataDir, "last-block.json");
let last = existsSync(statePath) ? Number(JSON.parse(readFileSync(statePath, "utf8"))) : 0;
let swept = 0;
const totals = { blocks: 0, late: 0, missed: 0, gaps: 0, arbs: 0, arbUsd: 0, reads: 0, routeReads: 0, loanReads: 0, scanMs: [] as number[] };
const startedAt = Date.now();
const open = new Map<string, { since: number; best: number }>();

/** @param unsent Why the bot let the gaps in this block go, if it did. */
function record(s: Snapshot, head: Head | null, scanMs: number | null, unsent = ""): void {
  totals.blocks++;
  const g = s.routes.flatMap((r, ri) =>
    r.sides.flatMap((x, d) => (x.bestProfit > 0n ? [[ri, d, Number(x.bestIn), Number(x.bestProfit), x.probeBps]] : [])),
  );
  ledger.write({
    b: s.block,
    t: s.timestamp,
    ...(head && { at: head.at, from: head.from, ...(scanMs !== null && { ms: scanMs }) }),
    ...(g.length > 0 && { g }),
    ...((g.length > 0 || s.block % 100 === 0) && { p: s.routes.map((x) => x.sides.map((y) => y.probeBps)) }),
  });
  if (!head) return;
  const seen = new Set<string>();
  for (const [ri, d, size, profit] of g as number[][]) {
    const key = `${ROUTES[ri!]!.name} ${d === 0 ? "kuru>v4" : "v4>kuru"}`;
    seen.add(key);
    const o = open.get(key);
    if (o) {
      o.best = Math.max(o.best, profit!);
      today.gap(key, profit! / 1e6, false);
    } else {
      totals.gaps++;
      today.gap(key, profit! / 1e6, true);
      open.set(key, { since: s.block, best: profit! });
      log(`gap  ${key}  $${(profit! / 1e6).toFixed(4)} on $${(size! / 1e6).toFixed(0)}  block ${s.block}${unsent && `  not sent: ${unsent}`}`);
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

const changes = new Changes();
/** The newest reading of each route, and its block. A route that has not moved since is still right. */
const latest: { block: number; route: Snapshot["routes"][number] }[] = [];
let under: { block: number; loans: Loan[] } = { block: 0, loans: [] };
let pricesAt = 0;

/** Reads what changed in this block, then acts on the newest state of everything. */
async function scanHead(head: Head): Promise<void> {
  const due = changes.routes;
  const loans = changes.loans ? book?.hotChecks() : undefined;
  let ms: number | null = null;
  if (due.length > 0 || (loans?.reads.length ?? 0) > 0) {
    ms = await readChanges(head, due, loans);
    // Nobody answered: record this block later from the slow lane. What changed stays due for the next one.
    if (ms === null) return catchUp(head.number, head.number);
    totals.scanMs.push(ms);
  }
  // Loans first: one liquidation is worth days of arbitrage. A loan stays here until a later reading clears it.
  if (hunter && under.loans.length > 0) background("loans", hunter.onUnder(under.loans, head.number));
  if (ROUTES.some((_, i) => !latest[i])) return;
  const snapshot: Snapshot = { block: head.number, timestamp: head.timestamp, routes: ROUTES.map((_, i) => latest[i]!.route) };
  let unsent = "";
  if (engine && cfg.strategies.has("dex") && head.number === newest) {
    const hash = await engine.onSnapshot(snapshot, head.baseFee, head.at);
    if (hash) log(`sent ${hash}, ${engine.lastSendMs} ms after the block`);
    else unsent = engine.lastSkip;
  }
  record(snapshot, head, ms, unsent);
}

/** Returns how long after the block the answer came, or null if no node had one in time. */
async function readChanges(head: Head, due: number[], loans: ReturnType<LoanBook["hotChecks"]> | undefined): Promise<number | null> {
  const scan = due.length > 0 ? [scanCall(due.map((i) => ROUTES[i]!), scanOptions)] : [];
  const withPrices = forecaster !== null && loans !== undefined;
  const urgent = loans !== undefined && changes.urgent;
  const req = bundle([...scan, ...(withPrices ? [prices.request()] : []), ...(loans?.reads ?? [])], hex(head.number));
  // The node we ask can be a moment behind the one that announced the block.
  for (let i = 0; i < 6; i++) {
    const r = await fastest(nodes, req, { first: feed.lineOf(head.from), hedgeMs: !engine ? WATCH_HEDGE_MS : urgent ? 0 : CALM_HEDGE_MS }).catch(() => null);
    if (typeof r === "string") {
      const res = unbundle(r);
      if (due.length > 0) {
        const data = res.shift();
        if (!data) throw new Error("the price scan reverted");
        decodeScan(data).routes.forEach((route, k) => {
          const id = due[k]!;
          if (head.number >= (latest[id]?.block ?? 0)) latest[id] = { block: head.number, route };
        });
      }
      changes.done(head.number, due, false);
      if (withPrices) {
        const data = res.shift();
        if (data && head.number >= pricesAt) {
          pricesAt = head.number;
          prices.accept(data);
          forecaster!.onPrices(head.number);
        }
      }
      if (loans && loans.reads.length > 0) {
        try {
          const found = loans.decode(res);
          if (head.number >= under.block) under = { block: head.number, loans: found };
          changes.done(head.number, [], true);
        } catch (e) {
          background("loans", Promise.reject(e)); // still due, so the next block reads them again
        }
      }
      totals.reads++;
      totals.routeReads += due.length;
      if (loans) totals.loanReads++;
      return Date.now() - head.at;
    }
    await new Promise((ok) => setTimeout(ok, 40));
    if (newest > head.number + 2) break;
  }
  return null;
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
      eventNodes,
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
  changes.touchLoans();
}

const feed = new HeadRace(cfg.ws, (head) => {
  newest = head.number;
  blockAt = Date.now();
  baseFee = head.baseFee;
  // After a restart, also look up who traded while we were away.
  swept ||= last > 0 ? Math.max(last, head.number - MAX_CATCH_UP) : head.number - SWEEP_LAG - 1;
  if (last > 0 && head.number > last + 1) background("catch-up", catchUp(last + 1, head.number - 1));
  last = head.number;
  changes.onHead(head);
  if (forecaster) {
    // Before anything is read: a try has to leave now to be in the next block.
    background("tries", forecaster.onHead(head, (s) => exchange.price(s)));
    background("taken", forecaster.onTaken(head, contract));
  }
  background("scan", scanHead(head));
  if (engine) {
    background("settle", engine.onHead(head.number, head.baseFee));
    if (cfg.strategies.has("dex")) background("prepare", engine.prepare(head.number));
  }
  if (!started) {
    started = true;
    background("loans", startLoans(head.number));
    if (rfq) background("rfq", rfq.run(() => switches.on("rfq")));
  }
  if (head.number % SWEEP === 0) {
    keep(statePath, String(last));
    keepToday();
    if (forecaster) keep(triesPath, JSON.stringify(forecaster));
    background("sweep", sweep(head.number - SWEEP_LAG));
    background("price", prices.refresh());
  }
  if (head.number % RERANK === 0) {
    if (cfg.mode === "live" && !engine) background("setup", goLive());
    if (hunter && book) {
      const b = book;
      background("loans", hunter.catchUp(head.number - SWEEP_LAG).then(() => hunter!.refresh(head.number)).then(() => {
        changes.touchLoans();
        keep(loansPath, JSON.stringify(b));
      }));
    }
  }
  // Between two rounds of the work above, when the nodes have time.
  if (head.number % RERANK === RERANK / 2) background("payout", payDay());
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
  log(`  read ${totals.reads} times: ${(totals.routeReads / Math.max(1, totals.blocks)).toFixed(1)} of ${ROUTES.length} pairs a block, loans in ${totals.loanReads} blocks`);
  const all = [...new Set([...nodes, ...slow, ...historyNodes, ...eventNodes, ...sendNodes, ...feed.lines])];
  const bytes = all.reduce((t, n) => t + n.stats.bytes, 0);
  const rests = all.filter((n) => n.stats.rests > 0).map((n) => `${host(n.url)} ${n.stats.rests} (${n.stats.why})`);
  const perMonth = (bytes / (Date.now() - startedAt)) * 2.592;
  log(`  nodes: ${(bytes / 1e6).toFixed(1)} MB sent, about ${perMonth.toFixed(0)} GB a month at this rate; rested ${rests.join(", ") || "none"}` +
    (privateNode ? `; private node asked ${privateNode.stats.requests} times${privateNode.resting ? ", resting now" : ""}` : ""));
  if (hunter && book) {
    const h = hunter.totals;
    log(`  loans: ${book.total} open, ${book.hot.length} watched closely; ${h.seen} went under, ${h.profitable} worth taking ($${h.usd.toFixed(2)}), ${h.sent} sent`);
  }
  if (forecaster) {
    const t = forecaster.totals;
    log(`  tries: ${t.targets} loans kept ready, ${t.tries} tries worth making${engine ? ` (${t.sent} sent)` : ""} for $${t.costUsd.toFixed(2)}; ` +
      `${t.taken} Aave loans taken by anyone ($${t.takenUsd.toFixed(2)}), ${t.near} we watched, ${t.covered} with a try of ours in the race, ${t.won} won`);
    ledger.write({ type: "tries", at: Date.now(), ...t });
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
const looking = setInterval(lookAround, 5000);
function stop(): void {
  clearInterval(every);
  clearInterval(looking);
  telegram?.stop();
  keepToday();
  feed.stop();
  exchange.stop();
  rfq?.stop();
  if (last) keep(statePath, String(last));
  if (forecaster) keep(triesPath, JSON.stringify(forecaster));
  if (book && book.total > 0) keep(loansPath, JSON.stringify(book));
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
/** Away for less than this is a normal restart. */
const AWAY_MS = 300_000;
const away = today.state.seen > 0 ? Date.now() - today.state.seen : 0;
if (away > AWAY_MS) telegram?.say(`Kuroi is back. It was offline for ${span(away)}.`, { members: true });
const probePath = join(cfg.dataDir, "probe.json");
if (cfg.mode === "live" && cfg.probe && !(existsSync(probePath) && JSON.parse(readFileSync(probePath, "utf8")) === cfg.probe)) {
  // Before the engine exists, so nothing else can use the wallet. Marked as done first: a restart must not repeat it.
  save(probePath, JSON.stringify(cfg.probe));
  let tell: (h: Head) => void = () => {};
  const heads = new HeadRace(cfg.ws, (h) => tell(h));
  heads.start();
  const nextHead = () => new Promise<Head>((ok) => (tell = ok));
  await background("probe", nextHead().then(() => probe({ account: executorAccount(cfg), nodes, http: sendNodes, lines: heads.lines, nextHead, log })));
  heads.stop();
}
if (cfg.mode === "live") await background("setup", goLive());
feed.start();
void telegram?.run();
