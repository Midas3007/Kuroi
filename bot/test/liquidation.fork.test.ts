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
import { Endpoint } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { ensureContract } from "../src/setup.ts";
import { Shadow } from "../src/shadow.ts";

/** One block before someone else took a $602 bonus on this loan, in transaction 0x9b2e7b90…. */
const BLOCK = 129816885;
const BORROWER = "0x7ad3486da9dc64b6e6e21f9c1fa8bd584e7d16c8";
const PORT = 20_000 + ((process.pid + 7777) % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
const OWNER = "0x00000000000000000000000000000000000000A1";
const me = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000006b75726f6932");
const node = new Endpoint(URL_, 1000);
const rpc = async (method: string, ...params: unknown[]) => (await must([node], [{ method, params }]))[0];
let anvil: ReturnType<typeof spawn>;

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
});

after(() => {
  anvil.kill();
});

test("finds the loan, sells the collateral, repays, and books the bonus", async () => {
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
  const head = async () => Number(await rpc("eth_blockNumber"));
  let block = await head();
  const desk: Desk = {
    nodes: [node], historyNodes: [node], eventNodes: [node], prices, ledger: new Ledger(dir, "watch"), log: console.log,
    shadow: new Shadow([node], c.address), kyber: new Kyber(), head: () => block,
    fire: (kind, o) => engine.onOutcome(kind, o, block, 100n * 10n ** 9n),
  };
  const nobody = "0x00000000000000000000000000000000000000b2";
  const book = new LoanBook([node], [node], prices, { block, aave: [BORROWER, nobody] });
  // The fork fetches state from mainnet the first time it is touched, slower than the bot is willing to wait.
  for (let i = 0; i < 8; i++) if (await book.refresh().then(() => true, () => false)) break;
  assert.deepEqual(book.hot.map((l) => l.user), [BORROWER]);

  const under = async () => {
    const checks = book.hotChecks();
    return checks.decode(unbundle(await rpc("eth_call", ...bundle(checks.reads).params)));
  };
  assert.equal((await under()).length, 1);
  const hunter = new LiquidationHunter(desk, book);
  const logs = () =>
    readdirSync(dir).filter((f) => f.endsWith("jsonl")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  // The first tries pull state from mainnet, slower than the bot is willing to wait, so let it warm up.
  let why = "";
  for (let i = 0; i < 8 && hunter.totals.sent === 0; i++) {
    block = await head();
    await hunter.onUnder(await under(), block).catch((e) => (why = String(e)));
    if (hunter.totals.sent === 0) await rpc("anvil_mine", "0x5", "0x0");
  }
  assert.equal(hunter.totals.sent, 1, `${why}\n${logs()}`);
  // Mining it can also wait on mainnet state.
  for (let i = 0; i < 60 && !engine.idle; i++) {
    await engine.onHead(block);
    if (!engine.idle) await new Promise((r) => setTimeout(r, 1000));
  }

  const rows = logs().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const result = rows.find((r) => r.type === "result");
  assert.equal(result?.won, true, logs());
  console.log(`kept $${result.grossUsd.toFixed(2)} of the $602 bonus, fee $${result.feeUsd.toFixed(3)}`);
  assert.ok(result.grossUsd > 400);
  assert.ok(result.feeUsd < cfg.limits.maxLiquidationFeeUsd);
  const usdc = BigInt(await rpc("eth_call", { to: ADDR.usdc, data: `0x70a08231${c.address.slice(2).padStart(64, "0")}` }, "latest"));
  assert.ok(Math.abs(Number(usdc) / 1e6 - result.grossUsd) < 1, "the profit is in the contract");
});
