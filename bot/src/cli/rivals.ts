// Finds every transaction that traded the same pair on Kuru and Uniswap v4 in opposite directions, and
// works out who sent it, what it earned and what it paid. Read-only.
//
//   pnpm rivals --hours 24 --out data/rivals.jsonl
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { ARB_FILTERS, findArbs, type Log } from "../arbs.ts";
import { TOPIC } from "../events.ts";
import { fetchMonUsd, fetchScales, hex, must } from "../market.ts";
import { Endpoint } from "../rpc.ts";

const { values } = parseArgs({
  options: {
    hours: { type: "string", default: "24" },
    end: { type: "string" },
    out: { type: "string", default: "data/rivals.jsonl" },
  },
});
// Measured 22 Dec 2026: of the public nodes, only rpc2 serves 1,000-block log ranges with history.
const logNodes = (process.env.MONAD_LOG_URLS?.split(",") ?? ["https://rpc2.monad.xyz"]).map((u) => new Endpoint(u, 12));
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map(
  (u) => new Endpoint(u, 4),
);
const [head] = (await must(nodes, [{ method: "eth_blockNumber", params: [] }])) as Hex[];
const end = values.end ? Number(values.end) : Number(head) - 20;
const span = Math.round((Number(values.hours) * 3600) / 0.3018);

const scales = await fetchScales(nodes);

const ranges: [number, number][] = [];
for (let b = end - span; b <= end; b += 1000) ranges.push([b, Math.min(b + 999, end)]);
const logs = (
  (await must(
    logNodes,
    ranges.flatMap(([a, b]) =>
      ARB_FILTERS.map((f) => ({ method: "eth_getLogs", params: [{ ...f, fromBlock: hex(a), toBlock: hex(b) }] })),
    ),
    { batchSize: 2, perEndpoint: 6 },
  )) as Log[][]
).flat();

const kuruTrades = logs.filter((l) => l.topics[0] === TOPIC.kuruTrades).length;
const v4Swaps = logs.length - kuruTrades;
const arbs = findArbs(logs, scales);

const hashes = [...new Set(arbs.map((a) => a.hash))];
const receipts = (await must(
  nodes,
  hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })),
)) as { from: Hex; to: Hex; gasUsed: Hex; effectiveGasPrice: Hex; transactionIndex: Hex }[];
const mon = await fetchMonUsd(nodes);
const info = new Map(hashes.map((h, i) => [h, receipts[i]!]));

const rows = arbs.map((a) => {
  const r = info.get(a.hash)!;
  const gas = Number(r.gasUsed);
  const gwei = Number(r.effectiveGasPrice) / 1e9;
  return { ...a, from: r.from, to: r.to, gas, gwei, idx: Number(r.transactionIndex), fee: gas * gwei * 1e-9 * mon };
});
const senders = [...new Set(rows.map((r) => r.from))];
const nonces = (await must(
  nodes,
  senders.flatMap((s) => [end - span, end].map((b) => ({ method: "eth_getTransactionCount", params: [s, hex(b)] }))),
)) as Hex[];
const attempts = new Map(senders.map((s, i) => [s, Number(nonces[2 * i + 1]) - Number(nonces[2 * i])]));

mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(
  values.out,
  [
    JSON.stringify({ type: "meta", from: end - span, end, hours: Number(values.hours), monUsd: mon, kuruTrades, v4Swaps }),
    ...rows.map((r) => JSON.stringify(r)),
    ...senders.map((s) => JSON.stringify({ type: "sender", from: s, attempts: attempts.get(s) })),
  ].join("\n") + "\n",
);

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
console.log(`${values.hours} h: ${kuruTrades} Kuru trade events, ${v4Swaps} v4 swaps, ${rows.length} arbs, MON $${mon.toFixed(5)}`);
const table = (key: (r: (typeof rows)[number]) => string) =>
  [...Map.groupBy(rows, key)]
    .map(([k, g]) => ({
      key: k,
      wins: g.length,
      volume: Math.round(sum(g.map((r) => r.size))),
      gross: +sum(g.map((r) => r.gross)).toFixed(2),
      fees: +sum(g.map((r) => r.fee)).toFixed(2),
      medGross: +med(g.map((r) => r.gross)).toFixed(4),
      medFee: +med(g.map((r) => r.fee)).toFixed(4),
      medGas: med(g.map((r) => r.gas)),
      medGwei: Math.round(med(g.map((r) => r.gwei))),
    }))
    .sort((a, b) => b.gross - a.gross);
console.table(table((r) => r.route));
console.table(
  table((r) => r.to).map((t) => {
    const s = [...new Set(rows.filter((r) => r.to === t.key).map((r) => r.from))];
    return { ...t, wallets: s.length, txSent: sum(s.map((x) => attempts.get(x)!)) };
  }),
);
