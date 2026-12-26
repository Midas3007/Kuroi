import type { AccessList, Hex } from "viem";
import { fastest, type Endpoint, type FastestOptions } from "./rpc.ts";

export interface Access {
  list: AccessList;
  /** What the transaction used with this list. The limit has to be higher, see `LISTED_MARGIN_PCT`. */
  gas: bigint;
}

/**
 * Asks a node which storage a transaction touches. Naming it in the transaction halves our gas: Monad charges about 8,000
 * for each page read by surprise and about 2,000 for one that was announced. Throws if the transaction would revert,
 * unless `evenIfReverted` is set. Then the answer only covers what it did until then.
 */
export async function accessList(
  nodes: Endpoint[],
  tx: object,
  opts: FastestOptions & { evenIfReverted?: boolean } = {},
  pretend?: object,
): Promise<Access> {
  const params = pretend ? [tx, "latest", pretend] : [tx, "latest"];
  const r = (await fastest(nodes, { method: "eth_createAccessList", params }, opts)) as {
    accessList: AccessList;
    gasUsed: Hex;
    error?: string;
  };
  if (r.error && !(opts.evenIfReverted && r.accessList)) throw new Error(r.error);
  return { list: r.accessList, gas: BigInt(r.gasUsed) };
}
