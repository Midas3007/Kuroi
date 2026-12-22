import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { gapLensCode, loanLensCode } from "./generated/lens.ts";

const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const abi = parseAbi([
  "struct Call { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call[] calls) payable returns (Result[])",
]);

/** Unused addresses. The code only exists inside our own eth_call. */
export const GAP_LENS: Address = "0x4b55524F490000000000000000000000004C454e";
export const LOAN_LENS: Address = "0x4b55524F49000000000000000000004c4f414e53";
const LENSES: Record<Address, { code: Hex }> = { [GAP_LENS]: { code: gapLensCode }, [LOAN_LENS]: { code: loanLensCode } };

export interface Read {
  to: Address;
  data: Hex;
}

/** Several reads as one request, so that free nodes count it as one, and all of it is from the same block. */
export function bundle(reads: Read[], block: Hex | "latest" = "latest"): { method: string; params: unknown[] } {
  const calls = reads.map((r) => ({ target: r.to, allowFailure: true, callData: r.data }));
  const data = encodeFunctionData({ abi, functionName: "aggregate3", args: [calls] });
  // The code is most of the request, and hosts charge for what we send, so only include what these reads need.
  const lenses = Object.fromEntries(reads.flatMap((r) => (LENSES[r.to] ? [[r.to, LENSES[r.to]]] : [])));
  return { method: "eth_call", params: [{ to: MULTICALL, data, gas: "0x8f0d180" }, block, lenses] }; // 150M gas
}

/** One entry per read; null where that read reverted. */
export function unbundle(result: unknown): (Hex | null)[] {
  const out = decodeFunctionResult({ abi, functionName: "aggregate3", data: result as Hex });
  return out.map((r) => (r.success && r.returnData !== "0x" ? r.returnData : null));
}
