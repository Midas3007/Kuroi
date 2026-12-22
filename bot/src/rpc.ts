export interface RpcCall {
  method: string;
  params: unknown[];
}

export interface RpcResult {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The node answered and said no, as opposed to never answering. */
export class RpcRefused extends Error {}

/** One JSON-RPC endpoint with a cap on how often requests start. */
export class Endpoint {
  readonly url: string;
  private readonly gapMs: number;
  private next = 0;
  private id = 0;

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

  private async slot(calls: number): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gapMs * (this.perCall ? calls : 1);
    if (at > now) await sleep(at - now);
  }

  /** Sends one batch. Throws on transport failure or when the node rejects the batch as a whole. */
  async batch(calls: RpcCall[], timeoutMs = 20_000): Promise<RpcResult[]> {
    await this.slot(calls.length);
    const first = this.id;
    this.id += calls.length;
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: first + i, ...c }))),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new RpcRefused(`${host(this.url)}: HTTP ${res.status}`);
    const body = (await res.json()) as (RpcResult & { id: number })[] | RpcResult;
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

let turn = 0;

/** Asks two nodes at once, taking turns, and returns the first good answer. Throws the first node's reason if none has one. */
export async function fastest(endpoints: Endpoint[], call: RpcCall, timeoutMs = 2000): Promise<unknown> {
  const n = Math.min(2, endpoints.length);
  const start = turn++;
  const picks = Array.from({ length: n }, (_, i) => endpoints[(start + i) % endpoints.length]!);
  return Promise.any(
    picks.map(async (ep) => {
      // An answer that starts this late is about a block that is long gone.
      if (ep.waitMs > 600) throw new Error(`${host(ep.url)}: too many requests waiting`);
      const [r] = await ep.batch([call], timeoutMs);
      if (r!.error || r!.result === undefined) throw new RpcRefused(r!.error?.message ?? "no result");
      return r!.result;
    }),
  ).catch((e: AggregateError) => {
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
