// Counts every atomic arbitrage on Monad's DEXes, on any route, to show where the money is.
// Read-only. A transaction counts when its swaps net out to a gain in at least one token and a loss in none.
//
//   pnpm census --hours 24 --out data/census.json
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import { ADDR, ROUTES } from "../config.ts";
import { kuruLeg, monUsd, TOPIC, v4Leg, type MarketScale } from "../events.ts";
import { Endpoint, runAll, type RpcCall } from "../rpc.ts";

const { values } = parseArgs({
  options: {
    hours: { type: "string", default: "24" },
    end: { type: "string" },
    out: { type: "string", default: "data/census.json" },
  },
});
const V3 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const PCS3 = "0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83";
const V2 = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
const CURVE = [
  "0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140",
  "0x143f1f8e861fbdeddd5b46e844b7d3ac7b86a122f36e8c463859ee6811b1f29c",
  "0x95d7b7eb49650fc975a7948ff147be2a3b8e3210fbacbba6ff2a7bcbebd2986e",
];
const WMON = "0x3bd359c1119da7da1d913d1c4d2b7c461115433a";
const POSITION_MANAGER = "0x5b7ec4a94ff9bedb700fb82ab09d5846972f4016";

const logNodes = (process.env.MONAD_LOG_URLS?.split(",") ?? ["https://rpc2.monad.xyz"]).map((u) => new Endpoint(u, 12));
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map(
  (u) => new Endpoint(u, 4),
);
const hex = (n: number) => `0x${n.toString(16)}`;
const abi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function coins(uint256) view returns (address)",
  "function asset() view returns (address)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function poolKeys(bytes25) view returns (address,address,uint24,int24,address)",
  "function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)",
  "function getMarketParams() view returns (uint32,uint96,uint32,uint96,uint96,uint256,uint256)",
]);
type Fn = "token0" | "token1" | "coins" | "asset" | "symbol" | "decimals" | "poolKeys" | "getSlot0" | "getMarketParams";
interface Read {
  to: string;
  fn: Fn;
  args?: readonly unknown[];
}
/** Batched reads where a revert is a normal answer (null), but a transport failure is not. */
async function read(calls: Read[]): Promise<any[]> {
  const res = await runAll(
    nodes,
    calls.map((c) => ({
      method: "eth_call",
      params: [{ to: c.to, data: encodeFunctionData({ abi, functionName: c.fn, args: c.args } as any) }, "latest"],
    })),
  );
  return res.map((r, i) => {
    if (typeof r.result !== "string" || r.result === "0x") return null;
    try {
      return decodeFunctionResult({ abi, functionName: calls[i]!.fn, data: r.result as Hex } as any);
    } catch {
      return null;
    }
  });
}

const [head] = await runAll(nodes, [{ method: "eth_blockNumber", params: [] }]);
const end = values.end ? Number(values.end) : Number(head!.result) - 20;
const span = Math.round((Number(values.hours) * 3600) / 0.3018);

interface Log {
  address: string;
  topics: Hex[];
  data: Hex;
  transactionHash: Hex;
}
const byTx = new Map<Hex, Log[]>();
let swaps = 0;
let rangesFailed = 0;
const calls: RpcCall[] = [];
for (let b = end - span; b <= end; b += 1000) {
  calls.push({
    method: "eth_getLogs",
    params: [
      { topics: [[TOPIC.kuruTrades, TOPIC.v4Swap, V3, PCS3, V2, ...CURVE]], fromBlock: hex(b), toBlock: hex(Math.min(b + 999, end)) },
    ],
  });
}
for (const r of await runAll(logNodes, calls, { batchSize: 1, perEndpoint: 6 })) {
  if (r.error) {
    rangesFailed++;
    continue;
  }
  for (const l of r.result as Log[]) {
    swaps++;
    const list = byTx.get(l.transactionHash);
    if (list) list.push(l);
    else byTx.set(l.transactionHash, [l]);
  }
}
const multi = [...byTx].filter(([, ls]) => ls.length > 1);
console.log(`${values.hours} h: ${swaps} swaps, ${byTx.size} transactions, ${multi.length} with 2+ swaps, ${rangesFailed} log ranges failed`);

// Resolve each pool to its tokens.
const venue = (l: Log) =>
  l.topics[0] === TOPIC.kuruTrades ? "kuru" : l.topics[0] === TOPIC.v4Swap ? "v4" : l.topics[0] === V3 ? "v3" : l.topics[0] === PCS3 ? "pcs3" : l.topics[0] === V2 ? "v2" : "curve";
const poolOf = (l: Log) => (venue(l) === "v4" ? l.topics[1]! : l.address.toLowerCase());
const pools = new Map<string, Log>();
for (const [, ls] of multi) for (const l of ls) pools.set(poolOf(l), l);
const tokens = new Map<string, (string | null)[]>();
const list = [...pools];
const pairs = await read(
  list.flatMap(([id, l]): Read[] => {
    const v = venue(l);
    if (v === "v4") return [{ to: POSITION_MANAGER, fn: "poolKeys" as const, args: [id.slice(0, 52)] }, { to: ADDR.usdc, fn: "decimals" as const }];
    if (v === "curve") return [0n, 1n].map((i) => ({ to: l.address, fn: "coins" as const, args: [i] }));
    return [{ to: l.address, fn: "token0" as const }, { to: l.address, fn: "token1" as const }];
  }),
);
list.forEach(([id, l], i) => {
  const [a, b] = [pairs[2 * i], pairs[2 * i + 1]];
  if (venue(l) === "v4") tokens.set(id, a ? [a[0], a[1]] : [null, null]);
  else tokens.set(id, [a, b]);
});
const curve = list.filter(([, l]) => venue(l) === "curve");
const more = await read(curve.flatMap(([, l]) => [2n, 3n].map((i) => ({ to: l.address, fn: "coins" as const, args: [i] }))));
curve.forEach(([id], i) => tokens.get(id)!.push(more[2 * i], more[2 * i + 1]));
const scales = new Map<string, MarketScale>();
const kp = await read(ROUTES.map((r) => ({ to: r.market, fn: "getMarketParams" as const })));
ROUTES.forEach((r, i) => scales.set(r.market.toLowerCase(), { pricePrecision: BigInt(kp[i][0]), sizePrecision: kp[i][1] }));

const norm = (t: string) => (t.toLowerCase() === ADDR.native ? WMON : t.toLowerCase());
let unresolved = 0;
interface Arb {
  hash: Hex;
  path: string;
  venues: string;
  gains: [string, bigint][];
}
const arbs: Arb[] = [];
for (const [hash, ls] of multi) {
  const net = new Map<string, bigint>();
  const sawIn = new Map<string, bigint>();
  let ok = true;
  const add = (t: string | null | undefined, x: bigint) => {
    if (!t) {
      ok = false;
      return;
    }
    const k = norm(t);
    net.set(k, (net.get(k) ?? 0n) + x);
    sawIn.set(k, (sawIn.get(k) ?? 0n) + (x < 0n ? -x : x));
  };
  for (const l of ls) {
    const v = venue(l);
    const tk = tokens.get(poolOf(l))!;
    if (v === "kuru") {
      const r = ROUTES.find((x) => x.market.toLowerCase() === l.address.toLowerCase());
      if (!r) {
        ok = false;
        break;
      }
      const leg = kuruLeg(l.data, scales.get(r.market.toLowerCase())!, r.baseDecimals);
      add(r.wrapper === ADDR.native ? r.base : r.wrapper, leg.base);
      add(ADDR.usdc, leg.quote);
    } else if (v === "v4") {
      const leg = v4Leg(l.data, { quoteIsC0: true });
      add(tk[0], leg.quote);
      add(tk[1], leg.base);
    } else if (v === "v3" || v === "pcs3") {
      const [a, b] = decodeAbiParameters([{ type: "int256" }, { type: "int256" }], l.data);
      add(tk[0], -a);
      add(tk[1], -b);
    } else if (v === "v2") {
      const [a, b, c, d] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], l.data);
      add(tk[0], c - a);
      add(tk[1], d - b);
    } else {
      const [i, sold, j, bought] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], l.data);
      add(tk[Number(i)], -sold);
      add(tk[Number(j)], bought);
    }
  }
  if (!ok) {
    unresolved++;
    continue;
  }
  // Wrapper exchange rates and rounding leave residue in the middle tokens: ignore anything under 0.5% of flow.
  const vals = [...net].map(([t, x]) => {
    const flow = sawIn.get(t)!;
    const small = (x < 0n ? -x : x) * 200n < flow;
    return { t, x, small };
  });
  if (vals.some((v) => v.x < 0n && !v.small)) continue;
  const gains = vals.filter((v) => v.x !== 0n).map((v) => [v.t, v.x] as [string, bigint]);
  if (gains.length === 0) continue;
  arbs.push({
    hash,
    gains,
    venues: [...new Set(ls.map(venue))].sort().join("+"),
    path: [...new Set(ls.map((l) => `${venue(l)}:${poolOf(l).slice(0, 8)}`))].sort().join(" "),
  });
}

// Price what was gained. Only tokens with a USD value we can defend are counted; the rest are reported.
const [slotMon] = await read([{ to: ADDR.stateView, fn: "getSlot0", args: [ROUTES.find((r) => r.name === "MON")!.poolId] }]);
const mon = monUsd(slotMon[0]);
const usd = new Map<string, number>([
  [ADDR.usdc.toLowerCase(), 1e-6],
  [WMON, mon * 1e-18],
  ["0x00000000efe302beaa2b3e6e1b18d08d69a9012a", 1e-6],
  ["0xe7cd86e13ac4309349f30b3435a9d337750fc82d", 1e-6],
]);
const [slotEth, slotBtc] = await read(
  ["WETH", "cbBTC"].map((n) => ({ to: ADDR.stateView, fn: "getSlot0" as const, args: [ROUTES.find((r) => r.name === n)!.poolId] })),
);
const inv = (s: bigint) => 1 / (Number(s) / 2 ** 96) ** 2; // USDC atoms per base atom, USDC is currency0
usd.set("0xee8c0e9f1bffb4eb878d8f15f368a02a35481242", inv(slotEth[0]) * 1e-6);
usd.set("0xd18b7ec58cdf4876f6afebd3ed1730e4ce10414b", inv(slotBtc[0]) * 1e-6);
usd.set("0x0555e30da8f98308edb960aa94c0db47230d2b9c", inv(slotBtc[0]) * 1e-6);
// Stock wrappers: only their residue shows up, priced from their own v4 pool.
const stocks = ROUTES.filter((r) => r.wrapper !== ADDR.native);
const stockSlots = await read(stocks.map((r) => ({ to: ADDR.stateView, fn: "getSlot0" as const, args: [r.poolId] })));
stocks.forEach((r, i) => usd.set(r.wrapper.toLowerCase(), inv(stockSlots[i][0]) * 1e-6));

const receipts = (await runAll(nodes, arbs.map((a) => ({ method: "eth_getTransactionReceipt", params: [a.hash] })))).map(
  (r) => r.result as { from: Hex; to: Hex; gasUsed: Hex; effectiveGasPrice: Hex } | undefined,
);
const unpriced = new Map<string, number>();
const rows = arbs.flatMap((a, i) => {
  const r = receipts[i];
  if (!r) return [];
  let gross = 0;
  for (const [t, x] of a.gains) {
    const p = usd.get(t);
    if (p === undefined) unpriced.set(t, (unpriced.get(t) ?? 0) + 1);
    else gross += Number(x) * p;
  }
  const fee = Number(r.gasUsed) * Number(r.effectiveGasPrice) * 1e-18 * mon;
  return [{ hash: a.hash, venues: a.venues, path: a.path, from: r.from, to: r.to, gross, fee, net: gross - fee, gas: Number(r.gasUsed), gwei: Number(r.effectiveGasPrice) / 1e9 }];
});
mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(values.out, JSON.stringify({ hours: Number(values.hours), end, mon, swaps, rangesFailed, unresolved, unpriced: [...unpriced], rows }));

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const table = (key: (r: (typeof rows)[number]) => string, n = 12) =>
  console.table(
    [...Map.groupBy(rows, key)]
      .map(([k, g]) => ({
        key: k,
        arbs: g.length,
        gross: +sum(g.map((r) => r.gross)).toFixed(2),
        fees: +sum(g.map((r) => r.fee)).toFixed(2),
        net: +sum(g.map((r) => r.net)).toFixed(2),
        best: +Math.max(...g.map((r) => r.gross)).toFixed(2),
        senders: new Set(g.map((r) => r.from)).size,
      }))
      .sort((a, b) => b.gross - a.gross)
      .slice(0, n),
  );
console.log(`${rows.length} atomic arbs, gross $${sum(rows.map((r) => r.gross)).toFixed(2)}, fees $${sum(rows.map((r) => r.fee)).toFixed(2)}; ${unresolved} multi-swap transactions not classified; MON $${mon.toFixed(5)}`);
console.log("gains in tokens without a price:", [...unpriced].sort((a, b) => b[1] - a[1]).slice(0, 8));
table((r) => r.venues);
table((r) => r.to);
table((r) => r.path, 15);
