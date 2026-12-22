// Runs the real engine against a local fork of Monad, frozen at a block that had a real $6 gap.
//   pnpm test:fork      (needs Foundry; reads Monad mainnet, sends nothing to it)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { WinRates } from "../src/bid.ts";
import { ROUTES } from "../src/config.ts";
import { Engine, type EngineDeps } from "../src/engine.ts";
import { Ledger } from "../src/ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall, type Snapshot } from "../src/lens.ts";
import { fetchScales, hex, must } from "../src/market.ts";
import { Endpoint } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { encodeTrade } from "../src/trade.ts";

const GAP_BLOCK = 131685594;
const PORT = 20_000 + (process.pid % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
// Anvil's public test keys. Never use them anywhere real.
const OWNER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const EXECUTOR = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const MON_USD = 0.0078;
const BASE_FEE = 100n * 10n ** 9n;

const node = new Endpoint(URL_, 1000);
const rpc = async (method: string, ...params: unknown[]) => (await must([node], [{ method, params }]))[0];
let anvil: ReturnType<typeof spawn>;
let contract: Hex;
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
  const out = execFileSync(
    "forge",
    ["script", "script/Deploy.s.sol", "--rpc-url", URL_, "--private-key", OWNER, "--broadcast", "--slow"],
    {
      cwd: new URL("../../contracts", import.meta.url).pathname,
      env: { ...process.env, EXECUTOR: privateKeyToAccount(EXECUTOR).address, ROUTES: "2" },
      encoding: "utf8",
    },
  );
  contract = out.match(/KuroiArb (0x[0-9a-fA-F]{40})/)![1] as Hex;
  await rpc("anvil_setBalance", privateKeyToAccount(EXECUTOR).address, hex(parseEther("2000")));
  snapshot = decodeScan(await rpc("eth_call", scanCall(ROUTES), "latest", LENS_OVERRIDE));
  // The fork fetches state from mainnet the first time it is touched, which is slower than the engine allows.
  const warm = encodeTrade({ routeId: 2, kuruFirst: false, amountIn: snapshot.routes[2]!.sides[1].bestIn, minProfit: 1n, deadline: GAP_BLOCK + 99 });
  await node.batch([{ method: "eth_estimateGas", params: [{ from: privateKeyToAccount(EXECUTOR).address, to: contract, data: warm }] }], 60_000);
  clean = await rpc("evm_snapshot");
});

after(() => {
  anvil.kill();
});

beforeEach(async () => {
  await rpc("evm_revert", clean);
  clean = await rpc("evm_snapshot");
  dir = mkdtempSync(join(tmpdir(), "kuroi-"));
  const live = {
    contract, key: EXECUTOR as Hex, dailyLossUsd: 5, maxFeeUsd: 5, minExpectedUsd: 0.002, maxTradeUsd: 5000, maxFailsInARow: 3, minBalanceMon: 10,
  };
  deps = {
    live,
    account: privateKeyToAccount(EXECUTOR),
    nodes: [node],
    sendNodes: [node, node],
    scales: await fetchScales([node]),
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

test("takes the gap, books the profit, then sees it is gone", async () => {
  const engine = await Engine.create(deps, MON_USD);
  assert.deepEqual(engine.routeNames, ["MON"]);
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

  assert.equal(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), null);
  assert.match(ledger().at(-1).reason, /revert/, "0xdbce7d91 is Unprofitable()");
});

test("a rival gets there first: the trade reverts, the full fee is booked and three in a row stop the bot", async () => {
  const engine = await Engine.create(deps, MON_USD);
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
    if (i === 0) {
      assert.equal(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), null);
      assert.match(ledger().at(-1).why, /10 MON in-flight/, "a second large bid within 3 blocks would be rejected by Monad");
    }
    await rpc("anvil_mine", "0x4");
  }
  await rpc("evm_setAutomine", true);
  assert.match(deps.safety.snapshot.halted!, /3 losing/);
  assert.equal(await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE), null);
  assert.match(ledger().at(-1).why, /3 losing/);
});

test("a transaction that never lands is replaced, and nothing else is sent meanwhile", async () => {
  const engine = await Engine.create(deps, MON_USD);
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
  deps.live = { ...deps.live, dailyLossUsd: 0.01 };
  deps.safety = new Safety(deps.live, join(dir, "s2.json"), join(dir, "STOP"));
  let engine = await Engine.create(deps, MON_USD);
  assert.equal(await engine.onSnapshot(snapshot, BASE_FEE), null);
  assert.match(ledger().at(-1).why, /daily loss limit/);

  deps.safety = new Safety({ ...deps.live, dailyLossUsd: 5 }, join(dir, "s3.json"), join(dir, "STOP"));
  await rpc("anvil_setBalance", deps.account.address, hex(parseEther("10.01")));
  engine = await Engine.create(deps, MON_USD);
  assert.equal(await engine.onSnapshot(snapshot, BASE_FEE), null);
  assert.equal(ledger().at(-1).why, "MON balance too low");
});

test("refuses to start with the wrong key, or the owner's key", async () => {
  const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  await assert.rejects(Engine.create({ ...deps, account: other }, MON_USD), /not the contract's executor/);
  const owner = privateKeyToAccount(OWNER);
  await rpc("anvil_setStorageAt", contract, `0x${"0".repeat(64)}`, `0x${owner.address.slice(2).toLowerCase().padStart(64, "0")}`);
  await assert.rejects(Engine.create({ ...deps, account: owner }, MON_USD), /different keys/);
});
