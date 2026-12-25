import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address } from "viem";
import { bundle, unbundle } from "./bundle.ts";
import { ADDR, ROUTES, type Route } from "./config.ts";
import type { Kyber, Preview } from "./kyber.ts";
import type { Hop, Plan } from "./plan.ts";
import { fastest, type Endpoint } from "./rpc.ts";
import type { Outcome, Shadow } from "./shadow.ts";

const abi = parseAbi([
  "function estimateSwap(bool isBuy, uint128 amountIn) view returns (uint128 used, uint128 out)",
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Single { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(Single) returns (uint256 amountOut, uint256 gasEstimate)",
]);

/** Pairs an aggregator can also quote. The stock tokens have no other venue worth asking. */
export const RFQ_ROUTES = ROUTES.filter((r) => r.wrapper === ADDR.native);
/** Ask for binding calldata once a read-only price is at least this good. Prices move between the two. */
const FIRM_ABOVE_BPS = 1;

export interface RfqResult {
  route: string;
  /** True: buy at the quote, sell on Kuru or v4. False: the other way round. */
  quoteFirst: boolean;
  usdIn: number;
  venue: "kuru" | "v4";
  edgeBps: number;
  outcome: Outcome | null;
}

/** Our own price for one leg, on whichever of Kuru and v4 pays more. null when neither answers. */
async function venueQuote(nodes: Endpoint[], r: Route, buy: boolean, amountIn: bigint): Promise<{ venue: "kuru" | "v4"; out: bigint } | null> {
  const single = { poolKey: r.key, zeroForOne: buy === r.quoteIsC0, exactAmount: amountIn, hookData: "0x" } as const;
  // This only finds candidates, and Kyber is slower than either node, so the second node is asked only if the first is slow.
  const [kuru, v4] = unbundle(
    await fastest(nodes, bundle([
      { to: r.market, data: encodeFunctionData({ abi, functionName: "estimateSwap", args: [buy, amountIn] }) },
      { to: ADDR.v4Quoter, data: encodeFunctionData({ abi, functionName: "quoteExactInputSingle", args: [single] }) },
    ]), { hedgeMs: 80 }),
  );
  const k = kuru ? decodeFunctionResult({ abi, functionName: "estimateSwap", data: kuru })[1] : 0n;
  const v = v4 ? decodeFunctionResult({ abi, functionName: "quoteExactInputSingle", data: v4 })[0] : 0n;
  if (k === 0n && v === 0n) return null;
  return k > v ? { venue: "kuru", out: k } : { venue: "v4", out: v };
}

const venueHop = (r: Route, venue: "kuru" | "v4", to: Address): Hop =>
  venue === "kuru" ? { type: "kuru", to, market: r.market } : { type: "v4", to, fee: r.key.fee, spacing: r.key.tickSpacing };

/** Kyber writes native MON as 0xEeee…, and only pays it out or takes it under that name. */
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const kyberName = (t: Address): Address => (t === ADDR.native ? NATIVE : t);

/** Compares one pair, one direction and one size. Read-only until the price looks good. */
export async function checkRfq(
  nodes: Endpoint[],
  kyber: Kyber,
  shadow: Shadow,
  r: Route,
  quoteFirst: boolean,
  usdIn: number,
  head: () => number,
): Promise<RfqResult | null> {
  const usdc = ADDR.usdc;
  const amountIn = BigInt(Math.floor(usdIn * 1e6));
  let preview: Preview | null;
  let venue: "kuru" | "v4";
  let back: bigint;
  if (quoteFirst) {
    preview = await kyber.preview(usdc, kyberName(r.base), amountIn);
    if (!preview) return null;
    const sell = await venueQuote(nodes, r, false, preview.amountOut);
    if (!sell) return null;
    [venue, back] = [sell.venue, sell.out];
  } else {
    const buy = await venueQuote(nodes, r, true, amountIn);
    if (!buy) return null;
    preview = await kyber.preview(kyberName(r.base), usdc, buy.out);
    if (!preview) return null;
    [venue, back] = [buy.venue, preview.amountOut];
  }
  const edgeBps = (Number(back - amountIn) / Number(amountIn)) * 10_000;
  const result = { route: r.name, quoteFirst, usdIn, venue, edgeBps };
  if (edgeBps < FIRM_ABOVE_BPS) return { ...result, outcome: null };

  const firm = await kyber.firm(preview, shadow.taker);
  if (!firm) return { ...result, outcome: null };
  const hops: Hop[] = quoteFirst
    ? [{ ...firm, to: r.base }, venueHop(r, venue, usdc)]
    : [venueHop(r, venue, r.base), { ...firm, to: usdc }];
  const plan: Plan = { body: { kind: "swap" }, token: usdc, amount: amountIn, hops };
  const [outcome] = await shadow.run([plan], head());
  return { ...result, outcome: outcome! };
}
