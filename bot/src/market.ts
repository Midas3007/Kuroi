import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import { ADDR, ROUTES, type Route } from "./config.ts";
import { monUsd, type MarketScale } from "./events.ts";
import { runAll, type Endpoint, type RpcCall } from "./rpc.ts";

const abi = parseAbi([
  "function getMarketParams() view returns (uint32,uint96,uint32,uint96,uint96,uint256,uint256)",
  "function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)",
]);

export const hex = (n: number | bigint): Hex => `0x${n.toString(16)}`;

/** Like `runAll`, but throws if any call failed. */
export async function must(eps: Endpoint[], calls: RpcCall[], opts = {}): Promise<any[]> {
  const res = await runAll(eps, calls, opts);
  const bad = res.find((r) => r.error);
  if (bad) throw new Error(`RPC failed: ${bad.error!.message}`);
  return res.map((r) => r.result);
}

/** Price and size units of every Kuru market, same order as `routes`. */
export async function fetchScales(eps: Endpoint[], routes: readonly Route[] = ROUTES): Promise<MarketScale[]> {
  const data = encodeFunctionData({ abi, functionName: "getMarketParams" });
  const res = await must(eps, routes.map((r) => ({ method: "eth_call", params: [{ to: r.market, data }, "latest"] })));
  return res.map((p) => {
    const [pricePrecision, sizePrecision] = decodeFunctionResult({ abi, functionName: "getMarketParams", data: p });
    return { pricePrecision: BigInt(pricePrecision), sizePrecision };
  });
}

/** MON price in USD from the v4 MON/USDC pool. */
export async function fetchMonUsd(eps: Endpoint[]): Promise<number> {
  const poolId = ROUTES.find((r) => r.name === "MON")!.poolId;
  const data = encodeFunctionData({ abi, functionName: "getSlot0", args: [poolId] });
  const [slot] = await must(eps, [{ method: "eth_call", params: [{ to: ADDR.stateView, data }, "latest"] }]);
  return monUsd(decodeFunctionResult({ abi, functionName: "getSlot0", data: slot })[0]);
}
