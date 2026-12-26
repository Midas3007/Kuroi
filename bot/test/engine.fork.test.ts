// Runs the real engine against a local fork of Monad, frozen at a block that had a real $6 gap.
//   pnpm test:fork      (needs Foundry; reads Monad mainnet, sends nothing to it)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { WinRates } from "../src/bid.ts";
import { ADDR, ROUTES } from "../src/config.ts";
import { Engine, type EngineDeps } from "../src/engine.ts";
import { Ledger } from "../src/ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall, type Snapshot } from "../src/lens.ts";
import { hex, must } from "../src/market.ts";
import { Endpoint, type RpcCall, type RpcResult } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { ensureContract, retire } from "../src/setup.ts";
import { encodeTrade } from "../src/trade.ts";

const GAP_BLOCK = 131685594;
const PORT = 20_000 + (process.pid % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
// Throwaway keys for a local fork. Not Anvil's own: those are public, and on the real chain bots sweep them.
const OWNER = "0x00000000000000000000000000000000000000000000000000006b75726f6931";
const EXECUTOR = "0x00000000000000000000000000000000000000000000000000006b75726f6932";
const BASE_FEE = 100n * 10n ** 9n;

/** The fork fetches state from mainnet the first time it is touched, far slower than the engine would wait for a real node. */
class Patient extends Endpoint {
  override batch(calls: RpcCall[]): Promise<RpcResult[]> {
    return super.batch(calls, 60_000);
  }
}
const node = new Patient(URL_, 1000);
const rpc = async (method: string, ...params: unknown[]) => (await must([node], [{ method, params }]))[0];
let anvil: ReturnType<typeof spawn>;
let contract: Hex;
let monUsd: number;
let clean: Hex;
let snapshot: Snapshot;
let dir: string;
let deps: EngineDeps;

before(async () => {
  const fork = process.env.MONAD_FORK_URL ?? "https://rpc.monad.xyz";
  anvil = spawn(
    "anvil",
    ["--fork-url", fork, "--fork-block-number", String(GAP_BLOCK), "--port", String(PORT), "--chain-id", "143",
      "--gas-limit", "200000000", "--base-fee", String(BASE_FEE), "--silent"],
    { stdio: "ignore" },
  );
  for (let i = 0; ; i++) {
    try {
      await node.batch([{ method: "eth_chainId", params: [] }]);
      break;
    } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  // The bot deploys itself, exactly as it does in production.
  const home = mkdtempSync(join(tmpdir(), "kuroi-home-"));
  const cfg = loadSettings({ KUROI_MODE: "live", KUROI_OWNER: privateKeyToAccount(OWNER).address, KUROI_DATA_DIR: home });
  const me = privateKeyToAccount(EXECUTOR);
  await rpc("anvil_setBalance", me.address, "0x1");
  const poor = await ensureContract(cfg, [node], me, () => {});
  assert.ok("waiting" in poor && poor.waiting.includes(me.address), "asks for money instead of failing");
  await rpc("anvil_setBalance", me.address, hex(parseEther("2000")));
  const done = await ensureContract(cfg, [node], me, console.log);
  assert.ok("address" in done);
  contract = done.address;
  const again = await ensureContract(cfg, [node], me, () => assert.fail("must not deploy twice"));
  assert.deepEqual(again, { address: contract, split: null });
  await assert.rejects(ensureContract({ ...cfg, owner: ADDR.usdc }, [node], me, () => {}), /its owner cannot be changed/);
  await rpc("anvil_setBalance", privateKeyToAccount(EXECUTOR).address, hex(parseEther("2000")));
  snapshot = decodeScan(await rpc("eth_call", scanCall(ROUTES), "latest", LENS_OVERRIDE));
  // Aave's getAssetPrice(WMON). A bid in MON only makes sense at the price of that block.
  const ask = { to: ADDR.aaveOracle, data: "0xb3596f07" + ADDR.wmon.slice(2).padStart(64, "0") };
  monUsd = Number(await rpc("eth_call", ask, "latest")) / 1e8;
  // The fork fetches state from mainnet the first time it is touched, which is slower than the engine allows.
  const warm = encodeTrade({ routeId: 2, kuruFirst: false, amountIn: snapshot.routes[2]!.sides[1].bestIn, minProfit: 1n, deadline: GAP_BLOCK + 99 });
  await node.batch([{ method: "eth_estimateGas", params: [{ from: privateKeyToAccount(EXECUTOR).address, to: contract, data: warm }] }]);
  clean = await rpc("evm_snapshot");
});

after(() => {
  anvil.kill();
});

async function reset(): Promise<void> {
  await rpc("evm_revert", clean);
  // Anvil's clock runs on while the tests do, and some market makers' quotes go stale within a minute.
  await rpc("evm_setNextBlockTimestamp", Number((await rpc("eth_getBlockByNumber", "latest", false)).timestamp) + 1);
  clean = await rpc("evm_snapshot");
}

beforeEach(async () => {
  await reset();
  dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const live = {
    contract, key: EXECUTOR as Hex, dailyLossUsd: 5, dailyTriesUsd: 1, maxFeeUsd: 5, maxLiquidationFeeUsd: 5, minExpectedUsd: 0.002, maxTradeUsd: 5000, maxFailsInARow: 3, minBalanceMon: 10,
  };
  deps = {
    live,
    account: privateKeyToAccount(EXECUTOR),
    nodes: [node],
    sendNodes: [node, node],
    prices: { usd: (t, x) => (t.toLowerCase() === ADDR.usdc.toLowerCase() ? Number(x) / 1e6 : t === ADDR.native ? (Number(x) / 1e18) * monUsd : null), monUsd },
    safety: new Safety(live, join(dir, "safety.json"), join(dir, "STOP")),
    ledger: new Ledger(dir, "trades"),
    rates: new WinRates(),
    saveRates: () => {},
  };
});

const ledger = () => {
  const f = readdirSync(dir).find((x) => x.startsWith("trades"));
  return f ? readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const head = async () => Number(await rpc("eth_blockNumber"));

test("takes the gap, books the profit, takes the smaller one, then sees both are gone", async () => {
  const engine = await Engine.create(deps);
  engine.auctions = false;
  assert.deepEqual(engine.routeNames, ROUTES.map((x) => x.name));
  const hash = await engine.onSnapshot(snapshot, BASE_FEE);
  assert.ok(hash, JSON.stringify(ledger()));
  await engine.onHead(await head());

  const [sent, result] = ledger();
  assert.equal(sent.type, "sent");
  assert.equal(result.type, "result");
  assert.equal(result.won, true);
  assert.ok(Math.abs(result.grossUsd - sent.gapUsd) < 0.001, `booked ${result.grossUsd}, simulated ${sent.gapUsd}`);
  assert.ok(result.grossUsd > 5.9);
  assert.ok(result.feeUsd <= sent.feeUsd * 1.0001);
  assert.ok(Math.abs(deps.safety.snapshot.netUsd - (result.grossUsd - result.feeUsd)) < 1e-9);
  console.log(`gap $${sent.gapUsd.toFixed(3)}, fee $${result.feeUsd.toFixed(3)}, gas limit ${sent.gasLimit}`);

  // The same block had a smaller gap on WETH, which comes next.
  assert.ok(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE));
  assert.ok(ledger().some((r) => r.route === "MON" && /revert/.test(r.reason)), "the contract refuses a trade without a profit");
  await engine.onHead(await head());
  const next = ledger().at(-1);
  assert.deepEqual([next.type, next.route, next.won], ["result", "WETH", true]);
  await rpc("anvil_mine", "0x4");
  assert.equal(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), null);
});

test("bids part of the gap in FastLane's auction and books what is left", async () => {
  const engine = await Engine.create(deps);
  assert.ok(engine.auctions, "the new contract can bid");
  assert.ok(await engine.onSnapshot(snapshot, BASE_FEE), JSON.stringify(ledger()));
  await engine.onHead(await head());
  const [sent, result] = ledger();
  assert.equal(sent.route, "MON auction");
  assert.equal(result.won, true, JSON.stringify(result));
  const kept = result.grossUsd / sent.gapUsd;
  console.log(`gap $${sent.gapUsd.toFixed(3)}, bid $${sent.bidUsd.toFixed(3)}, kept $${result.grossUsd.toFixed(3)}, fee $${result.feeUsd.toFixed(3)}`);
  assert.ok(Math.abs(kept - (1 - sent.bidUsd / sent.gapUsd)) < 0.02, `kept ${kept}`);
});

test("a list made while there was no gap is good enough to take one unchecked", async () => {
  const first = await Engine.create(deps);
  first.auctions = false;
  const now = await head();
  assert.ok(await first.onSnapshot({ ...snapshot, block: now }, BASE_FEE), first.lastSkip);
  while (!first.idle) await first.onHead(await head());
  // Somebody took the gap. Now the same trade loses money, which is how a list is normally made.
  const e = await Engine.create(deps);
  const key = "2:false";
  const lists = (e as unknown as { ready: Map<string, { gas: bigint }> }).ready;
  for (let b = await head(); !lists.has(key); b++) await e.prepare(b);
  await reset();
  await rpc("evm_mine");
  const f = await Engine.create(deps);
  f.auctions = false;
  (f as unknown as { ready: typeof lists }).ready.set(key, lists.get(key)!);
  const at = await head();
  const hash = await f.onSnapshot({ ...snapshot, block: at }, BASE_FEE);
  assert.ok(hash, f.lastSkip);
  while (!f.idle) await f.onHead(at + 1);
  const won = ledger().at(-1);
  const need = BigInt((await rpc("eth_getTransactionReceipt", hash)).gasUsed);
  console.log(`# limit ${lists.get(key)!.gas}, used ${need}, list from a losing trade`);
  assert.equal(won.won, true);
  assert.ok((need * 13n) / 10n < lists.get(key)!.gas, "plenty to spare");
});

test("a rival gets there first: the trade reverts, the full fee is booked and three in a row make it rest", async () => {
  const engine = await Engine.create(deps);
  engine.auctions = false;
  for (let i = 0; i < 3; i++) {
    await rpc("evm_setAutomine", false);
    assert.ok(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), JSON.stringify(ledger().at(-1)));
    // Pause the contract in the same block, ahead of the trade: the trade fails as it would after a lost race.
    await rpc("anvil_setStorageAt", contract, `0x${"0".repeat(64)}`, `0x${"0".repeat(64)}`);
    await rpc("evm_mine");
    await engine.onHead(await head());
    const r = ledger().at(-1);
    assert.equal(r.type, "result");
    assert.equal(r.won, false);
    assert.ok(r.grossUsd === 0 && r.feeUsd > 0);
    await rpc("anvil_setStorageAt", contract, `0x${"0".repeat(64)}`, `0x${deps.account.address.slice(2).toLowerCase().padStart(64, "0")}`);
    await rpc("anvil_mine", "0x4");
  }
  await rpc("evm_setAutomine", true);
  assert.equal(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), null);
  assert.match(ledger().at(-1).why, /3 losing/);
});

test("a transaction that never lands is replaced, and nothing else is sent meanwhile", async () => {
  const engine = await Engine.create(deps);
  await rpc("evm_setAutomine", false);
  const block = await head();
  assert.ok(await engine.onSnapshot({ ...snapshot, block }, BASE_FEE));
  assert.equal(await engine.onSnapshot({ ...snapshot, block }, BASE_FEE), null, "one at a time");
  await engine.onHead(block + 7);
  assert.equal(ledger().length, 1);
  await engine.onHead(block + 8);
  const cancel = ledger().at(-1);
  assert.equal(cancel.type, "cancel");
  assert.equal(cancel.accepted, true, JSON.stringify(cancel));
  await rpc("evm_setAutomine", true);
  await rpc("evm_mine");
  await engine.onHead(await head());
  const r = ledger().at(-1);
  assert.deepEqual([r.type, r.won, r.hash], ["result", false, cancel.hash]);
  await rpc("anvil_mine", "0x4");
  assert.ok(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), JSON.stringify(ledger().at(-1)));
});

test("respects the daily loss limit, the fee cap and the MON reserve", async () => {
  // Not even the base fee fits.
  deps.live = { ...deps.live, dailyLossUsd: 0.0002 };
  deps.safety = new Safety(deps.live, join(dir, "s2.json"), join(dir, "STOP"));
  let engine = await Engine.create(deps);
  assert.equal(await engine.onSnapshot(snapshot, BASE_FEE), null);
  assert.match(ledger().at(-1).why, /daily loss limit/);

  // Room for a small bid only, so the bid is cut to fit.
  deps.safety = new Safety({ ...deps.live, dailyLossUsd: 0.05 }, join(dir, "s4.json"), join(dir, "STOP"));
  engine = await Engine.create(deps);
  assert.ok(await engine.onSnapshot(snapshot, BASE_FEE));
  assert.ok(ledger().at(-1).feeUsd <= 0.05);
  // Let it land first, or it is mined after the reset and takes the gap away from every later test.
  while (!(await rpc("eth_getTransactionReceipt", ledger().at(-1).hash))) await new Promise((r) => setTimeout(r, 20));
  await reset();

  deps.safety = new Safety({ ...deps.live, dailyLossUsd: 5 }, join(dir, "s3.json"), join(dir, "STOP"));
  await rpc("anvil_setBalance", deps.account.address, hex(parseEther("10.01")));
  engine = await Engine.create(deps);
  assert.equal(await engine.onSnapshot(snapshot, BASE_FEE), null);
  assert.equal(ledger().at(-1).why, "MON balance too low");
});

test("refuses to start with the wrong key, or the owner's key", async () => {
  const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  await assert.rejects(Engine.create({ ...deps, account: other }), /not the contract's executor/);
  const owner = privateKeyToAccount(OWNER);
  await rpc("anvil_setStorageAt", contract, `0x${"0".repeat(64)}`, `0x${owner.address.slice(2).toLowerCase().padStart(64, "0")}`);
  await assert.rejects(Engine.create({ ...deps, account: owner }), /different keys/);
});

test("retiring sends the profit and the leftover MON to the owner, and nothing anywhere else", async () => {
  const engine = await Engine.create(deps);
  engine.auctions = false;
  assert.ok(await engine.onSnapshot(snapshot, BASE_FEE), JSON.stringify(ledger()));
  await engine.onHead(await head());
  const owner = privateKeyToAccount(OWNER).address;
  const usdcOf = async (a: string) => BigInt(await rpc("eth_call", { to: ADDR.usdc, data: `0x70a08231${a.slice(2).padStart(64, "0")}` }, "latest"));
  const [usdc0, mon0] = [await usdcOf(owner), BigInt(await rpc("eth_getBalance", owner, "latest"))];
  const home = mkdtempSync(join(tmpdir(), "kuroi-home-"));
  writeFileSync(join(home, "contract.json"), JSON.stringify({ address: contract, owner, tx: "0x" }));
  const cfg = loadSettings({ KUROI_MODE: "retire", KUROI_OWNER: owner, KUROI_DATA_DIR: home });
  await retire(cfg, [node], deps.account, [ADDR.usdc, ADDR.wmon], console.log);
  assert.ok((await usdcOf(owner)) - usdc0 > 5_900_000n);
  assert.equal(await usdcOf(contract), 0n);
  assert.ok(BigInt(await rpc("eth_getBalance", owner, "latest")) - mon0 > parseEther("1900"));
  assert.ok(BigInt(await rpc("eth_getBalance", deps.account.address, "latest")) < parseEther("0.1"));
});
