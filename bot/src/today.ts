import { existsSync, readFileSync } from "node:fs";
import type { Landed } from "./engine.ts";
import { save } from "./setup.ts";

/** Counted elsewhere since the start of the process. */
export type Counter = "blocks" | "rivals" | "rivalUsd" | "quotes" | "tries";

export interface DayState {
  day: string;
  counts: Record<Counter, number>;
  /** Loans that went under. Named rather than counted, because a restart finds the same ones again. */
  under: string[];
  gaps: Record<string, { n: number; best: number }>;
  won: number;
  lost: number;
  /** Everything earned less everything spent, payouts' own gas and early tries included. */
  netUsd: number;
  triesUsd: number;
  errors: Record<string, { n: number; last: number }>;
  /** When this was last written, which tells how long the bot was away. */
  seen: number;
}

const empty = (day: string): DayState => ({
  day, counts: { blocks: 0, rivals: 0, rivalUsd: 0, quotes: 0, tries: 0 }, under: [], gaps: {}, won: 0, lost: 0, netUsd: 0, triesUsd: 0, errors: {}, seen: 0,
});
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** The day's numbers for people to read. Nothing the bot decides depends on them. */
export class Today {
  private readonly path: string;
  private readonly before = new Map<Counter, number>();
  state: DayState;

  constructor(path: string, now = Date.now()) {
    this.path = path;
    this.state = empty(dayOf(now));
    if (!existsSync(path)) return;
    try {
      const old = JSON.parse(readFileSync(path, "utf8")) as DayState;
      this.state = { ...empty(old.day), ...old };
    } catch {
      // Only numbers to look at. Start counting again.
    }
  }

  /** Adds what a running total has grown by since the last call. */
  follow(name: Counter, total: number): void {
    this.state.counts[name] += total - (this.before.get(name) ?? 0);
    this.before.set(name, total);
  }

  /** @param first False when a gap that was counted already has grown. */
  gap(name: string, usd: number, first: boolean): void {
    const g = (this.state.gaps[name] ??= { n: 0, best: 0 });
    if (first) g.n++;
    g.best = Math.max(g.best, usd);
  }

  wentUnder(loan: string): void {
    if (!this.state.under.includes(loan)) this.state.under.push(loan);
  }

  landed(r: Landed): void {
    this.state.netUsd += r.grossUsd - r.feeUsd;
    if (r.lane === "payout") return;
    if (r.lane === "try" && !r.won) this.state.triesUsd += r.feeUsd;
    else if (r.won) this.state.won++;
    else this.state.lost++;
  }

  error(where: string, now = Date.now()): void {
    const e = (this.state.errors[where] ??= { n: 0, last: 0 });
    e.n++;
    e.last = now;
  }

  /** Returns the finished day once, when a new one has begun. */
  roll(now = Date.now()): DayState | null {
    if (this.state.day === dayOf(now)) return null;
    const done = this.state;
    this.state = empty(dayOf(now));
    return done;
  }

  /** Throws when the disk is full. */
  save(now = Date.now()): void {
    this.state.seen = now;
    save(this.path, JSON.stringify(this.state));
  }
}
