import { concatHex, decodeFunctionResult, encodeFunctionData, numberToHex, type Address, type Hex } from "viem";
import type { Log } from "./arbs.ts";
import { bundle, LOAN_LENS, unbundle, type Read } from "./bundle.ts";
import { ADDR } from "./config.ts";
import { loanLensAbi } from "./generated/lens.ts";
import type { Weighed } from "./forecast.ts";
import { must } from "./market.ts";
import { exits, type Hop, type Plan, type PlanBody } from "./plan.ts";
import type { Prices } from "./prices.ts";
import { fastest, type Endpoint } from "./rpc.ts";
import type { Outcome, Shadow } from "./shadow.ts";

const LINE = 10n ** 18n;

export const AAVE_BORROW = "0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0";
export const MORPHO_BORROW = "0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43";

/** Loans this close to the line are checked every block. The rest are looked at every few minutes. */
const HOT_BELOW = 1.08;
const MAX_HOT = 200;
/** Smaller loans cannot pay for their gas and are skipped. */
const MIN_DEBT_USD = 10;

export interface MorphoMarket {
  id: Hex;
  loan: Address;
  collateral: Address;
  lltv: bigint;
}

export interface Loan {
  proto: "aave" | "morpho";
  user: Address;
  /** Only for Morpho. */
  market?: MorphoMarket;
  /** 1 is the liquidation line. */
  health: number;
  debtUsd: number;
}

interface Holding {
  asset: Address;
  collateral: bigint;
  debt: bigint;
  price: bigint;
  decimals: number;
}

/** Reads to send, and how to turn the answers into loans. */
export interface Checks {
  reads: Read[];
  decode: (results: (Hex | null)[]) => Loan[];
}

export const loanKey = (l: Loan) => `${l.proto}:${l.market?.id ?? ""}:${l.user}`.toLowerCase();
const addrOf = (topic: string) => `0x${topic.slice(26)}` as Address;

export interface BookState {
  /** Everything up to this block has been read. */
  block: number;
  aave: string[];
}

/** Every open loan on Aave and Morpho, and which of them are close to being liquidated. */
export class LoanBook {
  hot: Loan[] = [];
  /** All loans above the dust limit at the last full look. */
  total = 0;
  block: number;
  private readonly aave: Set<string>;
  private readonly morpho = new Map<string, { market: MorphoMarket; user: Address }>();
  private readonly markets = new Map<string, MorphoMarket>();
  private readonly holdings = new Map<string, { at: number; list: Holding[] }>();
  private readonly nodes: Endpoint[];
  private readonly prices: Prices;

  private readonly slow: Endpoint[];

  /** @param slow The same nodes with their own request budget, for work that can wait. */
  constructor(nodes: Endpoint[], slow: Endpoint[], prices: Prices, state: BookState) {
    this.nodes = nodes;
    this.slow = slow;
    this.prices = prices;
    this.block = state.block;
    this.aave = new Set(state.aave.map((u) => u.toLowerCase()));
  }

  toJSON(): BookState {
    return { block: this.block, aave: [...this.aave] };
  }

  /** Morpho lists its borrowers through a free public API; `ingest` adds the ones that appear in between. */
  async loadMorpho(): Promise<void> {
    const query = `{ marketPositions(first: 1000, orderBy: HealthFactor, orderDirection: Asc,
      where: { chainId_in: [143], borrowShares_gte: "1" }) { items { user { address }
      market { marketId lltv collateralAsset { address } loanAsset { address } } } } }`;
    const res = await fetch("https://api.morpho.org/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(15_000),
    });
    const items = ((await res.json()) as any).data?.marketPositions?.items;
    if (!Array.isArray(items)) throw new Error("Morpho API gave no positions");
    for (const { user, market: m } of items) {
      if (!m.collateralAsset) continue;
      const market = { id: m.marketId, loan: m.loanAsset.address, collateral: m.collateralAsset.address, lltv: BigInt(m.lltv) };
      this.markets.set(market.id, market);
      this.morpho.set(`${market.id}${user.address}`.toLowerCase(), { market, user: user.address });
    }
  }

  /** Adds borrowers seen in Borrow events, up to and including block `to`. */
  ingest(logs: Log[], to: number): void {
    for (const l of logs) {
      if (l.topics[0] === AAVE_BORROW) this.aave.add(addrOf(l.topics[2]!).toLowerCase());
      else if (l.topics[0] === MORPHO_BORROW) {
        // A market we have not met waits for the next `loadMorpho`.
        const market = this.markets.get(l.topics[1]!);
        const user = addrOf(l.topics[2]!);
        if (market) this.morpho.set(`${market.id}${user}`.toLowerCase(), { market, user });
      }
    }
    this.block = Math.max(this.block, to);
  }

  /** Looks at every loan and picks the ones to check each block. */
  async refresh(): Promise<void> {
    const aave = [...this.aave] as Address[];
    const morpho = [...this.morpho.values()];
    const jobs: Checks[] = [];
    for (let i = 0; i < aave.length; i += 120) jobs.push(this.checks(aave.slice(i, i + 120), []));
    for (let i = 0; i < morpho.length; i += 120) jobs.push(this.checks([], morpho.slice(i, i + 120)));
    const res = await must(this.slow, jobs.map((j) => bundle(j.reads)), { batchSize: 1, perEndpoint: 1 });
    const open = jobs.flatMap((j, i) => j.decode(unbundle(res[i]))).filter((l) => l.debtUsd >= MIN_DEBT_USD);
    this.total = open.length;
    this.hot = open
      .filter((l) => l.health < HOT_BELOW)
      // In a crash there are more than we can check, and then the small ones matter least.
      .sort((a, b) => b.debtUsd - a.debtUsd)
      .slice(0, MAX_HOT);
    const keep = new Set(this.hot.map((l) => l.user.toLowerCase()));
    for (const u of this.holdings.keys()) if (!keep.has(u)) this.holdings.delete(u);
    // Read these now, so that nothing needs looking up in the block where one goes under.
    await this.loadHoldings(this.hot.filter((l) => l.proto === "aave" && l.health < 1.05).map((l) => l.user));
  }

  /** The reads that show which close loans can be liquidated, to be sent along with the block's other reads. */
  hotChecks(): Checks {
    const c = this.checks(
      this.hot.filter((l) => l.proto === "aave").map((l) => l.user),
      this.hot.filter((l) => l.proto === "morpho").map((l) => ({ market: l.market!, user: l.user })),
    );
    const decode = (r: (Hex | null)[]) => {
      const now = c.decode(r);
      const known = new Map(this.hot.map((l) => [loanKey(l), l]));
      for (const l of now) {
        const old = known.get(loanKey(l));
        if (old) [old.health, old.debtUsd] = [l.health, l.debtUsd];
      }
      return now.filter((l) => l.health < 1 && l.debtUsd >= MIN_DEBT_USD);
    };
    return { reads: c.reads, decode };
  }

  /** What an Aave borrower holds and owes in USD, or null when we have not read it yet. */
  weigh(user: Address): Weighed[] | null {
    const list = this.holdings.get(user.toLowerCase())?.list;
    if (!list) return null;
    return list.map((h) => ({
      asset: h.asset, collateralUsd: this.prices.usd(h.asset, h.collateral) ?? 0, debtUsd: this.prices.usd(h.asset, h.debt) ?? 0,
    }));
  }

  /** Someone changed this loan, so what we know of its holdings is out of date. */
  forget(user: string): void {
    this.holdings.delete(user.toLowerCase());
  }

  private checks(users: Address[], positions: { market: MorphoMarket; user: Address }[]): Checks {
    const reads: Read[] = [];
    const read = (functionName: "aaveHealth" | "morphoLoans", args: unknown[]) =>
      reads.push({ to: LOAN_LENS, data: encodeFunctionData({ abi: loanLensAbi, functionName, args } as never) });
    if (users.length > 0) read("aaveHealth", [ADDR.aavePool, concatHex(users)]);
    if (positions.length > 0) read("morphoLoans", morphoArgs(positions));
    const decode = (res: (Hex | null)[]): Loan[] => {
      if (res.some((r) => r === null)) throw new Error("a loan read failed");
      const out: Loan[] = [];
      if (users.length > 0) {
        const [, health, debt] = decodeFunctionResult({ abi: loanLensAbi, functionName: "aaveHealth", data: res[0]! });
        users.forEach((user, k) => out.push({ proto: "aave", user, health: ratio(health[k]!), debtUsd: Number(debt[k]!) / 1e8 }));
      }
      if (positions.length > 0) {
        const [, loans] = decodeFunctionResult({ abi: loanLensAbi, functionName: "morphoLoans", data: res.at(-1)! });
        positions.forEach(({ market, user }, k) => {
          const debtUsd = this.prices.usd(market.loan, loans[k]!.debt);
          if (debtUsd !== null) out.push({ proto: "morpho", market, user, health: ratio(loans[k]!.health), debtUsd });
        });
      }
      return out;
    };
    return { reads, decode };
  }

  private async loadHoldings(users: Address[]): Promise<void> {
    if (users.length === 0) return;
    const data = (user: Address) => encodeFunctionData({ abi: loanLensAbi, functionName: "aaveHoldings", args: [ADDR.aavePool, user] });
    const reqs = [];
    for (let i = 0; i < users.length; i += 40) reqs.push(bundle(users.slice(i, i + 40).map((u) => ({ to: LOAN_LENS, data: data(u) }))));
    const res = users.length === 1 ? [await fastest(this.nodes, reqs[0]!, { timeoutMs: 4000 })] : await must(this.slow, reqs, { batchSize: 1 });
    res.flatMap(unbundle).forEach((r, i) => {
      if (!r) return;
      const list = decodeFunctionResult({ abi: loanLensAbi, functionName: "aaveHoldings", data: r }) as Holding[];
      this.holdings.set(users[i]!.toLowerCase(), { at: Date.now(), list });
    });
  }

  async holdingsOf(user: Address, maxAgeMs = 120_000): Promise<Holding[]> {
    const hit = this.holdings.get(user.toLowerCase());
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.list;
    await this.loadHoldings([user]);
    return this.holdings.get(user.toLowerCase())?.list ?? [];
  }

  async morphoLoan(l: Loan): Promise<{ collateral: bigint; borrowShares: bigint }> {
    const data = encodeFunctionData({ abi: loanLensAbi, functionName: "morphoLoans", args: morphoArgs([{ market: l.market!, user: l.user }]) });
    const [r] = unbundle(await fastest(this.nodes, bundle([{ to: LOAN_LENS, data }])));
    return decodeFunctionResult({ abi: loanLensAbi, functionName: "morphoLoans", data: r! })[1][0]!;
  }
}

/** Many loans share a market, so each market is named once and the loans point to it. */
function morphoArgs(positions: { market: MorphoMarket; user: Address }[]): [Address, Hex[], Hex] {
  const ids = [...new Set(positions.map((p) => p.market.id))];
  return [ADDR.morpho, ids, concatHex(positions.flatMap((p) => [numberToHex(ids.indexOf(p.market.id), { size: 2 }), p.user]))];
}

const ratio = (h: bigint) => (h > 100n * LINE ? 100 : Number(h) / 1e18);

/** One way to liquidate a loan, before choosing where to sell the collateral. */
export interface Take {
  body: PlanBody;
  token: Address;
  amount: bigint;
  collateral: Address;
}

const pct = (x: bigint, p: number) => (x * BigInt(p)) / 100n;

/**
 * Aave caps what one call may repay (usually half) and refuses to leave less than $1,000 behind, so asking for the
 * whole debt lets Aave pick the most it allows. Smaller sizes are there for when the pools cannot take that much.
 */
export function aaveTakes(user: Address, h: Holding[]): Take[] {
  const usd = (x: bigint, a: Holding) => Number(x * a.price) / 10 ** a.decimals;
  const debts = h.filter((x) => x.debt > 0n).sort((a, b) => usd(b.debt, b) - usd(a.debt, a)).slice(0, 2);
  const colls = h.filter((x) => x.collateral > 0n).sort((a, b) => usd(b.collateral, b) - usd(a.collateral, a)).slice(0, 2);
  return debts.flatMap((d) =>
    colls.flatMap((c) =>
      // 101: interest has grown since the holdings were read. Aave only takes what is owed.
      [101, 25, 8].map((p): Take => ({
        body: { kind: "aave", collateral: c.asset, user }, token: d.asset, amount: pct(d.debt, p), collateral: c.asset,
      })),
    ),
  );
}

/** Morpho has no cap. Repay everything, or when the collateral is worth less than that, take all of it. */
export function morphoTakes(l: Loan, loan: { collateral: bigint; borrowShares: bigint }): Take[] {
  const m = l.market!;
  const take = (seize: bigint, shares: bigint): Take => ({
    body: { kind: "morpho", id: m.id, user: l.user, seize, shares }, token: m.loan, amount: 0n, collateral: m.collateral,
  });
  return [
    ...[100, 40, 12].map((p) => take(0n, pct(loan.borrowShares, p))),
    ...[100, 40, 12].map((p) => take(pct(loan.collateral, p), 0n)),
  ].filter((t) => t.body.kind === "morpho" && (t.body.seize > 0n || t.body.shares > 0n));
}

const planOf = (t: Take, hops: Hop[]): Plan => ({ body: t.body, token: t.token, amount: t.amount, hops });
const MAX_PLANS = 30;

/** Finds the most profitable way to liquidate and sell, by trying the candidates against live state. */
export async function bestTake(
  shadow: Shadow,
  takes: Take[],
  block: number,
  usd: (o: Outcome) => number,
  tag: number | "latest" = "latest",
  pretend: object = {},
): Promise<Outcome | null> {
  const best = (xs: Outcome[]) => xs.filter((o) => o.ok).sort((a, b) => usd(b) - usd(a));
  const per = Math.max(2, Math.floor(MAX_PLANS / takes.length));
  const plans = takes.flatMap((t) => exits(t.collateral, t.token, per).map((h) => planOf(t, h)));
  const first = best(await shadow.run(plans.slice(0, MAX_PLANS), block, tag, pretend));
  if (first.length === 0) return null;
  // Large sales lose most of the bonus to their own price impact. See whether two pools beat one.
  if (usd(first[0]!) < 5) return first[0]!;
  const paths = first.filter((o) => o.plan.hops.length > 0).map((o) => o.plan.hops);
  const distinct = paths.filter((p, i) => paths.findIndex((q) => JSON.stringify(q) === JSON.stringify(p)) === i).slice(0, 3);
  const splits: Plan[] = [];
  for (const t of takes) {
    if (t.collateral !== takes[0]!.collateral || t.token !== takes[0]!.token) continue;
    for (const a of distinct)
      for (const b of distinct)
        if (a !== b)
          for (const bps of [3000, 5000]) splits.push(planOf(t, [{ type: "split", to: t.collateral, bps, hops: a }, ...b]));
  }
  if (splits.length === 0) return first[0]!;
  return best([first[0]!, ...(await shadow.run(splits.slice(0, MAX_PLANS), block, tag, pretend).catch(() => []))])[0]!;
}
