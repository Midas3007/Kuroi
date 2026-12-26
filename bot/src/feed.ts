import type { Hex } from "viem";
import { host, RpcRefused, type RpcCall, type RpcResult } from "./rpc.ts";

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

/** Our questions start here, so that their answers are never taken for the one to the subscription. */
const FIRST_ID = 1000;

/**
 * Sends requests over the block feed's own connection. It is always open, so nothing has to be set up first: the nodes drop
 * an ordinary connection after a few quiet seconds, and opening one takes several round trips.
 */
export class Line {
  readonly url: string;
  readonly stats = { requests: 0, bytes: 0, rests: 0, why: "" };
  /** The open connection, or null while there is none. */
  socket: WebSocket | null = null;
  private id = FIRST_ID;
  private readonly waiting = new Map<number, (r: RpcResult) => void>();

  constructor(url: string) {
    this.url = url;
  }

  readonly waitMs = 0;

  get resting(): boolean {
    return this.socket?.readyState !== WebSocket.OPEN;
  }

  /** Sends the calls in order. Throws `RpcRefused` when nothing was sent, and another error when no answer came in time. */
  async batch(calls: RpcCall[], timeoutMs = 3000): Promise<RpcResult[]> {
    const ws = this.socket;
    if (!ws || this.resting) throw new RpcRefused(`${host(this.url)}: not connected`);
    const ids = calls.map(() => this.id++);
    let timer: NodeJS.Timeout | undefined;
    try {
      const answers = calls.map((c, i) => {
        const text = JSON.stringify({ jsonrpc: "2.0", id: ids[i], ...c });
        this.stats.requests++;
        this.stats.bytes += text.length;
        const answer = new Promise<RpcResult>((ok) => this.waiting.set(ids[i]!, ok));
        ws.send(text);
        return answer;
      });
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error(`${host(this.url)}: no answer`)), timeoutMs);
      });
      return await Promise.race([Promise.all(answers), late]);
    } finally {
      clearTimeout(timer);
      for (const id of ids) this.waiting.delete(id);
    }
  }

  /** Whether this message answered one of our questions. */
  answered(msg: RpcResult & { id?: unknown }): boolean {
    if (typeof msg.id !== "number" || msg.id < FIRST_ID) return false;
    this.waiting.get(msg.id)?.(msg);
    return true;
  }
}

/**
 * Listens for new blocks on several nodes at once. The first copy of each block wins and later copies are
 * ignored. A socket that errors, closes or goes quiet is reopened with a growing delay; the others carry on.
 */
export class HeadRace {
  /** How many blocks each node delivered first, and how often it had to be reopened. */
  readonly stats = new Map<string, { first: number; reconnects: number; lagMs: number; copies: number }>();
  /** One for each node, for sending. */
  readonly lines: Line[];
  private readonly recent = new Map<number, number>();
  private last = 0;
  private stopped = false;
  private readonly sockets = new Set<WebSocket>();
  private readonly onHead: (h: Head) => void;
  private readonly opts: Required<FeedOptions>;

  constructor(urls: string[], onHead: (h: Head) => void, opts: FeedOptions = {}) {
    this.onHead = onHead;
    this.lines = urls.map((u) => new Line(u));
    this.opts = { staleMs: 5000, maxBackoffMs: 30_000, connect: (u) => new WebSocket(u), ...opts };
  }

  start(): void {
    for (const line of this.lines) {
      this.stats.set(host(line.url), { first: 0, reconnects: 0, lagMs: 0, copies: 0 });
      this.open(line, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.sockets) s.close();
  }

  /** The open connection to the node that sent this block, which is sure to know it already. */
  lineOf(from: string): Line | null {
    return this.lines.find((l) => host(l.url) === from) ?? null;
  }

  private open(line: Line, attempt: number): void {
    if (this.stopped) return;
    const url = line.url;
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
      if (line.socket === ws) line.socket = null;
      if (this.stopped) return;
      this.stats.get(host(url))!.reconnects++;
      const delay = Math.min(250 * 2 ** failures, this.opts.maxBackoffMs) * (0.5 + Math.random() / 2);
      setTimeout(() => this.open(line, failures + 1), delay);
    };
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        reopen();
        ws.close();
      }, this.opts.staleMs);
    };
    alive();
    ws.onopen = () => {
      line.socket = ws;
      ws.send('{"jsonrpc":"2.0","id":1,"method":"eth_subscribe","params":["newHeads"]}');
    };
    ws.onerror = reopen;
    ws.onclose = reopen;
    ws.onmessage = (e) => {
      let msg: { id?: unknown; params?: { result?: { number?: string; timestamp?: string; baseFeePerGas?: string; gasUsed?: string; logsBloom?: Hex } } };
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (line.answered(msg)) return;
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
