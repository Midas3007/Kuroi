import { concatHex, decodeFunctionResult, encodeFunctionData, getContractAddress, numberToHex, pad, parseAbi, size, type Address, type Hex } from "viem";
import { gapLensCode, loanLensCode } from "./generated/lens.ts";

const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const abi = parseAbi([
  "struct Call { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call[] calls) payable returns (Result[])",
]);

/** Stand-in addresses. Unless the helper is on chain, its code only exists inside our own eth_call. */
export const GAP_LENS: Address = "0x4b55524F490000000000000000000000004C454e";
export const LOAN_LENS: Address = "0x4b55524F49000000000000000000004c4f414e53";
const LENSES: Record<Address, { code: Hex }> = { [GAP_LENS]: { code: gapLensCode }, [LOAN_LENS]: { code: loanLensCode } };

/** Puts code at an address that depends on nothing but the code. The same on most chains, and nobody owns it. */
export const DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = pad("0x0", { size: 32 });

export interface Helper {
  /** The address the bot knows it by. */
  standIn: Address;
  code: Hex;
  /** Where it is, or would be, on chain. Other code would have another address. */
  address: Address;
  /** What to send to DEPLOYER to put it there. */
  create: Hex;
}

export const HELPERS: readonly Helper[] = Object.entries(LENSES).map(([standIn, { code }]) => {
  // Eight instructions that return the code behind them.
  const init = concatHex(["0x61", numberToHex(size(code), { size: 2 }), "0x80600a5f395ff3", code]);
  return {
    standIn: standIn as Address, code, create: concatHex([SALT, init]),
    address: getContractAddress({ opcode: "CREATE2", from: DEPLOYER, salt: SALT, bytecode: init }),
  };
});

const onChain = new Map<Address, Address>();
/** From now on this helper is called where it is, instead of sending its code each time. */
export const useDeployed = (h: Helper): void => void onChain.set(h.standIn, h.address);
/** Forgets what is on chain. For tests, whose chains start over. */
export const forgetDeployed = (): void => onChain.clear();

export interface Read {
  to: Address;
  data: Hex;
}

/** Several reads as one request, so that free nodes count it as one, and all of it is from the same block. */
export function bundle(reads: Read[], block: Hex | "latest" = "latest"): { method: string; params: unknown[] } {
  const calls = reads.map((r) => ({ target: onChain.get(r.to) ?? r.to, allowFailure: true, callData: r.data }));
  const data = encodeFunctionData({ abi, functionName: "aggregate3", args: [calls] });
  // The code is most of the request, and hosts charge for what we send, so only include what these reads need.
  const lenses = Object.fromEntries(reads.flatMap((r) => (LENSES[r.to] && !onChain.has(r.to) ? [[r.to, LENSES[r.to]]] : [])));
  return { method: "eth_call", params: [{ to: MULTICALL, data, gas: "0x8f0d180" }, block, lenses] }; // 150M gas
}

/** One entry per read; null where that read reverted. */
export function unbundle(result: unknown): (Hex | null)[] {
  const out = decodeFunctionResult({ abi, functionName: "aggregate3", data: result as Hex });
  return out.map((r) => (r.success && r.returnData !== "0x" ? r.returnData : null));
}
