import { decodeFunctionResult, encodeFunctionData, type Address, type Hex } from "viem";
import { ADDR, type Route } from "./config.ts";
import { gapLensAbi, gapLensCode } from "./generated/lens.ts";

/** Any unused address works: the code only exists inside the eth_call. */
const LENS: Address = "0x4B55524F490000000000000000000000004C454E";
const NO_FILL = -(2n ** 255n);

export interface Side {
  /** Edge at the probe size in bps, or null when a venue could not fill it. */
  probeBps: number | null;
  bestIn: bigint;
  bestProfit: bigint;
  bestBase: bigint;
}

export interface Snapshot {
  block: number;
  timestamp: number;
  /** Same order as the routes passed in. [0] Kuru first, [1] v4 first. */
  routes: { bid: number; ask: number; sides: [Side, Side] }[];
}

export interface ScanOptions {
  probe?: bigint;
  maxIn?: bigint;
  steps?: number;
}

export const LENS_OVERRIDE = { [LENS]: { code: gapLensCode } };

export function scanCall(routes: readonly Route[], opts: ScanOptions = {}): { to: Address; data: Hex; gas: Hex } {
  const data = encodeFunctionData({
    abi: gapLensAbi,
    functionName: "scan",
    args: [
      routes.map(({ market, key, quoteIsC0, wrapper }) => ({ market, key, quoteIsC0, wrapper })),
      ADDR.v4Quoter,
      opts.probe ?? 25_000_000n,
      opts.maxIn ?? 100_000_000_000n,
      BigInt(opts.steps ?? 6),
    ],
  });
  return { to: LENS, data, gas: "0x8f0d180" }; // 150M, below every public node's cap
}

export function decodeScan(data: Hex): Snapshot {
  const [block, timestamp, out] = decodeFunctionResult({ abi: gapLensAbi, functionName: "scan", data });
  const side = (s: (typeof out)[number]["sides"][number]): Side => ({
    probeBps: s.probeEdge === NO_FILL ? null : Number(s.probeEdge) / 100,
    bestIn: s.bestIn,
    bestProfit: s.bestProfit,
    bestBase: s.bestBase,
  });
  return {
    block: Number(block),
    timestamp: Number(timestamp),
    routes: out.map((r) => ({ bid: r.bid, ask: r.ask, sides: [side(r.sides[0]), side(r.sides[1])] })),
  };
}
