import { decodeFunctionResult, encodeFunctionData, keccak256, toEventSelector, type AccessList, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { accessList } from "./access.ts";
import type { Log } from "./arbs.ts";
import { chooseBid, LADDER, LIQUIDATION_LADDER, WinRates } from "./bid.ts";
import { ADDR, CHAIN_ID, ROUTES } from "./config.ts";
import { BID_GAS, chooseTop, encodeBid, GAP_BIDS, LOAN_BIDS } from "./fastlane.ts";
import { kuroiAbi } from "./generated/kuroi.ts";
import { CHAIN_WEI, MARKER_GAS } from "./ladder.ts";
import type { Ledger } from "./ledger.ts";
import type { Snapshot } from "./lens.ts";
import { hex, must } from "./market.ts";
import { encodePlan } from "./plan.ts";
import type { Prices } from "./prices.ts";
import { Nonces, type Pending } from "./nonce.ts";
import { fastest, RpcRefused, type Endpoint } from "./rpc.ts";
import type { Safety } from "./safety.ts";
import type { LiveSettings } from "./settings.ts";
import type { Outcome } from "./shadow.ts";
import type { SwitchName } from "./switches.ts";
import { encodeTrade } from "./trade.ts";
import type { Step } from "./tries.ts";

const abi = kuroiAbi;
const PROFIT = toEventSelector("event Profit(address indexed token, uint256 amount)");
/** Part of the profit that was sold to pay for a bid. */
const BID = toEventSelector("event Bid(address indexed token, uint256 sold, uint256 bid)");

/** Blocks after the one we read in which the trade may still run. A transaction lands 1-3 blocks later. */
const LIFETIME = 3;
/** Blocks to wait for a transaction before replacing it, and before replacing the replacement. */
const STUCK_AFTER = 8;
const GIVE_UP_AFTER = 60;
/** On top of an estimate, for small changes before we land. */
const GAS_MARGIN_PCT = 108n;
/**
 * On top of the gas used with an access list. A nested call only gets 63/64 of what is left, which takes 2%. And when the
 * book moves first, the trade reads storage that is not on the list, at full price: with a list 5 minutes old it needed up to
 * 12% more. Room costs little without a tip, and running out loses a trade that was won.
 */
const LISTED_MARGIN_PCT = 125n;
/**
 * On top of that for a list made before there was a gap. That trade stops as soon as it sees it would lose money, and a real gap
 * reaches further into the book. On a real $6 gap the losing trade used 296,000 and the winning one 676,000, on the same list.
 */
const UNFINISHED_GAS = 700_000n;
/** Blocks between two rounds of making lists, one pair and direction at a time: each list is about 5 minutes old at most. */
const LIST_EVERY = 70;
/** Size of the trade a list is made for, in USDC units. Large enough to touch what a typical gap does. */
const LIST_SIZE = 1_000_000_000n;
/** Monad's cap on gas spend in flight, once an account already has a transaction in the last 3 blocks. */
const RESERVE_WEI = 10n * 10n ** 18n;
const RESERVE_BLOCKS = 3;
/** A gap whose test run failed is left alone for this many blocks, doubling up to the second number. */
const COOL_OFF = [2, 256] as const;

/** How often, and how far apart, busy nodes are asked about something that is not urgent. */
const ERRAND_ASKS = 10;
const ERRAND_WAIT_MS = 1000;

/** What a bid pays per gas on top of the base fee. Its place in the auction does not depend on it. */
const AUCTION_TIP = 2n * 10n ** 9n;

const NOT_WORTH_IT = "not worth the gas";

/** Arbitrage runs one at a time and each loan runs one at a time, but they never wait for each other. */
type Lane = "arb" | "try" | "payout" | `loan:${string}`;

interface Sent extends Pending {
  lane: Lane;
  hashes: Hex[];
  route: string;
  rung: number;
  costWei: bigint;
  /** Sent as a bid in FastLane's auction. One that loses still counts as a transaction that worked. */
  auction: boolean;
  /** Nothing else was in flight when it was sent, so Monad does not count it towards the 10 MON. */
  first: boolean;
  maxFeeWei: bigint;
  tipWei: bigint;
  /** Block in which we last tried to replace it. */
  cancelledAt: number | null;
  /** Told what became of it. null when it failed or was replaced. */
  done?: (r: Receipt | null) => void;
}

interface Order {
  lane: Lane;
  /** Default is the trading contract. */
  to?: Address;
  done?: (r: Receipt | null) => void;
  route: string;
  rung: number;
  block: number;
  data: Hex;
  /** Storage the transaction will touch, which makes it cheaper. */
  list?: AccessList;
  auction?: boolean;
  gasLimit: bigint;
  /** Charged per gas: base fee and tip together, as far as we know now. */
  priceWei: bigint;
  tipWei: bigint;
  maxFeeWei: bigint;
  /** Extra fields for the log. */
  note: object;
}

interface Fate {
  accepted: boolean;
  hash: Hex;
  errors: string[];
}

interface Receipt {
  transactionHash: Hex;
  status: Hex;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  logs: Log[];
}

export interface Landed {
  lane: "trade" | "try" | "payout";
  route: string;
  won: boolean;
  blocksWaited: number;
  grossUsd: number;
  feeUsd: number;
}

export interface EngineDeps {
  live: LiveSettings;
  account: PrivateKeyAccount;
  nodes: Endpoint[];
  /** An optional private node, used only for the last check before a trade. The send reaches it through `sendNodes`. */
  privateNode?: Endpoint | null;
  /** Every way out: a transaction goes to all of them at once. */
  sendNodes: Pick<Endpoint, "batch">[];
  prices: Pick<Prices, "usd" | "monUsd">;
  safety: Safety;
  ledger: Ledger;
  rates: WinRates;
  saveRates: (r: WinRates) => void;
  onLanded?: (r: Landed) => void;
  /** Why a person does not want this kind of trade now, or null. Asked again right before each one is sent. */
  refuse?: (kind: SwitchName) => string | null;
  chainId?: number;
}

/** Turns gaps, loans and forecasts into transactions. Holds the only code in the bot that signs anything. */
export class Engine {
  private readonly d: EngineDeps;
  private readonly nonces: Nonces<Sent>;
  private readonly enabled = new Set<number>();
  /** Whether the contract can bid in FastLane's auction. Those deployed before 26 December 2026 cannot. */
  auctions = false;
  /** Why the last opportunity was not sent, or "" if the last snapshot had none. */
  lastSkip = "";
  /** How long after the block it answers the last trade left, in ms. */
  lastSendMs = 0;
  /** When the newest block arrived. */
  private seenAt = 0;
  /** Lanes with a transaction being prepared. */
  private readonly busy = new Set<Lane>();
  private readonly coolOff = new Map<string, { until: number; wait: number }>();
  /** Gas lists and limits made ahead of time, by route and direction. */
  private readonly ready = new Map<string, { list: AccessList; gas: bigint }>();
  /** What was sent lately, for the 10 MON limit. */
  private recent: Sent[] = [];
  private settling = false;
  private balance = 0n;
  private baseFee = 100n * 10n ** 9n;
  private block = 0;

  private constructor(d: EngineDeps, nonce: number) {
    this.d = d;
    this.nonces = new Nonces(nonce);
  }

  /** Refuses to start unless the chain agrees with the settings. */
  static async create(d: EngineDeps): Promise<Engine> {
    const to = d.live.contract;
    const me = d.account.address;
    const read = (functionName: "owner" | "executor" | "routes", args?: [bigint]) => ({
      method: "eth_call",
      params: [{ to, data: encodeFunctionData({ abi, functionName, args } as never) }, "latest"],
    });
    const [chain, code, latest, pending, balance, owner, executor, ...routes] = await must(d.nodes, [
      { method: "eth_chainId", params: [] },
      { method: "eth_getCode", params: [to, "latest"] },
      { method: "eth_getTransactionCount", params: [me, "latest"] },
      { method: "eth_getTransactionCount", params: [me, "pending"] },
      { method: "eth_getBalance", params: [me, "latest"] },
      read("owner"),
      read("executor"),
      ...ROUTES.map((_, i) => read("routes", [BigInt(i)])),
    ]);
    const addr = (fn: "owner" | "executor", data: Hex) => decodeFunctionResult({ abi, functionName: fn, data }).toLowerCase();
    if (Number(chain) !== (d.chainId ?? CHAIN_ID)) throw new Error(`wrong chain: ${Number(chain)}`);
    if (code === "0x") throw new Error("no contract at KUROI_CONTRACT");
    if (addr("executor", executor) !== me.toLowerCase()) throw new Error("this key is not the contract's executor");
    if (addr("owner", owner) === me.toLowerCase()) throw new Error("owner and executor must be different keys");
    if (Number(pending) > Number(latest)) throw new Error("this key has transactions waiting; let them finish first");

    const e = new Engine(d, Number(latest));
    e.balance = BigInt(balance);
    const call = { to, data: encodeFunctionData({ abi, functionName: "fastLane" }) };
    const auction = await fastest(d.nodes, { method: "eth_call", params: [call, "latest"] }).catch((err: Error) => {
      if (/revert/i.test(err.message)) return null;
      throw err;
    });
    e.auctions = typeof auction === "string" && decodeFunctionResult({ abi, functionName: "fastLane", data: auction as Hex }).toLowerCase() === ADDR.fastLane.toLowerCase();
    routes.forEach((data: Hex, i) => {
      const on = decodeFunctionResult({ abi, functionName: "routes", data });
      const want = ROUTES[i]!;
      const same =
        on.market.toLowerCase() === want.market.toLowerCase() &&
        on.base.toLowerCase() === want.base.toLowerCase() &&
        on.wrapper.toLowerCase() === want.wrapper.toLowerCase() &&
        on.fee === want.key.fee &&
        on.tickSpacing === want.key.tickSpacing;
      if (same) e.enabled.add(i);
      else if (on.market !== ADDR.native) throw new Error(`route ${i} on chain is not ${want.name}`);
    });
    if (e.enabled.size === 0) throw new Error("the contract has no routes; the owner must add them");
    return e;
  }

  /** True while a transaction is in flight or being prepared. */
  get idle(): boolean {
    return this.busy.size === 0 && this.nonces.pending.size === 0;
  }

  /** MON in the bot's wallet that is not promised to anything. */
  get mon(): number {
    return Number(this.balance - this.waiting()) / 1e18;
  }

  private free(lane: Lane): boolean {
    return !this.busy.has(lane) && ![...this.nonces.pending.values()].some((p) => p.lane === lane);
  }

  get routeNames(): string[] {
    return [...this.enabled].map((i) => ROUTES[i]!.name);
  }

  /**
   * Makes the gas list of one route and direction, so that a gap there can be answered without asking a node again. Call on
   * every block: it takes the next one when it is time.
   */
  async prepare(block: number): Promise<void> {
    const all = [...this.enabled].flatMap((id) => [{ id, kuruFirst: true }, { id, kuruFirst: false }]);
    // After a start there is nothing yet, so the first round goes quicker.
    const every = this.ready.size < all.length ? 5 : LIST_EVERY;
    if (block % every !== 0) return;
    const { id, kuruFirst } = all[Math.floor(block / every) % all.length]!;
    const key = `${id}:${kuruFirst}`;
    const cap = BigInt(Math.floor(this.d.live.maxTradeUsd * 1e6));
    const data = encodeTrade({ routeId: id, kuruFirst, amountIn: LIST_SIZE < cap ? LIST_SIZE : cap, minProfit: 1n, deadline: block + 1000 });
    const tx = { from: this.d.account.address, to: this.d.live.contract, data };
    const { list, gas } = await accessList(this.d.nodes, tx, { hedgeMs: 400, timeoutMs: 4000, evenIfReverted: true });
    this.ready.set(key, { list, gas: (gas * LISTED_MARGIN_PCT) / 100n + UNFINISHED_GAS });
  }

  /**
   * Call with every fresh snapshot. Returns the transaction hash if one was sent.
   * @param at When the block arrived.
   */
  async onSnapshot(s: Snapshot, baseFeeWei: bigint, at = Date.now()): Promise<Hex | null> {
    this.seenAt = at;
    this.baseFee = baseFeeWei;
    this.lastSkip = this.d.refuse?.("dex") ?? (this.free("arb") ? "" : "the last trade has not landed yet");
    if (this.lastSkip) return null;
    const key = (g: { id: number; kuruFirst: boolean }) => `${g.id}:${g.kuruFirst}`;
    const gaps = s.routes
      .flatMap((r, id) => r.sides.map((side, d) => ({ id, kuruFirst: d === 0, side })))
      .filter((g) => this.enabled.has(g.id) && g.side.bestProfit > 0n && (this.coolOff.get(key(g))?.until ?? 0) <= s.block)
      .sort((a, b) => Number(b.side.bestProfit - a.side.bestProfit));
    if (gaps.length === 0) return null;
    this.busy.add("arb");
    try {
      // A gap can look good and still fail, block after block. The next one must get its turn.
      for (const g of gaps.slice(0, 3)) {
        const r = await this.tryTrade(g, s.block, baseFeeWei);
        if (r !== "failed") {
          if (!this.ready.has(key(g))) this.coolOff.delete(key(g));
          if (r === "small") continue;
          return r;
        }
        this.rest(key(g), s.block);
      }
      return null;
    } finally {
      this.busy.delete("arb");
    }
  }

  /** Runs a trade that has already left on the block it was meant for. */
  private async wasReal(key: string, tx: object, block: number): Promise<void> {
    try {
      await this.simulate(tx, block);
      this.coolOff.delete(key);
    } catch (e) {
      if (/revert|out of gas/i.test((e as Error).message)) this.rest(key, block);
    }
  }

  /** Leaves a gap alone for a while, longer each time in a row. */
  private rest(key: string, block: number): void {
    const wait = Math.min((this.coolOff.get(key)?.wait ?? COOL_OFF[0] / 2) * 2, COOL_OFF[1]);
    this.coolOff.set(key, { until: block + wait, wait });
  }

  private skip(block: number, route: string, why: string, extra: object = {}): null {
    this.lastSkip = why;
    this.d.ledger.write({ type: "skip", block, route, why, ...extra });
    return null;
  }

  private async tryTrade(
    g: { id: number; kuruFirst: boolean; side: { bestIn: bigint; bestProfit: bigint } },
    block: number,
    baseFeeWei: bigint,
  ): Promise<Hex | null | "failed" | "small"> {
    const { live, account } = this.d;
    const route = ROUTES[g.id]!.name;
    const cap = BigInt(Math.floor(live.maxTradeUsd * 1e6));
    const amountIn = g.side.bestIn < cap ? g.side.bestIn : cap;
    // A losing transaction costs as much as a winning one, so once included any profit beats a revert.
    const data = encodeTrade({ routeId: g.id, kuruFirst: g.kuruFirst, amountIn, minProfit: 1n, deadline: block + LIFETIME });
    const tx = { from: account.address, to: live.contract, data };

    // To be in the next block, a transaction has to leave within about 120 ms of this one, and asking a node again takes half of
    // that. The prices are from this very block, so with a list at hand the trade goes out unchecked. Being wrong costs a
    // tenth of a cent, and the check that runs meanwhile keeps a gap that is not real from being tried again and again.
    const key = `${g.id}:${g.kuruFirst}`;
    const ready = this.ready.get(key);
    if (ready && amountIn === g.side.bestIn) {
      const usd = Number(g.side.bestProfit) / 1e6;
      const hash = await this.bidAndSend("dex", "arb", route, block, data, ready.gas, baseFeeWei, usd, { token: ADDR.usdc, amount: g.side.bestProfit }, live.maxFeeUsd, ready.list);
      if (hash) void this.wasReal(key, tx, block);
      return hash ?? (this.lastSkip === NOT_WORTH_IT ? "small" : null);
    }

    // A gap often lasts a single block, so everything still unknown is asked at once.
    const always = this.d.privateNode;
    const [run, access] = await Promise.allSettled([this.simulate(tx), accessList(this.d.nodes, tx, { always })]);
    let gasLimit: bigint;
    let list: AccessList | undefined;
    try {
      if (run.status === "rejected") throw run.reason;
      if (access.status === "fulfilled") {
        list = access.value.list;
        gasLimit = (access.value.gas * LISTED_MARGIN_PCT) / 100n;
      } else {
        // Without a list the trade costs twice as much gas, but that can still be worth it.
        const est = await fastest(this.d.nodes, { method: "eth_estimateGas", params: [tx] }, { always });
        gasLimit = (BigInt(est as Hex) * GAS_MARGIN_PCT) / 100n;
      }
    } catch (e) {
      const reason = (e as Error).message.slice(0, 160);
      this.skip(block, route, "simulation failed", { reason });
      // A slow node says nothing about the gap, and by now it is too late for another one.
      return /revert|out of gas/i.test(reason) ? "failed" : null;
    }

    const gapUsd = Number(run.value) / 1e6;
    const hash = await this.bidAndSend("dex", "arb", route, block, data, gasLimit, baseFeeWei, gapUsd, { token: ADDR.usdc, amount: run.value }, live.maxFeeUsd, list);
    return hash ?? (this.lastSkip === NOT_WORTH_IT ? "small" : null);
  }

  /**
   * Fires a plan: a liquidation, or an arbitrage against a signed quote.
   * @param prepared The plan was made before the loan crossed its line, so it is sent at once. Checking it first would
   *        cost a third of a block, and being wrong costs a fifth of a cent.
   */
  async onOutcome(kind: "aave" | "morpho" | "rfq", o: Outcome, block: number, baseFeeWei: bigint, prepared = false): Promise<Hex | null> {
    this.baseFee = baseFeeWei;
    const lane: Lane = kind === "rfq" || o.plan.body.kind === "swap" ? "arb" : `loan:${o.plan.body.user.toLowerCase()}`;
    if (this.d.refuse?.(kind === "rfq" ? "rfq" : "liquidations") || !this.free(lane)) return null;
    this.busy.add(lane);
    try {
      const { live, account, prices } = this.d;
      const data = encodePlan(o.plan, block + LIFETIME);
      // Once more on the real contract with the real key and the exact gas limit, against the newest state.
      const profit = prepared
        ? o.profit
        : await this.simulate({ from: account.address, to: live.contract, data, gas: hex(o.gas) }).catch((e: Error) => e);
      if (profit instanceof Error) return this.skip(block, kind, "simulation failed", { reason: profit.message.slice(0, 160) });
      const gapUsd = prices.usd(o.plan.token, profit);
      if (gapUsd === null) return this.skip(block, kind, "no price for the profit token");
      return await this.bidAndSend(
        kind === "rfq" ? "rfq" : "liquidations", lane, kind, block, data, o.gas, baseFeeWei, gapUsd,
        { token: o.plan.token, amount: profit },
        kind === "rfq" ? live.maxFeeUsd : live.maxLiquidationFeeUsd,
        o.list,
      );
    } finally {
      this.busy.delete(lane);
    }
  }

  /**
   * Sends liquidations of loans that are still healthy, hoping a price update lands in front of one in the same block, see
   * `ladder.ts`. Nearly all of these fail, so they are cheap, unchecked and paid from their own budget. All or nothing: the
   * later ones cannot land without the earlier ones.
   */
  async onForecast(chain: Step[], block: number): Promise<Hex | null> {
    const cost = (x: Step) => (x.sale?.gas ?? MARKER_GAS) * x.priceWei;
    const costWei = chain.reduce((sum, x) => sum + cost(x), 0n);
    const refused = this.d.refuse?.("tries") ?? this.d.safety.refuseTry(this.usd(costWei + this.trying())) ?? this.overBudget(costWei, block);
    if (refused) {
      this.lastSkip = refused;
      return null;
    }
    // Price updates pay a fixed total per gas. So do we: the tip is whatever the base fee leaves of it.
    const hashes = await this.sendAll(
      chain.map((x) => ({
        lane: "try", route: x.sale ? "try" : "marker", rung: 0, block, priceWei: x.priceWei, tipWei: x.priceWei, maxFeeWei: x.priceWei,
        ...(x.sale
          ? { data: encodePlan(x.sale.plan, block + LIFETIME), list: x.sale.list, gasLimit: x.sale.gas }
          : { to: this.d.account.address, data: "0x" as Hex, gasLimit: MARKER_GAS }),
        note: { feeUsd: this.usd(cost(x)) },
      })),
    );
    return hashes.findLast((h) => h !== null) ?? null;
  }

  /** The most a chain of tries may cost now, in wei. */
  tryRoom(): bigint {
    if (!(this.d.prices.monUsd > 0)) return 0n;
    const budget = BigInt(Math.max(0, Math.floor((this.d.safety.leftForTriesUsd() / this.d.prices.monUsd) * 1e9))) * 10n ** 9n;
    const spare = this.balance - this.waiting() - BigInt(Math.floor(this.d.live.minBalanceMon * 1e18));
    const room = [budget - this.trying(), spare, RESERVE_WEI - this.inFlight(this.block), CHAIN_WEI].reduce((a, b) => (a < b ? a : b));
    return room > 0n ? room : 0n;
  }

  /** Cost of the tries that have not landed. Their budget is only charged once they do. */
  private trying(): bigint {
    return [...this.nonces.pending.values()].reduce((sum, p) => sum + (p.lane === "try" ? p.costWei : 0n), 0n);
  }

  /**
   * Sends something that is not a trade, such as a payout, and waits for its receipt. null when it failed. It shares the
   * nonces and limits of the trades, so it can never collide with one.
   */
  async errand(to: Address, data: Hex): Promise<Receipt | null> {
    const { account, nodes, safety } = this.d;
    if (!this.free("payout")) return null;
    this.busy.add("payout");
    try {
      let est: unknown;
      for (let i = 1; est === undefined; i++) {
        try {
          est = await fastest(nodes, { method: "eth_estimateGas", params: [{ from: account.address, to, data }] });
        } catch (e) {
          // Busy nodes are common, and this is in no hurry. Only an answer that it would fail is final.
          if (i === ERRAND_ASKS || /revert/i.test((e as Error).message)) throw e;
          await new Promise((ok) => setTimeout(ok, ERRAND_WAIT_MS));
        }
      }
      const gasLimit = (BigInt(est as Hex) * GAS_MARGIN_PCT) / 100n;
      const tipWei = 2n * 10n ** 9n;
      const priceWei = this.baseFee + tipWei;
      const refused = safety.refuse(this.usd(gasLimit * priceWei), false) ?? this.overBudget(gasLimit * priceWei, this.block);
      if (refused) return this.skip(this.block, "payout", refused);
      return await new Promise<Receipt | null>((done, fail) => {
        this.send({
          lane: "payout", to, done, route: "payout", rung: 0, block: this.block, data, gasLimit, priceWei, tipWei,
          maxFeeWei: this.baseFee * 2n + tipWei, note: {},
        }).catch(fail);
      });
    } catch (e) {
      return this.skip(this.block, "payout", "failed", { reason: (e as Error).message.slice(0, 160) });
    } finally {
      this.busy.delete("payout");
    }
  }

  private usd(wei: bigint): number {
    return (Number(wei) / 1e18) * this.d.prices.monUsd;
  }

  private async bidAndSend(
    strategy: SwitchName, lane: Lane, route: string, block: number, data: Hex, gasLimit: bigint, baseFeeWei: bigint, gapUsd: number, profit: { token: Address; amount: bigint },
    cap: number, list?: AccessList,
  ): Promise<Hex | null> {
    const { live, safety, rates, prices } = this.d;
    const rests = lane === "arb";
    const spare = this.usd(this.balance - this.waiting()) - live.minBalanceMon * prices.monUsd;
    // A liquidation does not wait for the 10 MON limit to clear. It bids what still fits, which is far above what others pay.
    const room = rests || this.alone(block) ? Infinity : this.usd(RESERVE_WEI - this.inFlight(block));
    // The limit is shared by every strategy, so one bid can use at most what is left of it.
    const limits = { maxFeeUsd: Math.min(cap, spare, safety.leftUsd(), room), minExpectedUsd: live.minExpectedUsd };
    // Nothing is awaited from here to the send, so a pause can only miss a transaction that has already left.
    const refusedAnyway = this.d.refuse?.(strategy) ?? safety.refuse(0, rests);
    if (refusedAnyway) return this.skip(block, route, refusedAnyway, { gapUsd });
    const minFeeUsd = this.usd(gasLimit * baseFeeWei);
    if (minFeeUsd > spare) return this.skip(block, route, "MON balance too low", { gapUsd });
    if (minFeeUsd > safety.leftUsd()) return this.skip(block, route, "would pass the daily loss limit", { gapUsd });
    const about = { gapUsd, gasLimit, baseFeeWei, monUsd: prices.monUsd };
    const bid = chooseBid({ route, ...about }, rates, limits, rests ? LADDER : LIQUIDATION_LADDER);
    if (this.auctions) {
      const name = `${route} auction`;
      const ladder = rests ? GAP_BIDS : LOAN_BIDS;
      const top = chooseTop({ route: name, ...about, tipWei: AUCTION_TIP }, rates, limits, ladder);
      const deadline = block + LIFETIME;
      const wrapped = top && top.expectedUsd > (bid?.expectedUsd ?? 0) && encodeBid({
        contract: live.contract, call: data, token: profit.token, profit: profit.amount, share: ladder[top.rung]!.share,
        bidWei: BigInt(Math.floor((top.bidUsd / prices.monUsd) * 1e9)) * 10n ** 9n, deadline,
      });
      if (wrapped) {
        const [gas, priceWei] = [gasLimit + BID_GAS, baseFeeWei + AUCTION_TIP];
        // Losing auctions is normal and only costs gas, so they do not count towards a losing streak.
        const refused = safety.refuse(top.feeUsd, rests) ?? this.overBudget(gas * priceWei, block);
        if (refused) return this.skip(block, name, refused, { gapUsd, feeUsd: top.feeUsd });
        return this.send({
          lane, route: name, rung: top.rung, block, to: ADDR.fastLane, data: wrapped, list, gasLimit: gas, priceWei, tipWei: AUCTION_TIP,
          auction: true, maxFeeWei: (baseFeeWei * 5n) / 4n + AUCTION_TIP, note: { gapUsd, ...top },
        });
      }
    }
    if (!bid) return this.skip(block, route, NOT_WORTH_IT, { gapUsd });
    const priceWei = baseFeeWei + bid.tipWei;
    const refused = safety.refuse(bid.feeUsd, rests) ?? this.overBudget(gasLimit * priceWei, block);
    if (refused) return this.skip(block, route, refused, { gapUsd, feeUsd: bid.feeUsd });
    return this.send({
      lane, route, rung: bid.rung, block, data, list, gasLimit, priceWei, tipWei: bid.tipWei,
      // The base fee can climb a little before we land; we are charged base + tip, not this ceiling.
      maxFeeWei: (baseFeeWei * 5n) / 4n + bid.tipWei,
      note: { gapUsd, ...bid },
    });
  }

  /** Runs the transaction. Returns the profit; throws if it would revert. */
  private async simulate(tx: object, block?: number): Promise<bigint> {
    const r = await fastest(this.d.nodes, { method: "eth_call", params: [tx, block === undefined ? "latest" : hex(block)] }, { always: this.d.privateNode });
    return BigInt(r as Hex);
  }

  /** Cost of everything sent and not yet booked. */
  private waiting(): bigint {
    return [...this.nonces.pending.values()].reduce((sum, p) => sum + p.costWei, 0n);
  }

  /**
   * What Monad counts against the 10 MON: everything sent in the last few blocks or still waiting, except a transaction
   * that had the wallet to itself when it was sent.
   */
  private inFlight(block: number): bigint {
    this.recent = this.recent.filter((x) => block - x.sentBlock <= 2 * RESERVE_BLOCKS);
    const counted = new Set([...this.recent.filter((x) => block - x.sentBlock <= RESERVE_BLOCKS), ...this.nonces.pending.values()]);
    return [...counted].reduce((sum, x) => sum + (x.first ? 0n : x.costWei), 0n);
  }

  /** Whether nothing of ours can still be in flight. Twice the limit's blocks, as landing takes up to three. */
  private alone(block: number): boolean {
    return this.nonces.pending.size === 0 && !this.recent.some((x) => block - x.sentBlock <= 2 * RESERVE_BLOCKS);
  }

  private overBudget(costWei: bigint, block: number): string | null {
    const floor = BigInt(Math.floor(this.d.live.minBalanceMon * 1e18));
    if (this.balance - this.waiting() < floor + costWei) return "MON balance too low";
    return !this.alone(block) && this.inFlight(block) + costWei > RESERVE_WEI ? "over Monad's 10 MON in-flight limit" : null;
  }

  private async send(o: Order): Promise<Hex | null> {
    return (await this.sendAll([o]))[0]!;
  }

  /** Sends transactions that must land in this order. Returns their hashes, with null for each that every node refused. */
  private async sendAll(orders: Order[]): Promise<(Hex | null)[]> {
    // Nonces are taken before anything is awaited, so that two transactions sent together never share one.
    const all = orders.map((o) => {
      const sent: Sent = {
        nonce: this.nonces.peek(), sentBlock: o.block, lane: o.lane, hashes: [], route: o.route, rung: o.rung,
        costWei: o.gasLimit * o.priceWei, first: this.alone(o.block), maxFeeWei: o.maxFeeWei, tipWei: o.tipWei, cancelledAt: null,
        done: o.done, auction: o.auction ?? false,
      };
      this.nonces.add(sent);
      this.recent.push(sent);
      return { o, sent };
    });
    const raws = await Promise.all(
      all.map(({ o, sent }) =>
        this.d.account.signTransaction({
          type: "eip1559",
          chainId: this.d.chainId ?? CHAIN_ID,
          nonce: sent.nonce,
          to: o.to ?? this.d.live.contract,
          data: o.data,
          accessList: o.list,
          gas: o.gasLimit,
          maxPriorityFeePerGas: o.tipWei,
          maxFeePerGas: o.maxFeeWei,
        }),
      ),
    );
    const ms = Date.now() - this.seenAt;
    const fates = await this.broadcastAll(raws);
    const hashes: (Hex | null)[] = [];
    // Last first, as a nonce is only free again when nothing behind it is in use.
    for (let i = all.length - 1; i >= 0; i--) {
      const { o, sent } = all[i]!;
      const { accepted, hash, errors } = fates[i]!;
      if (accepted) {
        sent.hashes.push(hash);
        this.d.ledger.write({ type: "sent", block: o.block, route: o.route, hash, nonce: sent.nonce, gasLimit: o.gasLimit, ...(o.lane === "arb" && { ms }), ...o.note });
        if (o.lane === "arb") this.lastSendMs = ms;
      } else {
        // With a later transaction behind it, the nonce has to be used: replace it at the next block.
        if (!this.nonces.release(sent.nonce)) {
          sent.hashes.push(hash);
          sent.sentBlock = o.block - STUCK_AFTER;
        } else o.done?.(null);
        this.skip(o.block, o.route, "every node refused it", { errors });
      }
      hashes[i] = accepted ? hash : null;
    }
    return hashes;
  }

  private async broadcast(raw: Hex): Promise<Fate> {
    return (await this.broadcastAll([raw]))[0]!;
  }

  /**
   * Sends to every node at once, in one request each. A node that never answered may still have passed them on, so that
   * counts as accepted.
   */
  private async broadcastAll(raws: Hex[]): Promise<Fate[]> {
    const fates = raws.map((raw) => ({ accepted: false, hash: keccak256(raw), errors: [] as string[] }));
    await Promise.all(
      this.d.sendNodes.map(async (n) => {
        try {
          const answers = await n.batch(raws.map((raw) => ({ method: "eth_sendRawTransaction", params: [raw] })), 3000);
          fates.forEach((f, i) => {
            const error = answers[i]?.error;
            if (!error || /already known|already exists/i.test(error.message)) f.accepted = true;
            else f.errors.push(error.message.slice(0, 120));
          });
        } catch (e) {
          for (const f of fates) {
            if (e instanceof RpcRefused) f.errors.push(e.message);
            else f.accepted = true;
          }
        }
      }),
    );
    return fates;
  }

  /** Call on every new block. Books results and unblocks a stuck nonce. */
  async onHead(block: number, baseFeeWei?: bigint): Promise<void> {
    if (baseFeeWei) this.baseFee = baseFeeWei;
    this.block = block;
    if (this.settling) return;
    this.settling = true;
    try {
      const all = [...this.nonces.pending.values()].filter((p) => p.hashes.length > 0);
      if (all.length > 0) {
        // One question tells which have landed, however many are waiting.
        const [count] = await must(this.d.nodes, [
          { method: "eth_getTransactionCount", params: [this.d.account.address, "latest"] },
        ]);
        const landed = all.filter((p) => p.nonce < Number(count));
        if (landed.length > 0) await this.book(landed);
        for (const p of all) if (this.nonces.pending.has(p.nonce)) await this.chase(p, block, p.nonce < Number(count));
      }
      if (block % 100 === 0) await this.refreshBalance();
    } catch (e) {
      // A failed read changes nothing: the transaction stays pending and is checked again next block.
      this.d.ledger.write({ type: "error", block, where: "settle", message: String(e).slice(0, 200) });
    } finally {
      this.settling = false;
    }
  }

  private async refreshBalance(): Promise<void> {
    const [b] = await must(this.d.nodes, [{ method: "eth_getBalance", params: [this.d.account.address, "latest"] }]);
    this.balance = BigInt(b);
  }

  /** Looks up what became of transactions whose nonce has been used. */
  private async book(landed: Sent[]): Promise<void> {
    const asks = landed.flatMap((p) => p.hashes.map((h) => ({ p, h })));
    const receipts = await must(this.d.nodes, asks.map(({ h }) => ({ method: "eth_getTransactionReceipt", params: [h] })));
    let booked = false;
    asks.forEach(({ p }, i) => {
      if (!receipts[i] || !this.nonces.pending.has(p.nonce)) return;
      this.bookOne(p, receipts[i] as Receipt);
      booked = true;
    });
    if (booked) await this.refreshBalance();
  }

  private bookOne(p: Sent, r: Receipt): void {
    const feeUsd = this.usd(BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice));
    const ours = r.logs.filter((l) => l.address.toLowerCase() === this.d.live.contract.toLowerCase());
    const total = (event: Hex) =>
      ours
        .filter((l) => l.topics[0] === event)
        .reduce((sum, l) => sum + (this.d.prices.usd(`0x${l.topics[1]!.slice(26)}` as Address, BigInt(l.data.slice(0, 66))) ?? 0), 0);
    const grossUsd = total(PROFIT) - total(BID);
    // A marker does nothing, so it always works and never wins.
    const won = r.status === "0x1" && r.transactionHash === p.hashes[0] && p.route !== "marker" && (!p.auction || ours.length > 0);
    this.nonces.settle(p.nonce);
    if (p.lane === "payout") {
      this.d.safety.record(-feeUsd, won, false);
      this.d.ledger.write({ type: "payout", hash: r.transactionHash, won, feeUsd, block: Number(r.blockNumber) });
      this.d.onLanded?.({ lane: "payout", route: p.route, won, blocksWaited: Number(r.blockNumber) - p.sentBlock, grossUsd: 0, feeUsd });
      return p.done?.(won ? r : null);
    }
    if (p.lane === "try" && !won) this.d.safety.recordTry(feeUsd);
    else this.d.safety.record(grossUsd - feeUsd, won, p.lane === "arb" && !p.auction);
    if (p.lane !== "try") {
      this.d.rates.record(p.route, p.rung, won);
      this.d.saveRates(this.d.rates);
    }
    const blocksWaited = Number(r.blockNumber) - p.sentBlock;
    if (p.route !== "marker") this.d.ledger.write({
      type: "result", route: p.route, hash: r.transactionHash, won, grossUsd, feeUsd,
      block: Number(r.blockNumber), index: Number(r.transactionIndex), blocksWaited,
    });
    this.d.onLanded?.({ lane: p.lane === "try" ? "try" : "trade", route: p.route, won, blocksWaited, grossUsd, feeUsd });
  }

  private async chase(p: Sent, block: number, landed: boolean): Promise<void> {
    const waited = block - p.sentBlock;
    if (waited >= GIVE_UP_AFTER) this.d.safety.halt(`nonce ${p.nonce} stuck for ${waited} blocks`);
    else if (!landed && waited >= STUCK_AFTER && block - (p.cancelledAt ?? -Infinity) >= STUCK_AFTER) await this.cancel(p, block);
  }

  /**
   * The trade has expired, and landing late would still cost its full gas. Replace it with an empty transfer. Each
   * further attempt pays more, since a base fee that has climbed is the likeliest reason the last one did not land.
   */
  private async cancel(p: Sent, block: number): Promise<void> {
    p.cancelledAt = block;
    p.tipWei = (p.tipWei * 5n) / 4n + 20n * 10n ** 9n;
    const base = this.baseFee * 2n + p.tipWei;
    const bumped = (p.maxFeeWei * 5n) / 4n;
    p.maxFeeWei = bumped > base ? bumped : base;
    p.costWei = 21_000n * p.maxFeeWei;
    const raw = await this.d.account.signTransaction({
      type: "eip1559",
      chainId: this.d.chainId ?? CHAIN_ID,
      nonce: p.nonce,
      to: this.d.account.address,
      value: 0n,
      gas: 21_000n,
      maxPriorityFeePerGas: p.tipWei,
      maxFeePerGas: p.maxFeeWei,
    });
    const { hash, accepted, errors } = await this.broadcast(raw);
    p.hashes.push(hash);
    this.d.ledger.write({ type: "cancel", block, nonce: p.nonce, hash, accepted, errors });
  }
}
