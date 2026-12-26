/*
 * How to land right behind a price update that nobody has seen yet.
 *
 * Monad orders a block by total price per gas, then by gas limit, both highest first, and keeps each sender's transactions
 * in order. All 1,229 comparable pairs in the blocks of 59 large liquidations followed that. Chainlink's nodes pay a fixed
 * total with a gas limit of 500,000: the base fee they last saw plus 2 gwei, or 1.2 times that when they resend an update that
 * got stuck. So for each price an update is likely to pay we send two transactions:
 *
 *   1. a marker: an empty one at exactly that price with a gas limit of 499,999, which puts it right behind the update;
 *   2. the liquidation at the same price. It may only follow the marker, and then its larger limit puts it before everyone
 *      else at that price.
 *
 * Prices fall from step to step, as our own transactions keep their order too.
 */

const GWEI = 10n ** 9n;
/** What Chainlink's nodes add to the base fee. */
const UPDATE_TIP = 2n * GWEI;
/** One less than the gas limit of Chainlink's updates. */
export const MARKER_GAS = 499_999n;
/** The most one chain may cost: about two prices. Longer ones use up a small budget before the update comes. */
export const CHAIN_WEI = 5n * 10n ** 17n;

/**
 * How often an update pays the price of 1, 2, 3... blocks ago, measured on 401 updates in busy blocks. Old prices are updates
 * that had to wait for the base fee to come down again.
 */
const PLAIN = [0.05, 0.16, 0.12, 0.045, 0.035, 0.05, 0.02, 0.04, 0.03, 0.02, 0.02, 0.02, 0.02, 0.02, ...Array(10).fill(0.007)] as const;
/** The same for one price of an update that was sent again. That takes 15 to 35 blocks, and only happens to one that got stuck. */
const RESENT = 0.04;
const RESENT_AFTER = [15, 35] as const;
/** All of them together, at most: some updates follow neither rule. */
const KNOWN = 0.95;

const MIN_BASE = 100n * GWEI;
const TARGET = 120e6;
const LIMIT = 150e6;

export interface Rung {
  /** Total price per gas. */
  priceWei: bigint;
  /** Chance that an update in the next block pays exactly this. */
  chance: number;
}

/** Follows the base fee, works out the next one by the rule in Monad's documentation, and what updates may pay. */
export class BaseFees {
  /** Newest first. */
  private recent: bigint[] = [];
  private last = 0;
  private trend = 0;
  private moment = 0;
  private gas = TARGET;

  /** @param gasUsed Of the whole block. On Monad that is the sum of the gas limits. */
  onHead(block: number, baseFee: bigint, gasUsed: number | null): void {
    if (block <= this.last) return;
    this.last = block;
    this.recent = [baseFee, ...this.recent].slice(0, RESENT_AFTER[1]);
    const off = TARGET - this.gas;
    this.trend = 0.96 * this.trend + 0.04 * off;
    this.moment = 0.96 * this.moment + 0.04 * off * off;
    this.gas = gasUsed ?? TARGET;
  }

  /** The base fee of the block after the newest one. Off by 0.002% on average. */
  next(): bigint {
    const now = this.recent[0] ?? MIN_BASE;
    const step = TARGET / 28 / (TARGET + Math.sqrt(Math.max(0, this.moment - this.trend ** 2)));
    const next = BigInt(Math.round(Number(now) * Math.exp((step * (this.gas - TARGET)) / (LIMIT - TARGET))));
    return next > MIN_BASE ? next : MIN_BASE;
  }

  /** What updates in the next block may pay, highest first. */
  rungs(): Rung[] {
    const next = this.next();
    const found = new Map<bigint, number>();
    const add = (price: bigint, chance: number) => {
      // Below the base fee nothing gets in, the update included.
      if (price >= next && chance > 0) found.set(price, (found.get(price) ?? 0) + chance);
    };
    this.recent.forEach((base, i) => {
      const price = base + UPDATE_TIP;
      add(price, PLAIN[i] ?? 0);
      if (i + 1 < RESENT_AFTER[0]) return;
      const stuck = this.recent.slice(0, i - 1).filter((b) => b > price).length;
      if (stuck * 2 >= i - 1) add((price * 6n) / 5n, RESENT);
    });
    const sum = [...found.values()].reduce((a, b) => a + b, 0);
    return [...found]
      .map(([priceWei, chance]) => ({ priceWei, chance: (chance * KNOWN) / Math.max(sum, 1e-9) }))
      .sort((a, b) => (a.priceWei > b.priceWei ? -1 : 1));
  }
}
