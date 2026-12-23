// The go / no-go numbers. Reads what `pnpm watch` or `pnpm replay` recorded.
//
//   pnpm report data/live/watch-*
//   pnpm report data/replay.jsonl
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { parseArgs } from "node:util";
import { ROUTES } from "../config.ts";
import { episodes, type BlockRow } from "../report.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { gas: { type: "string", default: "1050000" }, gwei: { type: "string", default: "100" }, mon: { type: "string", default: "0.0078" } },
});
const files = positionals.length > 0 ? positionals : ["data/replay.jsonl"];
const baseFee = Number(values.gas) * Number(values.gwei) * 1e-9 * Number(values.mon);

const rows = new Map<number, BlockRow>();
const arbs = new Map<string, { gross: number; fee: number }>();
let missed = 0;
for (const f of files) {
  for await (const line of createInterface({ input: f.endsWith(".gz") ? createReadStream(f).pipe(createGunzip()) : createReadStream(f) })) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // the last line of a file whose process was killed
    }
    if (r.b !== undefined && r.type === undefined) rows.set(r.b, { b: r.b, g: r.g });
    else if (r.type === "arb") arbs.set(`${r.hash}:${r.route}`, r);
    else if (r.type === "missed") missed += r.to - r.from + 1;
    else if (r.type === "miss") missed++;
  }
}
const blocks = [...rows.values()].sort((a, b) => a.b - b.b);
const days = (blocks.length * 0.3018) / 86400;
const eps = episodes(blocks);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const usd = (x: number) => +x.toFixed(4);

console.log(`${blocks.length} blocks read (${(days * 24).toFixed(1)} h), ${missed} missed, ${eps.length} gaps, base fee per try $${baseFee.toFixed(5)}`);
console.table(
  [...Map.groupBy(eps, (e) => `${ROUTES[e.route]!.name} ${e.dir === 0 ? "kuru>v4" : "v4>kuru"}`)]
    .map(([route, g]) => ({
      route,
      gaps: g.length,
      gone_next_block: `${Math.round((100 * g.filter((e) => e.blocks === 1).length) / g.length)}%`,
      longest: Math.max(...g.map((e) => e.blocks)),
      biggest: usd(Math.max(...g.map((e) => e.best))),
      usd_per_day: usd(sum(g.map((e) => e.first)) / days),
    }))
    .sort((a, b) => b.usd_per_day - a.usd_per_day),
);

// Every try pays its full fee, won or lost. For each win rate and tip, take only gaps worth trying.
console.log("Net $ per day if we try every gap that is worth it at that win rate and tip:");
console.table(
  [1, 0.5, 0.25, 0.1, 0.05].map((win) => ({
    "win rate": `${win * 100}%`,
    ...Object.fromEntries(
      [0, 0.1, 0.25, 0.5].map((tip) => {
        const net = eps.map((e) => win * e.first - baseFee - tip * e.first).filter((x) => x > 0);
        return [`tip ${tip * 100}%`, usd(sum(net) / days)];
      }),
    ),
  })),
);
const top = eps.map((e) => e.first).sort((a, b) => b - a);
console.log(`Biggest gap is ${((100 * top[0]!) / sum(top)).toFixed(0)}% of the total, so $ per day depends heavily on rare events.`);
if (arbs.size > 0) {
  const a = [...arbs.values()];
  console.log(`Rivals: ${a.length} trades, gross $${sum(a.map((x) => x.gross)).toFixed(2)}, fees $${sum(a.map((x) => x.fee)).toFixed(2)} (winning trades only)`);
}
