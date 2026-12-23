import { concatHex, decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi, type Address, type Hex } from "viem";
import type { Read } from "./bundle.ts";
import { ADDR } from "./config.ts";
import { must } from "./market.ts";
import type { Endpoint } from "./rpc.ts";

const abi = parseAbi([
  "function getReservesList() view returns (address[])",
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getAssetsPrices(address[]) view returns (uint256[])",
  "function decimals() view returns (uint8)",
  "function getSourceOfAsset(address) view returns (address)",
]);

/** USD value of every token Aave lists, from Aave's own oracle. */
export class Prices {
  private readonly nodes: Endpoint[];
  private oracle: Address = ADDR.native;
  private tokens: Address[] = [];
  private decimals: number[] = [];
  /** The contract Aave asks for each token's price. */
  private sources: Address[] = [];
  private readonly perUnit = new Map<string, number>();

  constructor(nodes: Endpoint[]) {
    this.nodes = nodes;
  }

  private async read(to: Address, functionName: string, args: unknown[] = []): Promise<any> {
    const data = encodeFunctionData({ abi, functionName, args } as never);
    const [r] = await must(this.nodes, [{ method: "eth_call", params: [{ to, data }, "latest"] }]);
    return decodeFunctionResult({ abi, functionName, data: r as Hex } as never);
  }

  async start(): Promise<void> {
    this.tokens = [...(await this.read(ADDR.aavePool, "getReservesList"))];
    this.oracle = await this.read(await this.read(ADDR.aavePool, "ADDRESSES_PROVIDER"), "getPriceOracle");
    const data = encodeFunctionData({ abi, functionName: "decimals" });
    const d = await must(this.nodes, this.tokens.map((to) => ({ method: "eth_call", params: [{ to, data }, "latest"] })));
    this.decimals = d.map(Number);
    this.sources = await Promise.all(this.tokens.map((t) => this.read(this.oracle, "getSourceOfAsset", [t])));
    await this.refresh();
  }

  async refresh(): Promise<void> {
    this.set(await this.read(this.oracle, "getAssetsPrices", [this.tokens]));
  }

  /** The same as `refresh`, to be sent along with a block's other reads. */
  request(): Read {
    return { to: this.oracle, data: encodeFunctionData({ abi, functionName: "getAssetsPrices", args: [this.tokens] }) };
  }

  accept(data: Hex): void {
    this.set(decodeFunctionResult({ abi, functionName: "getAssetsPrices", data }));
  }

  sourceOf(token: Address): Address {
    return this.sources[this.tokens.findIndex((t) => t.toLowerCase() === token.toLowerCase())]!;
  }

  /** Changes to the chain's state, for use inside a call only, that make Aave see these tokens at `factor` times their price. */
  pretend(tokens: readonly Address[], factor: number): Record<Address, { code: Hex }> {
    const out: Record<Address, { code: Hex }> = {};
    this.tokens.forEach((t, i) => {
      if (!tokens.some((x) => x.toLowerCase() === t.toLowerCase())) return;
      const price = BigInt(Math.round(this.perUnit.get(t.toLowerCase())! * 10 ** this.decimals[i]! * 1e8 * factor));
      // Answers every question with the price: PUSH32 price, PUSH0, MSTORE, PUSH1 32, PUSH0, RETURN.
      out[this.sources[i]!] = { code: concatHex(["0x7f", numberToHex(price, { size: 32 }), "0x5f5260205ff3"]) };
    });
    return out;
  }

  private set(p: readonly bigint[]): void {
    this.tokens.forEach((t, i) => this.perUnit.set(t.toLowerCase(), Number(p[i]) / 1e8 / 10 ** this.decimals[i]!));
    this.perUnit.set(ADDR.native, this.perUnit.get(ADDR.wmon.toLowerCase())!);
  }

  /** null when Aave has no price for the token. */
  usd(token: Address, amount: bigint): number | null {
    const p = this.perUnit.get(token.toLowerCase());
    return p ? Number(amount) * p : null;
  }

  get monUsd(): number {
    return this.perUnit.get(ADDR.native)! * 1e18;
  }
}
