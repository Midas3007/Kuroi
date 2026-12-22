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
 * Starting guesses, not measurements: our own results replace them. They follow what the biggest gaps paid
 * on 21-22 December 2026 (50-65% of the gap) and assume a fair auction leaves almost nothing on the table.
 */
export const LADDER: readonly Rung[] = [
  { share: 0, prior: 0.05 },
  { share: 0.1, prior: 0.15 },
  { share: 0.25, prior: 0.27 },
  { share: 0.5, prior: 0.5 },
  { share: 0.65, prior: 0.6 },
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

  rate(route: string, rung: number, now = Date.now()): number {
    const t = this.faded(`${route}:${rung}`, now);
    return (t.wins + LADDER[rung]!.prior * PRIOR_WEIGHT) / (t.tries + PRIOR_WEIGHT);
  }

  record(route: string, rung: number, won: boolean, now = Date.now()): void {
    const t = this.faded(`${route}:${rung}`, now);
    this.tallies.set(`${route}:${rung}`, { wins: t.wins + (won ? 1 : 0), tries: t.tries + 1, at: now });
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

export function chooseBid(input: BidInput, rates: WinRates, limits: BidLimits): Bid | null {
  const usdPerWei = input.monUsd / 1e18;
  const gas = Number(input.gasLimit);
  let best: Bid | null = null;
  for (let rung = 0; rung < LADDER.length; rung++) {
    const tipWei = BigInt(Math.floor((LADDER[rung]!.share * input.gapUsd) / usdPerWei / gas));
    const feeUsd = gas * Number(input.baseFeeWei + tipWei) * usdPerWei;
    if (feeUsd > limits.maxFeeUsd) continue;
    const winRate = rates.rate(input.route, rung);
    const expectedUsd = winRate * input.gapUsd - feeUsd;
    if (expectedUsd < limits.minExpectedUsd) continue;
    if (!best || expectedUsd > best.expectedUsd) best = { rung, tipWei, feeUsd, winRate, expectedUsd };
  }
  return best;
}
