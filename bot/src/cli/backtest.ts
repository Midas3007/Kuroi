// Would the bot have had a try in the air for real liquidations that were taken in the block that opened them? Read-only.
//
//   pnpm backtest --in data/liquidations.json --top 12
//
// Replays the last minutes before each one through the same code the live bot uses, block by block, with only what was
// known at the time. It cannot say who would have won the race, only whether we would have been in it and at what cost.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import type { Log } from "../arbs.ts";
import { WinRates } from "../bid.ts";
import { bundle, LOAN_LENS, unbundle } from "../bundle.ts";
import { PRICE_UPDATE } from "../changes.ts";
import { ADDR } from "../config.ts";
import type { Head } from "../feed.ts";
import { FEEDS } from "../forecast.ts";
import { loanLensAbi } from "../generated/lens.ts";
import type { Desk } from "../hunters.ts";
import type { Loan, LoanBook } from "../loans.ts";
import { hex, must } from "../market.ts";
import { Prices } from "../prices.ts";
import { Endpoint } from "../rpc.ts";
import { Forecaster } from "../tries.ts";

const { values } = parseArgs({
  options: {
    in: { type: "string", default: "data/liquidations.json" },
    top: { type: "string", default: "12" },
    skip: { type: "string", default: "0" },
    cache: { type: "string", default: "data/replay" },
    budget: { type: "string", default: "1" },
    trace: { type: "boolean", default: false },
  },
});
/** Blocks to learn a feed's beat from, and blocks to act in. */
const LEARN = 3600;
const ACT = 500;
const TAKEN = "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286";
const abi = parseAbi([
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256 healthFactor)",
  "function getSourceOfAsset(address) view returns (address)",
  "function aggregator() view returns (address)",
]);
const nodes = ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://rpc-mainnet.monadinfra.com"].map((u) => new Endpoint(u, 8, true));
const at = (to: Address, functionName: string, args: unknown[], block: number) => ({
  method: "eth_call",
  params: [{ to, data: encodeFunctionData({ abi, functionName, args } as never) }, hex(block)],
});
const decode = (functionName: string, r: unknown): any =>
  typeof r === "string" && r !== "0x" ? decodeFunctionResult({ abi, functionName, data: r as Hex } as never) : null;

interface Row { proto: string; tx: Hex; block: number; pair: string; bonus: number; openBlocks?: number }
const rows = (JSON.parse(readFileSync(values.in, "utf8")) as { rows: Row[] }).rows
  .filter((r) => r.proto === "aave" && r.openBlocks === 0 && r.bonus >= 20)
  .sort((a, b) => b.bonus - a.bonus)
  .slice(Number(values.skip), Number(values.skip) + Number(values.top))
  .sort((a, b) => a.block - b.block);

/** Chainlink's own contract behind each feed, which is what logs the updates. Looked up once, and only when needed. */
let aggregators: Promise<Address[]> | null = null;
async function findAggregators(): Promise<Address[]> {
  const live = new Prices(nodes);
  await live.start();
  const data = encodeFunctionData({ abi, functionName: "aggregator" });
  // The lead token of every feed is priced by Chainlink directly.
  const res = await must(nodes, FEEDS.map((f) => ({ method: "eth_call", params: [{ to: live.sourceOf(f.tokens[0]!), data }, "latest"] })));
  return res.map((r) => decode("aggregator", r));
}

/** Everything one replay needs, as read from the chain. Kept on disk, since it takes a minute to fetch. */
interface Replay {
  user: Address;
  updates: { block: number; feed: number; answer: number }[];
  /** Unix time in seconds of the first block, and of the liquidation. */
  times: [number, number];
  /** Closing price of every second on the exchange, from a minute before the first block. */
  spot: Record<string, number[]>;
  healths: [number, number, number][];
  bases: string[];
  held: { asset: Address; decimals: number; price: string; collateral: string; debt: string }[];
}
const SYMBOLS = [...new Set(FEEDS.map((f) => f.symbol))];
const BEFORE = 60;

async function closes(symbol: string, from: number, to: number): Promise<number[]> {
  const out: number[] = [];
  while (from + out.length < to) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1s&limit=1000&startTime=${(from + out.length) * 1000}&endTime=${to * 1000}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`exchange: HTTP ${res.status}`);
    const rows = (await res.json()) as string[][];
    if (rows.length === 0) break;
    out.push(...rows.map((x) => Number(x[4])));
  }
  return out;
}
const LIMIT = { batchSize: 4, perEndpoint: 2, maxAttempts: 20 };

async function collect(r: Row): Promise<Replay> {
  const [receipt] = await must(nodes, [{ method: "eth_getTransactionReceipt", params: [r.tx] }]);
  const log = (receipt.logs as Log[]).find((l) => l.topics[0] === TAKEN)!;
  const user = `0x${log.topics[3]!.slice(26)}` as Address;
  const start = r.block - ACT;
  const feeds = await (aggregators ??= findAggregators());
  const logs = (
    await must(
      nodes,
      Array.from({ length: LEARN / 100 }, (_, i) => r.block - LEARN + i * 100).map((b) => ({
        method: "eth_getLogs", params: [{ address: feeds, topics: [PRICE_UPDATE[0]], fromBlock: hex(b), toBlock: hex(b + 99) }],
      })),
      { ...LIMIT, batchSize: 1 },
    )
  ).flat() as Log[];
  // The update that opened the loan is in the same block as the liquidation. Kept for scoring, never shown to the model.
  const updates = logs.map((l) => ({
    block: Number(l.blockNumber), feed: feeds.findIndex((a) => a.toLowerCase() === l.address.toLowerCase()), answer: Number(BigInt(l.topics[1]!)) / 1e8,
  }));
  const moving = [...new Set(updates.map((u) => u.block))];
  const sorted = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);
  const healthAt = sorted([...moving.filter((b) => b >= start && b < r.block), ...Array.from({ length: ACT / 50 }, (_, i) => start + i * 50), r.block - 1]);
  const res = await must(
    nodes,
    [
      ...healthAt.map((b) => at(ADDR.aavePool, "getUserAccountData", [user], b)),
      ...Array.from({ length: ACT / 10 }, (_, i) => ({ method: "eth_getBlockByNumber", params: [hex(start + i * 10), false] })),
      ...[r.block - LEARN, r.block].map((b) => ({ method: "eth_getBlockByNumber", params: [hex(b), false] })),
    ],
    LIMIT,
  );
  const times = res.slice(-2).map((b) => Number((b as { timestamp: Hex }).timestamp)) as [number, number];
  const spot = Object.fromEntries(await Promise.all(SYMBOLS.map(async (s) => [s, await closes(s, times[0] - BEFORE, times[1])])));
  if (spot["MONUSDT"]!.length === 0) spot["MONUSDT"] = await coinbase(times[0] - BEFORE, times[1]);
  const lens = bundle([{ to: LOAN_LENS, data: encodeFunctionData({ abi: loanLensAbi, functionName: "aaveHoldings", args: [ADDR.aavePool, user] }) }], hex(r.block - 1));
  const held = decodeFunctionResult({ abi: loanLensAbi, functionName: "aaveHoldings", data: unbundle((await must(nodes, [lens]))[0])[0]! });
  return {
    user, updates, times, spot,
    healths: healthAt.flatMap((b, i) => {
      const h = decode("getUserAccountData", res[i]);
      return h ? [[b, Math.min(Number(h[5]) / 1e18, 100), Number(h[1]) / 1e8] as [number, number, number]] : [];
    }),
    bases: Array.from({ length: ACT / 10 }, (_, i) => (res[healthAt.length + i] as { baseFeePerGas?: string } | null)?.baseFeePerGas ?? "0x0"),
    held: held.map((h) => ({ asset: h.asset, decimals: h.decimals, price: String(h.price), collateral: String(h.collateral), debt: String(h.debt) })),
  };
}

/** Coinbase's trades as closing prices per second, for the days before Binance listed MON. */
async function coinbase(from: number, to: number): Promise<number[]> {
  const get = async (query: string): Promise<{ time: string; trade_id: number; price: string }[]> => {
    for (let i = 0; ; i++) {
      await new Promise((ok) => setTimeout(ok, 150 * (i + 1)));
      const res = await fetch(`https://api.exchange.coinbase.com/products/MON-USD/trades?${query}`, { headers: { "user-agent": "backtest" }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
      if (res?.ok) return (await res.json()) as never;
      if (i === 8) throw new Error(`coinbase: HTTP ${res?.status}`);
    }
  };
  const at = (t: { time: string }) => Date.parse(t.time) / 1000;
  let lo = 1;
  let hi = (await get("limit=1"))[0]!.trade_id;
  while (hi - lo > 200) {
    const mid = (lo + hi) >> 1;
    if (at((await get(`limit=1&after=${mid}`))[0]!) < to) lo = mid;
    else hi = mid;
  }
  const out: number[] = new Array(to - from).fill(0);
  for (let after = hi + 1; ; ) {
    const page = await get(`limit=1000&after=${after}`);
    // Newest first, so the first one seen in a second is its close.
    for (const t of page) {
      const i = Math.max(0, Math.floor(at(t)) - from);
      if (i < out.length) out[i] ||= Number(t.price);
    }
    after = page.at(-1)!.trade_id;
    if (at(page.at(-1)!) < from) break;
  }
  return out.map(((last) => (x: number) => (last = x || last))(0));
}

async function load(r: Row): Promise<Replay> {
  const path = `${values.cache}/${r.tx}.json`;
  if (existsSync(path)) {
    const old = JSON.parse(readFileSync(path, "utf8")) as Replay;
    if (old.spot?.["MONUSDT"]?.length) return old;
    if (old.spot) {
      old.spot["MONUSDT"] = await coinbase(old.times[0] - BEFORE, old.times[1]);
      writeFileSync(path, JSON.stringify(old));
      return old;
    }
  }
  const rec = await collect(r);
  mkdirSync(values.cache, { recursive: true });
  writeFileSync(path, JSON.stringify(rec));
  return rec;
}

/** 2.6 million before access lists, which save 45% on average (40-51% on eight live loans). */
const GAS = 1_430_000n;
const MON_USD = 0.0078;

async function replay(r: Row, c: Replay) {
  const start = r.block - ACT;
  const healths = new Map(c.healths.map(([b, h, d]) => [b, [h, d] as const]));
  const held = c.held.map((h) => ({ ...h, collateral: BigInt(h.collateral), debt: BigInt(h.debt) }));
  const perUnit = new Map(held.map((h) => [h.asset.toLowerCase(), Number(h.price) / 1e8 / 10 ** h.decimals]));
  const lead = FEEDS.map(() => 0);
  const usd = (t: Address, x: bigint): number | null => {
    // How the forecaster asks for a feed's answer: the price of one whole lead token.
    const k = FEEDS.findIndex((f) => f.tokens[0]!.toLowerCase() === t.toLowerCase());
    if (k >= 0 && x === 10n ** 18n) return lead[k]!;
    const p = perUnit.get(t.toLowerCase());
    return p ? Number(x) * p : null;
  };
  const loan: Loan = { proto: "aave", user: c.user, health: 100, debtUsd: 0 };
  const book = {
    hot: [loan],
    weigh: () => held.map((h) => ({ asset: h.asset, collateralUsd: usd(h.asset, h.collateral) ?? 0, debtUsd: usd(h.asset, h.debt) ?? 0 })),
  } as unknown as LoanBook;
  const sent: number[] = [];
  let now = 0;
  const desk = { prices: { usd, monUsd: MON_USD }, ledger: { write: () => {} }, blind: async () => (spend() ? (sent.push(now), null) : "refused") } as unknown as Desk;
  const f = new Forecaster(desk, book, new WinRates());
  // A sale worth 90% of the bonus, which is what the planner kept on six real ones, for a typical amount of gas.
  f.assume(() => ({ profitUsd: r.bonus * 0.9, gas: GAS }));
  // Two seconds old: one until the second has closed, and one for the way to us.
  const spot = (symbol: string) => {
    const t = c.times[0] + ((c.times[1] - c.times[0]) * (now - (r.block - LEARN))) / LEARN;
    return c.spot[symbol]![Math.floor(t) - (c.times[0] - BEFORE) - 2] ?? 0;
  };
  const day = new Date(c.times[1] * 1000).toISOString().slice(0, 10);
  const spend = () => {
    const usd = (Number(GAS * f.price(base)) / 1e18) * MON_USD;
    if ((spent.get(day) ?? 0) + usd > Number(values.budget)) return false;
    spent.set(day, (spent.get(day) ?? 0) + usd);
    cost += usd;
    return true;
  };
  let cost = 0;
  let base = 100n * 10n ** 9n;
  for (now = r.block - LEARN; now < r.block; now++) {
    const fresh = c.updates.filter((x) => x.block === now);
    for (const u of fresh) lead[u.feed] = u.answer;
    if (fresh.length > 0) f.onPrices(now);
    if (now < start) {
      f.onSpot(spot);
      continue;
    }
    const h = healths.get(now);
    if (h) [loan.health, loan.debtUsd] = h;
    const header = BigInt(c.bases[Math.floor((now - start) / 10)]!);
    if (header > 0n) base = header;
    const before = sent.length;
    await f.onHead({ number: now, baseFee: base } as Head, spot);
    if (values.trace && now >= r.block - 40) console.log(`   ${now - r.block} ${loan.health.toFixed(4)} ${f.describe(loan)}${sent.length > before ? "  TRY" : ""}`);
  }
  // Whether a try lands in the very block of the update depends on how long it was under way: 1, 2 or 3 blocks.
  const missed = [0.45, 0.4, 0.15].reduce((m, p, i) => m * (sent.includes(r.block - i - 1) ? 1 - p : 1), 1);
  return { there: 1 - missed, tries: sent.length, cost, last: `health ${loan.health.toFixed(4)}, ${f.describe(loan)}` };
}

/** Per day, so that a crash with many liquidations does not get more than the bot would have. */
const spent = new Map<string, number>();
let replayed = 0;
const totals = { bonus: 0, there: 0, thereUsd: 0, tries: 0, cost: 0 };
// Three at a time: more only makes the public nodes refuse.
const ready: Promise<unknown>[] = [];
const loading = rows.map((r, i) => (ready[i] = (ready[i - 3] ?? Promise.resolve()).catch(() => {}).then(() => load(r))) as Promise<Replay>);
for (const l of loading) l.catch(() => {});
for (const [i, r] of rows.entries()) {
  const data = await loading[i]!.catch((e) => console.log(`$${r.bonus.toFixed(0).padStart(5)} ${r.pair}: could not be read (${String(e).slice(0, 100)})`));
  if (!data) continue;
  replayed++;
  const { there, tries, cost, last } = await replay(r, data);
  totals.bonus += r.bonus;
  totals.tries += tries;
  totals.cost += cost;
  totals.there += there;
  totals.thereUsd += there * r.bonus;
  console.log(`${new Date(data.times[1] * 1000).toISOString().slice(5, 16)} $${r.bonus.toFixed(0).padStart(5)} ${r.pair.padEnd(11)} ${there > 0 ? `there ${(100 * there).toFixed(0)}%` : "missed   "} ${String(tries).padStart(3)} tries, $${cost.toFixed(3)} in ${((ACT * 0.3) / 60).toFixed(1)} min; one block before: ${last}`);
}
console.log(`in the race for ${totals.there.toFixed(1)} of ${replayed}, $${totals.thereUsd.toFixed(0)} of $${totals.bonus.toFixed(0)}, with ${totals.tries} tries costing $${totals.cost.toFixed(2)} on ${spent.size} days`);
