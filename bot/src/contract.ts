import { encodeDeployData, type Address, type Hex } from "viem";
import { ADDR, ROUTES } from "./config.ts";
import { kuroiAbi, kuroiInit, splitAbi, splitInit } from "./generated/kuroi.ts";
import type { Costs, Share } from "./settings.ts";

/**
 * Creates the contract that pays the costs and shares the rest of the profit between wallets.
 * @param kuroi The trading contract, which is deployed right after it.
 * @param host Who pays the hosting bill.
 */
export function splitData(shares: readonly Share[], costs: Costs, kuroi: Address, host: Address): Hex {
  return encodeDeployData({
    abi: splitAbi,
    bytecode: splitInit,
    args: [
      shares.map((s) => ({ wallet: s.wallet, parts: BigInt(s.parts) })),
      {
        kuroi, host, usdc: ADDR.usdc, wmon: ADDR.wmon, oracle: ADDR.aaveOracle,
        gasTarget: BigInt(Math.round(costs.gasTargetMon * 1000)) * 10n ** 15n,
        hostingPerDay: BigInt(Math.round((costs.hostingUsdMonth * 12e6) / 365)),
      },
    ],
  });
}

/**
 * Everything needed to create the contract, with its routes and router already switched on.
 * @param payee Where all profit goes: the owner, or the contract that shares it.
 */
export function deployData(owner: Address, executor: Address, payee: Address): Hex {
  return encodeDeployData({
    abi: kuroiAbi,
    bytecode: kuroiInit,
    args: [
      {
        owner, executor, payee, poolManager: ADDR.poolManager, accountCore: ADDR.accountCore, usdc: ADDR.usdc,
        wmon: ADDR.wmon, aave: ADDR.aavePool, morpho: ADDR.morpho,
      },
      ROUTES.map((r) => ({ market: r.market, fee: r.key.fee, tickSpacing: r.key.tickSpacing, base: r.base, wrapper: r.wrapper })),
      [ADDR.kyberRouter],
    ],
  });
}
