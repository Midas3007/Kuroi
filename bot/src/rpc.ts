export interface RpcCall {
  method: string;
  params: unknown[];
}

export interface RpcResult {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** An answer that means the node will not serve us, such as a used-up plan, rather than something about the chain. */
const REFUSAL =
  /(rate|request|plan|daily|monthly|compute|usage)\S* limit|too many|quota|credits?\b|capacity|unauthori[sz]ed|forbidden|billing|upgrade your/i;
export const isRefusal = (message: string) => REFUSAL.test(message) && !/revert/i.test(message);

/** A node that fails this often in a row is left alone for a while. */
const FAILS_TO_REST = 2;
const REST_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The node answered and said no, as opposed to never answering. */
export class RpcRefused extends Error {}

/** One JSON-RPC endpoint with a cap on how often requests start, and a rest after repeated failures. */
export class Endpoint {
  readonly url: string;
  private readonly gapMs: number;
  private next = 0;
  private id = 0;
  private fails = 0;
  private restUntil = 0;
  /** What this node was asked and how often it had to rest, for the log. */
  readonly stats = { requests: 0, bytes: 0, rests: 0, why: "" };

  private readonly perCall: boolean;

  /** @param perCall Count every call in a batch, as the public nodes do, rather than the batch as one. */
  constructor(url: string, requestsPerSecond: number, perCall = false) {
    this.url = url;
    this.gapMs = 1000 / requestsPerSecond;
    this.perCall = perCall;
  }

  /** How long a request made now would wait for its turn. */
  get waitMs(): number {
    return Math.max(0, this.next - Date.now());
  }

  get resting(): boolean {
    return Date.now() < this.restUntil;
  }

  /** @param why What went wrong, or null when it answered. */
  private outcome(why: string | null): void {
    this.fails = why === null ? 0 : this.fails + 1;
    if (this.fails < FAILS_TO_REST) return;
    this.fails = 0;
    this.restUntil = Date.now() + REST_MS;
    this.stats.rests++;
    this.stats.why = (why ?? "").replaceAll(this.url, "").replaceAll(`${host(this.url)}: `, "").slice(0, 60);
  }

  private async slot(calls: number): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gapMs * (this.perCall ? calls : 1);
    if (at > now) await sleep(at - now);
  }

  /** Sends one batch. Throws on transport failure or when the node rejects the batch as a whole. */
  async batch(calls: RpcCall[], timeoutMs = 20_000): Promise<RpcResult[]> {
    await this.slot(calls.length);
    try {
      const out = await this.post(calls, timeoutMs);
      this.outcome(out.find((r) => r.error && isRefusal(r.error.message))?.error?.message ?? null);
      return out;
    } catch (e) {
      this.outcome((e as Error).message);
      throw e;
    }
  }

  private async post(calls: RpcCall[], timeoutMs: number): Promise<RpcResult[]> {
    const first = this.id;
    this.id += calls.length;
    const asked = calls.map((c, i) => ({ jsonrpc: "2.0", id: first + i, ...c }));
    // Monad's public nodes take 20 requests a second but only 5 batches, and a list of one counts as a batch.
    const text = JSON.stringify(asked.length === 1 ? asked[0] : asked);
    this.stats.requests++;
    this.stats.bytes += text.length;
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new RpcRefused(`${host(this.url)}: HTTP ${res.status}`);
    const body = (await res.json()) as (RpcResult & { id: number })[] | RpcResult;
    if (calls.length === 1 && body && !Array.isArray(body)) return [body];
    if (!Array.isArray(body)) throw new RpcRefused(`${host(this.url)}: ${body.error?.message ?? "batch rejected"}`);
    const out: RpcResult[] = new Array(calls.length);
    for (const r of body) out[r.id - first] = r;
    for (let i = 0; i < out.length; i++) out[i] ??= { error: { code: -1, message: "missing from batch" } };
    return out;
  }
}

/** RPC URLs often carry an API key in the path or query, so only the host is ever logged. */
export function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

/** What can be asked: a node over the web, or the open connection of a block feed. */
export type Asked = Pick<Endpoint, "url" | "waitMs" | "resting" | "batch">;

let turn = 0;

export interface FastestOptions {
  timeoutMs?: number;
  /** Wait this long for the first node before also asking the second. 0 asks both at once. */
  hedgeMs?: number;
  /** A node to include every time, unless it is resting. */
  always?: Endpoint | null;
  /** Asked before the others. They only get their turn as the second one. */
  first?: Asked | null;
}

/**
 * Asks two nodes, taking turns among those not resting, and returns the first good answer. The second is asked as soon
 * as the first fails. Throws the first node's reason if neither has an answer.
 */
export async function fastest(endpoints: Endpoint[], call: RpcCall, opts: FastestOptions = {}): Promise<unknown> {
  const { timeoutMs = 2000, hedgeMs = 0, always, first: lead } = opts;
  const awake = endpoints.filter((e) => !e.resting);
  const pool = awake.length > 0 ? awake : endpoints;
  const start = turn++;
  const picks: Asked[] = [0, 1].slice(0, pool.length).map((i) => pool[(start + i) % pool.length]!);
  if (lead && !lead.resting) picks.splice(0, picks.length, lead, picks[0]!);
  if (always && !always.resting) picks.splice(1, 1, always);

  const ask = async (ep: Asked) => {
    // An answer that starts this late is about a block that is long gone.
    if (ep.waitMs > 600) throw new Error(`${host(ep.url)}: too many requests waiting`);
    const [r] = await ep.batch([call], timeoutMs);
    if (r!.error || r!.result === undefined) throw new RpcRefused(r!.error?.message ?? "no result");
    return r!.result;
  };
  const first = ask(picks[0]!);
  const tries = [first];
  if (picks[1]) {
    tries.push(
      new Promise((ok, no) => {
        let asked = false;
        const go = () => {
          if (!asked) ask(picks[1]!).then(ok, no);
          asked = true;
        };
        if (hedgeMs === 0) return go();
        const timer = setTimeout(go, hedgeMs);
        first.then(
          () => clearTimeout(timer),
          () => {
            clearTimeout(timer);
            go();
          },
        );
      }),
    );
  }
  return Promise.any(tries).catch((e: AggregateError) => {
    throw e.errors[0];
  });
}

const RETRYABLE = /queue size|rate|limit|timeout|too many|busy|missing from batch|internal error/i;

/**
 * Runs many independent calls over several endpoints, retrying the ones that failed for transport or
 * rate-limit reasons. A call that still fails is returned with its error, never dropped.
 */
export async function runAll(
  endpoints: Endpoint[],
  calls: RpcCall[],
  { batchSize = 50, perEndpoint = 3, maxAttempts = 6 } = {},
): Promise<RpcResult[]> {
  const out: RpcResult[] = new Array(calls.length);
  const queue: { idx: number[]; attempt: number }[] = [];
  for (let i = 0; i < calls.length; i += batchSize) {
    queue.push({ idx: Array.from({ length: Math.min(batchSize, calls.length - i) }, (_, k) => i + k), attempt: 1 });
  }
  let inFlight = 0;
  const worker = async (ep: Endpoint) => {
    let backoff = 500;
    while (queue.length > 0 || inFlight > 0) {
      if (ep.resting && endpoints.some((e) => !e.resting)) {
        await sleep(100);
        continue;
      }
      const job = queue.shift();
      if (!job) {
        await sleep(25);
        continue;
      }
      inFlight++;
      try {
        const res = await ep.batch(job.idx.map((i) => calls[i]!));
        const again: number[] = [];
        res.forEach((r, k) => {
          const i = job.idx[k]!;
          if (r.error && RETRYABLE.test(r.error.message) && job.attempt < maxAttempts) again.push(i);
          else out[i] = r;
        });
        if (again.length > 0) queue.push({ idx: again, attempt: job.attempt + 1 });
        backoff = 500;
      } catch (e) {
        if (job.attempt < maxAttempts) queue.push({ idx: job.idx, attempt: job.attempt + 1 });
        else for (const i of job.idx) out[i] = { error: { code: -1, message: String(e) } };
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 8000);
      } finally {
        inFlight--;
      }
    }
  };
  await Promise.all(endpoints.flatMap((ep) => Array.from({ length: perEndpoint }, () => worker(ep))));
  return out;
}
