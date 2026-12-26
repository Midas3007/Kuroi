import type { Hex } from "viem";
import { host } from "./rpc.ts";

export interface Head {
  number: number;
  /** Block time in seconds, as stamped by the block's leader. */
  timestamp: number;
  baseFee: bigint;
  /** Of the whole block, or null when the node left it out. */
  gasUsed: number | null;
  /** Which addresses and topics logged something in this block. null when the node left it out. */
  bloom: Hex | null;
  /** Our clock when the first copy arrived, in ms. */
  at: number;
  from: string;
}

export interface FeedOptions {
  /** A socket that has sent nothing for this long is dropped and reopened. Blocks come every 0.3 s. */
  staleMs?: number;
  maxBackoffMs?: number;
  connect?: (url: string) => WebSocket;
}

/**
 * Listens for new blocks on several nodes at once. The first copy of each block wins and later copies are
 * ignored. A socket that errors, closes or goes quiet is reopened with a growing delay; the others carry on.
 */
export class HeadRace {
  /** How many blocks each node delivered first, and how often it had to be reopened. */
  readonly stats = new Map<string, { first: number; reconnects: number; lagMs: number; copies: number }>();
  private readonly recent = new Map<number, number>();
  private last = 0;
  private stopped = false;
  private readonly sockets = new Set<WebSocket>();
  private readonly urls: string[];
  private readonly onHead: (h: Head) => void;
  private readonly opts: Required<FeedOptions>;

  constructor(urls: string[], onHead: (h: Head) => void, opts: FeedOptions = {}) {
    this.urls = urls;
    this.onHead = onHead;
    this.opts = { staleMs: 5000, maxBackoffMs: 30_000, connect: (u) => new WebSocket(u), ...opts };
  }

  start(): void {
    for (const url of this.urls) {
      this.stats.set(host(url), { first: 0, reconnects: 0, lagMs: 0, copies: 0 });
      this.open(url, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.sockets) s.close();
  }

  private open(url: string, attempt: number): void {
    if (this.stopped) return;
    const ws = this.opts.connect(url);
    this.sockets.add(ws);
    let failures = attempt;
    let done = false;
    let watchdog: NodeJS.Timeout;
    const reopen = () => {
      if (done) return;
      done = true;
      clearTimeout(watchdog);
      this.sockets.delete(ws);
      if (this.stopped) return;
      this.stats.get(host(url))!.reconnects++;
      const delay = Math.min(250 * 2 ** failures, this.opts.maxBackoffMs) * (0.5 + Math.random() / 2);
      setTimeout(() => this.open(url, failures + 1), delay);
    };
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        reopen();
        ws.close();
      }, this.opts.staleMs);
    };
    alive();
    ws.onopen = () => ws.send('{"jsonrpc":"2.0","id":1,"method":"eth_subscribe","params":["newHeads"]}');
    ws.onerror = reopen;
    ws.onclose = reopen;
    ws.onmessage = (e) => {
      let msg: { params?: { result?: { number?: string; timestamp?: string; baseFeePerGas?: string; gasUsed?: string; logsBloom?: Hex } } };
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      const r = msg.params?.result;
      if (!r?.number) return;
      alive();
      failures = 0;
      this.arrived(host(url), Number(r.number), Number(r.timestamp), BigInt(r.baseFeePerGas ?? 0), r.logsBloom ?? null, r.gasUsed ? Number(r.gasUsed) : null);
    };
  }

  private arrived(from: string, number: number, timestamp: number, baseFee: bigint, bloom: Hex | null, gasUsed: number | null): void {
    const at = Date.now();
    const s = this.stats.get(from)!;
    const first = this.recent.get(number);
    if (first !== undefined) {
      s.copies++;
      s.lagMs += at - first;
      return;
    }
    if (number <= this.last) return;
    this.recent.set(number, at);
    this.recent.delete(number - 200);
    this.last = number;
    s.first++;
    this.onHead({ number, timestamp, baseFee, gasUsed, bloom, at, from });
  }
}
