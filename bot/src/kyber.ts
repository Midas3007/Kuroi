import type { Address, Hex } from "viem";
import { ADDR } from "./config.ts";
import type { Hop } from "./plan.ts";

const BASE = "https://aggregator-api.kyberswap.com/monad/api/v1";
const HEADERS = { "content-type": "application/json", "x-client-id": "bot" };
/**
 * Uniswap v4 can only be entered once per transaction, and our contract is normally already inside it, so a quote
 * through any v4 pool would revert. Kuru is left out because quotes are compared against it.
 */
const OUTSIDE_V4 = [
  "uniswap-v4", "uniswap-v4-aegis", "uniswap-v4-clanker", "uniswap-v4-cult", "uniswap-v4-doppler", "uniswap-v4-euler",
  "uniswap-v4-fairflow", "uniswap-v4-fee", "uniswap-v4-passthru", "uniswap-v4-ticker-dualpool",
  "uniswap-v4-ticker-meme", "aethonswap-v4", "kuru-ob-v2",
].join(",");

export interface Preview {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  /** Opaque to us. Kyber wants it back when asked for calldata. */
  summary: object;
}

/** Kyber's free API allows roughly one request every second or two, so every call goes through one queue. */
export class Kyber {
  /** Set while Kyber is refusing us. */
  pausedUntil = 0;
  private readonly gapMs: number;
  private next = 0;
  private strikes = 0;

  constructor(gapMs = 1500) {
    this.gapMs = gapMs;
  }

  private async fetch(path: string, init: RequestInit, urgent: boolean): Promise<any> {
    const now = Date.now();
    if (now < this.pausedUntil) return null;
    const at = urgent ? now : Math.max(now, this.next);
    this.next = Math.max(this.next, at) + this.gapMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    const res = await fetch(`${BASE}${path}`, { ...init, headers: HEADERS, signal: AbortSignal.timeout(4000) }).catch(() => null);
    if (!res?.ok) {
      if (res?.status === 429 || res?.status === 403) {
        this.strikes++;
        this.pausedUntil = Date.now() + Math.min(5000 * 2 ** this.strikes, 300_000);
      }
      return null;
    }
    this.strikes = 0;
    return ((await res.json()) as { data?: unknown }).data ?? null;
  }

  /** Read-only price. Nothing is reserved or signed. */
  async preview(tokenIn: Address, tokenOut: Address, amountIn: bigint, { urgent = false, anySource = false } = {}): Promise<Preview | null> {
    const q = new URLSearchParams({ tokenIn, tokenOut, amountIn: String(amountIn), ...(!anySource && { excludedSources: OUTSIDE_V4 }) });
    const d = await this.fetch(`/routes?${q}`, {}, urgent);
    const out = d?.routeSummary?.amountOut;
    return out ? { tokenIn, tokenOut, amountIn, amountOut: BigInt(out), summary: d.routeSummary } : null;
  }

  /** Real calldata for a preview. `taker` is whoever will call the router. */
  async firm(p: Preview, taker: Address): Promise<Hop | null> {
    const body = JSON.stringify({ routeSummary: p.summary, sender: taker, recipient: taker, slippageTolerance: 50 });
    const d = await this.fetch("/route/build", { method: "POST", body }, true);
    // Only ever call the router the contract knows, whatever the API says.
    if (!d || String(d.routerAddress).toLowerCase() !== ADDR.kyberRouter.toLowerCase()) return null;
    return { type: "router", to: p.tokenOut, router: ADDR.kyberRouter, data: d.data as Hex };
  }
}
