import type { Hex } from "viem";
import { ADDR, ROUTES } from "./config.ts";
import { kuruLeg, TOPIC, v4Leg, type MarketScale } from "./events.ts";

export interface Log {
  address: Hex;
  topics: Hex[];
  data: Hex;
  transactionHash: Hex;
  blockNumber: Hex;
}

export interface Arb {
  hash: Hex;
  block: number;
  route: string;
  dir: "kuru>v4" | "v4>kuru";
  /** USDC traded on the v4 side. */
  size: number;
  /** USD kept before gas, after both venues' trading fees. */
  gross: number;
}

export const ARB_FILTERS = [
  { address: ROUTES.map((r) => r.market), topics: [TOPIC.kuruTrades] },
  { address: ADDR.poolManager, topics: [TOPIC.v4Swap, ROUTES.map((r) => r.poolId)] },
];

/** Finds transactions that traded one pair on both venues in opposite directions. */
export function findArbs(logs: readonly Log[], scales: readonly MarketScale[]): Arb[] {
  const legs = new Map<string, { hash: Hex; block: number; ri: number; kq: bigint; kb: bigint; vq: bigint; vb: bigint }>();
  for (const l of logs) {
    const isKuru = l.topics[0] === TOPIC.kuruTrades;
    if (!isKuru && l.topics[0] !== TOPIC.v4Swap) continue;
    const ri = ROUTES.findIndex((r) =>
      isKuru ? r.market.toLowerCase() === l.address.toLowerCase() : r.poolId === l.topics[1],
    );
    if (ri < 0) continue;
    const key = `${l.transactionHash}:${ri}`;
    const e = legs.get(key) ?? { hash: l.transactionHash, block: Number(l.blockNumber), ri, kq: 0n, kb: 0n, vq: 0n, vb: 0n };
    legs.set(key, e);
    if (isKuru) {
      const leg = kuruLeg(l.data, scales[ri]!, ROUTES[ri]!.baseDecimals);
      e.kq += leg.quote;
      e.kb += leg.base;
    } else {
      const leg = v4Leg(l.data, ROUTES[ri]!);
      e.vq += leg.quote;
      e.vb += leg.base;
    }
  }
  return [...legs.values()].flatMap((e) => {
    if (e.kb === 0n || e.vb === 0n || e.kb > 0n === e.vb > 0n) return [];
    // Matching size, allowing for the wrapper's exchange rate.
    const ratio = Math.abs(Number(e.kb) / Number(e.vb));
    if (ratio < 0.97 || ratio > 1.03) return [];
    return [
      {
        hash: e.hash,
        block: e.block,
        route: ROUTES[e.ri]!.name,
        dir: e.kb > 0n ? ("kuru>v4" as const) : ("v4>kuru" as const),
        size: Math.abs(Number(e.vq)) / 1e6,
        gross: Number(e.kq + e.vq) / 1e6,
      },
    ];
  });
}
