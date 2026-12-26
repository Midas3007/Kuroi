import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { PUBLIC_EVENTS, PUBLIC_HISTORY, PUBLIC_HTTP, PUBLIC_WS } from "./config.ts";

export const STRATEGIES = ["dex", "rfq", "liquidations"] as const;
export type Strategy = (typeof STRATEGIES)[number];

export interface Limits {
  dailyLossUsd: number;
  /** The part of the daily loss that may go on tries sent before a loan can be liquidated. 0 turns them off. */
  dailyTriesUsd: number;
  maxFeeUsd: number;
  maxLiquidationFeeUsd: number;
  minExpectedUsd: number;
  maxTradeUsd: number;
  maxFailsInARow: number;
  minBalanceMon: number;
}

export interface LiveSettings extends Limits {
  contract: Address;
  key: Hex;
}

/** One wallet's part of the profit. Only the proportions between the parts matter. */
export interface Share {
  wallet: Address;
  parts: number;
}

/** Taken from the profit before it is shared. */
export interface Costs {
  /** The bot's wallet is filled back up to this much MON. */
  gasTargetMon: number;
  /** Paid to whoever pays the hosting bill. */
  hostingUsdMonth: number;
  /** null: the owner. */
  hostingWallet: Address | null;
}

export interface Settings {
  ws: string[];
  http: string[];
  send: string[];
  /** Asked for events of long ago, in ranges of 1,000 blocks. */
  history: string[];
  /** Asked for events of the last few minutes, in ranges of 100 blocks. */
  events: string[];
  /** Optional node with an API key, kept for the last check before a trade and the send. Never used for scanning. */
  privateNode: string | null;
  dataDir: string;
  strategies: Set<Strategy>;
  /** watch: look only. live: trade. retire: send everything to the owner and stop. */
  mode: "watch" | "live" | "retire";
  limits: Limits;
  /** The cold wallet that owns the contract, and receives the profit when it is not shared. Only its address is ever needed. */
  owner: Address | null;
  /** Who shares the profit. null: all of it goes to the owner. */
  split: Share[] | null;
  /** Only used when the profit is shared. */
  costs: Costs;
  /** A token is paid out once a day, when at least this much of it is waiting. */
  payoutMinUsd: number;
  /** Optional: without it the bot makes its own key and keeps it in the data folder. */
  key: Hex | null;
  /** Any new value here restarts a bot that stopped itself. */
  resume: string | null;
  /** The profit-sharing contract to replace, and the trading contract with it. Does nothing once that is done. */
  replace: Address | null;
  /** Any new value measures once, at the start, how fast transactions land. */
  probe: string | null;
  /** Turns on the Telegram panel. From @BotFather. */
  telegramToken: string | null;
  /** True when files written to `dataDir` survive a restart. */
  durable: boolean;
}

type Env = Record<string, string | undefined>;

const list = (v: string | undefined, fallback: string[]) => {
  const xs = v?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  return xs.length > 0 ? xs : fallback;
};

const positive = (env: Env, name: string, fallback: number, zeroToo = false): number => {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || (n === 0 && !zeroToo)) throw new Error(`${name} must be a number ${zeroToo ? "of zero or more" : "above zero"}`);
  return n;
};

const MAX_MEMBERS = 50;

/** Reads `0xabc...:28, 0xdef...:24.5`. A mistake here sends money to the wrong place, so anything odd is refused. */
export function parseSplit(text: string | undefined, owner: Address | null): Share[] | null {
  if (!text?.trim()) return null;
  const shares = text.split(",").map((x) => x.trim()).filter(Boolean).map((item): Share => {
    const [wallet = "", parts = "", ...rest] = item.split(":").map((x) => x.trim());
    // For an address with capitals, isAddress also checks its checksum, which catches typing errors.
    if (rest.length > 0 || !isAddress(wallet)) throw new Error(`KUROI_SPLIT: "${wallet || item}" is not a valid address. Write it as 0xWallet:parts,0xWallet:parts`);
    if (BigInt(wallet) === 0n) throw new Error("KUROI_SPLIT cannot pay the zero address");
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(parts) || Number(parts) === 0) throw new Error(`KUROI_SPLIT: "${parts}" is not a share. Use a number above zero with at most two decimals`);
    return { wallet: getAddress(wallet), parts: Math.round(Number(parts) * 100) };
  });
  if (shares.length > MAX_MEMBERS) throw new Error(`KUROI_SPLIT can hold at most ${MAX_MEMBERS} wallets`);
  if (new Set(shares.map((s) => s.wallet)).size !== shares.length) throw new Error("KUROI_SPLIT names the same wallet twice");
  if (!owner) throw new Error("KUROI_SPLIT needs KUROI_OWNER");
  if (!shares.some((s) => s.wallet === getAddress(owner)))
    throw new Error("KUROI_SPLIT must name every wallet that gets a share, and KUROI_OWNER is missing from it");
  return shares;
}

/** Nothing can be sent unless KUROI_MODE is live (or retire) and KUROI_OWNER names the wallet that gets the money. */
export function loadSettings(env: Env): Settings {
  const http = list(env.MONAD_HTTP_URLS, PUBLIC_HTTP);
  const mode = (env.KUROI_MODE || "watch") as Settings["mode"];
  if (!["watch", "live", "retire"].includes(mode)) throw new Error("KUROI_MODE must be watch, live or retire");
  const strategies = list(env.KUROI_STRATEGIES, [...STRATEGIES]) as Strategy[];
  for (const s of strategies)
    if (!STRATEGIES.includes(s)) throw new Error(`KUROI_STRATEGIES may only hold ${STRATEGIES.join(", ")}`);
  const owner = env.KUROI_OWNER || null;
  if (owner && !isAddress(owner)) throw new Error("KUROI_OWNER is not a valid address");
  if (owner && BigInt(owner) === 0n) throw new Error("KUROI_OWNER cannot be the zero address");
  if (mode !== "watch" && !owner) throw new Error(`KUROI_MODE=${mode} needs KUROI_OWNER, the wallet that receives the money`);
  const key = env.KUROI_EXECUTOR_KEY || null;
  if (key && (!isHex(key) || key.length !== 66)) throw new Error("KUROI_EXECUTOR_KEY must be 0x and 64 hex digits");

  const privateNode = env.MONAD_PRIVATE_URL?.trim() || null;
  // The address holds a key, so the message must not repeat it.
  if (privateNode && !/^https:\/\//.test(privateNode)) throw new Error("MONAD_PRIVATE_URL must start with https://");

  const telegramToken = env.KUROI_TELEGRAM_TOKEN?.trim() || null;
  if (telegramToken && !/^\d+:[\w-]{30,}$/.test(telegramToken)) throw new Error("KUROI_TELEGRAM_TOKEN does not look like a token from @BotFather");

  const minBalanceMon = positive(env, "KUROI_MIN_BALANCE_MON", 10);
  const hostingWallet = env.KUROI_HOSTING_WALLET?.trim() || null;
  if (hostingWallet && (!isAddress(hostingWallet) || BigInt(hostingWallet) === 0n)) throw new Error("KUROI_HOSTING_WALLET is not a valid address");
  const costs: Costs = {
    hostingWallet: hostingWallet ? getAddress(hostingWallet) : null,
    gasTargetMon: positive(env, "KUROI_GAS_TARGET_MON", 300, true), hostingUsdMonth: positive(env, "KUROI_HOSTING_USD_MONTH", 15, true),
  };
  // Above this the money would be meant for something else. The refill is also what a stolen key could draw each day.
  if (costs.gasTargetMon > 100_000 || (costs.gasTargetMon > 0 && costs.gasTargetMon < 3 * minBalanceMon))
    throw new Error("KUROI_GAS_TARGET_MON must be 0, or between three times KUROI_MIN_BALANCE_MON and 100000");
  if (costs.hostingUsdMonth > 1000) throw new Error("KUROI_HOSTING_USD_MONTH is in dollars a month and cannot be above 1000");

  const replace = env.KUROI_REPLACE?.trim() || null;
  if (replace && !isAddress(replace)) throw new Error("KUROI_REPLACE must be the address of the contract that shares the profit now");

  const volume = env.RAILWAY_VOLUME_MOUNT_PATH;
  return {
    ws: list(env.MONAD_WS_URLS, PUBLIC_WS),
    http,
    send: list(env.MONAD_SEND_URLS, http),
    history: list(env.MONAD_LOG_URLS, PUBLIC_HISTORY),
    events: list(env.MONAD_LOG_URLS, PUBLIC_EVENTS),
    privateNode,
    dataDir: env.KUROI_DATA_DIR || volume || "data/live",
    strategies: new Set(strategies),
    mode,
    limits: {
      dailyLossUsd: positive(env, "KUROI_DAILY_LOSS_USD", 2),
      dailyTriesUsd: positive(env, "KUROI_DAILY_TRIES_USD", 1, true),
      maxFeeUsd: positive(env, "KUROI_MAX_FEE_USD", 1),
      maxLiquidationFeeUsd: positive(env, "KUROI_MAX_LIQUIDATION_FEE_USD", 2),
      minExpectedUsd: positive(env, "KUROI_MIN_EXPECTED_USD", 0.002),
      maxTradeUsd: positive(env, "KUROI_MAX_TRADE_USD", 2000),
      maxFailsInARow: positive(env, "KUROI_MAX_FAILS_IN_A_ROW", 12),
      minBalanceMon,
    },
    owner: owner ? getAddress(owner) : null,
    split: parseSplit(env.KUROI_SPLIT, owner as Address | null),
    costs,
    payoutMinUsd: positive(env, "KUROI_PAYOUT_MIN_USD", 1),
    key: key as Hex | null,
    resume: env.KUROI_RESUME || null,
    replace: replace ? getAddress(replace) : null,
    probe: env.KUROI_PROBE?.trim() || null,
    telegramToken,
    // On Railway everything outside a volume is thrown away at each deploy.
    durable: !env.RAILWAY_ENVIRONMENT_ID || Boolean(volume && (env.KUROI_DATA_DIR || volume).startsWith(volume)),
  };
}
