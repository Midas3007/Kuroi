// Sharing the profit, on a local fork of Monad: deploy both contracts, take a real past gap, pay everyone, change the shares.
//   pnpm test:fork      (needs Foundry; reads Monad mainnet, sends nothing to it)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { getAddress, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { WinRates } from "../src/bid.ts";
import { bundle, forgetDeployed, HELPERS, unbundle } from "../src/bundle.ts";
import { ADDR, ROUTES } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { Ledger } from "../src/ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall } from "../src/lens.ts";
import { hex, must } from "../src/market.ts";
import type { PaidOut } from "../src/panel.ts";
import { holdings, hostingDue, payOut } from "../src/payout.ts";
import { Endpoint, type RpcCall, type RpcResult } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { ensureContract, ensureHelpers, retire } from "../src/setup.ts";

const GAP_BLOCK = 131685594;
const PORT = 20_000 + (process.pid % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
const BASE_FEE = 100n * 10n ** 9n;
/** Throwaway wallets for a local fork. */
const wallet = (n: number) => privateKeyToAccount(`0x${(0x6b75726f6900 + n).toString(16).padStart(64, "0")}`);
const [me, ana, ben, eve] = [wallet(0x31), wallet(0x41), wallet(0x42), wallet(0x43)].map((w) => w.address) as [Address, Address, Address, Address];
const bot = wallet(0x32);
/** Gets the money for hosting, and no share. */
const host = wallet(0x44).address;

/** The fork fetches state from mainnet the first time it is touched, far slower than the engine would wait for a real node. */
class Patient extends Endpoint {
  override batch(calls: RpcCall[]): Promise<RpcResult[]> {
    return super.batch(calls, 60_000);
  }
}
const node = new Patient(URL_, 1000);
const rpc = async (method: string, ...params: unknown[]) => (await must([node], [{ method, params }]))[0];
const usdcOf = async (a: string) =>
  BigInt(await rpc("eth_call", { to: ADDR.usdc, data: `0x70a08231${a.slice(2).toLowerCase().padStart(64, "0")}` }, "latest"));
const monOf = async (a: string) => BigInt(await rpc("eth_getBalance", a, "latest"));
let anvil: ReturnType<typeof spawn>;

before(async () => {
  anvil = spawn(
    "anvil",
    ["--fork-url", process.env.MONAD_FORK_URL ?? "https://rpc.monad.xyz", "--fork-block-number", String(GAP_BLOCK), "--port", String(PORT),
      "--chain-id", "143", "--gas-limit", "200000000", "--base-fee", String(BASE_FEE), "--silent"],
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
});
after(() => {
  anvil.kill();
});

test("takes gas and hosting from the profit of a real gap, shares the rest between three wallets, and starts over with new shares", async () => {
  const home = mkdtempSync(join(tmpdir(), "kuroi-split-"));
  const settings = (split: string, mode = "live") => loadSettings({ KUROI_MODE: mode, KUROI_OWNER: me, KUROI_DATA_DIR: home, KUROI_SPLIT: split, KUROI_HOSTING_WALLET: host });
  const cfg = settings(`${me}:40,${ana}:30,${ben}:30`);
  await rpc("anvil_setBalance", bot.address, hex(parseEther("2000")));
  await assert.rejects(ensureContract(settings(`${me}:40,${bot.address}:30`), [node], bot, () => {}), /bot's own wallet/);
  await assert.rejects(ensureContract({ ...cfg, costs: { ...cfg.costs, hostingWallet: bot.address } }, [node], bot, () => {}), /HOSTING_WALLET must not be the bot/);
  const c = await ensureContract(cfg, [node], bot, console.log);
  assert.ok("address" in c && c.split);
  assert.deepEqual(await ensureContract(cfg, [node], bot, () => assert.fail("must not deploy twice")), c);
  await assert.rejects(ensureContract(settings(`${me}:41,${ana}:30,${ben}:30`), [node], bot, () => {}), /shares and costs are fixed/);
  await assert.rejects(ensureContract({ ...cfg, costs: { ...cfg.costs, hostingUsdMonth: 99 } }, [node], bot, () => {}), /costs are fixed/);
  await assert.rejects(ensureContract({ ...cfg, costs: { ...cfg.costs, hostingWallet: eve } }, [node], bot, () => {}), /costs are fixed/);
  await assert.rejects(ensureContract(settings(""), [node], bot, () => {}), /shares and costs are fixed/);

  const limits = { ...cfg.limits, dailyLossUsd: 5, maxFeeUsd: 5, maxTradeUsd: 5000 };
  const engine = await Engine.create({
    live: { ...limits, contract: c.address, key: "0x" }, account: bot, nodes: [node], sendNodes: [node],
    prices: { usd: (t, x) => (t === ADDR.usdc ? Number(x) / 1e6 : null), monUsd: 0.0078 },
    safety: new Safety(limits, join(home, "safety.json"), join(home, "STOP")), ledger: new Ledger(home, "trades"),
    rates: new WinRates(), saveRates: () => {},
  });
  engine.auctions = false; // a bid would leave less to share
  const head = async () => Number(await rpc("eth_blockNumber"));
  const snapshot = decodeScan(await rpc("eth_call", scanCall(ROUTES), "latest", LENS_OVERRIDE));
  let hash: Hex | null = null;
  for (let i = 0; i < 5 && !hash; i++) hash = await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE);
  assert.ok(hash, engine.lastSkip);
  while (!engine.idle) await engine.onHead(await head(), BASE_FEE);

  // The bot is 150 MON short.
  await rpc("anvil_setBalance", bot.address, hex(parseEther("150")));
  await rpc("evm_mine");
  const start = await Promise.all([me, ana, ben, bot.address].map(usdcOf));
  const lines = [] as string[];
  const sum: PaidOut = { at: 0, gasUsd: 0, hostingUsd: 0, sharedUsd: 0, to: {} };
  // Blocks keep coming while a payout waits for its transactions.
  const beat = setInterval(() => void head().then((b) => engine.onHead(b, BASE_FEE)).catch(() => {}), 100);
  const pay = (minUsd: number) => payOut({
    nodes: [node], contract: c.address, split: c.split, tokens: [ADDR.usdc, ADDR.wmon, ADDR.native], minUsd, sum,
    usd: (t, x) => (t === ADDR.usdc ? Number(x) / 1e6 : null), run: (to, data) => engine.errand(to, data),
    log: (s) => {
      lines.push(s);
      console.log(s);
    },
  });
  assert.equal(await pay(1000), true);
  assert.equal(lines.length, 0, "too little to bother");
  assert.equal(await pay(1), true, lines.join("\n"));
  const now = (await Promise.all([me, ana, ben, bot.address].map(usdcOf))).map((x, i) => x - start[i]!);
  const gas = now.pop()!;
  assert.ok(gas > 1_000_000n && gas < 5_000_000n, `150 MON of gas should be a few dollars at the most, got ${gas}`);
  const got = now;
  const total = got.reduce((a, b) => a + b);
  assert.ok(lines[0]!.startsWith("COSTS gas: USDC"), lines.join("\n"));
  console.log(`paid out ${got.map((x) => `$${Number(x) / 1e6}`).join(", ")}`);
  assert.ok(total + gas > 5_900_000n, `only ${total}`);
  assert.ok(Math.abs(Number(got[0]! * 10n - total * 4n)) < 100 && got[1] === got[2], got.join(" "));
  assert.equal(await usdcOf(c.address), 0n);
  // What Telegram reports is what the wallets got.
  const usd = (x: bigint) => Number(x) / 1e6;
  assert.ok(Math.abs(sum.gasUsd - usd(gas)) < 1e-6 && Math.abs(sum.sharedUsd - usd(total)) < 1e-5 && Math.abs(sum.hostingUsd - usd(await usdcOf(host))) < 1e-6, JSON.stringify(sum));
  assert.equal(sum.to[getAddress(ana)], usd(got[1]!));
  assert.equal(Object.keys(sum.to).length, 3);
  lines.length = 0;
  assert.equal(await pay(0), true);
  assert.equal(lines.length, 0, "nothing left, so nothing is sent");

  // A day later there is a day of hosting to pay as well. The gas is already in the bot's wallet, so none is taken again.
  // Kuru is empty by now: it refuses withdrawals while its price feed is old, and time does not move a frozen fork's feeds.
  await rpc("evm_increaseTime", 86_400);
  await rpc("anvil_dealERC20", c.address, ADDR.usdc, hex(10_000_000n));
  await rpc("evm_mine"); // reads see the time of the last block
  const due = await hostingDue([node], c.split);
  assert.ok(due > 0.49 && due < 0.5, `about a day of $15 a month, got ${due}`);
  const held = await holdings({ nodes: [node], contract: c.address, split: c.split, tokens: [ADDR.native, ADDR.usdc] });
  assert.equal(held[1]!.here, 10_000_000n);
  const [m0, a0, h0, g0] = [await usdcOf(me), await usdcOf(ana), await usdcOf(host), await usdcOf(bot.address)];
  lines.length = 0;
  assert.equal(await pay(1), true, lines.join("\n"));
  const [m, a] = [(await usdcOf(me)) - m0, (await usdcOf(ana)) - a0];
  const hosting = (await usdcOf(host)) - h0;
  // What the bot has spent on gas since the first payout.
  const topUp = (await usdcOf(bot.address)) - g0;
  assert.ok(topUp >= 0n && topUp < 5_000n, `${topUp}`);
  assert.ok(hosting > 490_000n && hosting < 500_000n, `about $0.49, got ${hosting}`);
  assert.ok(Math.abs(Number(m * 3n - a * 4n)) < 10 && Math.abs(Number(hosting + topUp + (a * 10n) / 3n - 10_000_000n)) < 10, `hosting goes to its own wallet, and the rest is shared: ${[m, a, hosting, topUp]}`);
  assert.ok(lines.some((l) => l.startsWith("COSTS hosting: USDC")), lines.join("\n"));
  clearInterval(beat);
  while (!engine.idle) await engine.onHead(await head(), BASE_FEE);

  // MON that ended up in the contract is shared, and so are the bot's own MON and its gas money that is still in USDC.
  await rpc("anvil_setBalance", bot.address, hex(parseEther("290")));
  const before = await usdcOf(ana);
  await rpc("anvil_setBalance", c.address, hex(parseEther("10")));
  const mon = await Promise.all([me, ana].map(monOf));
  const next = settings(`${me}:25,${ana}:25,${ben}:25,${eve}:25`, "retire");
  await retire(next, [node], bot, [ADDR.usdc, ADDR.wmon], console.log);
  const [mine, hers] = [(await monOf(me)) - mon[0]!, (await monOf(ana)) - mon[1]!];
  assert.ok(hers > parseEther("89.4") && hers < parseEther("90"), `30% of 300 MON, less a little gas: ${hers}`);
  assert.ok(mine * 3n - hers * 4n < 100n && hers * 4n - mine * 3n < 100n);
  assert.equal(await usdcOf(bot.address), 0n);
  assert.ok((await usdcOf(ana)) - before >= (gas * 29n) / 100n);
  assert.ok(!existsSync(join(home, "contract.json")) && !existsSync(join(home, "split.json")));
  assert.ok(readdirSync(home).includes(`contract-${getAddress(c.address)}.json`));

  await rpc("anvil_setBalance", bot.address, hex(parseEther("2000")));
  const again = await ensureContract({ ...next, mode: "live" }, [node], bot, console.log);
  assert.ok("address" in again && again.split && again.address !== c.address && again.split !== c.split);

  // New terms without shutting down: the members get what is there, and the bot keeps its gas.
  await rpc("anvil_dealERC20", again.address, ADDR.usdc, hex(8_000_000n));
  await rpc("anvil_dealERC20", bot.address, ADDR.usdc, hex(1_000_000n));
  const changed = { ...next, mode: "live" as const, costs: { ...next.costs, hostingWallet: null } };
  await assert.rejects(ensureContract(changed, [node], bot, () => {}), /costs are fixed/);
  await assert.rejects(ensureContract({ ...changed, replace: c.split }, [node], bot, () => {}), /costs are fixed/, "names an older one");
  const [bot0, eve0] = [await monOf(bot.address), await usdcOf(eve)];
  const swap = { ...changed, replace: again.split };
  const third = await ensureContract(swap, [node], bot, console.log);
  assert.ok("address" in third && third.split && third.address !== again.address && third.split !== again.split);
  const paid = (await usdcOf(eve)) - eve0;
  assert.ok(paid > 1_990_000n && paid <= 2_000_000n, `a quarter of $8, less a little hosting: ${paid}`);
  assert.equal(await usdcOf(again.address), 0n);
  assert.equal(await usdcOf(bot.address), 1_000_000n);
  assert.ok(bot0 - (await monOf(bot.address)) < parseEther("5"), "only gas was spent");
  assert.deepEqual(await ensureContract(swap, [node], bot, () => assert.fail("must not deploy twice")), third);
  // The same terms, for a newer trading contract.
  const fourth = await ensureContract({ ...swap, replace: third.split }, [node], bot, console.log);
  assert.ok("address" in fourth && fourth.split && fourth.address !== third.address && fourth.split !== third.split);
});

test("puts the read-only helpers on chain once, and gets the same answers from them", async () => {
  await rpc("anvil_setBalance", bot.address, hex(parseEther("12")));
  const said: string[] = [];
  const log = (x: string) => void said.push(x);
  const scan = async () => {
    const { to, data } = scanCall(ROUTES);
    const req = bundle([{ to, data }], hex(Number(await rpc("eth_blockNumber"))));
    return { sent: JSON.stringify(req).length, codes: Object.keys(req.params[2] as object).length, answer: unbundle(await rpc("eth_call", ...req.params))[0] };
  };
  const nonce = async () => Number(await rpc("eth_getTransactionCount", bot.address, "latest"));
  try {
    const n = await nonce();
    await ensureHelpers([node], null, 10, log);
    await ensureHelpers([node], bot, 10, log);
    assert.equal(await nonce(), n, "nothing is sent when only watching, or when the MON is needed for trading");
    assert.match(said.join(), /too little MON/);
    assert.equal((await scan()).codes, 1);

    await rpc("anvil_setBalance", bot.address, hex(parseEther("20")));
    await ensureHelpers([node], bot, 10, log);
    assert.equal(await nonce(), n + HELPERS.length, said.join("\n"));
    const spent = 20 - Number(await monOf(bot.address)) / 1e18;
    console.log(`both helpers cost ${spent.toFixed(3)} MON`);
    assert.ok(spent < 1);
    const after = await scan();
    forgetDeployed();
    const before = await scan();
    assert.deepEqual([before.codes, after.codes], [1, 0]);
    assert.equal(after.answer, before.answer);
    assert.ok(after.sent < before.sent / 2);
    await ensureHelpers([node], null, 10, log);
    assert.equal((await scan()).codes, 0, "found again after a restart");
    assert.equal(await nonce(), n + HELPERS.length);
  } finally {
    forgetDeployed();
  }
});
