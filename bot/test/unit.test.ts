import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { decodeDeployData, encodeAbiParameters, keccak256 } from "viem";
import { chooseBid, LADDER, LIQUIDATION_LADDER, WinRates } from "../src/bid.ts";
import { ADDR, ROUTES } from "../src/config.ts";
import { hex } from "../src/market.ts";
import { deployData, splitData } from "../src/contract.ts";
import { refuel } from "../src/refuel.ts";
import { decodeKuruFills, kuruLeg } from "../src/events.ts";
import { bundle, forgetDeployed, GAP_LENS, HELPERS, LOAN_LENS, useDeployed } from "../src/bundle.ts";
import { Changes, PRICE_UPDATE } from "../src/changes.ts";
import { HeadRace, type Head } from "../src/feed.ts";
import { kuroiAbi, kuroiInit, splitAbi, splitInit } from "../src/generated/kuroi.ts";
import { Ledger } from "../src/ledger.ts";
import { Nonces } from "../src/nonce.ts";
import { encodePlan, exits, TOKENS } from "../src/plan.ts";
import { episodes } from "../src/report.ts";
import { Endpoint, fastest, host, isRefusal, runAll } from "../src/rpc.ts";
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
  const payee = "0x00000000000000000000000000000000000000b2";
  const { args } = decodeDeployData({ abi: kuroiAbi, bytecode: kuroiInit, data: deployData(owner, me, payee) });
  assert.equal(args[0].owner, owner);
  assert.equal(args[0].payee.toLowerCase(), payee);
  assert.equal(args[0].executor.toLowerCase(), me);
  assert.deepEqual(args[1].map((r) => r.market), ROUTES.map((r) => r.market));
  assert.deepEqual(args[2], [ADDR.kyberRouter]);
});

test("reads who shares the profit, and refuses anything odd", () => {
  const me = "0x754704Bc059F8C67012fEd69BC8A327a5aafb603";
  const ana = "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A";
  const read = (KUROI_SPLIT: string, KUROI_OWNER = me) => loadSettings({ KUROI_SPLIT, KUROI_OWNER }).split;
  assert.equal(read(""), null);
  assert.deepEqual(read(`${me}:28, ${ana.toLowerCase()}:24.5,`), [{ wallet: me, parts: 2800 }, { wallet: ana, parts: 2450 }]);
  assert.throws(() => read(`${me}:28,${ana.replace("3bd", "3Bd")}:24`), /not a valid address/, "a wrong checksum is a typing error");
  assert.throws(() => read(`${me}:28,${ana.slice(0, -1)}:24`), /not a valid address/);
  assert.throws(() => read(`${me}:28,${ana}`), /not a share/);
  for (const bad of ["0", "-5", "24%", "1e3", "1.234"]) assert.throws(() => read(`${me}:28,${ana}:${bad}`), /not a share/, bad);
  assert.throws(() => read(`${me}:28,${ana}:24,${ana.toLowerCase()}:24`), /same wallet twice/);
  assert.throws(() => read(`${ana}:24`), /KUROI_OWNER is missing/);
  assert.throws(() => read(`${me}:28,0x${"0".repeat(40)}:1`), /zero address/);
});

test("costs have defaults and limits, and reach the contract in its own units", () => {
  const me = "0x754704Bc059F8C67012fEd69BC8A327a5aafb603";
  const read = (env: Record<string, string>) => loadSettings({ KUROI_OWNER: me, ...env }).costs;
  assert.deepEqual(read({}), { gasTargetMon: 300, hostingUsdMonth: 15, hostingWallet: null });
  assert.deepEqual(read({ KUROI_GAS_TARGET_MON: "0", KUROI_HOSTING_USD_MONTH: "0" }), { gasTargetMon: 0, hostingUsdMonth: 0, hostingWallet: null });
  assert.throws(() => read({ KUROI_GAS_TARGET_MON: "20" }), /GAS_TARGET/, "it would hardly be above the least the bot keeps");
  assert.throws(() => read({ KUROI_GAS_TARGET_MON: "1000000" }), /GAS_TARGET/);
  assert.throws(() => read({ KUROI_HOSTING_USD_MONTH: "15000000" }), /dollars a month/);
  const { args } = decodeDeployData({ abi: splitAbi, bytecode: splitInit, data: splitData([{ wallet: me, parts: 100 }], read({}), ADDR.morpho, me) });
  assert.equal(args[1].gasTarget, 300n * 10n ** 18n);
  assert.equal(args[1].hostingPerDay, 493_151n);
  assert.equal(args[1].kuroi, ADDR.morpho);
  assert.equal(args[1].host, me);
  const costs = read({ KUROI_HOSTING_WALLET: ADDR.usdc.toLowerCase() });
  const other = decodeDeployData({ abi: splitAbi, bytecode: splitInit, data: splitData([{ wallet: me, parts: 100 }], costs, ADDR.morpho, me) });
  assert.equal(other.args[1].host.toLowerCase(), ADDR.usdc.toLowerCase());
  assert.throws(() => read({ KUROI_REPLACE: "yes" }), /KUROI_REPLACE must be/);
  assert.throws(() => read({ KUROI_HOSTING_WALLET: "0x123" }), /HOSTING_WALLET is not a valid/);
});

test("turns its gas money into MON, but only at a fair price", async () => {
  const wallet = "0x00000000000000000000000000000000000000e1";
  const setup = (o: { wmon?: bigint; usdc?: bigint; allowed?: bigint; rate?: number; fail?: string } = {}) => {
    const ran: string[] = [];
    const said: string[] = [];
    let mon = 0n;
    const node = {
      url: "http://pretend", resting: false, waitMs: 0, stats: { requests: 0, bytes: 0, rests: 0 },
      batch: async (calls: { method: string; params: any[] }[]) => calls.map(({ method, params }) => {
        if (method === "eth_getBalance") return { result: hex(mon) };
        if (params[0].data.startsWith("0xdd62ed3e")) return { result: hex(o.allowed ?? 0n) };
        return { result: hex((params[0].to === ADDR.wmon ? o.wmon : o.usdc) ?? 0n) };
      }),
    } as any;
    const out = (x: bigint) => BigInt(Math.round((Number(x) / 1e6 / 0.008) * (o.rate ?? 1))) * 10n ** 18n;
    return {
      ran, said,
      go: () => refuel({
        nodes: [node], wallet, log: (s) => said.push(s),
        usd: (t, x) => (t === ADDR.usdc ? Number(x) / 1e6 : (Number(x) / 1e18) * 0.008),
        kyber: {
          preview: async (tokenIn, tokenOut, amountIn) => ({ tokenIn, tokenOut, amountIn, amountOut: out(amountIn), summary: {} }),
          firm: async (p) => ({ type: "router", to: p.tokenOut, router: ADDR.kyberRouter, data: "0xabcd" }),
        },
        run: async (to, data) => {
          const what = to === ADDR.wmon ? "unwrap" : to === ADDR.usdc ? "approve" : "swap";
          ran.push(what);
          if (what === o.fail) return null;
          if (what === "swap") mon += out(o.usdc!);
          return {};
        },
      }),
    };
  };
  const both = setup({ wmon: 10n ** 20n, usdc: 2_400_000n });
  await both.go();
  assert.deepEqual(both.ran, ["unwrap", "approve", "swap"]);
  assert.match(both.said.at(-1)!, /REFUELLED 300\.0 MON for \$2\.40/);

  const cases = [
    { with: { usdc: 100_000n }, ran: [], why: "too little to be worth a swap" },
    { with: { usdc: 2_400_000n, rate: 0.9 }, ran: [], why: "a bad price is refused" },
    { with: { usdc: 2_400_000n, allowed: 2_400_000n }, ran: ["swap"], why: "approved the last time" },
    { with: { usdc: 2_400_000n, fail: "approve" }, ran: ["approve"], why: "no swap without the approval" },
  ];
  for (const c of cases) {
    const t = setup(c.with);
    await t.go();
    assert.deepEqual(t.ran, c.ran, c.why);
  }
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
  assert.equal(n.release(7), false);
  assert.equal(n.release(8), true);
  assert.equal(n.peek(), 8);
  n.settle(7);
  assert.equal(n.pending.size, 0);
});

test("stops itself at the daily loss limit and stays stopped after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const make = () => new Safety({ dailyLossUsd: 1, dailyTriesUsd: 0.5, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  const s = make();
  assert.equal(s.refuse(0.5), null);
  assert.match(s.refuse(1.01)!, /daily loss/);
  s.record(-0.6, false);
  assert.match(s.refuse(0.5)!, /daily loss/);
  assert.equal(s.refuse(0.3), null, "the refusal itself does not stop the bot");
  s.record(-0.5, false);
  assert.equal(make().refuse(0.0001), "daily loss limit reached");
});

test("arbitrage rests after too many losses in a row while loans carry on, and the stop file stops both", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const s = new Safety({ dailyLossUsd: 100, dailyTriesUsd: 0.5, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  s.record(-0.01, false);
  s.record(-0.01, false);
  s.record(0.5, true);
  s.record(-0.01, false);
  s.record(-0.01, false);
  assert.equal(s.refuse(0.01), null);
  writeFileSync(join(dir, "STOP"), "");
  assert.equal(s.refuse(0.01), "stop file present");
  unlinkSync(join(dir, "STOP"));
  s.record(-0.01, false);
  assert.match(s.refuse(0.01)!, /3 losing.*resting/);
  assert.equal(s.refuse(0.01, false), null, "loans");
  assert.equal(s.refuse(0.01, true, Date.now() + 3601_000), null, "an hour later");
});

test("tries have a budget of their own inside the daily loss limit, and never cause a rest or a stop", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const make = () => new Safety({ dailyLossUsd: 1, dailyTriesUsd: 0.5, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  const s = make();
  for (let i = 0; i < 49; i++) s.recordTry(0.01);
  assert.equal(s.refuseTry(0.005), null);
  assert.match(s.refuseTry(0.02)!, /budget for tries/);
  assert.match(make().refuseTry(0.02)!, /budget for tries/, "after a restart too");
  assert.equal(s.refuse(0.5), null);
  assert.match(s.refuse(0.52)!, /daily loss/, "what tries cost counts towards the day's limit");
  s.record(4, true);
  assert.equal(s.refuseTry(0.5), null, "a win pays for more of them");
  assert.match(s.refuseTry(1.6)!, /budget for tries/);
  s.record(-4.505, false);
  assert.match(s.refuseTry(0.01)!, /daily loss/);
  assert.equal(s.snapshot.halted, null);
});

test("does not trade while it cannot save its losses, and carries on once it can", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "kuroi-")), "state");
  const s = new Safety({ dailyLossUsd: 5, dailyTriesUsd: 1, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  rmdirSync(dir);
  s.record(-1, false);
  assert.match(s.refuse(0)!, /cannot save/);
  assert.match(s.refuseTry(0)!, /cannot save/);
  mkdirSync(dir);
  assert.equal(s.refuse(0), null);
  assert.equal(JSON.parse(readFileSync(join(dir, "s.json"), "utf8")).netUsd, -1);
});

test("a log that cannot be written never throws, and finished days are compressed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  writeFileSync(join(dir, "watch-2026-01-02.jsonl"), '{"b":1}\n');
  writeFileSync(join(dir, "trades-2026-01-02.jsonl"), '{"b":2}\n');
  new Ledger(dir, "watch", true).write({ n: 5n });
  for (let i = 0; i < 100 && existsSync(join(dir, "watch-2026-01-02.jsonl")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gunzipSync(readFileSync(join(dir, "watch-2026-01-02.jsonl.gz"))).toString(), '{"b":1}\n');
  assert.ok(existsSync(join(dir, "trades-2026-01-02.jsonl")), "someone else's log is left alone");
  const gone = join(dir, "gone");
  const l = new Ledger(gone, "watch");
  rmdirSync(gone);
  l.write({ a: 1 });
});

test("a stopped bot resumes once per new token, not on every restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const open = () => new Safety({ dailyLossUsd: 5, dailyTriesUsd: 0.5, maxFailsInARow: 3 }, join(dir, "s.json"), join(dir, "STOP"));
  open().halt("test");
  assert.equal(open().resume("a"), true);
  assert.equal(open().refuse(0), null);
  open().halt("again");
  assert.equal(open().resume("a"), false);
  assert.match(open().refuse(0)!, /again/);
  assert.equal(open().resume("b"), true);
});

test("a person can start a stopped bot again, but not get a used-up loss limit back", () => {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const make = () => new Safety({ dailyLossUsd: 2, dailyTriesUsd: 1, maxFailsInARow: 5 }, join(dir, "s.json"), join(dir, "STOP"));
  const s = make();
  s.record(-2.1, false);
  assert.match(s.refuse(0.01)!, /daily loss limit reached/);
  assert.equal(s.resume("a"), true);
  s.halt("nonce 5 stuck");
  s.startAgain();
  assert.equal(s.stopped(), null);
  assert.match(s.refuse(0.01)!, /would pass the daily loss limit/);
  // KUROI_RESUME=a is still in the settings, and must not clear the next stop by itself.
  s.halt("nonce 6 stuck");
  assert.equal(make().resume("a"), false);
  assert.match(make().refuse(0)!, /nonce 6/);
});

test("the Telegram token is checked without repeating it", () => {
  const bad = "123456:short";
  assert.throws(() => loadSettings({ KUROI_TELEGRAM_TOKEN: bad }), (e: Error) => /BotFather/.test(e.message) && !e.message.includes(bad));
  assert.equal(loadSettings({}).telegramToken, null);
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

/** A block's log filter, built the way nodes build it. */
function bloomOf(...items: string[]): `0x${string}` {
  let bits = 0n;
  for (const x of items) {
    const h = BigInt(keccak256(x as `0x${string}`));
    for (const shift of [240n, 224n, 208n]) bits |= 1n << ((h >> shift) & 2047n);
  }
  return `0x${bits.toString(16).padStart(512, "0")}`;
}

test("only reads what a block touched, and everything when it cannot be sure", () => {
  const all = ROUTES.map((_, i) => i);
  const c = new Changes();
  c.onHead({ number: 100, bloom: bloomOf() });
  assert.deepEqual([c.routes, c.loans], [all, true], "the first block");
  c.done(100, all, true);

  c.onHead({ number: 101, bloom: bloomOf() });
  assert.deepEqual([c.routes, c.loans], [[], false]);
  c.onHead({ number: 102, bloom: bloomOf(ROUTES[2]!.market, ROUTES[4]!.poolId) });
  assert.deepEqual([c.routes, c.loans], [[2, 4], false]);
  c.onHead({ number: 103, bloom: bloomOf(ROUTES[2]!.market, PRICE_UPDATE[0]!) });
  c.done(102, [2, 4], false);
  assert.deepEqual([c.routes, c.loans, c.urgent], [[2], true, true], "touched again while block 102 was being read");
  c.done(103, [2], true);
  assert.equal(c.urgent, false);

  c.onHead({ number: 105, bloom: bloomOf() });
  assert.deepEqual([c.routes, c.loans, c.urgent], [all, true, true], "block 104 never arrived, and a price may have moved in it");
  c.done(105, all, true);
  c.onHead({ number: 106, bloom: null });
  assert.deepEqual([c.routes, c.loans], [all, true], "a node that leaves the filter out");
  c.done(106, all, true);
  for (let n = 107; n < 132; n++) c.onHead({ number: n, bloom: bloomOf() });
  assert.deepEqual(c.routes, []);
  assert.deepEqual([c.loans, c.urgent], [true, false], "a routine look at the loans");
  c.onHead({ number: 132, bloom: bloomOf() });
  assert.deepEqual([c.routes, c.loans, c.urgent], [all, true, false], "every 33 blocks regardless");
});

test("requests carry only the helper code they use", () => {
  const with_ = (...to: `0x${string}`[]) => Object.keys(bundle(to.map((t) => ({ to: t, data: "0x" }))).params[2] as object);
  assert.deepEqual(with_(ADDR.v4Quoter), []);
  assert.deepEqual(with_(GAP_LENS, GAP_LENS), [GAP_LENS]);
  assert.deepEqual(with_(GAP_LENS, LOAN_LENS), [GAP_LENS, LOAN_LENS]);

  const gap = HELPERS.find((h) => h.standIn === GAP_LENS)!;
  useDeployed(gap);
  try {
    assert.deepEqual(with_(GAP_LENS, LOAN_LENS), [LOAN_LENS], "one that is on chain is not sent");
    const sent = JSON.stringify(bundle([{ to: GAP_LENS, data: "0x" }])).toLowerCase();
    assert.ok(sent.includes(gap.address.slice(2).toLowerCase()) && !sent.includes(GAP_LENS.slice(2).toLowerCase()), "it is called where it is");
  } finally {
    forgetDeployed();
  }
});

/** Local stand-ins for nodes. */
async function withNodes(answers: ((id: number) => [status: number, body: object, delayMs?: number])[], run: (n: Endpoint[]) => Promise<void>) {
  const servers = answers.map((answer) =>
    createServer((req, res) => {
      let text = "";
      req.on("data", (d) => (text += d)).on("end", () => {
        const [status, body, delay = 0] = answer(JSON.parse(text).id);
        setTimeout(() => res.writeHead(status).end(JSON.stringify(body)), delay);
      });
    }),
  );
  await Promise.all(servers.map((s) => new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok))));
  try {
    await run(servers.map((s) => new Endpoint(`http://127.0.0.1:${(s.address() as AddressInfo).port}`, 1000)));
  } finally {
    for (const s of servers) s.close();
  }
}
const good = (result: string, delay = 0) => (id: number): [number, object, number] => [200, { id, result }, delay];
const bad = (message: string) => (id: number): [number, object] => [200, { id, error: { code: -32000, message } }];
const ASK = { method: "eth_call", params: [] };

test("one question is not sent as a batch, of which nodes allow fewer", async () => {
  const seen: boolean[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d)).on("end", () => {
      const q = JSON.parse(text);
      seen.push(Array.isArray(q));
      res.end(JSON.stringify(Array.isArray(q) ? q.map((x) => ({ id: x.id, result: x.method })).reverse() : { id: q.id, result: q.method }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const n = new Endpoint(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 1000);
    assert.deepEqual((await n.batch([{ method: "a", params: [] }])).map((r) => r.result), ["a"]);
    assert.deepEqual((await n.batch([{ method: "a", params: [] }, { method: "b", params: [] }])).map((r) => r.result), ["a", "b"]);
    assert.deepEqual(seen, [false, true]);
  } finally {
    server.close();
  }
});

test("a node that refuses twice in a row is left alone, and a revert is not a refusal", async () => {
  assert.ok(isRefusal("monthly capacity exceeded") && isRefusal("daily request limit reached") && isRefusal("Too many requests"));
  assert.ok(!isRefusal("execution reverted: too many shares") && !isRefusal("header not found") && !isRefusal("exceeds block gas limit"));
  await withNodes([bad("You have used up your plan's monthly credits"), good("0x1"), bad("execution reverted")], async ([out, ok, reverts]) => {
    for (let i = 0; i < 6; i++) assert.equal(await fastest([out!, ok!], ASK), "0x1");
    // One more can already be on its way when the second refusal arrives.
    assert.ok(out!.resting && out!.stats.requests <= 3 && !ok!.resting);
    for (let i = 0; i < 4; i++) await assert.rejects(fastest([reverts!], ASK), /reverted/);
    assert.equal(reverts!.resting, false);
    // Background work moves over too, and nothing hangs when every node is resting.
const moved = await runAll([out!, ok!], [ASK, ASK], { batchSize: 1 });
    assert.deepEqual(moved.map((r) => r.result), ["0x1", "0x1"]);
    await assert.rejects(fastest([out!], ASK), /credits/);
  });
  await withNodes([() => [429, {}]], async ([busy]) => {
    for (let i = 0; i < 2; i++) await assert.rejects(fastest([busy!], ASK), /429/);
    assert.equal(busy!.resting, true);
  });
});

test("the second node is asked only when the first is slow or fails, and the private node every time", async () => {
  await withNodes([good("0xa"), good("0xb")], async (n) => {
    for (let i = 0; i < 4; i++) await fastest(n, ASK, { hedgeMs: 200 });
    assert.equal(n[0]!.stats.requests + n[1]!.stats.requests, 4);
    for (let i = 0; i < 2; i++) await fastest(n, ASK);
    assert.equal(n[0]!.stats.requests + n[1]!.stats.requests, 8);
  });
  await withNodes([good("0xa", 400), good("0xb")], async ([slowOne, quick]) => {
    const t = Date.now();
    for (let i = 0; i < 2; i++) assert.equal(await fastest([slowOne!, quick!], ASK, { hedgeMs: 50 }), "0xb");
    assert.ok(Date.now() - t < 350);
  });
  await withNodes([bad("header not found"), good("0xb")], async (n) => {
    const t = Date.now();
    for (let i = 0; i < 2; i++) assert.equal(await fastest(n, ASK, { hedgeMs: 5000 }), "0xb");
    assert.ok(Date.now() - t < 1000);
  });
  await withNodes([good("0xa"), good("0xb"), good("0xc")], async ([a, b, mine]) => {
    for (let i = 0; i < 4; i++) await fastest([a!, b!], ASK, { always: mine });
    assert.deepEqual([mine!.stats.requests, a!.stats.requests + b!.stats.requests], [4, 4]);
  });
});

test("the private node's address is checked without repeating it", () => {
  assert.equal(loadSettings({}).privateNode, null);
  assert.equal(loadSettings({ MONAD_PRIVATE_URL: "https://node.example/v2/SECRET" }).privateNode, "https://node.example/v2/SECRET");
  assert.throws(() => loadSettings({ MONAD_PRIVATE_URL: "node.example/v2/SECRET" }), (e: Error) => !e.message.includes("SECRET"));
});
