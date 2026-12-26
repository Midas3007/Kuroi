// Takes a real past liquidation through the whole live path: find the loan, plan the sale, sign, send, book.
//   pnpm test:fork      (needs Foundry; reads Monad mainnet, sends nothing to it)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { WinRates } from "../src/bid.ts";
import { bundle, unbundle } from "../src/bundle.ts";
import { ADDR } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { LiquidationHunter, type Desk } from "../src/hunters.ts";
import { Kyber } from "../src/kyber.ts";
import { Ledger } from "../src/ledger.ts";
import { LoanBook } from "../src/loans.ts";
import { hex, must } from "../src/market.ts";
import { Prices } from "../src/prices.ts";
import { Endpoint, type RpcCall, type RpcResult } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { ensureContract } from "../src/setup.ts";
import { Shadow } from "../src/shadow.ts";
import { FEEDS } from "../src/forecast.ts";
import type { Head } from "../src/feed.ts";
import { Forecaster } from "../src/tries.ts";

/** One block before someone else took a $602 bonus on this loan, in transaction 0x9b2e7b90…. */
const BLOCK = 129816885;
const BORROWER = "0x7ad3486da9dc64b6e6e21f9c1fa8bd584e7d16c8";
const PORT = 20_000 + ((process.pid + 7777) % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
const OWNER = "0x00000000000000000000000000000000000000A1";
const me = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000006b75726f6932");
/** The fork fetches state from mainnet the first time it is touched, far slower than the bot would wait for a real node. */
class Patient extends Endpoint {
  override batch(calls: RpcCall[]): Promise<RpcResult[]> {
    return super.batch(calls, 100_000);
  }
}
const node = new Patient(URL_, 1000);
const rpc = async (method: string, ...params: unknown[]) => (await must([node], [{ method, params }]))[0];
const GWEI = 10n ** 9n;
let anvil: ReturnType<typeof spawn>;
let clean: string;

before(async () => {
  const fork = process.env.MONAD_FORK_URL ?? "https://rpc.monad.xyz";
  anvil = spawn(
    "anvil",
    ["--fork-url", fork, "--fork-block-number", String(BLOCK), "--port", String(PORT), "--chain-id", "143",
      "--gas-limit", "200000000", "--base-fee", "100000000000", "--silent"],
    { stdio: "ignore" },
  );
  for (let i = 0; ; i++) {
    const up = await node.batch([{ method: "eth_chainId", params: [] }]).catch(() => null);
    if (up) break;
    if (i > 100) throw new Error("anvil did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
  clean = await rpc("evm_snapshot");
});

after(() => {
  anvil.kill();
});

/** The whole bot around this one loan, with its contract deployed. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kuroi-liq-"));
  const cfg = loadSettings({ KUROI_MODE: "live", KUROI_OWNER: OWNER, KUROI_DATA_DIR: dir });
  await rpc("anvil_setBalance", me.address, hex(parseEther("400")));
  // Anvil dates its blocks by this machine's clock, but price feeds and interest need the time of the fork.
  const forkTime = Number((await rpc("eth_getBlockByNumber", "latest", false)).timestamp);
  await rpc("evm_setNextBlockTimestamp", forkTime + 1);
  const c = await ensureContract(cfg, [node], me, console.log);
  assert.ok("address" in c);

  const prices = new Prices([node]);
  await prices.start();
  const safety = new Safety(cfg.limits, join(dir, "safety.json"), join(dir, "STOP"));
  const engine = await Engine.create({
    live: { ...cfg.limits, contract: c.address, key: "0x" }, account: me, nodes: [node], sendNodes: [node], prices, safety,
    ledger: new Ledger(dir, "trades"), rates: new WinRates(), saveRates: () => {},
  });
  const now = { block: await head() };
  const desk: Desk = {
    nodes: [node], historyNodes: [node], eventNodes: [node], prices, ledger: new Ledger(dir, "watch"), log: console.log,
    shadow: new Shadow([node], c.address), kyber: new Kyber(), head: () => now.block,
    fire: (kind, o) => engine.onOutcome(kind, o, now.block, 100n * GWEI),
    blind: async (chain) => (await engine.onForecast(chain, now.block)) ?? "refused",
    room: () => engine.tryRoom(),
  };
  const nobody = "0x00000000000000000000000000000000000000b2";
  const book = new LoanBook([node], [node], prices, { block: now.block, aave: [BORROWER, nobody] });
  const logs = () =>
    readdirSync(dir).filter((f) => f.endsWith("jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const rows = () => logs().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { cfg, contract: c.address, prices, safety, engine, now, desk, book, logs, rows };
}
const head = async () => Number(await rpc("eth_blockNumber"));

/** Books what was sent. Mining it can also wait on mainnet state. */
async function settle(engine: Engine, block: number): Promise<void> {
  for (let i = 0; i < 60 && !engine.idle; i++) {
    await engine.onHead(block);
    if (!engine.idle) await new Promise((r) => setTimeout(r, 1000));
  }
}

test("finds the loan, sells the collateral, repays, and books the bonus", async () => {
  const { cfg, contract, prices, engine, now, desk, book, logs, rows } = await setup();
  await book.refresh();
  assert.deepEqual(book.hot.map((l) => l.user), [BORROWER]);

  const under = async () => {
    const checks = book.hotChecks();
    return checks.decode(unbundle(await rpc("eth_call", ...bundle(checks.reads).params)));
  };
  assert.equal((await under()).length, 1);
  const hunter = new LiquidationHunter(desk, book);
  now.block = await head();
  await hunter.onUnder(await under(), now.block);
  assert.equal(hunter.totals.sent, 1, logs());
  await settle(engine, now.block);

  const result = rows().find((r) => r.type === "result");
  assert.equal(result?.won, true, logs());
  console.log(`kept $${result.grossUsd.toFixed(2)} of the $602 bonus, fee $${result.feeUsd.toFixed(3)}`);
  assert.ok(result.grossUsd > 400);
  assert.ok(result.feeUsd < cfg.limits.maxLiquidationFeeUsd);
  const usdc = BigInt(await rpc("eth_call", { to: ADDR.usdc, data: `0x70a08231${contract.slice(2).padStart(64, "0")}` }, "latest"));
  // The bid was paid by selling a little more than it needed, and what that left over is in MON.
  const mon = (Number(BigInt(await rpc("eth_getBalance", contract, "latest"))) / 1e18) * prices.monUsd;
  assert.ok(mon > 0 && mon < 10, `$${mon} of MON`);
  assert.ok(Math.abs(Number(usdc) / 1e6 + mon - result.grossUsd) < 1, "the profit is in the contract");
});

test("tries early: one before the price update costs a little, one in the same block takes the loan", async () => {
  await rpc("evm_revert", clean);
  const { prices, safety, engine, now, desk, book, logs, rows } = await setup();
  // Undo the price drop that made this loan unsafe, so that it is healthy again and an update can still come.
  const mon = FEEDS[0]!;
  const higher = Object.entries(prices.pretend(mon.tokens, 1.015)) as [`0x${string}`, { code: string }][];
  const real = await Promise.all(higher.map(async ([at]) => [at, await rpc("eth_getCode", at, "latest")] as const));
  for (const [at, { code }] of higher) await rpc("anvil_setCode", at, code);
  await prices.refresh();
  await book.refresh();
  const loan = book.hot[0]!;
  assert.ok(loan.health > 1 && loan.health < 1.02, `health ${loan.health}`);

  await rpc("evm_setAutomine", false);
  now.block = await head();
  const answer = prices.usd(mon.tokens[0]!, 10n ** 18n)!;
  const f = new Forecaster(desk, book, new WinRates());
  // An update every 100 blocks, the last one 99 ago.
  for (let i = 15; i >= 0; i--) {
    const p = answer * (1 + (i % 2) * 0.001);
    f.feeds[0]!.onSpot(p);
    f.feeds[0]!.onAnswer(now.block - 99 - i * 100, p);
  }
  await f.onHead({ number: now.block, baseFee: 100n * GWEI } as Head, () => answer);
  while (!/"prepared"|"error"/.test(logs())) await new Promise((ok) => setTimeout(ok, 100));
  assert.ok(f.planFor(loan), logs());
  assert.equal(engine.idle, true, "no reason to try while the exchange shows no drop");

  const attempt = async (updated: boolean) => {
    now.block = await head();
    await f.onHead({ number: now.block, baseFee: 100n * GWEI } as Head, () => answer * 0.97);
    assert.equal(engine.idle, false, logs());
    if (updated) for (const [at, code] of real) await rpc("anvil_setCode", at, code);
    await rpc("evm_mine");
    await settle(engine, now.block + 1);
    return rows().findLast((r) => r.type === "result");
  };
  const early = await attempt(false);
  assert.equal(early.won, false);
  assert.ok(early.feeUsd < 0.01, `$${early.feeUsd}`);
  assert.equal(safety.snapshot.failsInARow, 0);
  const spent = safety.snapshot.triesUsd!;
  assert.ok(spent > early.feeUsd && spent < early.feeUsd * 1.5, "the try and the marker in front of it");

  const hit = await attempt(true);
  assert.equal(hit.won, true, logs());
  console.log(`a try at $${hit.feeUsd.toFixed(4)} took $${hit.grossUsd.toFixed(2)}`);
  assert.ok(hit.grossUsd > 300);
  assert.ok(Math.abs(safety.snapshot.netUsd - (hit.grossUsd - hit.feeUsd)) < 1e-6);
});
