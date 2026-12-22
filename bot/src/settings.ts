import { isAddress, isHex, type Address, type Hex } from "viem";
import { PUBLIC_HTTP, PUBLIC_WS } from "./config.ts";

export interface LiveSettings {
  contract: Address;
  key: Hex;
  dailyLossUsd: number;
  maxFeeUsd: number;
  minExpectedUsd: number;
  maxTradeUsd: number;
  maxFailsInARow: number;
  minBalanceMon: number;
}

export interface Settings {
  ws: string[];
  http: string[];
  send: string[];
  logs: string[];
  dataDir: string;
  /** null means watch only, which is the default. */
  live: LiveSettings | null;
}

type Env = Record<string, string | undefined>;

const list = (v: string | undefined, fallback: string[]) => {
  const xs = v?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  return xs.length > 0 ? xs : fallback;
};

const positive = (env: Env, name: string, fallback?: number): number => {
  const raw = env[name];
  if (!raw && fallback !== undefined) return fallback;
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above zero`);
  return n;
};

/**
 * Trading needs four settings that all agree: KUROI_MODE=live, the contract, the executor key and a daily loss
 * limit. With KUROI_MODE unset nothing can be sent, whatever else is configured.
 */
export function loadSettings(env: Env): Settings {
  const http = list(env.MONAD_HTTP_URLS, PUBLIC_HTTP);
  const base = {
    ws: list(env.MONAD_WS_URLS, PUBLIC_WS),
    http,
    send: list(env.MONAD_SEND_URLS, http),
    logs: list(env.MONAD_LOG_URLS, ["https://rpc2.monad.xyz"]),
    dataDir: env.KUROI_DATA_DIR || "data/live",
  };
  const mode = env.KUROI_MODE || "watch";
  if (mode === "watch") return { ...base, live: null };
  if (mode !== "live") throw new Error("KUROI_MODE must be watch or live");

  const contract = env.KUROI_CONTRACT ?? "";
  const key = env.KUROI_EXECUTOR_KEY ?? "";
  if (!isAddress(contract)) throw new Error("KUROI_MODE=live needs KUROI_CONTRACT");
  if (!isHex(key) || key.length !== 66) throw new Error("KUROI_MODE=live needs KUROI_EXECUTOR_KEY (0x + 64 hex digits)");
  return {
    ...base,
    live: {
      contract,
      key,
      dailyLossUsd: positive(env, "KUROI_DAILY_LOSS_USD"),
      maxFeeUsd: positive(env, "KUROI_MAX_FEE_USD", 1),
      minExpectedUsd: positive(env, "KUROI_MIN_EXPECTED_USD", 0.002),
      maxTradeUsd: positive(env, "KUROI_MAX_TRADE_USD", 500),
      maxFailsInARow: positive(env, "KUROI_MAX_FAILS_IN_A_ROW", 12),
      minBalanceMon: positive(env, "KUROI_MIN_BALANCE_MON", 10),
    },
  };
}
