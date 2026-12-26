import { concatHex, numberToHex, size, type Address, type Hex } from "viem";
import { ADDR } from "./config.ts";

/** One step of a plan. Must match `_hops` in contracts/src/KuroiArb.sol. */
export type Hop = { to: Address } & (
  | { type: "v4"; fee: number; spacing: number }
  | { type: "kuru"; market: Address }
  | { type: "router"; router: Address; data: Hex }
  | { type: "curve"; pool: Address; i: number; j: number }
  | { type: "wmon" }
  | { type: "vault" }
  | { type: "v3"; pool: Address }
  /** Sells `bps` of what is held along `hops`; the plan then carries on with the rest. `to` is unused. */
  | { type: "split"; bps: number; hops: Hop[] }
);

export type PlanBody =
  | { kind: "swap" }
  | { kind: "aave"; collateral: Address; user: Address }
  | { kind: "morpho"; id: Hex; user: Address; seize: bigint; shares: bigint; /** Without the v4 lock, so a router may use v4 but v4 hops may not. */ direct?: boolean };

export interface Plan {
  body: PlanBody;
  /** Token borrowed, repaid and kept as profit. */
  token: Address;
  /** Borrowed from the v4 PoolManager. Zero for Morpho, which hands over the collateral first. */
  amount: bigint;
  hops: Hop[];
}

const n = (v: number | bigint, bytes: number) => numberToHex(v, { size: bytes });

export function encodeHop(h: Hop): Hex {
  const head = (type: number, ...rest: Hex[]) => concatHex([n(type, 1), h.to, ...rest]);
  switch (h.type) {
    case "v4":
      return head(0, n(h.fee, 3), n(h.spacing, 3));
    case "kuru":
      return head(1, h.market);
    case "router":
      return head(2, h.router, n(size(h.data), 2), h.data);
    case "curve":
      return head(3, h.pool, n(h.i, 1), n(h.j, 1));
    case "wmon":
      return head(4);
    case "vault":
      return head(5);
    case "v3":
      return head(6, h.pool);
    case "split": {
      const inner = concatHex(h.hops.map(encodeHop));
      return head(7, n(h.bps, 2), n(size(inner), 2), inner);
    }
  }
}

export function encodePlan(p: Plan, deadline: number, minProfit = 1n): Hex {
  const b = p.body;
  const body: Hex[] =
    b.kind === "swap" ? [] : b.kind === "aave" ? [b.collateral, b.user] : [b.id, b.user, n(b.seize, 16), n(b.shares, 32)];
  const kind = b.kind === "swap" ? 0 : b.kind === "aave" ? 1 : b.direct ? 3 : 2;
  return concatHex([
    "0xf5000002", n(deadline, 8), n(kind, 1), p.token, n(p.amount, 16), n(minProfit, 16), ...body, ...p.hops.map(encodeHop),
  ]);
}

interface Edge {
  a: Address;
  b: Address;
  /** The hop that turns the other token into `to`. */
  hop: (to: Address) => Hop;
}

const T = {
  usdc: ADDR.usdc,
  mon: ADDR.native,
  wmon: ADDR.wmon,
  usdt0: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D",
  ausd: "0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a",
  wbtc: "0x0555E30da8f98308EdB960aa94C0Db47230d2B9c",
  cbbtc: "0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b",
  weth: "0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242",
  wsteth: "0x10Aeaf63194db8d453d4D85a06E5eFE1dd0b5417",
  shmon: "0x1B68626dCa36c7fE922fD2d55E4f631d962dE19c",
  smon: "0xA3227C5969757783154C60bF0bC1944180ed81B9",
  earnausd: "0x103222f020e98Bba0AD9809A011FDF8e6F067496",
  gmon: "0x8498312A6B3CbD158bf0c93AbdCF29E6e4F55081",
} as const satisfies Record<string, Address>;
export const TOKENS = T;

const v4 = (a: Address, b: Address, fee: number, spacing: number): Edge => ({ a, b, hop: (to) => ({ type: "v4", to, fee, spacing }) });
const v3 = (a: Address, b: Address, pool: Address): Edge => ({ a, b, hop: (to) => ({ type: "v3", to, pool }) });
const kuru = (base: Address, market: Address): Edge => ({ a: base, b: T.usdc, hop: (to) => ({ type: "kuru", to, market }) });
const curve = (pool: Address, coins: Address[]): Edge[] =>
  coins.flatMap((a, i) =>
    coins.slice(i + 1).map((b, k): Edge => {
      const j = i + 1 + k;
      return { a, b, hop: (to) => ({ type: "curve", to, pool, i: to === b ? i : j, j: to === b ? j : i }) };
    }),
  );

/** Where seized collateral can be sold. Read from Monad on 22 December 2026; add pools here as they appear. */
const EDGES: Edge[] = [
  { a: T.mon, b: T.wmon, hop: (to) => ({ type: "wmon", to }) },
  v4(T.mon, T.usdc, 500, 10),
  v4(T.mon, T.weth, 500, 1),
  v4(T.mon, T.shmon, 100, 1),
  v4(T.mon, T.wsteth, 500, 1),
  v4(T.usdc, T.weth, 500, 10),
  v4(T.usdc, T.cbbtc, 500, 10),
  v4(T.usdc, T.ausd, 50, 1),
  v4(T.usdc, T.ausd, 9, 1),
  v4(T.usdc, T.usdt0, 75, 1),
  v4(T.ausd, T.earnausd, 100, 1),
  v4(T.ausd, T.earnausd, 100, 2),
  v4(T.wbtc, T.cbbtc, 100, 1),
  v4(T.wsteth, T.weth, 100, 1),
  v3(T.wmon, T.usdc, "0x63e48B725540A3Db24ACF6682a29f877808C53F2"),
  v3(T.wmon, T.usdc, "0x659bD0BC4167BA25c62E05656F78043E7eD4a9da"),
  v3(T.wmon, T.ausd, "0xD5b70d70CBE6C42bCD1aaa662A21673A83f4615b"),
  v3(T.usdc, T.usdt0, "0xacf82ECC826A9fc2D8c8C4d370d2D268fA5B3500"),
  kuru(T.mon, "0xc9dE998e272d59a19CEA3783C8dd44f87A86405D"),
  kuru(T.weth, "0x8121EE960066e4344A213F9aC7502395502aEe7a"),
  kuru(T.cbbtc, "0xAE8E0cf4A9ff696b5f6EC0B1339200EB4c09E422"),
  ...curve("0x74d80eE400D3026FDd2520265cC98300710b25D4", [T.wmon, T.shmon, T.smon, T.gmon]),
  ...curve("0x942644106B073E30D72c2C5D7529D5C296ea91ab", [T.ausd, T.usdc, T.usdt0]),
  ...curve("0xD2634E05EbEd90Bd0a6c0E93d48d7bd8036653B1", [T.cbbtc, T.wbtc]),
];

const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
const cache = new Map<string, Hop[][]>();

/** Ways to turn `from` into `to`, shortest first. Wrapping MON does not count as a step. */
export function exits(from: Address, to: Address, limit = 8): Hop[][] {
  if (same(from, to)) return [[]];
  const key = `${from}${to}`.toLowerCase();
  const hit = cache.get(key);
  if (hit) return hit.slice(0, limit);
  const found: { hops: Hop[]; cost: number }[] = [];
  const walk = (at: Address, seen: Address[], hops: Hop[], cost: number) => {
    if (same(at, to)) return void found.push({ hops, cost });
    for (const e of EDGES) {
      const next = same(e.a, at) ? e.b : same(e.b, at) ? e.a : null;
      if (!next || seen.some((s) => same(s, next))) continue;
      const hop = e.hop(next);
      const c = cost + (hop.type === "wmon" ? 0.1 : 1);
      if (c < 3.5) walk(next, [...seen, next], [...hops, hop], c);
    }
  };
  walk(from, [from], [], 0);
  found.sort((x, y) => x.cost - y.cost);
  const out = found.map((f) => f.hops);
  cache.set(key, out);
  return out.slice(0, limit);
}
