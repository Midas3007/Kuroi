import type { Address, Hex } from "viem";

export const CHAIN_ID = 143;

export const ADDR = {
  usdc: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
  native: "0x0000000000000000000000000000000000000000",
  poolManager: "0x188d586Ddcf52439676Ca21A244753fA19F9Ea8e",
  v4Quoter: "0xa222Dd357A9076d1091Ed6Aa2e16C9742dD26891",
  stateView: "0x77395F3b2E73aE90843717371294fa97cC419D64",
  accountCore: "0x264123a9B96Cc1193944cC25C188f1bD3dFa670e",
  wmon: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A",
  aavePool: "0x80F00661b13CC5F6ccd3885bE7b4C9c67545D585",
  aaveOracle: "0x94bbA11004B9877d13bb5E1aE29319b6f7bDEdD4",
  morpho: "0xD5D960E8C380B724a48AC59E2DfF1b2CB4a1eAee",
  kyberRouter: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
  withdrawalLimiter: "0xF059F4AAb49Bd3AFB62134145EeAF38Fe103F0eA",
  fastLane: "0xD32EdF6642D917DbBE7B8BF8e5d6F5df6a9FFF58",
} as const satisfies Record<string, Address>;

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface Route {
  name: string;
  /** Kuru Spot V2 order book, always quoted in USDC. */
  market: Address;
  /** Token traded on Kuru. address(0) is native MON. */
  base: Address;
  baseDecimals: number;
  /** ERC-4626 wrapper traded in the v4 pool, or address(0) when both venues trade `base` itself. */
  wrapper: Address;
  key: PoolKey;
  poolId: Hex;
  quoteIsC0: boolean;
}

const NONE = ADDR.native;

function route(
  name: string,
  market: Address,
  base: Address,
  baseDecimals: number,
  wrapper: Address,
  fee: number,
  tickSpacing: number,
  poolId: Hex,
): Route {
  const other = wrapper === NONE ? base : wrapper;
  const quoteIsC0 = BigInt(ADDR.usdc) < BigInt(other);
  const [currency0, currency1] = quoteIsC0 ? [ADDR.usdc, other] : [other, ADDR.usdc];
  return {
    name,
    market,
    base,
    baseDecimals,
    wrapper,
    key: { currency0, currency1, fee, tickSpacing, hooks: NONE },
    poolId,
    quoteIsC0,
  };
}

/** Every pair that had real liquidity on both Kuru and Uniswap v4 on 22 December 2026. */
export const ROUTES: readonly Route[] = [
  route("WETH", "0x8121EE960066e4344A213F9aC7502395502aEe7a", "0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242", 18, NONE, 500, 10, "0xad408916c1c310da9c258d4c128a7bf50fd9edc42a218cc970da39cfc8a05d93"),
  route("cbBTC", "0xAE8E0cf4A9ff696b5f6EC0B1339200EB4c09E422", "0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b", 8, NONE, 500, 10, "0x7fc6232a9ec6cc4e9434640dcde5ee08ccae3b07de3247bf788fc9e2051b449e"),
  route("MON", "0xc9dE998e272d59a19CEA3783C8dd44f87A86405D", NONE, 18, NONE, 500, 10, "0x18a9fc874581f3ba12b7898f80a683c66fd5877fd74b26a85ba9a3a79c549954"),
  route("NVDAx", "0xf3FB2ec6ffb2A24506769bfaA3aD9B1EeB7D41Eb", "0xc845b2894dBddd03858fd2D643B4eF725fE0849d", 18, "0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5", 100, 1, "0xfec2b24da703c99e209abd38a9d473f85ecde77bca61d9e99129bfd1fd088a88"),
  route("TSLAx", "0xf884c7631a7150F28c139a3A9f8B669258b5b285", "0x8aD3c73F833d3F9A523aB01476625F269aEB7Cf0", 18, "0xc3FdBe3A68EE5dE461D30415a8165cf9Aefe1171", 100, 1, "0x74d091ff8aabf8c81c4cc93a425cc5dd87e19ae29b3997d7a46f87df6dc7f55e"),
  route("SPYx", "0xBb180c8B6D3eE0b4316B224C53B80dC4e354d24F", "0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48", 18, "0xE7E553Cd128F0011777323A0b44a7b96EA1CB540", 100, 1, "0xa6b508a70d00181dacf63d622a5e4b2ef9a5ef7cf68211453c01ee1f38388ac8"),
  route("ANTx", "0xF2F7Aa2d909Af0791CB32e1FAbaE84aa3fFd834a", "0x909369940f22dC1c143aC78753A33f41597138B1", 18, "0xabec6AeAb037b77c09a2a99264F9C81a35B02649", 100, 1, "0xbcd4d4703e14edcee1c832968bd05d7e1fbe56c00bdde1ac0ccd27ce3aeae257"),
];

export const PUBLIC_HTTP = [
  "https://rpc-mainnet.monadinfra.com",
  "https://rpc.monad.xyz",
  "https://rpc1.monad.xyz",
  "https://rpc3.monad.xyz",
];

/** The only public node with event history in 1,000-block ranges. */
export const PUBLIC_HISTORY = ["https://rpc2.monad.xyz"];
/** Nodes that answer for events in ranges of up to 100 recent blocks. */
export const PUBLIC_EVENTS = ["https://rpc.monad.xyz", "https://rpc1.monad.xyz", "https://rpc-mainnet.monadinfra.com", ...PUBLIC_HISTORY];

export const PUBLIC_WS = [
  "wss://rpc.monad.xyz",
  "wss://rpc1.monad.xyz",
  "wss://rpc2.monad.xyz",
  "wss://rpc3.monad.xyz",
  "wss://rpc-mainnet.monadinfra.com",
];
