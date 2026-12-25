import { decodeEventLog, decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import type { Log } from "./arbs.ts";
import { ADDR } from "./config.ts";
import { kuroiAbi, splitAbi } from "./generated/kuroi.ts";
import { must } from "./market.ts";
import { TOKENS } from "./plan.ts";
import type { PaidOut } from "./panel.ts";
import type { Endpoint } from "./rpc.ts";

const reads = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function totalOwed(address) view returns (uint256)",
  "function rootAccountIdOf(address) view returns (uint40)",
  "function getBalance(uint40, address) view returns (uint256)",
]);

const names = new Map<Address, string>(Object.entries(TOKENS).map(([name, t]) => [t, name.toUpperCase()]));

export interface Payout {
  nodes: Endpoint[];
  contract: Address;
  /** The contract that pays the costs and shares the rest. null: everything goes straight to the owner. */
  split: Address | null;
  /** address(0) is native MON. */
  tokens: readonly Address[];
  /** Set when the bot shuts down for good: no more gas is taken from the profit. */
  last?: boolean;
  /** Leave a token for another day when less than this is waiting. 0 sends everything. */
  minUsd: number;
  usd: (token: Address, amount: bigint) => number | null;
  /** Sends one transaction and waits for it. null when it failed. */
  run: (to: Address, data: Hex) => Promise<{ logs: Log[] } | null>;
  log: (s: string) => void;
  /** What has been paid is added here as it happens. */
  sum?: PaidOut;
  /** Gets everything when the profit is not shared. */
  owner?: Address;
}

/** What waits in the contracts, for each token. */
export async function holdings(p: Pick<Payout, "nodes" | "contract" | "split" | "tokens">): Promise<{ token: Address; here: bigint; kuru: bigint; waiting: bigint }[]> {
  const view = (to: Address, functionName: string, args: unknown[]) => ({
    method: "eth_call", params: [{ to, data: encodeFunctionData({ abi: reads, functionName, args } as never) }, "latest"],
  });
  const num = (r: Hex) => BigInt(r === "0x" ? 0 : r);
  const balance = (token: Address, of: Address) =>
    token === ADDR.native ? { method: "eth_getBalance", params: [of, "latest"] } : view(token, "balanceOf", [of]);

  const [account] = await must(p.nodes, [view(ADDR.accountCore, "rootAccountIdOf", [p.contract])]);
  const id = Number(decodeFunctionResult({ abi: reads, functionName: "rootAccountIdOf", data: account }));
  const n = p.tokens.length;
  const { contract, split } = p;
  const found = (await must(p.nodes, [
    ...p.tokens.map((t) => balance(t, contract)),
    ...(split ? p.tokens.map((t) => balance(t, split)) : []),
    ...(split ? p.tokens.map((t) => view(split, "totalOwed", [t])) : []),
    ...(id > 0 ? [view(ADDR.accountCore, "getBalance", [id, ADDR.usdc])] : []),
  ])).map(num);
  const onKuru = id > 0 ? found.at(-1)! : 0n;
  return p.tokens.map((token, i) => ({
    token, here: found[i]!, kuru: token === ADDR.usdc ? onKuru : 0n, waiting: split ? found[n + i]! - found[2 * n + i]! : 0n,
  }));
}

/** USDC the splitter owes for hosting, in dollars. */
export async function hostingDue(nodes: Endpoint[], split: Address): Promise<number> {
  const [r] = await must(nodes, [{ method: "eth_call", params: [{ to: split, data: encodeFunctionData({ abi: splitAbi, functionName: "hostingDue" }) }, "latest"] }]);
  return Number(BigInt(r)) / 1e6;
}

/**
 * Sends the profit out of the trading contract and, when it is shared, on to every member. Each step can be repeated:
 * whatever a failure leaves behind, in either contract, is found and sent by the next payout. Returns whether all went well.
 */
export async function payOut(p: Payout): Promise<boolean> {
  const { contract, split } = p;
  const all = await holdings(p);

  let failed = 0;
  const step = async (to: Address, data: Hex, what: string) => {
    const r = await p.run(to, data);
    if (!r) {
      failed++;
      p.log(`payout: ${what} failed, will try again`);
    }
    return r;
  };
  // MON and WMON refill the gas without a swap, so they go first. The rest of the gas and the hosting come out of USDC.
  const first: Address[] = [ADDR.native, ADDR.wmon, ADDR.usdc];
  const rank = (t: Address) => (first.includes(t) ? first.indexOf(t) : first.length);
  for (const { token, here, kuru, waiting } of all.sort((a, b) => rank(a.token) - rank(b.token))) {
    const total = here + kuru + waiting;
    // Rounding leaves up to one unit per member behind, which is not worth a transaction.
    if (total <= 50n) continue;
    if (p.minUsd > 0 && (p.usd(token, total) ?? 0) < p.minUsd) continue;
    const before = failed;
    const name = names.get(token) ?? token;
    let arrived = waiting > 0n;
    if (kuru > 0n && (await step(contract, encodeFunctionData({ abi: kuroiAbi, functionName: "withdrawKuru", args: [token, kuru] }), `${name} on Kuru`))) arrived = true;
    if (here > 0n && (await step(contract, encodeFunctionData({ abi: kuroiAbi, functionName: "sweep", args: [token] }), name))) arrived = true;
    const worth = (x: bigint) => {
      const usd = p.usd(token, x);
      return usd === null ? "" : ` ($${usd.toFixed(2)})`;
    };
    const { sum } = p;
    const pay = (to: Address, x: bigint) => {
      if (!sum) return;
      const usd = p.usd(token, x) ?? 0;
      sum.sharedUsd += usd;
      sum.to[to] = (sum.to[to] ?? 0) + usd;
    };
    if (!split) {
      if (failed === before) {
        p.log(`PAID ${name}${worth(total)} to the owner`);
        if (p.owner) pay(p.owner, total);
      }
      continue;
    }
    if (!arrived) continue;
    const r = await step(split, encodeFunctionData({ abi: splitAbi, functionName: p.last ? "payWithoutGas" : "pay", args: [token] }), `sharing ${name}`);
    const events = (r?.logs ?? []).filter((l) => l.address.toLowerCase() === split.toLowerCase())
      .map((l) => decodeEventLog({ abi: splitAbi, data: l.data as Hex, topics: l.topics as never }));
    let shared = 0n;
    let wallets = 0;
    for (const e of events) {
      if (e.eventName === "GasPaid") {
        p.log(`COSTS gas: ${name}${worth(e.args.amount)}`);
        if (sum) sum.gasUsd += p.usd(token, e.args.amount) ?? 0;
      }
      if (e.eventName === "HostingPaid") {
        p.log(`COSTS hosting: ${name}${worth(e.args.amount)}`);
        if (sum) sum.hostingUsd += p.usd(token, e.args.amount) ?? 0;
      }
      if (e.eventName === "SetAside") p.log(`payout: ${e.args.wallet} could not receive ${name}. Its share waits in ${split}, and that wallet can claim it`);
      if (e.eventName !== "Paid") continue;
      pay(e.args.wallet, e.args.amount);
      shared += e.args.amount;
      wallets++;
    }
    if (wallets > 0) p.log(`PAID ${name}${worth(shared)} to ${wallets} wallets`);
    else if (r) p.log(`payout: the costs took all the ${name}`);
  }
  return failed === 0;
}
