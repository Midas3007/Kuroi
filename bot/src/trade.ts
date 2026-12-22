import { concatHex, numberToHex, type Hex } from "viem";

export interface Trade {
  routeId: number;
  kuruFirst: boolean;
  amountIn: bigint;
  minProfit: bigint;
  /** Last block in which the trade may run. */
  deadline: number;
}

/** 30 bytes. Must match `fallback` in contracts/src/KuroiArb.sol. */
export function encodeTrade(t: Trade): Hex {
  return concatHex([
    "0xf5000001",
    numberToHex(t.routeId, { size: 1 }),
    t.kuruFirst ? "0x01" : "0x00",
    numberToHex(t.amountIn, { size: 8 }),
    numberToHex(t.minProfit, { size: 8 }),
    numberToHex(t.deadline, { size: 8 }),
  ]);
}
