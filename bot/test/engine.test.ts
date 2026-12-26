// The engine against a pretend node, for what a forked chain cannot show: several transactions in flight, nodes that
// refuse, and gaps that never work.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, parseAbi, parseTransaction, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { WinRates } from "../src/bid.ts";
import { ADDR, ROUTES } from "../src/config.ts";
import { BID_GAS } from "../src/fastlane.ts";
import { Engine, type EngineDeps, type Landed } from "../src/engine.ts";
import { kuroiAbi as abi } from "../src/generated/kuroi.ts";
import type { Snapshot } from "../src/lens.ts";
import { Safety } from "../src/safety.ts";
import { ensureContract } from "../src/setup.ts";
import { loadSettings } from "../src/settings.ts";
import type { Outcome } from "../src/shadow.ts";
import { Switches } from "../src/switches.ts";

const GWEI = 10n ** 9n;
const BASE = 100n * GWEI;
const CONTRACT = "0x00000000000000000000000000000000000000C1";
const TO = "0x00000000000000000000000000000000000000d2";
const account = privateKeyToAccount(generatePrivateKey());

/** What the pretend chain does. */
let chain: {
  sent: { nonce: number; gas: bigint; maxFee: bigint; tip: bigint; to: string; hash: Hex; list: number; data: Hex }[];
  refuse: boolean;
  landed: Map<Hex, { ok: boolean; block: number; logs?: object[] }>;
  count: number;
  asked: Map<number, number>;
  slowRoute: number | null;
  /** How many times estimating a payout fails for lack of time before it works. */
  tired: number;
  /** Whether the contract can bid in FastLane's auction. */
  auction: boolean;
  /** Whether nodes can make access lists. */
  lists: boolean;
  /** Requests that sent something. */
  posts: number;
  /** Trips to the nodes about trades. */
  rounds: number;
};
let log: any[];
let landed: Landed[];

const answer = (method: string, params: any[]): { result?: unknown; error?: { code: number; message: string } } => {
  if (method === "eth_chainId") return { result: "0x8f" };
  if (method === "eth_getCode") return { result: "0x01" };
  if (method === "eth_getTransactionCount") return { result: `0x${chain.count.toString(16)}` };
  if (method === "eth_getBalance") return { result: `0x${(300n * 10n ** 18n).toString(16)}` };
  if (method === "eth_sendRawTransaction") {
    if (chain.refuse) return { error: { code: -1, message: "not today" } };
    const t = parseTransaction(params[0]);
    const hash = keccak256(params[0]);
    chain.sent.push({ nonce: t.nonce!, gas: t.gas!, maxFee: t.maxFeePerGas!, tip: t.maxPriorityFeePerGas!, to: t.to!, hash, list: "accessList" in t ? (t.accessList?.length ?? 0) : 0, data: t.data ?? "0x" });
    return { result: hash };
  }
  if (method === "eth_getTransactionReceipt") {
    const l = chain.landed.get(params[0]);
    if (!l) return { result: null };
    return {
      result: {
        transactionHash: params[0], status: l.ok ? "0x1" : "0x0", gasUsed: "0x200000", effectiveGasPrice: "0x174876e800",
        blockNumber: `0x${l.block.toString(16)}`, transactionIndex: "0x5", logs: l.logs ?? [],
      },
    };
  }
  const data = params[0].data as string;
  if (data === "0x12345678" && chain.tired-- > 0) throw new Error("too many requests waiting");
  if (data === "0x12345678") return { result: "0x186a0" };
  if (data.startsWith("0xf5000001")) {
    const id = parseInt(data.slice(10, 12), 16);
    if (method === "eth_call") chain.asked.set(id, (chain.asked.get(id) ?? 0) + 1);
    if (id === chain.slowRoute) throw new Error("The operation was aborted due to timeout");
    if (method === "eth_createAccessList" && !chain.lists) return { error: { code: -32601, message: "method not found" } };
    // Nodes report a failed run of this one inside the answer.
    if (id === 3 && method === "eth_createAccessList") return { result: { accessList: [], gasUsed: "0x1", error: "execution reverted" } };
    if (id === 3) return { error: { code: 3, message: "execution reverted" } };
    if (method === "eth_createAccessList") return { result: { accessList: [{ address: CONTRACT, storageKeys: [`0x${"0".repeat(64)}`] }], gasUsed: "0x7a120" } };
    return { result: method === "eth_estimateGas" ? "0xf4240" : `0x${(900_000).toString(16)}` };
  }
  if (data.startsWith("0xf5")) return { result: `0x${(500_000_000).toString(16)}` };
  const { functionName, args } = decodeFunctionData({ abi, data: data as Hex }) as any;
  const reply = (result: unknown) => ({ result: encodeFunctionResult({ abi, functionName, result } as never) });
  if (functionName === "owner") return reply("0x00000000000000000000000000000000000000AA");
  if (functionName === "executor") return reply(account.address);
  if (functionName === "fastLane") return chain.auction ? reply(ADDR.fastLane) : { error: { code: 3, message: "execution reverted" } };
  const r = ROUTES[Number(args[0])]!;
  return reply({ market: r.market, fee: r.key.fee, tickSpacing: r.key.tickSpacing, base: r.base, wrapper: r.wrapper });
};
const node = {
  url: "http://pretend", resting: false, waitMs: 0, stats: { requests: 0, bytes: 0, rests: 0 },
  batch: async (calls: { method: string; params: any[] }[]) => {
    if (calls.some((c) => c.method === "eth_sendRawTransaction")) chain.posts++;
    // All that is asked at once is answered together, like one trip to a node.
    if (calls.some((c) => String(c.params[0]?.data).startsWith("0xf5000001"))) {
      trip ??= new Promise((ok) => setTimeout(() => { trip = null; chain.rounds++; ok(); }, 1));
      await trip;
    }
    return calls.map((c) => answer(c.method, c.params));
  },
} as any;
let trip: Promise<void> | null = null;

let deps: EngineDeps;
beforeEach(() => {
  chain = { sent: [], refuse: false, landed: new Map(), count: 0, asked: new Map(), slowRoute: null, tired: 0, auction: false, lists: true, posts: 0, rounds: 0 };
  log = [];
  landed = [];
  const dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const live = {
    contract: CONTRACT, key: "0x", dailyLossUsd: 2, dailyTriesUsd: 1, maxFeeUsd: 1, maxLiquidationFeeUsd: 2, minExpectedUsd: 0.002, maxTradeUsd: 2000, maxFailsInARow: 12, minBalanceMon: 10,
  } as const;
  deps = {
    live, account, nodes: [node], sendNodes: [node],
    prices: { usd: (_, x) => Number(x) / 1e6, monUsd: 0.0078 },
    safety: new Safety(live, join(dir, "s.json"), join(dir, "STOP")),
    ledger: { write: (r: object) => log.push(r) } as never,
    rates: new WinRates(), saveRates: () => {}, onLanded: (r) => landed.push(r),
  };
});

const none = { bestIn: 0n, bestProfit: 0n, probeBps: 0 };
const gaps = (block: number, m: Record<number, bigint>) =>
  ({ block, timestamp: block, routes: ROUTES.map((_, i) => ({ sides: [{ bestIn: 10n ** 9n, bestProfit: m[i] ?? 0n, probeBps: 0 }, none] })) }) as unknown as Snapshot;
const loan = (user: string, gas = 1_500_000n) =>
  ({
    plan: { body: { kind: "aave", collateral: ROUTES[0]!.base, user: `0x${user.padStart(40, "0")}` }, token: ROUTES[0]!.base, amount: 1n, hops: [] },
    ok: true, profit: 500_000_000n, gas, reason: "0x",
  }) as unknown as Outcome;

test("a gap that never works does not hide the next one, and is asked about ever more rarely", async () => {
  const e = await Engine.create(deps);
  assert.ok(await e.onSnapshot(gaps(1, { 3: 2_000_000n, 0: 900_000n }), BASE), "the good one is sent in the same block");
  chain.sent = [];
  chain.asked.clear();
  const e2 = await Engine.create(deps);
  for (let b = 1; b <= 100; b++) await e2.onSnapshot(gaps(b, { 3: 2_000_000n }), BASE);
  assert.ok(chain.asked.get(3)! <= 7, `asked ${chain.asked.get(3)} times in 100 blocks`);
});

test("a gap is checked in one trip, and the access list makes it cheaper", async () => {
  const e = await Engine.create(deps);
  assert.ok(await e.onSnapshot(gaps(1, { 0: 900_000n }), BASE));
  assert.equal(chain.rounds, 1);
  assert.equal(chain.sent[0]!.gas, 625_000n, "the 500,000 it used and a quarter more");
  assert.equal(chain.sent[0]!.list, 1);
});

/** Lets the engine make the gas lists of every pair, as it does in its first 70 blocks. */
async function prepared(): Promise<Engine> {
  const e = await Engine.create(deps);
  for (let b = 1; b <= 5 * 2 * ROUTES.length; b++) await e.prepare(b);
  chain.rounds = 0;
  chain.asked.clear();
  return e;
}

test("with a list at hand, a trade leaves before any node is asked", async () => {
  const e = await prepared();
  const going = e.onSnapshot(gaps(100, { 0: 900_000n }), BASE, Date.now() - 40);
  assert.equal(chain.rounds, 0);
  assert.ok(await going);
  assert.equal(chain.sent[0]!.list, 1);
  assert.equal(chain.sent[0]!.gas, 1_325_000n, "a quarter more than it used, and 700,000 for what a losing trade never gets to");
  assert.ok(e.lastSendMs >= 40 && e.lastSendMs < 500, `counts from when the block arrived: ${e.lastSendMs}`);
});

test("a list can come from a trade that would have lost money", async () => {
  const e = await prepared();
  assert.ok(await e.onSnapshot(gaps(100, { 3: 2_000_000n }), BASE));
  assert.equal(chain.sent[0]!.gas, 700_001n);
});

test("a gap that is not real costs one try, then rests ever longer", async () => {
  const e = await prepared();
  for (let b = 100; b < 400; b++) {
    await e.onSnapshot(gaps(b, { 3: 2_000_000n }), BASE);
    await new Promise((ok) => setTimeout(ok, 3));
    // Each lands at once and fails.
    chain.sent.forEach((x, i) => chain.landed.set(x.hash, { block: b, ok: false }));
    chain.count = chain.sent.length;
    await e.onHead(b);
  }
  assert.ok(chain.sent.length >= 2 && chain.sent.length <= 9, `sent ${chain.sent.length} in 300 blocks`);
});

test("keeps making lists, but rarely once it has them all", async () => {
  const e = await prepared();
  const calls: number[] = [];
  const real = node.batch;
  node.batch = (c: { method: string }[]) => (c[0]!.method === "eth_createAccessList" && calls.push(1), real(c));
  try {
    for (let b = 1000; b < 2000; b++) await e.prepare(b);
  } finally {
    node.batch = real;
  }
  assert.ok(calls.length >= 14 && calls.length <= 15, `${calls.length} in 1,000 blocks`);
});

test("trades without a list when no node can make one", async () => {
  chain.lists = false;
  const e = await Engine.create(deps);
  assert.ok(await e.onSnapshot(gaps(1, { 0: 900_000n }), BASE));
  assert.equal(chain.sent[0]!.gas, 1_080_000n);
  assert.equal(chain.sent[0]!.list, 0);
});

test("says why a gap was let go", async () => {
  const e = await Engine.create(deps);
  await e.onSnapshot(gaps(1, { 3: 900_000n }), BASE);
  assert.equal(e.lastSkip, "simulation failed");
  await e.onSnapshot(gaps(2, {}), BASE);
  assert.equal(e.lastSkip, "");
  assert.ok(await e.onSnapshot(gaps(3, { 0: 900_000n }), BASE));
  await e.onSnapshot(gaps(4, { 1: 900_000n }), BASE);
  assert.match(e.lastSkip, /has not landed/);
});

test("a slow node is not held against the gap", async () => {
  const e = await Engine.create(deps);
  chain.slowRoute = 0;
  assert.equal(await e.onSnapshot(gaps(1, { 0: 900_000n }), BASE), null);
  chain.slowRoute = null;
  assert.ok(await e.onSnapshot(gaps(2, { 0: 900_000n }), BASE));
});

test("a small trade in flight does not hold up a liquidation, and one loan is not tried twice at once", async () => {
  const e = await Engine.create(deps);
  assert.ok(await e.onSnapshot(gaps(30, { 0: 900_000n }), BASE));
  assert.equal(await e.onSnapshot(gaps(30, { 1: 900_000n }), BASE), null, "arbitrage goes one at a time");
  const both = await Promise.all([e.onOutcome("aave", loan("a1"), 30, BASE), e.onOutcome("aave", loan("a2"), 30, BASE), e.onOutcome("aave", loan("a1"), 30, BASE)]);
  assert.ok(both[0]);
  assert.equal(both[2], null);
  const nonces = chain.sent.map((t) => t.nonce);
  assert.deepEqual([...nonces].sort(), nonces.map((_, i) => i), "every transaction has a nonce of its own, without holes");
  // Monad leaves out the first, and rejects a block in which the rest add up to more than 10 MON.
  const rest = chain.sent.slice(1).reduce((s, t) => s + t.gas * (BASE + t.tip), 0n);
  assert.ok(rest <= 10n * 10n ** 18n, `${Number(rest) / 1e18} MON in flight`);
});

test("a second large bid within three blocks is held back, as Monad would reject it", async () => {
  const e = await Engine.create(deps);
  assert.ok(await e.onSnapshot(gaps(10, { 0: 900_000n }), BASE));
  chain.landed.set(chain.sent[0]!.hash, { ok: true, block: 11 });
  chain.count = 1;
  await e.onHead(11, BASE);
  assert.ok(e.idle);
  assert.ok(await e.onForecast([{ sale: loan("e1", 3_000_000n), priceWei: 3000n * GWEI }], 11), "9 MON fits: the first one does not count");
  assert.equal(await e.onForecast([{ sale: loan("e1", 3_000_000n), priceWei: 3000n * GWEI }], 12), null);
  assert.match(e.lastSkip, /10 MON in-flight/);
});

test("a refused transaction with others behind it is replaced instead of blocking them for ever", async () => {
  const e = await Engine.create(deps);
  const o = [{ sale: loan("b1"), priceWei: BASE }];
  chain.refuse = true;
  const first = e.onForecast(o, 50);
  const second = e.onForecast(o, 50);
  await Promise.all([first, second]);
  chain.refuse = false;
  await e.onHead(51, BASE);
  const again = await e.onForecast(o, 52);
  assert.ok(again);
  const used = new Set(chain.sent.map((t) => t.nonce));
  for (let n = 0; n < Math.max(...used); n++) assert.ok(used.has(n), `nonce ${n} was never filled`);
});

test("a replacement that does not land is replaced again, for more", async () => {
  const e = await Engine.create(deps);
  assert.ok(await e.onOutcome("aave", loan("c1"), 100, BASE));
  for (let b = 101; b <= 126; b++) await e.onHead(b, BASE * 2n);
  const cancels = chain.sent.slice(1);
  assert.equal(cancels.length, 3);
  for (let i = 1; i < cancels.length; i++) assert.ok(cancels[i]!.maxFee * 100n >= cancels[i - 1]!.maxFee * 110n, "nodes want at least 10% more");
  assert.ok(cancels.every((c) => c.nonce === 0 && c.to.toLowerCase() === account.address.toLowerCase()));
  chain.count = 1;
  chain.landed.set(cancels[1]!.hash, { ok: true, block: 127 });
  await e.onHead(127, BASE);
  assert.ok(e.idle);
  assert.equal(log.at(-1).won, false);
});

test("tries pay an exact price, stop at their budget and never count as a losing streak", async () => {
  deps.safety = new Safety({ dailyLossUsd: 2, dailyTriesUsd: 0.01, maxFailsInARow: 2 }, join(mkdtempSync(join(tmpdir(), "kuroi-")), "s.json"), "/nonexistent/STOP");
  const e = await Engine.create(deps);
  const price = 102n * GWEI;
  let sent = 0;
  for (let b = 200; b < 220; b++) {
    if (!(await e.onForecast([{ sale: loan("d1", 2_000_000n), priceWei: price }], b))) continue;
    const t = chain.sent.at(-1)!;
    assert.deepEqual([t.maxFee, t.tip], [price, price]);
    chain.landed.set(t.hash, { ok: false, block: b + 1 });
    chain.count = ++sent;
    await e.onHead(b + 1, BASE);
  }
  // Each costs 2,097,152 gas x 100 gwei x $0.0078 = $0.0016.
  assert.equal(sent, 6);
  assert.match(e.lastSkip, /budget for tries/);
  assert.equal(deps.safety.refuse(0.1), null);
  assert.ok(landed.every((l) => l.lane === "try" && !l.won && l.blocksWaited === 1));
});

test("a chain goes out in one request per node, in order, with an empty marker before each sale", async () => {
  const e = await Engine.create(deps);
  await e.onHead(200, BASE);
  assert.equal(e.tryRoom(), 5n * 10n ** 17n, "enough budget for a full chain");
  const o = loan("d1", 1_000_000n);
  const steps = [104n, 102n].flatMap((p) => [{ sale: null, priceWei: p * GWEI }, { sale: o, priceWei: p * GWEI }]);
  const before = chain.posts;
  assert.ok(await e.onForecast(steps, 200));
  assert.equal(chain.posts - before, 1);
  assert.deepEqual(chain.sent.map((t) => [t.nonce, t.gas, t.maxFee / GWEI, t.to.toLowerCase() === account.address.toLowerCase()]), [
    [0, 499_999n, 104n, true], [1, 1_000_000n, 104n, false], [2, 499_999n, 102n, true], [3, 1_000_000n, 102n, false],
  ]);
  const cost = chain.sent.reduce((s, t) => s + t.gas * t.maxFee, 0n);
  const budget = BigInt(Math.floor((1 / 0.0078) * 1e9)) * GWEI;
  assert.ok(e.tryRoom() <= budget - cost, "what is on its way counts towards the budget");
  chain.sent.forEach((t, i) => chain.landed.set(t.hash, { ok: i % 2 === 0, block: 201 }));
  chain.count = 4;
  await e.onHead(201, BASE);
  assert.ok(e.idle);
  assert.ok(landed.every((l) => l.lane === "try" && !l.won), "a marker that works is not a win");
  assert.equal(deps.safety.snapshot.netUsd, 0);
  assert.ok(deps.safety.snapshot.triesUsd! > 0);
});

const auction = parseAbi([
  "function flashExecutionBid(uint256 bidAmount, bytes32[] txHashes, uint256 targetBlockNumber, bool executeOnLoss, bool payBidOnFail, address searcherToAddress, bytes searcherCallData) payable",
]);

test("bids part of a gap in FastLane's auction, books what is left, and takes a lost auction for what it is", async () => {
  chain.auction = true;
  const e = await Engine.create(deps);
  assert.ok(e.auctions);
  assert.ok(await e.onSnapshot(gaps(10, { 0: 900_000n }), BASE));
  const t = chain.sent[0]!;
  assert.equal(t.to.toLowerCase(), ADDR.fastLane.toLowerCase());
  assert.equal(t.gas, 625_000n + BID_GAS);
  const [bid, hashes, last, onLoss, payOnFail, to, inner] = decodeFunctionData({ abi: auction, data: t.data }).args;
  assert.ok(Math.abs((Number(bid) / 1e18) * 0.0078 - 0.9 * 0.42) < 1e-6);
  assert.deepEqual([hashes, last, onLoss, payOnFail, to.toLowerCase()], [[`0x${"0".repeat(64)}`], 13n, false, false, CONTRACT.toLowerCase()]);
  const sold = BigInt(inner.slice(0, 34));
  assert.equal(sold, 396_900n, "42% of the profit and a twentieth more");
  assert.ok(inner.includes("f5000001"), "around the usual trade");

  const event = (eventName: "Profit" | "Bid", data: Hex) => ({ address: CONTRACT, topics: encodeEventTopics({ abi, eventName, args: { token: ADDR.usdc } } as never), data });
  const word = (...xs: bigint[]) => encodeAbiParameters(xs.map(() => ({ type: "uint256" })), xs as never);
  chain.landed.set(t.hash, { ok: true, block: 11, logs: [event("Profit", word(900_000n)), event("Bid", word(sold, bid))] });
  chain.count = 1;
  await e.onHead(11, BASE);
  assert.equal(landed[0]!.won, true);
  assert.ok(Math.abs(landed[0]!.grossUsd - (0.9 - 0.3969)) < 1e-9);

  for (let i = 0; i < 13; i++) {
    assert.ok(await e.onSnapshot(gaps(20 + i * 10, { 0: 50_000_000n }), BASE), e.lastSkip);
    chain.landed.set(chain.sent.at(-1)!.hash, { ok: true, block: 21 + i * 10 });
    chain.count++;
    await e.onHead(21 + i * 10, BASE);
    assert.equal(landed.at(-1)!.won, false, "it worked, but earned nothing");
  }
  assert.equal(deps.safety.refuse(0.01), null, "no rest for losing auctions");
});

test("offers a fifth for an open loan, and pays in the usual way when the contract cannot bid", async () => {
  const usdc = { ...loan("a1"), plan: { ...loan("a1").plan, token: ADDR.usdc } } as Outcome;
  const old = await Engine.create(deps);
  assert.ok(await old.onOutcome("aave", usdc, 10, BASE));
  assert.equal(chain.sent[0]!.to.toLowerCase(), CONTRACT.toLowerCase());
  chain.auction = true;
  const e = await Engine.create(deps);
  assert.ok(await e.onOutcome("aave", usdc, 10, BASE));
  const { args } = decodeFunctionData({ abi: auction, data: chain.sent[1]!.data });
  assert.ok(Math.abs((Number(args[0]) / 1e18) * 0.0078 - 100) < 1e-6, "a fifth of $500");
  assert.ok(args[6].includes("f5000002"));
});

test("never deploys a second contract because a node has lost sight of the first", async () => {
  const cfg = loadSettings({ KUROI_MODE: "live", KUROI_OWNER: "0x00000000000000000000000000000000000000AA", KUROI_DATA_DIR: mkdtempSync(join(tmpdir(), "kuroi-")) });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(cfg.dataDir, "contract.json"), JSON.stringify({ address: CONTRACT, owner: cfg.owner, tx: `0x${"1".repeat(64)}` }));
  const blind = { ...node, batch: async (calls: any[]) => calls.map((c) => (c.method === "eth_getCode" ? { result: "0x" } : answer(c.method, c.params))) };
  await assert.rejects(ensureContract(cfg, [blind], account, () => {}), /not deploying a second one/);
  assert.equal(chain.sent.length, 0);
});

test("a payout runs beside trades with its own nonce, and says when it was replaced", async () => {
  const e = await Engine.create(deps);
  const sent = async (n: number) => {
    for (let i = 0; chain.sent.length < n; i++) {
      assert.ok(i < 3000, `never sent: ${e.lastSkip}`);
      await new Promise((ok) => setTimeout(ok, 1));
    }
  };
  await e.onHead(10, BASE);
  chain.tired = 1;
  const paid = e.errand(TO, "0x12345678");
  await sent(1);
  assert.equal(chain.sent[0]!.to.toLowerCase(), TO.toLowerCase());
  assert.ok(await e.onOutcome("aave", loan("f1"), 10, BASE), "a liquidation does not wait for it");
  assert.deepEqual(chain.sent.map((x) => x.nonce), [0, 1]);
  assert.equal(await e.errand(TO, "0x12345678"), null, "one at a time");
  for (const s of chain.sent) chain.landed.set(s.hash, { ok: true, block: 11 });
  chain.count = 2;
  await e.onHead(11, BASE);
  assert.equal((await paid)?.status, "0x1");
  assert.ok(e.idle);
  assert.deepEqual(landed.map((l) => l.lane).sort(), ["payout", "trade"], "only the liquidation counts as a trade");
  assert.equal(log.filter((r) => r.type === "payout" && r.won).length, 1);

  await e.onHead(20, BASE); // clear of the liquidation's large fee, which counts towards the 10 MON for a while
  const lost = e.errand(TO, "0x12345678");
  await sent(3);
  await e.onHead(30, BASE);
  assert.equal(chain.sent[3]!.to.toLowerCase(), account.address.toLowerCase(), "stuck, so it is replaced");
  chain.landed.set(chain.sent[3]!.hash, { ok: true, block: 31 });
  chain.count = 3;
  await e.onHead(31, BASE);
  assert.equal(await lost, null);

  chain.refuse = true;
  assert.equal(await e.errand(TO, "0x12345678"), null);
  assert.ok(e.idle);
  deps.safety.halt("test");
  chain.refuse = false;
  assert.equal(await e.errand(TO, "0x12345678"), null, "a stopped bot sends nothing");
  assert.equal(chain.sent.length, 4);
});

test("a switch holds back its own kind of trade only, a pause holds back all of them, and payouts go on", async () => {
  const s = new Switches(join(mkdtempSync(join(tmpdir(), "kuroi-")), "switches.json"));
  const e = await Engine.create({ ...deps, refuse: (k) => s.refuse(k) });
  await e.onHead(100, BASE);
  s.set("dex", false);
  assert.equal(await e.onSnapshot(gaps(100, { 0: 900_000n }), BASE), null);
  assert.equal(chain.asked.size, 0, "not even checked");
  assert.ok(await e.onOutcome("aave", loan("1"), 100, BASE));
  s.set("liquidations", false);
  assert.equal(await e.onOutcome("aave", loan("2"), 100, BASE), null);
  assert.equal(await e.onOutcome("morpho", loan("3"), 100, BASE, true), null);
  assert.equal(await e.onForecast([{ sale: loan("4"), priceWei: BASE }], 100), null);
  s.set("liquidations", true);
  s.pause(true);
  for (const kind of ["aave", "rfq"] as const) assert.equal(await e.onOutcome(kind, loan("5"), 100, BASE), null);
  assert.equal(await e.onForecast([{ sale: loan("6"), priceWei: BASE }], 100), null);
  assert.equal(chain.sent.length, 1);

  const paid = e.errand(TO, "0x12345678");
  while (chain.sent.length < 2) await new Promise((ok) => setTimeout(ok, 5));
  assert.equal(chain.sent[1]!.to, TO);
  for (const t of chain.sent) chain.landed.set(t.hash, { ok: true, block: 101 });
  chain.count = 2;
  await e.onHead(101, BASE);
  assert.ok(await paid);
  assert.deepEqual(landed.map((l) => l.lane).sort(), ["payout", "trade"]);
});

test("a pause also stops a trade that is being checked at that moment", async () => {
  const s = new Switches(join(mkdtempSync(join(tmpdir(), "kuroi-")), "switches.json"));
  // The pause comes with the answer to the last check, right before the trade would leave.
  const late = { ...node, batch: async (calls: { method: string; params: any[] }[]) => {
    if (calls.some((c) => c.method === "eth_call" && c.params[0].data.startsWith("0xf5"))) s.pause(true);
    return node.batch(calls);
  } };
  const e = await Engine.create({ ...deps, nodes: [late], refuse: (k) => s.refuse(k) });
  await e.onHead(100, BASE);
  assert.equal(await e.onSnapshot(gaps(100, { 0: 900_000n }), BASE), null);
  s.pause(false);
  assert.equal(await e.onOutcome("aave", loan("1"), 100, BASE), null);
  assert.equal(chain.sent.length, 0);
  assert.equal(log.filter((r) => r.type === "skip" && r.why === "paused").length, 2);
});
