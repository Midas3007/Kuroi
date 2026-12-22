import { encodeDeployData, type Address, type Hex } from "viem";
import { ADDR, ROUTES } from "./config.ts";
import { kuroiAbi, kuroiInit } from "./generated/kuroi.ts";

/** Everything needed to create the contract, with its routes and router already switched on. */
export function deployData(owner: Address, executor: Address): Hex {
  return encodeDeployData({
    abi: kuroiAbi,
    bytecode: kuroiInit,
    args: [
      {
        owner, executor, poolManager: ADDR.poolManager, accountCore: ADDR.accountCore, usdc: ADDR.usdc,
        wmon: ADDR.wmon, aave: ADDR.aavePool, morpho: ADDR.morpho,
      },
      ROUTES.map((r) => ({ market: r.market, fee: r.key.fee, tickSpacing: r.key.tickSpacing, base: r.base, wrapper: r.wrapper })),
      [ADDR.kyberRouter],
    ],
  });
}
