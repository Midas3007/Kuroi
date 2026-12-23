const URL_ = "wss://data-stream.binance.vision/stream?streams=";
/** BTC trades every second, so a socket that is quiet for longer is broken. */
const STALE_MS = 5000;

/**
 * Last traded prices from Binance's public data feed, once a second. Free and without a key. Chainlink's answers come
 * from exchanges like this one, so its next answer can be seen here some seconds before it lands on Monad.
 */
export class Exchange {
  private readonly last = new Map<string, number>();
  private readonly symbols: readonly string[];
  private readonly connect: (url: string) => WebSocket;
  private heardAt = 0;
  private stopped = false;
  private ws: WebSocket | null = null;

  constructor(symbols: readonly string[], connect = (url: string) => new WebSocket(url)) {
    this.symbols = [...new Set(symbols)];
    this.connect = connect;
  }

  /** 0 when the feed is down: an old price is worse than none. */
  price(symbol: string): number {
    return Date.now() - this.heardAt < STALE_MS ? (this.last.get(symbol) ?? 0) : 0;
  }

  start(failures = 0): void {
    if (this.stopped) return;
    const ws = (this.ws = this.connect(URL_ + this.symbols.map((s) => `${s.toLowerCase()}@miniTicker`).join("/")));
    let watchdog: NodeJS.Timeout;
    let done = false;
    let heard = false;
    const reopen = () => {
      if (done) return;
      done = true;
      clearTimeout(watchdog);
      ws.close();
      const n = heard ? 0 : failures;
      if (!this.stopped) setTimeout(() => this.start(n + 1), Math.min(500 * 2 ** n, 60_000)).unref();
    };
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(reopen, 2 * STALE_MS);
      watchdog.unref();
    };
    alive();
    ws.onerror = reopen;
    ws.onclose = reopen;
    ws.onmessage = (e) => {
      try {
        const { s, c } = (JSON.parse(String(e.data)) as { data: { s: string; c: string } }).data;
        if (!(Number(c) > 0)) return;
        this.last.set(s, Number(c));
      } catch {
        return;
      }
      this.heardAt = Date.now();
      heard = true;
      alive();
    };
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }
}
