// How long each past Aave liquidation was open before somebody took it. Read-only.
//
//   pnpm liqtiming --in data/liquidations.json --min 20
//
// Reads the borrower's health factor in the blocks before the liquidation, back to the last block in which
// the loan was still healthy. For the ones taken in the block that opened them, it also finds the Chainlink
// price update that opened them and compares gas prices.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import type { Log } from "../arbs.ts";
import { hex, must } from "../market.ts";
import { Endpoint, runAll } from "../rpc.ts";

const { values } = parseArgs({
  options: { in: { type: "string", default: "data/liquidations.json" }, min: { type: "string", default: "20" } },
});
const AAVE = "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286";
const abi = parseAbi([
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256 healthFactor)",
]);
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map(
  (u) => new Endpoint(u, 6),
);

interface Row {
  proto: string;
  tx: Hex;
  block: number;
  pair: string;
  bonus: number;
  idx?: number;
  /** Blocks the loan could be liquidated before it was. */
  openBlocks?: number;
}
const file = JSON.parse(readFileSync(values.in, "utf8")) as { rows: Row[] };
const rows = file.rows.filter((r) => r.proto === "aave" && r.bonus >= Number(values.min));
const receipts = await must(
  nodes,
  rows.map((r) => ({ method: "eth_getTransactionReceipt", params: [r.tx] })),
);
const used = new Map<Hex, number>();
const calls = rows.map((r, i) => {
  // One transaction can hold several liquidations; the rows are in log order.
  const nth = used.get(r.tx) ?? 0;
  used.set(r.tx, nth + 1);
  const log = (receipts[i].logs as Log[]).filter((l) => l.topics[0] === AAVE)[nth]!;
  const user = `0x${log.topics[3]!.slice(26)}` as Hex;
  return { to: log.address, data: encodeFunctionData({ abi, functionName: "getUserAccountData", args: [user] }) };
});

/** For each row, whether the loan could already be liquidated `back` blocks earlier. */
async function wasOpen(at: { i: number; back: number }[]): Promise<boolean[]> {
  const res = await runAll(
    nodes,
    at.map(({ i, back }) => ({ method: "eth_call", params: [calls[i]!, hex(rows[i]!.block - back)] })),
  );
  return res.map((r) => {
    if (typeof r.result !== "string") throw new Error(`cannot read old state: ${r.error?.message}`);
    return decodeFunctionResult({ abi, functionName: "getUserAccountData", data: r.result as Hex })[5] < 10n ** 18n;
  });
}

const LIMIT = 4 ** 8;
// `open` blocks back it could be liquidated, `healthy` blocks back it could not.
const open = rows.map(() => 0);
const healthy = rows.map(() => LIMIT * 4);
let widening = rows.map((_, i) => i);
for (let back = 1; widening.length > 0 && back <= LIMIT; back *= 4) {
  const res = await wasOpen(widening.map((i) => ({ i, back })));
  widening.forEach((i, k) => ((res[k] ? open : healthy)[i] = back));
  widening = widening.filter((_, k) => res[k]);
}
const longer = new Set(widening);
for (;;) {
  const at = rows
    .map((_, i) => ({ i, back: Math.floor((open[i]! + healthy[i]!) / 2) }))
    .filter(({ i }) => !longer.has(i) && healthy[i]! - open[i]! > 1);
  if (at.length === 0) break;
  const res = await wasOpen(at);
  at.forEach(({ i, back }, k) => ((res[k] ? open : healthy)[i] = back));
}
rows.forEach((r, i) => (r.openBlocks = open[i]!));
writeFileSync(values.in, JSON.stringify(file));

const buckets: [string, number, number][] = [
  ["same block it opened", 0, 0],
  ["1 block later", 1, 1],
  ["2-3 blocks", 2, 3],
  ["4-10 blocks (1-3 s)", 4, 10],
  ["11-100 blocks (3-30 s)", 11, 100],
  ["over 100 blocks", 101, Infinity],
];
console.table(
  buckets.map(([taken, from, to]) => {
    const g = rows.filter((r) => r.openBlocks! >= from && r.openBlocks! <= to);
    return { taken, count: g.length, bonusUsd: Math.round(g.reduce((s, r) => s + r.bonus, 0)) };
  }),
);
for (const r of [...rows].sort((a, b) => b.bonus - a.bonus).slice(0, 15))
  console.log(
    `$${r.bonus.toFixed(0).padStart(5)}  ${r.pair.padEnd(12)} open ${r.openBlocks} blocks, position ${r.idx} in block ${r.block}`,
  );

// Chainlink's AnswerUpdated and NewTransmission events.
const PRICE_UPDATE = new Set([
  "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f",
  "0xc797025feeeaf2cd924c99e9205acb8ec04d5cad21c41ce637a38fb6dee6e016",
]);
const same = rows.filter((r) => r.openBlocks === 0);
const blocks = [...new Set(same.map((r) => r.block))];
const all = await must(nodes, blocks.map((b) => ({ method: "eth_getBlockReceipts", params: [hex(b)] })), { batchSize: 5 });
const placed = same.flatMap((r) => {
  const txs = all[blocks.indexOf(r.block)] as { transactionHash: Hex; effectiveGasPrice: Hex; logs: Log[] }[];
  const at = txs.findIndex((t) => t.transactionHash === r.tx);
  const update = txs.findLastIndex((t, i) => i < at && t.logs.some((l) => PRICE_UPDATE.has(l.topics[0]!)));
  if (update < 0) return [];
  const ratio = Number(txs[at]!.effectiveGasPrice) / Number(txs[update]!.effectiveGasPrice);
  return [{ behind: at - update, samePrice: Math.abs(ratio - 1) < 0.0001 }];
});
console.log(
  `${same.length} taken in the block that opened them; ${placed.length} came after a Chainlink update in that block, ` +
    `${placed.filter((p) => p.behind <= 3).length} within 3 places of it, ` +
    `${placed.filter((p) => p.samePrice).length} at the update's own gas price`,
);
