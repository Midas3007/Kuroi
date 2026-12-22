import { decodeAbiParameters, type Hex } from "viem";
import type { Route } from "./config.ts";

export const TOPIC = {
  kuruTrades: "0xd126230928993abffb76b037ac3715a8c9048d698c12fc0b17b0bc7647c81b79",
  v4Swap: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
} as const satisfies Record<string, Hex>;

const PPS = 10_000_000n;

export interface KuruFill {
  /** True when the maker was buying, i.e. the taker sold base. */
  takerSold: boolean;
  passive: boolean;
  matchEnd: boolean;
  price: bigint;
  size: bigint;
}

export interface MarketScale {
  sizePrecision: bigint;
  pricePrecision: bigint;
}

const bits = (word: bigint, high: number, low: number) => (word >> BigInt(low)) & ((1n << BigInt(high - low + 1)) - 1n);

/** 64 bytes per record: https://docs.kuru.io/indexing/order-book */
export function decodeKuruFills(packed: Hex): KuruFill[] {
  const body = packed.slice(2);
  if (body.length % 128 !== 0) throw new Error(`unexpected TradesPacked length ${body.length / 2}`);
  const out: KuruFill[] = [];
  for (let i = 0; i < body.length; i += 128) {
    const w0 = BigInt(`0x${body.slice(i, i + 64)}`);
    const flags = bits(w0, 207, 200);
    out.push({
      takerSold: (flags & 1n) === 1n,
      passive: (flags & 2n) !== 0n,
      matchEnd: (flags & 4n) !== 0n,
      price: bits(w0, 199, 168),
      size: bits(w0, 167, 72),
    });
  }
  return out;
}

export interface Leg {
  /** Taker's USDC change in atoms, after the venue's trading fee. */
  quote: bigint;
  /** Taker's base change in token atoms. */
  base: bigint;
}

/** Net taker result of one TradesPacked event. Accurate to a few USDC atoms of per-fill rounding. */
export function kuruLeg(data: Hex, scale: MarketScale, baseDecimals: number): Leg {
  const [, feePps, , , packed] = decodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint24" }, { type: "address" }, { type: "uint24" }, { type: "bytes" }],
    data,
  );
  const mult = 10n ** BigInt(baseDecimals) / scale.sizePrecision;
  let quote = 0n;
  let base = 0n;
  let gross = 0n;
  for (const f of decodeKuruFills(packed)) {
    const q = (f.price * f.size * 1_000_000n) / (scale.sizePrecision * scale.pricePrecision);
    gross += q;
    quote += f.takerSold ? q : -q;
    base += f.takerSold ? -(f.size * mult) : f.size * mult;
  }
  const fee = (gross * BigInt(feePps) + PPS - 1n) / PPS;
  return { quote: quote - fee, base };
}

/** v4 emits amounts from the swapper's side: positive is received, negative is paid. */
export function v4Leg(data: Hex, route: Pick<Route, "quoteIsC0">): Leg {
  const [a0, a1] = decodeAbiParameters([{ type: "int128" }, { type: "int128" }], data.slice(0, 130) as Hex);
  return route.quoteIsC0 ? { quote: a0, base: a1 } : { quote: a1, base: a0 };
}

/** MON price in USD from the v4 MON/USDC pool. */
export function monUsd(sqrtPriceX96: bigint): number {
  const p = Number(sqrtPriceX96) / 2 ** 96;
  return p * p * 1e12;
}
