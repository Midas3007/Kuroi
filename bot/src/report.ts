export interface BlockRow {
  b: number;
  /** [route, direction, size, profit, probe bps], amounts in USDC atoms. */
  g?: (number | null)[][];
}

export interface Episode {
  route: number;
  dir: number;
  from: number;
  /** How many blocks in a row it was there at the end of the block. */
  blocks: number;
  /** Profit in USD when first seen, which is what a bot would have bid on. */
  first: number;
  best: number;
}

/** Joins the same gap seen in consecutive blocks. A missing block ends it, because we cannot know. */
export function episodes(rows: Iterable<BlockRow>): Episode[] {
  const out: Episode[] = [];
  let open = new Map<string, Episode>();
  let last = -1;
  for (const r of rows) {
    const next = new Map<string, Episode>();
    for (const [route, dir, , profit] of r.g ?? []) {
      const usd = profit! / 1e6;
      const key = `${route}:${dir}`;
      const prev = r.b === last + 1 ? open.get(key) : undefined;
      const e = prev ?? { route: route!, dir: dir!, from: r.b, blocks: 0, first: usd, best: 0 };
      if (!prev) out.push(e);
      e.blocks++;
      e.best = Math.max(e.best, usd);
      next.set(key, e);
    }
    open = next;
    last = r.b;
  }
  return out;
}
