import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { ADDR } from "./config.ts";
import type { Kyber } from "./kyber.ts";
import { must } from "./market.ts";
import type { Endpoint } from "./rpc.ts";

const abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function withdraw(uint256)",
]);
/** How KyberSwap writes native MON. */
const NATIVE: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
/** Below this the swap's own gas would eat a noticeable part of it, so it waits for the next cut. */
const MIN_SWAP_USD = 0.2;
/** The least a swap must return, compared with Aave's price. */
const MIN_FAIR = 0.98;

export interface Refuel {
  nodes: Endpoint[];
  kyber: Pick<Kyber, "preview" | "firm">;
  wallet: Address;
  usd: (token: Address, amount: bigint) => number | null;
  /** Sends one transaction from the bot's wallet and waits for it. null when it failed. */
  run: (to: Address, data: Hex) => Promise<object | null>;
  log: (s: string) => void;
}

/**
 * Turns the gas money that KuroiSplit put in the bot's wallet into MON. Whatever fails stays in the wallet, where the
 * splitter counts it as gas already given, and is tried again next time.
 */
export async function refuel(r: Refuel): Promise<void> {
  const data = (functionName: string, args: unknown[]) => encodeFunctionData({ abi, functionName, args } as never);
  const ask = (to: Address, functionName: string, args: unknown[]) => ({ method: "eth_call", params: [{ to, data: data(functionName, args) }, "latest"] });
  const [wmon, usdc, allowed] = (await must(r.nodes, [
    ask(ADDR.wmon, "balanceOf", [r.wallet]), ask(ADDR.usdc, "balanceOf", [r.wallet]), ask(ADDR.usdc, "allowance", [r.wallet, ADDR.kyberRouter]),
  ])).map((x: Hex) => BigInt(x)) as [bigint, bigint, bigint];
  const mon = (x: bigint) => (Number(x) / 1e18).toFixed(1);

  if ((r.usd(ADDR.wmon, wmon) ?? 0) >= 0.01 && (await r.run(ADDR.wmon, data("withdraw", [wmon])))) r.log(`REFUELLED ${mon(wmon)} MON`);

  const worth = r.usd(ADDR.usdc, usdc) ?? 0;
  if (worth < MIN_SWAP_USD) return;
  const quote = await r.kyber.preview(ADDR.usdc, NATIVE, usdc, { anySource: true });
  if (!quote) return r.log("refuel: no quote, will try again");
  if ((r.usd(ADDR.native, quote.amountOut) ?? 0) < worth * MIN_FAIR) return r.log("refuel: bad price, will try again");
  // Kyber's calldata carries its own minimum, 0.5% below the quote. The router can only ever take this one amount.
  const hop = await r.kyber.firm(quote, r.wallet);
  if (hop?.type !== "router") return r.log("refuel: no swap offered, will try again");
  if (allowed < usdc && !(await r.run(ADDR.usdc, data("approve", [ADDR.kyberRouter, usdc])))) return r.log("refuel: approval failed, will try again");
  const before = BigInt((await must(r.nodes, [{ method: "eth_getBalance", params: [r.wallet, "latest"] }]))[0]);
  if (!(await r.run(hop.router, hop.data))) return r.log("refuel: swap failed, will try again");
  const after = BigInt((await must(r.nodes, [{ method: "eth_getBalance", params: [r.wallet, "latest"] }]))[0]);
  r.log(`REFUELLED ${mon(after - before)} MON for $${worth.toFixed(2)}`);
}
