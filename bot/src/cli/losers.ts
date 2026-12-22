// What rival bots really pay, losing transactions included. Samples random blocks and adds up the fees of
// every transaction sent to the contracts found by `pnpm rivals`. Read-only.
//
//   pnpm losers --rivals data/rivals.jsonl --blocks 4000
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { hex } from "../market.ts";
import { Endpoint, runAll } from "../rpc.ts";

const { values } = parseArgs({
  options: { rivals: { type: "string", default: "data/rivals.jsonl" }, blocks: { type: "string", default: "4000" } },
});
const lines = readFileSync(values.rivals, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const meta = lines[0] as { from: number; end: number; hours: number; monUsd: number };
const arbs = lines.filter((l) => l.hash) as { hash: Hex; to: Hex; gross: number }[];
const bots = new Set(arbs.map((a) => a.to));
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map(
  (u) => new Endpoint(u, 6),
);

const total = meta.end - meta.from;
const n = Number(values.blocks);
// Evenly spaced with a random start, so every hour of the day is covered.
const offset = Math.random();
const blocks = Array.from({ length: n }, (_, i) => meta.from + Math.floor(((i + offset) * total) / n));
const res = await runAll(
  nodes,
  blocks.map((b) => ({ method: "eth_getBlockReceipts", params: [hex(b)] })),
  { batchSize: 10, perEndpoint: 5 },
);
const ok = res.filter((r) => Array.isArray(r.result));
const scale = total / ok.length;
const tally = new Map<string, { txs: number; reverted: number; fees: number }>();
for (const r of ok) {
  for (const t of r.result as { to: Hex | null; status: Hex; gasUsed: Hex; effectiveGasPrice: Hex }[]) {
    if (!t.to || !bots.has(t.to)) continue;
    const e = tally.get(t.to) ?? { txs: 0, reverted: 0, fees: 0 };
    tally.set(t.to, e);
    e.txs++;
    if (t.status !== "0x1") e.reverted++;
    e.fees += Number(t.gasUsed) * Number(t.effectiveGasPrice) * 1e-18 * meta.monUsd;
  }
}
console.log(`${ok.length}/${n} blocks read, scaled x${scale.toFixed(1)} to ${meta.hours} h`);
console.table(
  [...tally]
    .map(([to, t]) => ({
      contract: to,
      sampled: t.txs,
      txsPerWindow: Math.round(t.txs * scale),
      reverted: `${((100 * t.reverted) / t.txs).toFixed(0)}%`,
      feesUsd: +(t.fees * scale).toFixed(2),
      kuruV4GrossUsd: +arbs.filter((a) => a.to === to).reduce((s, a) => s + a.gross, 0).toFixed(2),
    }))
    .sort((a, b) => b.feesUsd - a.feesUsd),
);
