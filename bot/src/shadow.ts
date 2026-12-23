import { decodeFunctionResult, encodeFunctionData, getContractAddress, pad, size, type Address, type Hex } from "viem";
import { deployData } from "./contract.ts";
import { shadowAbi, shadowCode } from "./generated/lens.ts";
import { hex } from "./market.ts";
import { encodePlan, type Plan } from "./plan.ts";
import { fastest, type Endpoint } from "./rpc.ts";

const SHADOW: Address = "0x4b55524F490000000000000000000000534841D0";
// Any owner will do: this copy of the contract only exists inside the call.
const init = deployData("0x000000000000000000000000000000000000dEaD", SHADOW, "0x000000000000000000000000000000000000dEaD");
const COPY = getContractAddress({ from: SHADOW, nonce: 0n });
/** Largest gas a public node allows in one call, with room to spare. */
const CALL_GAS = 150_000_000n;

export interface Outcome {
  plan: Plan;
  ok: boolean;
  /** In base units of `plan.token`. */
  profit: bigint;
  /** What a real transaction needs, including its fixed cost and calldata. */
  gas: bigint;
  reason: Hex;
}

/**
 * Runs plans against live state in one call, each from a clean start. With no deployed contract it uses a throwaway
 * copy, so it needs no key or money. Public nodes answer in about 100-300 ms.
 */
export class Shadow {
  /** The address plans run from. Aggregator calldata must name it as the receiver. */
  readonly taker: Address;
  private readonly nodes: Endpoint[];
  private readonly overrides: object;
  private readonly init: Hex;
  /** Only watching is not a race, and the throwaway copy makes these requests large. */
  private readonly hedgeMs: number;

  constructor(nodes: Endpoint[], contract: Address | null) {
    this.nodes = nodes;
    this.taker = contract ?? COPY;
    this.init = contract ? "0x" : init;
    this.hedgeMs = contract ? 0 : 400;
    this.overrides = {
      [SHADOW]: { code: shadowCode, nonce: "0x0" },
      // Storage slot 0 is the executor. Pretend it is the runner, for this call only.
      ...(contract && { [contract]: { stateDiff: { [pad("0x0", { size: 32 })]: pad(SHADOW, { size: 32 }) } } }),
    };
  }

  /** @param pretend Changes to the chain's state that only hold inside this call. */
  async run(plans: Plan[], block: number, tag: number | "latest" = "latest", pretend: object = {}): Promise<Outcome[]> {
    if (plans.length === 0) return [];
    const datas = plans.map((p) => encodePlan(p, block + 1000));
    const data = encodeFunctionData({ abi: shadowAbi, functionName: "run", args: [this.init, this.taker, datas] });
    const call = { to: SHADOW, data, gas: hex(CALL_GAS) };
    const params = [call, tag === "latest" ? tag : hex(tag), { ...pretend, ...this.overrides }];
    const res = await fastest(this.nodes, { method: "eth_call", params }, { timeoutMs: 4000, hedgeMs: this.hedgeMs });
    const [, used, out] = decodeFunctionResult({ abi: shadowAbi, functionName: "run", data: res as Hex });
    if (used.toLowerCase() !== this.taker.toLowerCase()) throw new Error(`shadow ran at ${used}, expected ${this.taker}`);
    return out.map((o, i) => ({
      plan: plans[i]!,
      ok: o.ok,
      profit: o.profit,
      // A nested call only gets 63/64 of the gas, and state can move a little before we land.
      gas: ((o.gas + 21_000n + BigInt(size(datas[i]!)) * 16n) * 115n) / 100n,
      reason: o.reason,
    }));
  }
}
