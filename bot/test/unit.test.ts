import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeDeployData, encodeAbiParameters, keccak256 } from "viem";
import { chooseBid, LADDER, LIQUIDATION_LADDER, WinRates } from "../src/bid.ts";
import { ADDR, ROUTES } from "../src/config.ts";
import { deployData } from "../src/contract.ts";
import { decodeKuruFills, kuruLeg } from "../src/events.ts";
import { HeadRace, type Head } from "../src/feed.ts";
import { kuroiAbi, kuroiInit } from "../src/generated/kuroi.ts";
import { Nonces } from "../src/nonce.ts";
import { encodePlan, exits, TOKENS } from "../src/plan.ts";
import { episodes } from "../src/report.ts";
import { host } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { executorAccount } from "../src/setup.ts";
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

test("the contract the bot deploys carries the bot's own routes, router and owner", () => {
  const owner = "0x00000000000000000000000000000000000000A1";
  const me = "0x00000000000000000000000000000000000000e1";
  const { args } = decodeDeployData({ abi: kuroiAbi, bytecode: kuroiInit, data: deployData(owner, me) });
  assert.equal(args[0].owner, owner);
  assert.equal(args[0].executor.toLowerCase(), me);
  assert.deepEqual(args[1].map((r) => r.market), ROUTES.map((r) => r.market));
  assert.deepEqual(args[2], [ADDR.kyberRouter]);
});

test("plan calls match the contract's packed layout", () => {
  const user = "0x00000000000000000000000000000000000000aa";
  const pad = (v: number, bytes: number) => v.toString(16).padStart(bytes * 2, "0");
  const strip = (a: string) => a.slice(2).toLowerCase();
  const wrap = { type: "wmon", to: ADDR.native } as const;
  const v4 = { type: "v4", to: ADDR.usdc, fee: 500, spacing: 10 } as const;
  const got = encodePlan(
    {
      body: { kind: "aave", collateral: ADDR.wmon, user }, token: ADDR.usdc, amount: 5n,
      hops: [{ type: "split", to: ADDR.wmon, bps: 5000, hops: [wrap] }, wrap, v4, { type: "router", to: ADDR.usdc, router: ADDR.kyberRouter, data: "0xabcd" }],
    },
    9,
  );
  const zero = pad(0, 20);
  assert.equal(
    got.toLowerCase(),
    "0xf5000002" + pad(9, 8) + "01" + strip(ADDR.usdc) + pad(5, 16) + pad(1, 16) + strip(ADDR.wmon) + strip(user) +
      "07" + strip(ADDR.wmon) + pad(5000, 2) + pad(21, 2) + "04" + zero + "04" + zero +
      "00" + strip(ADDR.usdc) + pad(500, 3) + pad(10, 3) + "02" + strip(ADDR.usdc) + strip(ADDR.kyberRouter) + "0002abcd",
  );
});

test("exit paths start with the shortest and never visit a token twice", () => {
  const paths = exits(TOKENS.smon, TOKENS.usdc, 50);
  assert.ok(paths.length >= 3);
  assert.deepEqual(paths[0]!.map((h) => h.type), ["curve", "v3"]);
  for (const p of paths) {
    const seen = [TOKENS.smon as string, ...p.map((h) => h.to as string)];
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(seen.at(-1), TOKENS.usdc);
  }
  assert.deepEqual(exits(TOKENS.usdc, TOKENS.usdc), [[]]);
  assert.deepEqual(exits("0x00000000000000000000000000000000000000aa", TOKENS.usdc), []);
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

test("a liquidation bid stays small, and a capped bid still goes out", () => {
  const b = chooseBid({ ...MARKET, gapUsd: 600 }, new WinRates(), { ...LIMITS, maxFeeUsd: 100 }, LIQUIDATION_LADDER)!;
  assert.ok(b.feeUsd < 30 && b.expectedUsd > 100);
  const capped = chooseBid({ ...MARKET, gapUsd: 600 }, new WinRates(), { ...LIMITS, maxFeeUsd: 0.5 }, LIQUIDATION_LADDER)!;
  assert.ok(capped.feeUsd <= 0.5 && capped.feeUsd > 0.49 && capped.rung === 0);
  assert.equal(chooseBid({ ...MARKET, gapUsd: 600 }, new WinRates(), { ...LIMITS, maxFeeUsd: 0.0001 }, LIQUIDATION_LADDER), null);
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

test("a stopped bot resumes once per new token, not on every restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const open = () => new Safety({ dailyLossUsd: 5, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  open().halt("test");
  assert.equal(open().resume("a"), true);
  assert.equal(open().refuse(0), null);
  open().halt("again");
  assert.equal(open().resume("a"), false);
  assert.match(open().refuse(0)!, /again/);
  assert.equal(open().resume("b"), true);
});

test("trading is off by default and never starts without an owner", () => {
  const owner = "0x00000000000000000000000000000000000000A1";
  assert.equal(loadSettings({}).mode, "watch");
  assert.equal(loadSettings({ KUROI_OWNER: owner, KUROI_EXECUTOR_KEY: `0x${"1".repeat(64)}` }).mode, "watch");
  assert.throws(() => loadSettings({ KUROI_MODE: "live" }), /KUROI_OWNER/);
  assert.throws(() => loadSettings({ KUROI_MODE: "retire" }), /KUROI_OWNER/);
  assert.throws(() => loadSettings({ KUROI_MODE: "live", KUROI_OWNER: "0x12" }), /not a valid address/);
  assert.throws(() => loadSettings({ KUROI_MODE: "live", KUROI_OWNER: ADDR.native }), /zero address/);
  assert.throws(() => loadSettings({ KUROI_MODE: "LIVE", KUROI_OWNER: owner }), /must be watch/);
  assert.throws(() => loadSettings({ KUROI_DAILY_LOSS_USD: "0" }), /above zero/);
  assert.throws(() => loadSettings({ KUROI_STRATEGIES: "dex,moon" }), /may only hold/);
  const live = loadSettings({ KUROI_MODE: "live", KUROI_OWNER: owner, KUROI_STRATEGIES: "liquidations" });
  assert.deepEqual([live.mode, live.owner, live.limits.dailyLossUsd, [...live.strategies]], ["live", owner, 2, ["liquidations"]]);
});

test("makes its own key once, keeps it private, and refuses when it would be lost", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "kuroi-"));
  assert.throws(() => executorAccount({ key: null, dataDir, durable: false }), /no volume/);
  const a = executorAccount({ key: null, dataDir, durable: true });
  assert.equal(executorAccount({ key: null, dataDir, durable: true }).address, a.address);
  assert.equal(statSync(join(dataDir, "executor.key")).mode & 0o777, 0o600);
  const on = (env: object) => loadSettings({ RAILWAY_ENVIRONMENT_ID: "x", ...env });
  assert.equal(on({}).durable, false);
  assert.equal(on({ RAILWAY_VOLUME_MOUNT_PATH: "/data" }).durable, true);
  assert.equal(on({ RAILWAY_VOLUME_MOUNT_PATH: "/data" }).dataDir, "/data");
  assert.equal(on({ RAILWAY_VOLUME_MOUNT_PATH: "/data", KUROI_DATA_DIR: "/tmp/x" }).durable, false);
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
