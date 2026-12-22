// Replays past blocks through the gap lens. Read-only: needs no key, no contract and no money.
//
//   pnpm replay --hours 168 --blocks 400 --out data/replay.jsonl
//
// Takes one run of consecutive blocks from every hour, so the sample covers nights, weekends and US
// market hours, while each run still shows how many blocks a gap survived.
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { Hex } from "viem";
import { PUBLIC_HTTP, ROUTES } from "../config.ts";
import { decodeScan, LENS_OVERRIDE, scanCall } from "../lens.ts";
import { Endpoint, runAll } from "../rpc.ts";

const { values } = parseArgs({
  options: {
    hours: { type: "string", default: "168" },
    blocks: { type: "string", default: "400" },
    end: { type: "string" },
    out: { type: "string", default: "data/replay.jsonl" },
    rps: { type: "string", default: "4" },
  },
});
const hours = Number(values.hours);
const run = Number(values.blocks);
const urls = process.env.MONAD_HTTP_URLS?.split(",").filter(Boolean) ?? PUBLIC_HTTP;
const endpoints = urls.map((u) => new Endpoint(u, Number(values.rps)));

const hex = (n: number) => `0x${n.toString(16)}`;
const [head] = await endpoints[0]!.batch([{ method: "eth_blockNumber", params: [] }]);
const end = values.end ? Number(values.end) : Number(head!.result) - 20;
const stamps = await endpoints[0]!.batch(
  [end, end - 100_000].map((b) => ({ method: "eth_getBlockByNumber", params: [hex(b), false] })),
);
const [t1, t0] = stamps.map((s) => Number((s.result as { timestamp: Hex }).timestamp));
const blockTime = (t1! - t0!) / 100_000;
const perHour = Math.round(3600 / blockTime);
console.log(`block time ${blockTime.toFixed(4)} s; ${hours} runs of ${run} blocks ending at ${end}`);

mkdirSync(dirname(values.out), { recursive: true });
const file = createWriteStream(values.out);
file.write(JSON.stringify({ type: "meta", end, hours, run, perHour, blockTime, routes: ROUTES.map((r) => r.name) }) + "\n");

const call = scanCall(ROUTES);
let failed = 0;
const started = Date.now();
for (let h = 0; h < hours; h += 6) {
  const blocks: number[] = [];
  for (let k = h; k < Math.min(h + 6, hours); k++) {
    const from = end - k * perHour - run;
    for (let i = 0; i < run; i++) blocks.push(from + i);
  }
  const res = await runAll(
    endpoints,
    blocks.map((b) => ({ method: "eth_call", params: [call, hex(b), LENS_OVERRIDE] })),
    { batchSize: 25, perEndpoint: 2 },
  );
  res.forEach((r, i) => {
    if (typeof r.result !== "string") {
      failed++;
      file.write(JSON.stringify({ type: "miss", b: blocks[i], e: r.error?.message.slice(0, 80) }) + "\n");
      return;
    }
    const s = decodeScan(r.result as Hex);
    const gaps = s.routes.flatMap((x, ri) =>
      x.sides.flatMap((side, d) =>
        side.bestProfit > 0n ? [[ri, d, Number(side.bestIn), Number(side.bestProfit), side.probeBps]] : [],
      ),
    );
    file.write(
      JSON.stringify({
        b: s.block,
        t: s.timestamp,
        p: s.routes.map((x) => x.sides.map((y) => y.probeBps)),
        ...(gaps.length > 0 && { g: gaps }),
      }) + "\n",
    );
  });
  console.log(`${Math.min(h + 6, hours)}/${hours} h, ${failed} missed, ${((Date.now() - started) / 1000).toFixed(0)} s`);
}
file.end();
