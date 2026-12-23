import type { Address } from "viem";
import { TOKENS as T } from "./plan.ts";

/**
 * When the next price update comes, and where it will put the price.
 *
 * Chainlink's feeds on Monad answer on a beat: every 10 seconds for ETH and BTC, every 30 for MON and cbBTC, skipping
 * beats when the price has hardly moved and adding some when it falls fast. The answers come from exchanges, where the
 * same price can be seen first. Prices on Monad itself are no use for this: in a crash Kuru's book for MON empties and
 * Uniswap falls 1% behind.
 */

/** Tokens on Aave that move together because they are priced from one feed, and what to watch on Binance for it. */
export const FEEDS: readonly { name: string; symbol: string; tokens: readonly Address[] }[] = [
  { name: "MON", symbol: "MONUSDT", tokens: [T.wmon, T.smon, T.shmon, T.gmon, "0x06aB4F89B4abAeE213a8Cf64188DEa47e4AB11EB"] },
  { name: "ETH", symbol: "ETHUSDT", tokens: [T.weth] },
  { name: "BTC", symbol: "BTCUSDT", tokens: [T.wbtc] },
  { name: "cbBTC", symbol: "BTCUSDT", tokens: [T.cbbtc] },
];

/** Updates to remember. In a crash the last few minutes say more than the last few hours. */
const KEEP = 60;
/** Fewer than this many gaps between updates say nothing about the beat. */
const MIN_GAPS = 8;
/** The guess is never trusted to better than this. */
const MIN_SPREAD = 1e-4;
/** Beats that pass without an update even though the price has moved far enough. */
const SKIPPED = 0.2;
/** When the price has moved further than this, updates also come between beats: about one every 50 blocks. */
const BIG_MOVE = 0.0025;
const BETWEEN = 0.02;

const push = (xs: number[], x: number, keep = KEEP) => {
  xs.push(x);
  if (xs.length > keep) xs.shift();
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** Chance that a normal variable is below `z` standard deviations. Good to 1e-7 (Abramowitz and Stegun 26.2.17). */
export function below(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail =
    (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) *
    t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - tail : tail;
}

export interface FeedState {
  gaps: number[];
  moves: number[];
  errors: number[];
}

export class Feed {
  readonly name: string;
  private answer = 0;
  /** Block of the last update. 0 until we have seen one happen. */
  private at = 0;
  private seen = 0;
  private spot = 0;
  /** Answer over the exchange's price at the last few updates: the two differ by a small, steady amount. */
  private readonly ratios: number[] = [];
  private readonly gaps: number[];
  /** How far each answer was from the one before, and from our guess when we had one. */
  private readonly moves: number[];
  private readonly errors: number[];

  constructor(name: string, saved?: FeedState) {
    this.name = name;
    this.gaps = saved?.gaps ?? [];
    this.moves = saved?.moves ?? [];
    this.errors = saved?.errors ?? [];
  }

  toJSON(): FeedState {
    return { gaps: this.gaps, moves: this.moves, errors: this.errors };
  }

  /** The exchange's price now, or 0 when we do not have one. */
  onSpot(price: number): void {
    this.spot = price;
  }

  /** The feed's answer as of `block`. Call before `onSpot` for the same block. */
  onAnswer(block: number, answer: number): void {
    if (block <= this.seen || answer <= 0) return;
    this.seen = block;
    if (answer === this.answer) return;
    if (this.answer > 0) {
      const move = answer / this.answer - 1;
      push(this.moves, move);
      if (this.guessing) push(this.errors, move - this.guess);
      if (this.at > 0) push(this.gaps, block - this.at);
      this.at = block;
    }
    if (this.spot > 0) push(this.ratios, answer / this.spot, 5);
    this.answer = answer;
  }

  private get guessing(): boolean {
    return this.spot > 0 && this.ratios.length >= 3 && this.answer > 0;
  }

  /** How far the next answer should be from the last one. 0 when the exchange cannot tell us. */
  get guess(): number {
    return this.guessing ? (median(this.ratios) * this.spot) / this.answer - 1 : 0;
  }

  /** How far off the guess usually is. */
  get spread(): number {
    const misses = this.guessing ? this.errors : this.moves;
    if (misses.length < 5) return 1e-3;
    const rms = (xs: number[]) => Math.sqrt(xs.reduce((s, e) => s + e * e, 0) / xs.length);
    // Misses grow within minutes when the market starts to run.
    return Math.max(MIN_SPREAD, rms(misses), rms(misses.slice(-5)));
  }

  /** Chance that the next answer moves at least as far as `need`: down when negative, up when positive. */
  reaches(need: number): number {
    const p = below((need - this.guess) / this.spread);
    return need < 0 ? p : 1 - p;
  }

  /** Chance that an update lands in exactly this block, if the price has moved enough for one. */
  lands(block: number): number {
    return Math.max(this.onBeat(block), Math.abs(this.guess) >= BIG_MOVE ? BETWEEN : 0);
  }

  private onBeat(block: number): number {
    if (this.at === 0 || this.gaps.length < MIN_GAPS || block <= this.at) return 0;
    const low = [...this.gaps].sort((a, b) => a - b)[Math.floor(this.gaps.length / 10)]!;
    const first = this.gaps.filter((g) => Math.abs(g - low) <= Math.max(3, low * 0.05));
    const beat = first.reduce((s, g) => s + g, 0) / first.length;
    const off = (blocks: number) => Math.round(blocks - Math.max(1, Math.round(blocks / beat)) * beat);
    const now = off(block - this.at);
    const near = this.gaps.reduce((s, g) => s + ([0.5, 0.25][Math.abs(off(g) - now)] ?? 0), 0);
    return (near / this.gaps.length) * (1 - SKIPPED);
  }
}

export interface Weighed {
  asset: string;
  collateralUsd: number;
  debtUsd: number;
}

/**
 * How far a feed has to move for a loan to reach its liquidation line, as a signed share, or null when that feed cannot
 * take it there. Treats every collateral as having the same liquidation threshold, which is exact for one collateral.
 */
export function moveNeeded(health: number, held: readonly Weighed[], moving: ReadonlySet<string>): number | null {
  const sum = (f: (w: Weighed) => number, only = false) =>
    held.reduce((s, w) => s + (!only || moving.has(w.asset.toLowerCase()) ? f(w) : 0), 0);
  const [coll, debt] = [sum((w) => w.collateralUsd), sum((w) => w.debtUsd)];
  if (coll <= 0 || debt <= 0) return null;
  const c = sum((w) => w.collateralUsd, true) / coll;
  const d = sum((w) => w.debtUsd, true) / debt;
  const slope = health * c - d;
  if (Math.abs(slope) < 0.02) return null; // both sides move together
  return (1 - d - health * (1 - c)) / slope - 1;
}
