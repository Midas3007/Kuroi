import type { Address, Hex } from "viem";
import type { Log } from "./arbs.ts";
import { WinRates, type Rung } from "./bid.ts";
import { mayHold } from "./changes.ts";
import { ADDR } from "./config.ts";
import type { Head } from "./feed.ts";
import { Feed, FEEDS, moveNeeded, type FeedState } from "./forecast.ts";
import type { Desk } from "./hunters.ts";
import { BaseFees, MARKER_GAS } from "./ladder.ts";
import { aaveTakes, bestTake, loanKey, type Loan, type LoanBook } from "./loans.ts";
import { hex, must } from "./market.ts";
import { exits } from "./plan.ts";
import type { Outcome } from "./shadow.ts";

/*
 * Most large liquidations are taken in the same block as the price update that opens them, by bots that simply keep
 * trying: a failed try costs about a fifth of a cent. This does the same, but only when a try is worth its cost:
 *
 *   chance an update lands in the block we land in  x  chance it moves far enough  x  chance it pays the price we pay
 *   x  our share of the wins  x  profit
 *
 * `ladder.ts` says which prices those are, and why each needs a marker in front.
 */

/** Aave's LiquidationCall. */
const TAKEN: Hex = "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286";

/** How often we are first when an update pays a price of ours, until we know better. */
const SHARE: readonly Rung[] = [{ share: 0, prior: 0.5 }];
/**
 * A try must be expected to earn this many times its cost: the chances are estimates and the budget is small. On 59 real
 * liquidations 10 was first more often than 20 or 40.
 */
const MARGIN = 10;
/** Loans to try for at once. */
const AT_ONCE = 3;

/** Loans to keep a sale ready for. Each costs about two calls a minute. */
const MAX_TARGETS = 20;
/** How far away a loan may be. In a crash the price covers this within seconds, too little time to start planning. */
const WITHIN = 0.02;
const MIN_DEBT_USD = 50;
/** Prepared sales go stale as pools move. In blocks: about a minute. */
const REPLAN = 200;
/** After finding that nobody can profit from it. */
const REPLAN_WORTHLESS = 1000;
/** After a node did not answer. */
const REPLAN_ERROR = 20;

interface Target {
  loan: Loan;
  feed: Feed;
  need: number;
  plan: Outcome | null;
  /** Block from which to plan it again. */
  planAt: number;
}

/** One transaction of a chain. */
export interface Step {
  /** null for a marker. */
  sale: Outcome | null;
  priceWei: bigint;
}

interface Try {
  block: number;
  user: string;
  real: boolean;
  /** Chance that an update pays one of the prices we paid. */
  covers: number;
}

export interface TriesState {
  feeds: Record<string, FeedState>;
  /** Blocks from sending to landing: how often 1, 2 and 3. */
  waits: number[];
}

export class Forecaster {
  readonly feeds: Feed[];
  readonly totals = { targets: 0, tries: 0, sent: 0, costUsd: 0, taken: 0, takenUsd: 0, near: 0, covered: 0, won: 0 };
  private readonly d: Desk;
  private readonly book: LoanBook;
  private readonly rates: WinRates;
  private readonly waits: number[];
  private targets = new Map<string, Target>();
  private tries: Try[] = [];
  readonly fees = new BaseFees();
  private planning = false;
  private assumed: ((l: Loan) => Outcome) | null = null;

  constructor(d: Desk, book: LoanBook, rates: WinRates, saved?: TriesState) {
    this.d = d;
    this.book = book;
    this.rates = rates;
    this.feeds = FEEDS.map((f) => new Feed(f.name, saved?.feeds[f.name]));
    this.waits = saved?.waits ?? [4.5, 4, 1.5];
  }

  toJSON(): TriesState {
    return { feeds: Object.fromEntries(this.feeds.map((f) => [f.name, f.toJSON()])), waits: this.waits };
  }

  /** Call after new Aave prices were read, as of `block`. */
  onPrices(block: number): void {
    FEEDS.forEach((f, i) => this.feeds[i]!.onAnswer(block, this.d.prices.usd(f.tokens[0]!, 10n ** 18n) ?? 0));
  }

  /** Tells us how long transactions take to land. */
  onLanded(blocksWaited: number): void {
    const k = Math.min(Math.max(blocksWaited, 1), 3) - 1;
    this.waits.forEach((w, i) => (this.waits[i] = w * 0.99 + (i === k ? 0.1 : 0)));
  }

  /** The prepared sale for a loan that has just crossed its line, if there is one. */
  planFor(l: Loan): Outcome | null {
    return this.targets.get(loanKey(l))?.plan ?? null;
  }

  /** @param spot The price of a pair on the exchange, or 0. */
  onSpot(spot: (symbol: string) => number): void {
    FEEDS.forEach((f, i) => this.feeds[i]!.onSpot(spot(f.symbol)));
  }

  /** For the backtest: takes this as every loan's sale instead of planning one. */
  assume(sale: (l: Loan) => Outcome): void {
    this.assumed = sale;
  }

  /** What we expect of a loan's next update, for the backtest. */
  describe(l: Loan): string {
    const t = this.targets.get(loanKey(l));
    if (!t) return "not within reach";
    const bps = (x: number) => (x * 1e4).toFixed(1);
    return `needs ${bps(t.need)} bps of ${t.feed.name}, expected ${bps(t.feed.guess)} (off by ${bps(t.feed.spread)}), chance ${(100 * t.feed.reaches(t.need)).toFixed(0)}%`;
  }

  /** Call on every block. Sends the tries that are worth it. */
  async onHead(head: Head, spot: (symbol: string) => number): Promise<void> {
    this.onSpot(spot);
    this.fees.onHead(head.number, head.baseFee, head.gasUsed);
    this.tries = this.tries.filter((t) => t.block > head.number - 10);
    this.choose();
    void this.plan(head.number).catch((e) =>
      this.d.ledger.write({ type: "error", where: "plan", message: String(e).slice(0, 200) }),
    );

    const near = [...this.targets.values()]
      .filter((t) => t.plan)
      .map((t) => ({ t, ...this.value(t, head.number) }))
      .filter((x) => x.expectedUsd > 0)
      .sort((a, b) => b.expectedUsd - a.expectedUsd)
      .slice(0, AT_ONCE);
    if (near.length === 0) return;
    const { chain, costUsd, covers } = this.build(near);
    if (chain.length === 0) return;
    const hash = await this.d.blind(chain);
    if (hash === "refused") return;
    this.totals.tries++;
    this.totals.costUsd += costUsd;
    if (hash) this.totals.sent++;
    for (const { t, chance, expectedUsd } of near) {
      const covered = covers.get(t);
      if (!covered) continue;
      this.tries.push({ block: head.number, user: t.loan.user.toLowerCase(), real: hash !== null, covers: covered });
      this.d.ledger.write({
        type: "try", block: head.number, user: t.loan.user, feed: t.feed.name, health: t.loan.health,
        need: +(t.need * 1e4).toFixed(1), guess: +(t.feed.guess * 1e4).toFixed(1), spread: +(t.feed.spread * 1e4).toFixed(1),
        chance: +chance.toFixed(4), expectedUsd: +expectedUsd.toFixed(4), costUsd: +costUsd.toFixed(5), steps: chain.length, covers: +covered.toFixed(2), ...(hash && { hash }),
      });
    }
  }

  /** Picks the prices to pay and the loans to try for at each, best value first, and puts them in the order they must go out. */
  private build(near: { t: Target; expectedUsd: number; gas: bigint }[]): { chain: Step[]; costUsd: number; covers: Map<Target, number> } {
    const wei = this.d.prices.monUsd / 1e18;
    const rungs = this.fees.rungs().flatMap(({ priceWei, chance }) => {
      const cost = (gas: bigint) => Number(gas * priceWei) * wei;
      const sales = near.filter((x) => x.expectedUsd * chance > cost(x.gas) * MARGIN);
      const costUsd = cost(MARKER_GAS + sales.reduce((s, x) => s + x.gas, 0n));
      const expectedUsd = sales.reduce((s, x) => s + x.expectedUsd * chance, 0);
      return sales.length > 0 && expectedUsd > costUsd * MARGIN ? [{ priceWei, chance, sales, costUsd, expectedUsd }] : [];
    });
    let left = Number(this.d.room()) * wei;
    const picked = rungs
      .sort((a, b) => b.expectedUsd / b.costUsd - a.expectedUsd / a.costUsd)
      .filter((r) => r.costUsd <= left && ((left -= r.costUsd), true))
      .sort((a, b) => (a.priceWei > b.priceWei ? -1 : 1));
    const covers = new Map<Target, number>();
    for (const { chance, sales } of picked) for (const { t } of sales) covers.set(t, (covers.get(t) ?? 0) + chance);
    return {
      chain: picked.flatMap(({ priceWei, sales }) => [{ sale: null, priceWei }, ...sales.map(({ t }) => ({ sale: t.plan, priceWei }))]),
      costUsd: picked.reduce((s, r) => s + r.costUsd, 0),
      covers,
    };
  }

  /** What a try would earn on average if it paid exactly what the next update pays. */
  private value(t: Target, block: number): { chance: number; expectedUsd: number; gas: bigint } {
    const all = this.waits.reduce((a, b) => a + b, 0);
    const lands = this.waits.reduce((s, w, i) => s + (w / all) * t.feed.lands(block + i + 1), 0);
    const chance = lands * t.feed.reaches(t.need);
    const profitUsd = this.d.prices.usd(t.plan!.plan.token, t.plan!.profit) ?? 0;
    return { chance, expectedUsd: chance * this.rates.rate("try", 0, undefined, SHARE) * profitUsd, gas: t.plan!.gas };
  }

  /** Healthy Aave loans that one update could take across the line. */
  private choose(): void {
    const next = new Map<string, Target>();
    for (const loan of this.book.hot) {
      if (loan.proto !== "aave" || loan.health <= 1 || loan.debtUsd < MIN_DEBT_USD) continue;
      const held = this.book.weigh(loan.user);
      if (!held) continue;
      let best: { feed: Feed; need: number; p: number } | null = null;
      FEEDS.forEach((f, i) => {
        const feed = this.feeds[i]!;
        const need = moveNeeded(loan.health, held, new Set(f.tokens.map((t) => t.toLowerCase())));
        if (need === null) return;
        const near = Math.abs(need) < WITHIN || Math.abs(need - feed.guess) < 4 * feed.spread;
        const p = feed.reaches(need);
        if (near && (!best || p > best.p)) best = { feed, need, p };
      });
      if (!best) continue;
      const { feed, need } = best as { feed: Feed; need: number };
      const key = loanKey(loan);
      const old = this.targets.get(key);
      if (!old) this.totals.targets++;
      next.set(key, { loan, feed, need, plan: this.assumed?.(loan) ?? old?.plan ?? null, planAt: old?.planAt ?? 0 });
    }
    // The likeliest and largest first. The small constant ranks those that are still far off by size.
    const weight = (t: Target) => (t.feed.reaches(t.need) + 0.001) * t.loan.debtUsd;
    this.targets = new Map([...next].sort(([, a], [, b]) => weight(b) - weight(a)).slice(0, MAX_TARGETS));
  }

  /** Works out the best sale for one target, by pretending inside the call that the price has already moved. */
  private async plan(block: number): Promise<void> {
    if (this.planning || this.assumed) return;
    const due = [...this.targets].find(([, t]) => block >= t.planAt);
    if (!due) return;
    this.planning = true;
    const [key, t] = due;
    const done = (change: Partial<Target>) => Object.assign(this.targets.get(key) ?? {}, change);
    try {
      const f = FEEDS[this.feeds.indexOf(t.feed)]!;
      const takes = aaveTakes(t.loan.user, await this.book.holdingsOf(t.loan.user)).filter((x) => exits(x.collateral, x.token, 1).length > 0);
      const move = 1 + t.need + Math.sign(t.need) * 0.0005;
      const moved = this.d.prices.pretend(f.tokens, move);
      const usd = (o: Outcome) => this.d.prices.usd(o.plan.token, o.profit) ?? 0;
      const sale = takes.length === 0 ? null : await bestTake(this.d.shadow, takes, block, usd, "latest", moved);
      const best = sale && (await this.d.shadow.lighten(sale, block, this.d.prices.rehearse(f.tokens, move)));
      done({ plan: best, planAt: block + (best ? REPLAN : REPLAN_WORTHLESS) });
      this.d.ledger.write({ type: "prepared", block, user: t.loan.user, feed: t.feed.name, health: t.loan.health, need: t.need, profitUsd: best && usd(best), gas: best?.gas });
    } catch (e) {
      done({ planAt: block + REPLAN_ERROR });
      throw e;
    } finally {
      this.planning = false;
    }
  }

  /**
   * Looks at who took Aave loans in a block, and whether we had a try there. While only watching, this is the evidence
   * for whether trying pays: a covered loan is one where our transaction would have been in the race.
   */
  async onTaken(head: Head, us: Address | null): Promise<void> {
    if (!mayHold(head.bloom, ADDR.aavePool, TAKEN)) return;
    const before = new Map(this.book.hot.map((l) => [l.user.toLowerCase(), l.health]));
    const flying = this.tries.filter((t) => t.block < head.number && t.block >= head.number - 2);
    const [logs] = await must(this.d.eventNodes, [
      { method: "eth_getLogs", params: [{ address: ADDR.aavePool, topics: [TAKEN], fromBlock: hex(head.number), toBlock: hex(head.number) }] },
    ]);
    for (const l of logs as Log[]) {
      const user = `0x${l.topics[3]!.slice(26)}`.toLowerCase();
      const word = (i: number) => l.data.slice(2 + i * 64, 2 + (i + 1) * 64);
      const by = `0x${word(2).slice(24)}`.toLowerCase();
      const seized = this.d.prices.usd(`0x${l.topics[1]!.slice(26)}` as Address, BigInt(`0x${word(1)}`)) ?? 0;
      const repaid = this.d.prices.usd(`0x${l.topics[2]!.slice(26)}` as Address, BigInt(`0x${word(0)}`)) ?? 0;
      const mine = flying.filter((t) => t.user === user);
      const won = us !== null && by === us.toLowerCase();
      this.totals.taken++;
      this.totals.takenUsd += seized - repaid;
      if (before.has(user)) this.totals.near++;
      if (mine.length > 0) this.totals.covered++;
      if (won) this.totals.won++;
      const covers = Math.max(0, ...mine.filter((t) => t.real).map((t) => t.covers));
      if (covers > 0) this.rates.record("try", 0, won, undefined, covers);
      this.book.forget(user);
      this.d.ledger.write({
        type: "taken", block: head.number, user, by, bonusUsd: +(seized - repaid).toFixed(4), hash: l.transactionHash,
        health: before.get(user), tries: mine.length, won,
      });
      this.d.log(`taken  aave ${user.slice(0, 10)} for $${(seized - repaid).toFixed(2)} by ${won ? "US" : by.slice(0, 10)}  block ${head.number}, ${mine.length > 0 ? "we were in the race" : before.has(user) ? "watched, no try" : "not watched"}`);
    }
  }
}
