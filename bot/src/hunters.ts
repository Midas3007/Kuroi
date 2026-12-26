import type { Hex } from "viem";
import type { Log } from "./arbs.ts";
import { ADDR } from "./config.ts";
import type { Kyber } from "./kyber.ts";
import type { Ledger } from "./ledger.ts";
import { AAVE_BORROW, aaveTakes, bestTake, loanKey, MORPHO_BORROW, morphoTakes, type Loan, type LoanBook } from "./loans.ts";
import { hex, must } from "./market.ts";
import { exits, type Plan } from "./plan.ts";
import type { Prices } from "./prices.ts";
import { checkRfq, RFQ_ROUTES } from "./rfq.ts";
import type { Endpoint } from "./rpc.ts";
import type { Outcome, Shadow } from "./shadow.ts";
import type { Step } from "./tries.ts";

/** What the hunters need from the running bot. `fire` does nothing while only watching. */
export interface Desk {
  nodes: Endpoint[];
  historyNodes: Endpoint[];
  eventNodes: Endpoint[];
  shadow: Shadow;
  prices: Prices;
  kyber: Kyber;
  ledger: Ledger;
  log: (s: string) => void;
  /** @param prepared The plan was made before the loan crossed its line, and is sent without another check. */
  fire: (kind: "aave" | "morpho" | "rfq", o: Outcome, prepared?: boolean) => Promise<Hex | null>;
  /**
   * Sends liquidations of loans that are still healthy, in this order. null while only watching, "refused" when a limit
   * says no.
   */
  blind: (chain: Step[]) => Promise<Hex | "refused" | null>;
  /** The most MON one such chain may cost now, in wei. */
  room: () => bigint;
  /** The sale prepared for a loan before it crossed its line. */
  prepared?: (l: Loan) => Outcome | null;
  head: () => number;
  /** Told once about each loan that went under and whose collateral can be sold. */
  wentUnder?: (l: Loan) => void;
}

/** Up to this many blocks back, about 10 minutes, any public node has the events. */
const RECENT = 2000;

const usdOf = (d: Desk) => (o: Outcome) => d.prices.usd(o.plan.token, o.profit) ?? 0;

/** Watches every loan near the line and liquidates the ones that cross it. */
export class LiquidationHunter {
  /** Loans that went under while we watched and whose collateral can be sold, and what they were worth. */
  readonly totals = { seen: 0, profitable: 0, usd: 0, sent: 0 };
  private readonly retryAt = new Map<string, { block: number; fails: number }>();
  private readonly known = new Set<string>();
  private counted = new Set<string>();
  private readonly d: Desk;
  private readonly book: LoanBook;
  /** Loans being worked on, and whether they are waiting for Kyber, which can take seconds. */
  private readonly working = new Map<string, "plan" | "kyber">();
  private refreshing = false;
  private catching = false;

  constructor(d: Desk, book: LoanBook) {
    this.d = d;
    this.book = book;
  }

  /** Call with the loans that are under the line in `block`. */
  async onUnder(under: Loan[], block: number): Promise<void> {
    const ready = under
      .filter((l) => !this.working.has(loanKey(l)) && (this.retryAt.get(loanKey(l))?.block ?? 0) <= block)
      .sort((a, b) => b.debtUsd - a.debtUsd);
    // Two at a time keeps one block's work inside one block's time. Those waiting for Kyber do not count.
    const free = 2 - [...this.working.values()].filter((w) => w === "plan").length;
    await Promise.all(
      ready.slice(0, Math.max(0, free)).map(async (l) => {
        this.working.set(loanKey(l), "plan");
        try {
          await this.hunt(l, block);
        } finally {
          this.working.delete(loanKey(l));
        }
      }),
    );
  }

  private async hunt(l: Loan, block: number): Promise<void> {
    const { d } = this;
    const key = loanKey(l);
    const first = !this.known.has(key);
    this.known.add(key);
    const t = Date.now();
    const ahead = d.prepared?.(l);
    const struck = ahead ? await d.fire(l.proto, ahead, true) : null;
    if (struck) {
      this.count(l);
      this.totals.sent++;
      this.retryAt.set(key, { block: block + 4, fails: 0 });
      const usd = usdOf(d)(ahead!);
      d.ledger.write({ type: "loan", block, proto: l.proto, user: l.user, health: l.health, debtUsd: l.debtUsd, profitUsd: usd, gas: ahead!.gas, prepared: true, ms: Date.now() - t, hash: struck });
      return d.log(`loan ${l.proto} ${l.user.slice(0, 10)} owes $${l.debtUsd.toFixed(0)}, prepared for $${usd.toFixed(2)}  block ${block}  sent ${struck}`);
    }
    const takes =
      l.proto === "aave" ? aaveTakes(l.user, await this.book.holdingsOf(l.user)) : morphoTakes(l, await this.book.morphoLoan(l));
    const sellable = takes.filter((x) => exits(x.collateral, x.token, 1).length > 0);
    let best = sellable.length > 0 ? await bestTake(d.shadow, sellable, block, usdOf(d)) : null;
    if (!best && l.proto === "morpho") {
      // Kyber is slow and answers one question at a time, so only one loan waits for it.
      if ([...this.working.values()].includes("kyber")) {
        this.retryAt.set(key, { block: block + 8, fails: this.retryAt.get(key)?.fails ?? 0 });
        return;
      }
      this.working.set(key, "kyber");
      best = await this.viaKyber(l, block);
    }
    // Some loans stay under for good, because nobody buys what backs them. Those are not news.
    const canSell = sellable.length > 0 || best !== null;
    if (canSell) this.count(l);
    const usd = best ? usdOf(d)(best) : 0;
    const hash = best && usd > 0 ? await d.fire(l.proto, best) : null;

    // Try again soon after a send or a near miss, ever more rarely for loans nobody can profit from.
    const fails = best ? 0 : (this.retryAt.get(key)?.fails ?? 0) + 1;
    this.retryAt.set(key, { block: block + (best ? 4 : Math.min(4 * 2 ** fails, 12_000)), fails });
    if (first && best) {
      this.totals.profitable++;
      this.totals.usd += usd;
    }
    if (hash) this.totals.sent++;
    if (!first && !hash) return;
    d.ledger.write({
      type: "loan", block, proto: l.proto, user: l.user, market: l.market?.id, health: l.health, debtUsd: l.debtUsd,
      profitUsd: usd, gas: best?.gas, path: best?.plan.hops.map((h) => h.type), ms: Date.now() - t, hash,
    });
    d.log(`loan ${l.proto} ${l.user.slice(0, 10)} owes $${l.debtUsd.toFixed(0)}, ${canSell ? `worth $${usd.toFixed(2)} to us` : "but nobody buys what backs it"}  block ${block}${hash ? `  sent ${hash}` : ""}`);
  }

  private count(l: Loan): void {
    if (this.counted.has(loanKey(l))) return;
    this.counted.add(loanKey(l));
    this.totals.seen++;
    this.d.wentUnder?.(l);
  }

  /** Collateral with no pool in our table: ask Kyber where to sell it. Slower, but covers any token. */
  private async viaKyber(l: Loan, block: number): Promise<Outcome | null> {
    const { d } = this;
    const m = l.market!;
    const { collateral } = await this.book.morphoLoan(l);
    for (const pct of [100n, 20n]) {
      const seize = (collateral * pct) / 100n;
      const p = await d.kyber.preview(m.collateral, m.loan, seize, { urgent: true, anySource: true }).catch(() => null);
      const hop = p && (await d.kyber.firm(p, d.shadow.taker).catch(() => null));
      if (!hop) continue;
      const plan: Plan = { body: { kind: "morpho", id: m.id, user: l.user, seize, shares: 0n, direct: true }, token: m.loan, amount: 0n, hops: [hop] };
      const [o] = await d.shadow.run([plan], block);
      if (o?.ok) return o;
    }
    return null;
  }

  /** Picks up new borrowers and re-ranks every loan. Call every minute or so. */
  async refresh(block: number): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      await this.book.refresh();
      const hot = new Set(this.book.hot.map(loanKey));
      this.counted = new Set([...this.counted].filter((k) => hot.has(k)));
      for (const k of this.known) if (!hot.has(k)) this.known.delete(k);
      for (const [k, v] of this.retryAt) if (v.block < block - 12_000) this.retryAt.delete(k);
    } finally {
      this.refreshing = false;
    }
  }

  /** Reads Borrow events up to `to`. After a long time away this takes several passes. */
  async catchUp(to: number): Promise<void> {
    if (this.catching || to <= this.book.block) return;
    this.catching = true;
    try {
      while (this.book.block < to) {
        const recent = to - this.book.block <= RECENT;
        const step = recent ? 100 : 1000;
        const ranges: [number, number][] = [];
        for (let b = this.book.block + 1; b <= to && ranges.length < 40; b += step) ranges.push([b, Math.min(b + step - 1, to)]);
        const end = ranges.at(-1)![1];
        const logs = await must(
          recent ? this.d.eventNodes : this.d.historyNodes,
          ranges.map(([a, b]) => ({
            method: "eth_getLogs",
            params: [{ address: [ADDR.aavePool, ADDR.morpho], topics: [[AAVE_BORROW, MORPHO_BORROW]], fromBlock: hex(a), toBlock: hex(b) }],
          })),
          { batchSize: 1 },
        );
        this.book.ingest(logs.flat() as Log[], end);
      }
    } finally {
      this.catching = false;
    }
  }
}

/** Asks Kyber for a price on each pair in turn and compares it with Kuru and Uniswap v4. */
export class RfqHunter {
  readonly totals = { checks: 0, failed: 0, above: 0, profitable: 0, usd: 0, sent: 0, best: new Map<string, number>() };
  private stopped = false;
  private readonly d: Desk;
  private readonly sizes: number[];

  constructor(d: Desk, maxTradeUsd: number) {
    this.d = d;
    this.sizes = [Math.min(300, maxTradeUsd), Math.min(2000, maxTradeUsd)].filter((x, i, a) => a.indexOf(x) === i);
  }

  stop(): void {
    this.stopped = true;
  }

  /** @param wanted While this says no, nothing is asked. */
  async run(wanted: () => boolean = () => true): Promise<void> {
    const jobs = this.sizes.flatMap((size) => RFQ_ROUTES.flatMap((r) => [true, false].map((quoteFirst) => ({ r, quoteFirst, size }))));
    for (let i = 0; !this.stopped; i = (i + 1) % jobs.length) {
      if (!wanted()) {
        await new Promise((ok) => setTimeout(ok, 1000));
        continue;
      }
      const job = jobs[i]!;
      try {
        await this.check(job.r, job.quoteFirst, job.size);
      } catch (e) {
        this.totals.failed++;
        this.d.ledger.write({ type: "error", where: "rfq", message: String(e).slice(0, 200) });
      }
      const wait = this.d.kyber.pausedUntil - Date.now();
      await new Promise((ok) => setTimeout(ok, Math.max(wait, 50)));
    }
  }

  private async check(r: (typeof RFQ_ROUTES)[number], quoteFirst: boolean, size: number): Promise<void> {
    const { d, totals } = this;
    const x = await checkRfq(d.nodes, d.kyber, d.shadow, r, quoteFirst, size, d.head);
    if (!x) return void totals.failed++;
    totals.checks++;
    const name = `${r.name} ${quoteFirst ? "quote>dex" : "dex>quote"}`;
    totals.best.set(name, Math.max(totals.best.get(name) ?? -Infinity, x.edgeBps));
    const usd = x.outcome?.ok ? usdOf(d)(x.outcome) : 0;
    const hash = usd > 0 ? await d.fire("rfq", x.outcome!) : null;
    if (x.edgeBps > 0) totals.above++;
    if (usd > 0) {
      totals.profitable++;
      totals.usd += usd;
      d.log(`rfq  ${name} via ${x.venue}  $${usd.toFixed(4)} on $${size}${hash ? `  sent ${hash}` : ""}`);
    }
    if (hash) totals.sent++;
    d.ledger.write({
      type: "rfq", block: d.head(), route: r.name, quoteFirst, size, venue: x.venue, bps: Number(x.edgeBps.toFixed(2)),
      ...(x.outcome && { ok: x.outcome.ok, usd, gas: x.outcome.gas, reason: x.outcome.reason }), ...(hash && { hash }),
    });
  }
}
