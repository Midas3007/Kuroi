import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { ADDR } from "./config.ts";
import { must } from "./market.ts";
import type { Endpoint } from "./rpc.ts";

const abi = parseAbi([
  "function getReservesList() view returns (address[])",
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function getPriceOracle() view returns (address)",
  "function getAssetsPrices(address[]) view returns (uint256[])",
  "function decimals() view returns (uint8)",
]);

/** USD value of every token Aave lists, from Aave's own oracle. Only used to compare a profit with its gas. */
export class Prices {
  private readonly nodes: Endpoint[];
  private oracle: Address = ADDR.native;
  private tokens: Address[] = [];
  private decimals: number[] = [];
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
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const p: bigint[] = await this.read(this.oracle, "getAssetsPrices", [this.tokens]);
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
