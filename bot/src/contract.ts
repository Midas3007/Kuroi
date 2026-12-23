import { encodeDeployData, type Address, type Hex } from "viem";
import { ADDR, ROUTES } from "./config.ts";
import { kuroiAbi, kuroiInit, splitAbi, splitInit } from "./generated/kuroi.ts";
import type { Share } from "./settings.ts";

/** Creates the contract that shares profit between wallets. */
export function splitData(shares: readonly Share[]): Hex {
  return encodeDeployData({ abi: splitAbi, bytecode: splitInit, args: [shares.map((s) => ({ wallet: s.wallet, parts: BigInt(s.parts) }))] });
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
