// Lists past liquidations on Aave v3 and Morpho Blue with what each one was worth. Read-only.
//
//   pnpm liquidations --days 30 --out data/liquidations.json
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import { Endpoint, runAll } from "../rpc.ts";

const { values } = parseArgs({
  options: { days: { type: "string", default: "30" }, out: { type: "string", default: "data/liquidations.json" } },
});
const AAVE = "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286";
const MORPHO = "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41";
const logNodes = (process.env.MONAD_LOG_URLS?.split(",") ?? ["https://rpc2.monad.xyz"]).map((u) => new Endpoint(u, 24));
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map(
  (u) => new Endpoint(u, 4),
);
const hex = (n: number) => `0x${n.toString(16)}`;
const abi = parseAbi([
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getAssetPrice(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function idToMarketParams(bytes32) view returns (address,address,address,address,uint256)",
  "function price() view returns (uint256)",
]);
interface Read {
  to: string;
  fn: string;
  args?: unknown[];
  block?: string;
}
async function read(calls: Read[]): Promise<any[]> {
  const res = await runAll(
    nodes,
    calls.map((c) => ({
      method: "eth_call",
      params: [{ to: c.to, data: encodeFunctionData({ abi, functionName: c.fn, args: c.args } as any) }, c.block ?? "latest"],
    })),
  );
  return res.map((r, i) =>
    typeof r.result === "string" && r.result !== "0x"
      ? decodeFunctionResult({ abi, functionName: calls[i]!.fn, data: r.result as Hex } as any)
      : null,
  );
}

const [head] = await runAll(nodes, [{ method: "eth_blockNumber", params: [] }]);
const end = Number(head!.result) - 20;
const span = Math.round((Number(values.days) * 86400) / 0.3018);
const ranges: number[] = [];
for (let b = end - span; b <= end; b += 1000) ranges.push(b);
interface Log {
  address: Hex;
  topics: Hex[];
  data: Hex;
  transactionHash: Hex;
  blockNumber: Hex;
}
let rangesFailed = 0;
const logs = (
  await runAll(
    logNodes,
    ranges.map((b) => ({
      method: "eth_getLogs",
      params: [{ topics: [[AAVE, MORPHO]], fromBlock: hex(b), toBlock: hex(Math.min(b + 999, end)) }],
    })),
    { batchSize: 1, perEndpoint: 12 },
  )
).flatMap((r) => {
  if (r.error) rangesFailed++;
  return (r.result as Log[] | undefined) ?? [];
});
console.log(`${values.days} days: ${logs.length} liquidations, ${rangesFailed}/${ranges.length} log ranges failed`);

const addr = (t: Hex) => `0x${t.slice(26)}`;
const aave = logs.filter((l) => l.topics[0] === AAVE);
const pools = [...new Set(aave.map((l) => l.address))];
const providers = await read(pools.map((to) => ({ to, fn: "ADDRESSES_PROVIDER" })));
const oracles = new Map(
  (await read(providers.map((to) => ({ to: to ?? pools[0]!, fn: "getPriceOracle" })))).map((o, i) => [pools[i]!, o as string | null]),
);
const assets = [...new Set(aave.flatMap((l) => [addr(l.topics[1]!), addr(l.topics[2]!)]))];
const meta = await read(assets.flatMap((to) => [{ to, fn: "decimals" }, { to, fn: "symbol" }]));
const dec = new Map(assets.map((a, i) => [a, { d: Number(meta[2 * i]), s: String(meta[2 * i + 1]) }]));
const prices = await read(
  aave.flatMap((l) =>
    [1, 2].map((k) => ({ to: oracles.get(l.address)!, fn: "getAssetPrice", args: [addr(l.topics[k]!)], block: l.blockNumber })),
  ),
);
interface Row {
  proto: string;
  tx: Hex;
  block: number;
  pair: string;
  liquidator: string;
  repaid: number;
  bonus: number;
  /** Gas fee and tip in USD. */
  fee?: number;
  idx?: number;
}
const rows: Row[] = aave.map((l, i) => {
  const [debt, seized, liquidator] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "bool" }], l.data);
  const [c, d] = [dec.get(addr(l.topics[1]!))!, dec.get(addr(l.topics[2]!))!];
  const repaid = (Number(debt) / 10 ** d.d) * (Number(prices[2 * i + 1]) / 1e8);
  const got = (Number(seized) / 10 ** c.d) * (Number(prices[2 * i]) / 1e8);
  return { proto: "aave", tx: l.transactionHash, block: Number(l.blockNumber), pair: `${c.s}/${d.s}`, liquidator, repaid, bonus: got - repaid };
});

const morpho = logs.filter((l) => l.topics[0] === MORPHO);
const mp = await read(morpho.map((l) => ({ to: l.address, fn: "idToMarketParams", args: [l.topics[1]] })));
const mo = await read(
  morpho.flatMap((l, i) => [
    { to: mp[i][2], fn: "price", block: l.blockNumber },
    { to: mp[i][0], fn: "decimals" },
    { to: mp[i][0], fn: "symbol" },
    { to: mp[i][1], fn: "symbol" },
  ]),
);
morpho.forEach((l, i) => {
  const [repaid, , seized, badDebt] = decodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    l.data,
  );
  const unit = 10 ** Number(mo[4 * i + 1]);
  const got = Number(seized) * (Number(mo[4 * i]) / 1e36);
  rows.push({
    proto: badDebt > 0n ? "morpho (bad debt)" : "morpho",
    tx: l.transactionHash,
    block: Number(l.blockNumber),
    pair: `${mo[4 * i + 3]}/${mo[4 * i + 2]}`,
    liquidator: addr(l.topics[2]!),
    repaid: Number(repaid) / unit,
    bonus: (got - Number(repaid)) / unit,
  });
});

// What each winner paid, at the MON price of that block (Aave's own oracle price for WMON).
const WMON = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
const receipts = await runAll(nodes, rows.map((r) => ({ method: "eth_getTransactionReceipt", params: [r.tx] })));
const aaveOracle = oracles.get(pools[0]!);
const monAt = aaveOracle
  ? await read(rows.map((r) => ({ to: aaveOracle, fn: "getAssetPrice", args: [WMON], block: hex(r.block) })))
  : [];
// One transaction can hold several liquidations; its fee is counted once, on the first.
const billed = new Set<string>();
rows.forEach((r, i) => {
  const t = receipts[i]!.result as { gasUsed: Hex; effectiveGasPrice: Hex; transactionIndex: Hex; blockNumber: Hex } | undefined;
  if (!t || !monAt[i]) return;
  r.idx = Number(t.transactionIndex);
  r.fee = billed.has(r.tx) ? 0 : Number(t.gasUsed) * Number(t.effectiveGasPrice) * 1e-18 * (Number(monAt[i]) / 1e8);
  billed.add(r.tx);
});

mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(values.out, JSON.stringify({ days: Number(values.days), end, rangesFailed, ranges: ranges.length, rows }));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const table = (key: (r: (typeof rows)[number]) => string) =>
  console.table(
    [...Map.groupBy(rows, key)]
      .map(([k, g]) => ({
        key: k,
        count: g.length,
        repaid: Math.round(sum(g.map((r) => r.repaid))),
        bonus: +sum(g.map((r) => r.bonus)).toFixed(2),
        fees: +sum(g.map((r) => r.fee ?? 0)).toFixed(2),
        biggest: +Math.max(...g.map((r) => r.bonus)).toFixed(2),
        liquidators: new Set(g.map((r) => r.liquidator)).size,
      }))
      .sort((a, b) => b.bonus - a.bonus)
      .slice(0, 12),
  );
// Morpho amounts are in units of the loan token, so only read them as dollars for USD loan tokens.
table((r) => r.proto);
table((r) => `${r.proto} ${r.pair}`);
table((r) => r.liquidator);
