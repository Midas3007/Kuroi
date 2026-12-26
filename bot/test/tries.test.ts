import assert from "node:assert/strict";
import { test } from "node:test";
import { WinRates } from "../src/bid.ts";
import { Exchange } from "../src/exchange.ts";
import type { Head } from "../src/feed.ts";
import { below, Feed, moveNeeded } from "../src/forecast.ts";
import { LiquidationHunter, type Desk } from "../src/hunters.ts";
import type { Loan, LoanBook } from "../src/loans.ts";
import { TOKENS as T } from "../src/plan.ts";
import type { Outcome } from "../src/shadow.ts";
import { Forecaster } from "../src/tries.ts";

const near = (a: number, b: number, by: number) => assert.ok(Math.abs(a - b) <= by, `${a} is not within ${by} of ${b}`);

test("the normal distribution", () => {
  near(below(0), 0.5, 1e-7);
  near(below(-1.959964), 0.025, 1e-6);
  near(below(1.959964), 0.975, 1e-6);
});

/** A feed that answered every `beat` blocks, 0.2% above the exchange, while the price wandered. */
function trained(beat: number, updates = 30): { feed: Feed; last: number; answer: number } {
  const feed = new Feed("test");
  let answer = 0;
  for (let i = 1; i <= updates; i++) {
    const spot = 100 + Math.sin(i);
    feed.onSpot(spot);
    answer = spot * 1.002;
    feed.onAnswer(1000 + i * beat, answer);
  }
  return { feed, last: 1000 + updates * beat, answer };
}

test("learns the beat, and sees the next answer coming from the exchange", () => {
  const { feed, last, answer } = trained(33);
  assert.ok(feed.lands(last + 33) > 0.3);
  assert.ok(feed.lands(last + 66) > 0.3, "a skipped beat");
  assert.equal(feed.lands(last + 15), 0);
  feed.onSpot((answer / 1.002) * 0.995);
  near(feed.guess, -0.005, 1e-6);
  assert.ok(feed.reaches(-0.004) > 0.95);
  assert.ok(feed.reaches(-0.012) < 0.05);
  assert.ok(feed.reaches(0.001) < 0.05, "upwards");
  assert.ok(feed.lands(last + 15) > 0, "a big move brings updates between beats");
  feed.onSpot(0);
  assert.equal(feed.guess, 0);
});

test("a node that is behind does not look like a price change", () => {
  const { feed, last, answer } = trained(33);
  const before = JSON.stringify(feed);
  feed.onAnswer(last - 5, answer * 0.9);
  assert.equal(JSON.stringify(feed), before);
});

test("what a feed has to do to bring a loan to its line", () => {
  const mon = new Set([T.wmon.toLowerCase()]);
  const long = [{ asset: T.wmon, collateralUsd: 100, debtUsd: 0 }, { asset: T.usdc, collateralUsd: 0, debtUsd: 70 }];
  near(moveNeeded(1.01, long, mon)!, 1 / 1.01 - 1, 1e-12);
  const short = [{ asset: T.usdc, collateralUsd: 100, debtUsd: 0 }, { asset: T.wmon, collateralUsd: 0, debtUsd: 70 }];
  near(moveNeeded(1.01, short, mon)!, 0.01, 1e-12);
  const loop = [{ asset: T.wmon, collateralUsd: 100, debtUsd: 90 }];
  assert.equal(moveNeeded(1.01, loop, mon), null, "both sides move together");
  assert.equal(moveNeeded(1.01, long, new Set([T.weth.toLowerCase()])), null, "not our feed");
});

const loan: Loan = { proto: "aave", user: "0x00000000000000000000000000000000000000B1", health: 1.0005, debtUsd: 5000 };
const sale = { plan: { token: T.usdc, body: { kind: "aave" } }, ok: true, profit: 200_000_000n, gas: 2_500_000n, reason: "0x" } as unknown as Outcome;

function desk(extra: Partial<Desk> = {}) {
  const calls: { priceWei: bigint }[] = [];
  let mon = 0.01;
  const d = {
    prices: { monUsd: 0.0078, usd: (t: string, x: bigint) => (t === T.wmon ? (Number(x) / 1e18) * mon : Number(x) / 1e6), pretend: () => ({}) },
    ledger: { write: () => {} },
    log: () => {},
    blind: async (_: Outcome, priceWei: bigint) => {
      calls.push({ priceWei });
      return null;
    },
    ...extra,
  } as unknown as Desk;
  return { d, calls, set: (x: number) => (mon = x) };
}
const book = {
  hot: [loan],
  weigh: () => [{ asset: T.wmon, collateralUsd: 7000, debtUsd: 0 }, { asset: T.usdc, collateralUsd: 0, debtUsd: 5000 }],
} as unknown as LoanBook;
const head = (number: number) => ({ number, baseFee: 100n * 10n ** 9n, bloom: null }) as Head;

test("tries only around the time an update is due, and only when it should reach the line", async () => {
  const { d, calls, set } = desk();
  const f = new Forecaster(d, book, new WinRates());
  f.assume(() => ({ profitUsd: 200, gas: 2_500_000n }));
  const spot = (x: number) => (s: string) => (s === "MONUSDT" ? x : 0);
  const price = (i: number) => 0.01 * (1 + 0.0004 * Math.sin(i));
  let b = 1000;
  for (let i = 0; i < 20; i++, b += 100) {
    f.onSpot(spot(price(i)));
    set(price(i));
    f.onPrices(b);
  }
  const last = b - 100;
  for (let n = last + 1; n < last + 90; n++) await f.onHead(head(n), spot(price(19) * 0.9985));
  assert.equal(calls.length, 0, "between beats");
  for (let n = last + 90; n < last + 105; n++) await f.onHead(head(n), spot(price(19) * 1.0022));
  assert.equal(calls.length, 0, "the price is going the other way");
  for (let n = last + 190; n < last + 205; n++) await f.onHead(head(n), spot(price(19) * 0.9985));
  assert.ok(calls.length >= 3 && calls.length <= 8, `${calls.length} tries`);
  assert.equal(calls[0]!.priceWei, 102n * 10n ** 9n, "what a price update pays, and not more");
});

test("the price of a try follows the lowest recent base fee, but always gets in", () => {
  const f = new Forecaster(desk().d, book, new WinRates());
  const g = 10n ** 9n;
  assert.equal(f.price(100n * g), 102n * g);
  assert.equal(f.price(101n * g), 102n * g);
  assert.equal(f.price(110n * g), 1105n * 10n ** 8n);
});

test("a loan that goes under with a sale prepared is taken at once, and planned as usual if that is refused", async () => {
  const fired: boolean[] = [];
  let planned = 0;
  const under = { ...loan, health: 0.99 };
  const make = (hash: `0x${string}` | null) => {
    const { d } = desk({
      prepared: () => sale,
      fire: async (_kind, _o, prepared) => {
        fired.push(prepared === true);
        return hash;
      },
      shadow: { run: async () => [] } as never,
    });
    const holdingsOf = async () => {
      planned++;
      return [];
    };
    return new LiquidationHunter(d, { holdingsOf } as unknown as LoanBook);
  };
  await make("0x01").onUnder([under], 10);
  assert.deepEqual([fired, planned], [[true], 0]);
  await make(null).onUnder([under], 10);
  assert.equal(planned, 1);
});

test("a loan counts as gone under once, and only when its collateral can be sold", async () => {
  const told: string[] = [];
  const lines: string[] = [];
  const under = { ...loan, health: 0.99 };
  const make = (collateral: `0x${string}`) => {
    const { d } = desk({
      wentUnder: (l) => told.push(l.user),
      log: (s) => lines.push(s),
      shadow: { run: async () => [] } as never,
    });
    const held = { price: 1n, decimals: 0 };
    const holdingsOf = async () => [
      { ...held, asset: collateral, collateral: 100n, debt: 0n },
      { ...held, asset: T.usdc, collateral: 0n, debt: 90n },
    ];
    return new LiquidationHunter(d, { holdingsOf } as unknown as LoanBook);
  };
  const stuck = make("0x9c82eB49B51F7Dc61e22Ff347931CA32aDc6cd90");
  await stuck.onUnder([under], 10);
  assert.deepEqual([told.length, stuck.totals.seen], [0, 0]);
  assert.match(lines[0]!, /nobody buys what backs it/);
  const real = make(T.wmon);
  await real.onUnder([under], 10);
  await real.onUnder([under], 10_000);
  assert.deepEqual([told.length, real.totals.seen], [1, 1]);
  assert.match(lines[1]!, /worth \$0\.00 to us/);
});

test("the exchange feed forgets its prices when it goes quiet, and reconnects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sockets: any[] = [];
  const x = new Exchange(["MONUSDT", "MONUSDT", "BTCUSDT"], (url) => {
    const ws = { url, close: () => {} };
    sockets.push(ws);
    return ws as never;
  });
  x.start();
  assert.equal(sockets[0].url.split("miniTicker").length, 3, "each pair once");
  assert.equal(x.price("MONUSDT"), 0);
  sockets[0].onmessage({ data: '{"data":{"s":"MONUSDT","c":"0.00803"}}' });
  sockets[0].onmessage({ data: "nonsense" });
  assert.equal(x.price("MONUSDT"), 0.00803);
  t.mock.timers.tick(6000);
  assert.equal(x.price("MONUSDT"), 0, "too old");
  t.mock.timers.tick(5000);
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].onclose();
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 3);
  x.stop();
});
