import { concatHex, encodeFunctionData, numberToHex, parseAbi, size, zeroHash, type Address, type Hex } from "viem";
import type { BidInput, BidLimits, Rung, WinRates } from "./bid.ts";
import { ADDR } from "./config.ts";
import { encodeHop, exits, type Hop } from "./plan.ts";

/*
 * FastLane runs an auction for the top of the block with the validators that take part. A bid is an ordinary transaction to
 * its contract, which calls ours back; whoever gives up the most goes first. Ours are paid out of what the trade itself
 * earned, inside the same transaction, so they need no money and a losing one costs only its gas. In a block without the
 * auction the same transaction still works, in the place its gas price gives it.
 */

const abi = parseAbi([
  "function flashExecutionBid(uint256 bidAmount, bytes32[] txHashes, uint256 targetBlockNumber, bool executeOnLoss, bool payBidOnFail, address searcherToAddress, bytes searcherCallData) payable",
]);

/**
 * On top of the trade's own gas: the auction, and selling part of the profit for MON. Measured at 377,000 to 426,000. A bid that
 * runs out looks exactly like one that lost, so there is plenty to spare, for a fiftieth of a cent.
 */
export const BID_GAS = 650_000n;
/** Sells this much more than the bid should need, in percent. Whatever is left over stays ours, as MON. */
const SPARE_PCT = 5n;
/** What swapping costs, as a share of the bid. */
const SWAP_LOSS = 0.01;

/**
 * Part of the profit to offer for a loan that is already open, and how often that should win. From 13 loans that stayed open
 * for a block (23 November to 22 December 2026): 6 went to ordinary transactions, which any bid beats, and the others for 16%,
 * 73%, 74%, 89%, 93%, 95% and 133%. Halved, as we are not always in time. Over all 79 loans that were not taken in the block that
 * opened them, a fifth would have kept more than a twentieth: $3,067 against $2,553.
 */
export const LOAN_BIDS: readonly Rung[] = [
  { share: 0.2, prior: 0.26 },
  { share: 0.8, prior: 0.33 },
];

/**
 * The same for price gaps, from 77 gaps over 2 cents that were open a block earlier. 48 were in blocks with the auction. Most
 * winners there hand over nearly the whole gap, but 11 offered between 30% and 40%.
 */
export const GAP_BIDS: readonly Rung[] = [
  { share: 0.05, prior: 0.04 },
  { share: 0.42, prior: 0.13 },
];

/** The shortest way to sell `token` for MON. Kuru's book is empty when it matters most, so it comes last. */
export function toMon(token: Address): Hop[] | null {
  const all = exits(token, ADDR.native);
  const onKuru = (hops: Hop[]) => hops.some((h) => h.type === "kuru");
  return all.find((hops) => !onKuru(hops)) ?? all[0] ?? null;
}

export interface TopBid {
  rung: number;
  bidUsd: number;
  feeUsd: number;
  winRate: number;
  expectedUsd: number;
}

/** The bid with the best expected result, or null if none is worth its gas. `gasLimit` is that of the trade alone. */
export function chooseTop(input: BidInput & { tipWei: bigint }, rates: WinRates, limits: BidLimits, ladder: readonly Rung[]): TopBid | null {
  const feeUsd = (Number((input.gasLimit + BID_GAS) * (input.baseFeeWei + input.tipWei)) / 1e18) * input.monUsd;
  if (feeUsd > limits.maxFeeUsd) return null;
  let best: TopBid | null = null;
  ladder.forEach(({ share }, rung) => {
    const winRate = rates.rate(input.route, rung, undefined, ladder);
    const bidUsd = share * input.gapUsd;
    const expectedUsd = winRate * (input.gapUsd - bidUsd * (1 + SWAP_LOSS)) - feeUsd;
    if (expectedUsd >= limits.minExpectedUsd && expectedUsd > (best?.expectedUsd ?? 0)) best = { rung, bidUsd, feeUsd, winRate, expectedUsd };
  });
  return best;
}

/**
 * Wraps a trade or a plan into a bid. Must match `fastLaneCall` in contracts/src/KuroiArb.sol.
 * @param profit What the call earns, in base units of `token`.
 * @param share The part of it to offer.
 */
export function encodeBid(x: { contract: Address; call: Hex; token: Address; profit: bigint; share: number; bidWei: bigint; deadline: number }): Hex | null {
  const hops = toMon(x.token);
  if (!hops) return null;
  const path = concatHex(hops.map(encodeHop));
  const sold = (x.profit * BigInt(Math.round(x.share * 1e6)) * (100n + SPARE_PCT)) / 100_000_000n;
  const inner = concatHex([numberToHex(sold < x.profit ? sold : x.profit, { size: 16 }), numberToHex(size(path), { size: 2 }), path, x.call]);
  // No transaction to follow means the top of the block. The block number is the last one it may run in.
  return encodeFunctionData({ abi, functionName: "flashExecutionBid", args: [x.bidWei, [zeroHash], BigInt(x.deadline), false, false, x.contract, inner] });
}
