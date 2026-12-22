import { decodeFunctionResult, encodeFunctionData, keccak256, toEventSelector, type Address, type Hex, type PrivateKeyAccount } from "viem";
import type { Log } from "./arbs.ts";
import { chooseBid, LADDER, LIQUIDATION_LADDER, WinRates, type Bid } from "./bid.ts";
import { ADDR, CHAIN_ID, ROUTES } from "./config.ts";
import { kuroiAbi } from "./generated/kuroi.ts";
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
import { encodeTrade } from "./trade.ts";

const abi = kuroiAbi;
const PROFIT = toEventSelector("event Profit(address indexed token, uint256 amount)");

/** Blocks after the one we read in which the trade may still run. A transaction lands 1-3 blocks later. */
const LIFETIME = 3;
/** Blocks to wait for a receipt before replacing a transaction. */
const STUCK_AFTER = 8;
const GIVE_UP_AFTER = 60;
/** Room for the book or pool moving a little between simulation and execution. */
const GAS_MARGIN_PCT = 108n;
/** Monad's cap on gas spend in flight, once an account already has a transaction in the last 3 blocks. */
const RESERVE_WEI = 10n * 10n ** 18n;
const RESERVE_BLOCKS = 3;

interface Sent extends Pending {
  hashes: Hex[];
  route: string;
  rung: number;
  gasLimit: bigint;
  tipWei: bigint;
  feeUsd: number;
  cancelled: boolean;
}

export interface EngineDeps {
  live: LiveSettings;
  account: PrivateKeyAccount;
  nodes: Endpoint[];
  /** An optional private node, used only for the last check before a trade. The send reaches it through `sendNodes`. */
  privateNode?: Endpoint | null;
  sendNodes: Endpoint[];
  prices: Pick<Prices, "usd" | "monUsd">;
  safety: Safety;
  ledger: Ledger;
  rates: WinRates;
  saveRates: (r: WinRates) => void;
  chainId?: number;
}

/** Turns a gap into at most one transaction. Holds the only code in the bot that signs anything. */
export class Engine {
  private readonly d: EngineDeps;
  private readonly nonces: Nonces<Sent>;
  private readonly gas = new Map<string, bigint>();
  private readonly enabled = new Set<number>();
  /** Why the last opportunity was not sent. */
  lastSkip = "";
  private busy = false;
  private settling = false;
  private balance = 0n;
  private lastSentBlock = 0;
  private lastSentWei = 0n;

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
    return !this.busy && this.nonces.pending.size === 0;
  }

  get routeNames(): string[] {
    return [...this.enabled].map((i) => ROUTES[i]!.name);
  }

  /** Call with every fresh snapshot. Returns the transaction hash if one was sent. */
  async onSnapshot(s: Snapshot, baseFeeWei: bigint): Promise<Hex | null> {
    if (!this.idle) return null;
    const gaps = s.routes
      .flatMap((r, id) => r.sides.map((side, d) => ({ id, kuruFirst: d === 0, side })))
      .filter((g) => this.enabled.has(g.id) && g.side.bestProfit > 0n)
      .sort((a, b) => Number(b.side.bestProfit - a.side.bestProfit));
    if (gaps.length === 0) return null;
    this.busy = true;
    try {
      return await this.tryTrade(gaps[0]!, s.block, baseFeeWei);
    } finally {
      this.busy = false;
    }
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
  ): Promise<Hex | null> {
    const { live, account, nodes } = this.d;
    const route = ROUTES[g.id]!.name;
    const cap = BigInt(Math.floor(live.maxTradeUsd * 1e6));
    const amountIn = g.side.bestIn < cap ? g.side.bestIn : cap;
    // A losing transaction costs as much as a winning one, so once included any profit beats a revert.
    const data = encodeTrade({ routeId: g.id, kuruFirst: g.kuruFirst, amountIn, minProfit: 1n, deadline: block + LIFETIME });
    const tx = { from: account.address, to: live.contract, data };

    // Receipts show the gas limit, not what was used, so the limit can only be learned by estimating.
    const gasKey = `${g.id}:${g.kuruFirst}`;
    let gasLimit = this.gas.get(gasKey);
    let profit = gasLimit ? await this.simulate({ ...tx, gas: hex(gasLimit) }).catch(() => null) : null;
    if (profit === null) {
      // Either the first trade on this route, or the learned limit is now too tight, or the gap is gone.
      try {
        const est = await fastest(nodes, { method: "eth_estimateGas", params: [tx] }, { always: this.d.privateNode });
        gasLimit = (BigInt(est as Hex) * GAS_MARGIN_PCT) / 100n;
        profit = await this.simulate({ ...tx, gas: hex(gasLimit) });
      } catch (e) {
        return this.skip(block, route, "simulation failed", { reason: (e as Error).message.slice(0, 160) });
      }
      this.gas.set(gasKey, gasLimit);
    }

    const gapUsd = Number(profit) / 1e6;
    return this.bidAndSend(route, block, data, gasLimit!, baseFeeWei, gapUsd, LADDER, live.maxFeeUsd);
  }

  /** Fires a plan that just worked in the shadow run: a liquidation, or an arbitrage against a signed quote. */
  async onOutcome(kind: "aave" | "morpho" | "rfq", o: Outcome, block: number, baseFeeWei: bigint): Promise<Hex | null> {
    if (!this.idle) return null;
    this.busy = true;
    try {
      const { live, account, prices } = this.d;
      const data = encodePlan(o.plan, block + LIFETIME);
      // Once more on the real contract with the real key and the exact gas limit, against the newest state.
      const profit = await this.simulate({ from: account.address, to: live.contract, data, gas: hex(o.gas) }).catch((e: Error) => e);
      if (profit instanceof Error) return this.skip(block, kind, "simulation failed", { reason: profit.message.slice(0, 160) });
      const gapUsd = prices.usd(o.plan.token, profit);
      if (gapUsd === null) return this.skip(block, kind, "no price for the profit token");
      return await this.bidAndSend(
        kind, block, data, o.gas, baseFeeWei, gapUsd,
        kind === "rfq" ? LADDER : LIQUIDATION_LADDER,
        kind === "rfq" ? live.maxFeeUsd : live.maxLiquidationFeeUsd,
      );
    } finally {
      this.busy = false;
    }
  }

  private async bidAndSend(
    route: string, block: number, data: Hex, gasLimit: bigint, baseFeeWei: bigint, gapUsd: number, ladder: typeof LADDER, cap: number,
  ): Promise<Hex | null> {
    const { live, safety, rates, prices } = this.d;
    const spare = (Number(this.balance) / 1e18 - live.minBalanceMon) * prices.monUsd;
    // The limit is shared by every strategy, so one bid can use at most what is left of it.
    const limits = { maxFeeUsd: Math.min(cap, spare, safety.leftUsd()), minExpectedUsd: live.minExpectedUsd };
    const refusedAnyway = safety.refuse(0);
    if (refusedAnyway) return this.skip(block, route, refusedAnyway, { gapUsd });
    const minFeeUsd = (Number(gasLimit * baseFeeWei) / 1e18) * prices.monUsd;
    if (minFeeUsd > spare) return this.skip(block, route, "MON balance too low", { gapUsd });
    if (minFeeUsd > safety.leftUsd()) return this.skip(block, route, "would pass the daily loss limit", { gapUsd });
    const bid = chooseBid({ route, gapUsd, gasLimit, baseFeeWei, monUsd: prices.monUsd }, rates, limits, ladder);
    if (!bid) return this.skip(block, route, "not worth the gas", { gapUsd });
    const refused = safety.refuse(bid.feeUsd) ?? this.overBudget(gasLimit * (baseFeeWei + bid.tipWei), block);
    if (refused) return this.skip(block, route, refused, { gapUsd, feeUsd: bid.feeUsd });
    return this.send(route, block, data, gasLimit, baseFeeWei, bid, gapUsd);
  }

  /** Runs the exact transaction with its exact gas limit. Returns the profit; throws if it would revert. */
  private async simulate(tx: object): Promise<bigint> {
    const r = await fastest(this.d.nodes, { method: "eth_call", params: [tx, "latest"] }, { always: this.d.privateNode });
    return BigInt(r as Hex);
  }

  private overBudget(costWei: bigint, block: number): string | null {
    const floor = BigInt(Math.floor(this.d.live.minBalanceMon * 1e18));
    if (this.balance < floor + costWei) return "MON balance too low";
    if (block - this.lastSentBlock <= RESERVE_BLOCKS && this.lastSentWei + costWei > RESERVE_WEI)
      return "over Monad's 10 MON in-flight limit";
    return null;
  }

  private async send(
    route: string,
    block: number,
    data: Hex,
    gasLimit: bigint,
    baseFeeWei: bigint,
    bid: Bid,
    gapUsd: number,
  ): Promise<Hex | null> {
    const nonce = this.nonces.peek();
    const raw = await this.d.account.signTransaction({
      type: "eip1559",
      chainId: this.d.chainId ?? CHAIN_ID,
      nonce,
      to: this.d.live.contract,
      data,
      gas: gasLimit,
      maxPriorityFeePerGas: bid.tipWei,
      // The base fee can climb a little before we land; we are charged base + tip, not this ceiling.
      maxFeePerGas: (baseFeeWei * 5n) / 4n + bid.tipWei,
    });
    const sent: Sent = {
      nonce, sentBlock: block, hashes: [], route, rung: bid.rung, gasLimit, tipWei: bid.tipWei, feeUsd: bid.feeUsd, cancelled: false,
    };
    this.nonces.add(sent);
    this.lastSentBlock = block;
    this.lastSentWei = gasLimit * (baseFeeWei + bid.tipWei);
    const { accepted, hash, errors } = await this.broadcast(raw);
    if (!accepted) {
      this.nonces.release(nonce);
      return this.skip(block, route, "every node refused it", { errors });
    }
    sent.hashes.push(hash);
    this.d.ledger.write({ type: "sent", block, route, hash, nonce, gapUsd, gasLimit, ...bid });
    return hash;
  }

  /** Sends to every node at once. A node that never answered may still have passed it on, so that counts as accepted. */
  private async broadcast(raw: Hex): Promise<{ accepted: boolean; hash: Hex; errors: string[] }> {
    const errors: string[] = [];
    const ok = await Promise.all(
      this.d.sendNodes.map(async (n) => {
        try {
          const [r] = await n.batch([{ method: "eth_sendRawTransaction", params: [raw] }], 3000);
          if (!r?.error || /already known|already exists/i.test(r.error.message)) return true;
          errors.push(r.error.message.slice(0, 120));
          return false;
        } catch (e) {
          if (!(e instanceof RpcRefused)) return true;
          errors.push(e.message);
          return false;
        }
      }),
    );
    return { accepted: ok.some(Boolean), hash: keccak256(raw), errors };
  }

  /** Call on every new block. Books results and unblocks a stuck nonce. */
  async onHead(block: number): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    try {
      for (const p of [...this.nonces.pending.values()]) await this.settle(p, block);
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

  private async settle(p: Sent, block: number): Promise<void> {
    if (p.hashes.length === 0) return;
    const receipts = await must(this.d.nodes, p.hashes.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] })));
    const r = receipts.find(Boolean) as
      | { transactionHash: Hex; status: Hex; gasUsed: Hex; effectiveGasPrice: Hex; blockNumber: Hex; transactionIndex: Hex; logs: Log[] }
      | undefined;
    if (r) {
      const feeUsd = (Number(r.gasUsed) * Number(r.effectiveGasPrice) * this.d.prices.monUsd) / 1e18;
      const grossUsd = r.logs
        .filter((l) => l.topics[0] === PROFIT && l.address.toLowerCase() === this.d.live.contract.toLowerCase())
        .reduce((sum, l) => sum + (this.d.prices.usd(`0x${l.topics[1]!.slice(26)}` as Address, BigInt(l.data)) ?? 0), 0);
      const won = r.status === "0x1" && r.transactionHash === p.hashes[0];
      this.nonces.settle(p.nonce);
      this.d.rates.record(p.route, p.rung, won);
      this.d.saveRates(this.d.rates);
      this.d.safety.record(grossUsd - feeUsd, won);
      this.d.ledger.write({
        type: "result", route: p.route, hash: r.transactionHash, won, grossUsd, feeUsd,
        block: Number(r.blockNumber), index: Number(r.transactionIndex), blocksWaited: Number(r.blockNumber) - p.sentBlock,
      });
      await this.refreshBalance();
      return;
    }
    const waited = block - p.sentBlock;
    if (waited >= GIVE_UP_AFTER) this.d.safety.halt(`nonce ${p.nonce} stuck for ${waited} blocks`);
    else if (waited >= STUCK_AFTER && !p.cancelled) await this.cancel(p, block);
  }

  /** The trade has expired, and landing late would still cost its full gas. Replace it with an empty transfer. */
  private async cancel(p: Sent, block: number): Promise<void> {
    p.cancelled = true;
    const tip = (p.tipWei * 5n) / 4n + 20n * 10n ** 9n;
    const raw = await this.d.account.signTransaction({
      type: "eip1559",
      chainId: this.d.chainId ?? CHAIN_ID,
      nonce: p.nonce,
      to: this.d.account.address,
      value: 0n,
      gas: 21_000n,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: 200n * 10n ** 9n + tip,
    });
    const { hash, accepted, errors } = await this.broadcast(raw);
    p.hashes.push(hash);
    this.d.ledger.write({ type: "cancel", block, nonce: p.nonce, hash, accepted, errors });
  }
}
