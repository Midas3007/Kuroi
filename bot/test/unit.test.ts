import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeAbiParameters, keccak256 } from "viem";
import { chooseBid, LADDER, WinRates } from "../src/bid.ts";
import { ROUTES } from "../src/config.ts";
import { decodeKuruFills, kuruLeg } from "../src/events.ts";
import { HeadRace, type Head } from "../src/feed.ts";
import { Nonces } from "../src/nonce.ts";
import { episodes } from "../src/report.ts";
import { host } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { encodeTrade } from "../src/trade.ts";

const LIMITS = { maxFeeUsd: 5, minExpectedUsd: 0.001 };
const MARKET = { route: "MON", gasLimit: 1_000_000n, baseFeeWei: 100n * 10n ** 9n, monUsd: 0.008 };

test("trade call matches the contract's 30-byte layout", () => {
  const data = encodeTrade({ routeId: 2, kuruFirst: true, amountIn: 1_000_000n, minProfit: 1n, deadline: 255 });
  assert.equal(data, "0xf5000001" + "02" + "01" + "00000000000f4240" + "0000000000000001" + "00000000000000ff");
  assert.throws(() => encodeTrade({ routeId: 2, kuruFirst: true, amountIn: 2n ** 64n, minProfit: 1n, deadline: 1 }));
});

test("pool ids are the hash of their pool keys", () => {
  for (const r of ROUTES) {
    const k = r.key;
    const id = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
        [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
      ),
    );
    assert.equal(id, r.poolId, r.name);
  }
});

test("the deploy script uses the same routes as the bot", () => {
  const sol = readFileSync(new URL("../../contracts/script/Deploy.s.sol", import.meta.url), "utf8").replace(/[\s{}]+/g, "");
  ROUTES.forEach((r, i) => {
    const a = (x: string) => (BigInt(x) === 0n ? "address(0)" : x);
    const line = `if (id == ${i}) return KuroiArb.Route(${r.market}, ${r.key.fee}, ${r.key.tickSpacing}, ${a(r.base)}, ${a(r.wrapper)});`;
    assert.ok(sol.includes(line.replace(/[\s{}]+/g, "")), `route ${i} ${r.name} differs`);
  });
});

test("decodes packed Kuru fills and charges the taker fee", () => {
  const word = (1n << 200n) | (2_000n << 168n) | (50n << 72n); // maker was buying: taker sold 0.5 at 20.00
  const packed = `0x${word.toString(16).padStart(64, "0")}${"0".repeat(64)}` as const;
  assert.deepEqual(decodeKuruFills(packed), [{ takerSold: true, passive: false, matchEnd: false, price: 2000n, size: 50n }]);
  const data = encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint24" }, { type: "address" }, { type: "uint24" }, { type: "bytes" }],
    [`0x${"0".repeat(64)}`, 2000, `0x${"0".repeat(40)}`, 1000, packed],
  );
  const leg = kuruLeg(data, { pricePrecision: 100n, sizePrecision: 100n }, 18);
  assert.equal(leg.base, -5n * 10n ** 17n);
  assert.equal(leg.quote, 10_000_000n - 2_000n); // $10 less 2 bps
  assert.throws(() => decodeKuruFills("0x1234"));
});

test("skips a gap that cannot cover the gas of the races we lose", () => {
  // Base cost is $0.0008. At a 5-60% win rate, a one-cent gap leaves nothing.
  assert.equal(chooseBid({ ...MARKET, gapUsd: 0.005 }, new WinRates(), LIMITS), null);
  assert.ok(chooseBid({ ...MARKET, gapUsd: 1 }, new WinRates(), LIMITS));
});

test("never bids more than the fee cap, and expected value counts the fee in full", () => {
  const b = chooseBid({ ...MARKET, gapUsd: 100 }, new WinRates(), LIMITS)!;
  assert.ok(b.feeUsd <= LIMITS.maxFeeUsd);
  assert.ok(Math.abs(b.expectedUsd - (b.winRate * 100 - b.feeUsd)) < 1e-9);
});

test("gives up on a pair it keeps losing, then looks again once the losses are old", () => {
  const rates = new WinRates();
  const now = 1_800_000_000_000;
  for (let rung = 0; rung < LADDER.length; rung++) for (let i = 0; i < 60; i++) rates.record("MON", rung, false, now);
  const bid = (r: WinRates) => chooseBid({ ...MARKET, gapUsd: 0.05 }, r, LIMITS);
  assert.ok(rates.rate("MON", 1, now) < 0.02);
  assert.ok(rates.rate("MON", 1, now + 10 * 86400_000) > 0.12);
  assert.ok(rates.rate("WETH", 1, now) > 0.12, "other pairs are unaffected");
  const fresh = new WinRates();
  for (let rung = 0; rung < LADDER.length; rung++) for (let i = 0; i < 60; i++) fresh.record("MON", rung, false);
  assert.equal(bid(fresh), null);
  assert.deepEqual(new WinRates(JSON.parse(JSON.stringify(rates))).rate("MON", 1, now), rates.rate("MON", 1, now));
});

test("nonces are counted locally and only the newest can be released", () => {
  const n = new Nonces(7);
  n.add({ nonce: 7, sentBlock: 1 });
  n.add({ nonce: 8, sentBlock: 1 });
  assert.throws(() => n.add({ nonce: 8, sentBlock: 1 }));
  assert.throws(() => n.release(7));
  n.release(8);
  assert.equal(n.peek(), 8);
  n.settle(7);
  assert.equal(n.pending.size, 0);
});

test("stops itself at the daily loss limit and stays stopped after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const make = () => new Safety({ dailyLossUsd: 1, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  const s = make();
  assert.equal(s.refuse(0.5), null);
  assert.match(s.refuse(1.01)!, /daily loss/);
  s.record(-0.6, false);
  assert.match(s.refuse(0.5)!, /daily loss/);
  assert.equal(s.refuse(0.3), null, "the refusal itself does not stop the bot");
  s.record(-0.5, false);
  assert.equal(make().refuse(0.0001), "daily loss limit reached");
});

test("stops after too many losses in a row, and on the stop file", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const s = new Safety({ dailyLossUsd: 100, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  s.record(-0.01, false);
  s.record(-0.01, false);
  s.record(0.5, true);
  s.record(-0.01, false);
  s.record(-0.01, false);
  assert.equal(s.refuse(0.01), null);
  writeFileSync(join(dir, "STOP"), "");
  assert.equal(s.refuse(0.01), "stop file present");
  s.record(-0.01, false);
  assert.match(s.refuse(0.01)!, /3 losing/);
});

test("trading is off unless every live setting is present", () => {
  const key = `0x${"1".repeat(64)}`;
  const contract = "0x8121EE960066e4344A213F9aC7502395502aEe7a";
  const all = { KUROI_MODE: "live", KUROI_CONTRACT: contract, KUROI_EXECUTOR_KEY: key, KUROI_DAILY_LOSS_USD: "5" };
  assert.equal(loadSettings({}).live, null);
  assert.equal(loadSettings({ ...all, KUROI_MODE: undefined }).live, null, "a key alone does not turn trading on");
  assert.equal(loadSettings(all).live!.dailyLossUsd, 5);
  for (const k of ["KUROI_CONTRACT", "KUROI_EXECUTOR_KEY", "KUROI_DAILY_LOSS_USD"])
    assert.throws(() => loadSettings({ ...all, [k]: undefined }), new RegExp(k));
  assert.throws(() => loadSettings({ ...all, KUROI_DAILY_LOSS_USD: "-1" }));
  assert.throws(() => loadSettings({ KUROI_MODE: "Live" }));
});

test("never logs the API key inside an RPC URL", () => {
  assert.equal(host("https://node.example.com/v2/SECRET?key=SECRET"), "node.example.com");
});

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    this.onclose?.();
  }
  block(n: number) {
    this.onmessage?.({
      data: JSON.stringify({ params: { result: { number: `0x${n.toString(16)}`, timestamp: "0x1", baseFeePerGas: "0x64" } } }),
    });
  }
}

test("first copy of a block wins, and a dead or silent socket is reopened", async () => {
  FakeSocket.all = [];
  const heads: Head[] = [];
  const feed = new HeadRace(["wss://a", "wss://b"], (h) => heads.push(h), {
    staleMs: 60,
    maxBackoffMs: 5,
    connect: (u) => new FakeSocket(u) as unknown as WebSocket,
  });
  feed.start();
  const [a, b] = FakeSocket.all as [FakeSocket, FakeSocket];
  a.onopen!();
  assert.match(a.sent[0]!, /newHeads/);
  a.block(10);
  b.block(10);
  b.block(12);
  a.block(11); // late: 12 already arrived, the watcher fills 11 in by itself
  a.block(12);
  a.onmessage!({ data: "not json" });
  assert.deepEqual(heads.map((h) => [h.number, h.from]), [[10, "a"], [12, "b"]]);
  assert.equal(heads[0]!.baseFee, 100n);

  a.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(FakeSocket.all.filter((s) => s.url === "wss://a").length, 2);
  await new Promise((r) => setTimeout(r, 80)); // b has been silent for longer than staleMs
  assert.ok(FakeSocket.all.filter((s) => s.url === "wss://b").length >= 2);
  feed.stop();
});

test("groups consecutive blocks into one gap and splits on a hole in the data", () => {
  const g = (profit: number) => [[2, 1, 50e6, profit * 1e6, 5]];
  const eps = episodes([
    { b: 1 },
    { b: 2, g: g(0.1) },
    { b: 3, g: g(0.3) },
    { b: 4 },
    { b: 5, g: g(0.2) },
    { b: 9, g: g(0.2) },
  ]);
  assert.deepEqual(eps.map((e) => [e.from, e.blocks, e.first, e.best]), [[2, 2, 0.1, 0.3], [5, 1, 0.2, 0.2], [9, 1, 0.2, 0.2]]);
});
