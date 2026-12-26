/**
 * How much to pay for a gap.
 *
 * On Monad every included transaction pays gas limit x price, whether it wins or reverts, and blocks are
 * ordered by price. So a bid is only worth sending when
 *
 *     chance of winning x gap  >  gas limit x (base fee + tip)
 *
 * The bot tries each tip in a fixed ladder (a share of the gap) and picks the one with the best expected
 * result, using win rates learned from its own trades. If none is positive, it skips.
 */

export interface Rung {
  /** Tip as a share of the gap. */
  share: number;
  /** Assumed win rate before we have any results of our own. */
  prior: number;
}

/**
 * Win rates to start from; our own results replace them. Measured on the 84 gaps over 2 cents that rivals took on
 * 23-25 December 2026 and that were open a block earlier: how often our price would have been ahead of the winner's.
 * More than half of them went to FastLane, an auction for the top of the block where winners hand over nearly the whole
 * gap, so no tip reaches those. On average no tip pays for itself either. A bid without one costs a twentieth of a cent, for
 * the odd gap that nobody else wants.
 */
export const LADDER: readonly Rung[] = [
  { share: 0, prior: 0.005 },
  { share: 0.1, prior: 0.07 },
  { share: 0.25, prior: 0.08 },
  { share: 0.5, prior: 0.27 },
  { share: 0.65, prior: 0.32 },
];

/**
 * For loans still open a block after the price update. Of 13 like that, 7 went to FastLane's auction (`fastlane.ts`), 4 to
 * ordinary transactions that tipped next to nothing and 2 to ones that gave up 11% and 19%. Halved, as we are not always in time.
 */
export const LIQUIDATION_LADDER: readonly Rung[] = [
  { share: 0.002, prior: 0.12 },
  { share: 0.02, prior: 0.15 },
  { share: 0.12, prior: 0.19 },
];

const PRIOR_WEIGHT = 6;
const HALF_LIFE_MS = 24 * 3600_000;

interface Tally {
  wins: number;
  tries: number;
  at: number;
}

/** Win rate per route and tip. Old results fade over a day, so a pair we gave up on gets another look. */
export class WinRates {
  private readonly tallies: Map<string, Tally>;

  constructor(saved: Record<string, Tally> = {}) {
    this.tallies = new Map(Object.entries(saved));
  }

  private faded(key: string, now: number): Tally {
    const t = this.tallies.get(key);
    if (!t) return { wins: 0, tries: 0, at: now };
    const k = 0.5 ** ((now - t.at) / HALF_LIFE_MS);
    return { wins: t.wins * k, tries: t.tries * k, at: now };
  }

  rate(route: string, rung: number, now = Date.now(), ladder = LADDER): number {
    const t = this.faded(`${route}:${rung}`, now);
    return (t.wins + ladder[rung]!.prior * PRIOR_WEIGHT) / (t.tries + PRIOR_WEIGHT);
  }

  /** @param weight How much of a try it was. A win always counts in full. */
  record(route: string, rung: number, won: boolean, now = Date.now(), weight = 1): void {
    const t = this.faded(`${route}:${rung}`, now);
    this.tallies.set(`${route}:${rung}`, { wins: t.wins + (won ? 1 : 0), tries: t.tries + (won ? 1 : weight), at: now });
  }

  toJSON(): Record<string, Tally> {
    return Object.fromEntries(this.tallies);
  }
}

export interface BidInput {
  route: string;
  /** Profit before gas, in USD. */
  gapUsd: number;
  gasLimit: bigint;
  baseFeeWei: bigint;
  monUsd: number;
}

export interface BidLimits {
  /** Never pay more than this for one transaction, base fee included. */
  maxFeeUsd: number;
  /** Skip anything expected to earn less than this. */
  minExpectedUsd: number;
}

export interface Bid {
  rung: number;
  tipWei: bigint;
  feeUsd: number;
  winRate: number;
  expectedUsd: number;
}

export function chooseBid(input: BidInput, rates: WinRates, limits: BidLimits, ladder = LADDER): Bid | null {
  const usdPerWei = input.monUsd / 1e18;
  const gas = Number(input.gasLimit);
  let best: Bid | null = null;
  // The most tip the fee cap allows. Rungs above it are bid at the cap, and only the first of them is tried.
  const capWei = Math.floor(limits.maxFeeUsd / usdPerWei / gas - Number(input.baseFeeWei)) - 1000; // rounding
  if (capWei < 0) return null;
  for (let rung = 0; rung < ladder.length; rung++) {
    const wanted = Math.floor((ladder[rung]!.share * input.gapUsd) / usdPerWei / gas);
    if (rung > 0 && Math.floor((ladder[rung - 1]!.share * input.gapUsd) / usdPerWei / gas) >= capWei) break;
    const tipWei = BigInt(Math.min(wanted, capWei));
    const feeUsd = gas * Number(input.baseFeeWei + tipWei) * usdPerWei;
    const winRate = rates.rate(input.route, rung, undefined, ladder);
    const expectedUsd = winRate * input.gapUsd - feeUsd;
    if (expectedUsd < limits.minExpectedUsd) continue;
    if (!best || expectedUsd > best.expectedUsd) best = { rung, tipWei, feeUsd, winRate, expectedUsd };
  }
  return best;
}
