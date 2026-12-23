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
import { ADDR, ROUTES } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { Ledger } from "../src/ledger.ts";
import { decodeScan, LENS_OVERRIDE, scanCall } from "../src/lens.ts";
import { hex, must } from "../src/market.ts";
import { payOut } from "../src/payout.ts";
import { Endpoint, type RpcCall, type RpcResult } from "../src/rpc.ts";
import { Safety } from "../src/safety.ts";
import { loadSettings } from "../src/settings.ts";
import { ensureContract, retire } from "../src/setup.ts";

const GAP_BLOCK = 131685594;
const PORT = 20_000 + (process.pid % 20_000);
const URL_ = `http://127.0.0.1:${PORT}`;
const BASE_FEE = 100n * 10n ** 9n;
/** Throwaway wallets for a local fork. */
const wallet = (n: number) => privateKeyToAccount(`0x${(0x6b75726f6900 + n).toString(16).padStart(64, "0")}`);
const [me, ana, ben, eve] = [wallet(0x31), wallet(0x41), wallet(0x42), wallet(0x43)].map((w) => w.address) as [Address, Address, Address, Address];
const bot = wallet(0x32);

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

test("shares the profit of a real gap between three wallets, and starts over with new shares", async () => {
  const home = mkdtempSync(join(tmpdir(), "kuroi-split-"));
  const settings = (split: string, mode = "live") => loadSettings({ KUROI_MODE: mode, KUROI_OWNER: me, KUROI_DATA_DIR: home, KUROI_SPLIT: split });
  const cfg = settings(`${me}:40,${ana}:30,${ben}:30`);
  await rpc("anvil_setBalance", bot.address, hex(parseEther("2000")));
  await assert.rejects(ensureContract(settings(`${me}:40,${bot.address}:30`), [node], bot, () => {}), /bot's own wallet/);
  const c = await ensureContract(cfg, [node], bot, console.log);
  assert.ok("address" in c && c.split);
  assert.deepEqual(await ensureContract(cfg, [node], bot, () => assert.fail("must not deploy twice")), c);
  await assert.rejects(ensureContract(settings(`${me}:41,${ana}:30,${ben}:30`), [node], bot, () => {}), /shares are fixed/);
  await assert.rejects(ensureContract(settings(""), [node], bot, () => {}), /shares are fixed/);

  const limits = { ...cfg.limits, dailyLossUsd: 5, maxFeeUsd: 5, maxTradeUsd: 5000 };
  const engine = await Engine.create({
    live: { ...limits, contract: c.address, key: "0x" }, account: bot, nodes: [node], sendNodes: [node],
    prices: { usd: (t, x) => (t === ADDR.usdc ? Number(x) / 1e6 : null), monUsd: 0.0078 },
    safety: new Safety(limits, join(home, "safety.json"), join(home, "STOP")), ledger: new Ledger(home, "trades"),
    rates: new WinRates(), saveRates: () => {},
  });
  const head = async () => Number(await rpc("eth_blockNumber"));
  const snapshot = decodeScan(await rpc("eth_call", scanCall(ROUTES), "latest", LENS_OVERRIDE));
  let hash: Hex | null = null;
  for (let i = 0; i < 5 && !hash; i++) hash = await engine.onSnapshot({ ...snapshot, block: await head() }, BASE_FEE);
  assert.ok(hash, engine.lastSkip);
  while (!engine.idle) await engine.onHead(await head(), BASE_FEE);

  const start = await Promise.all([me, ana, ben].map(usdcOf));
  const lines: string[] = [];
  // Blocks keep coming while a payout waits for its transactions.
  const beat = setInterval(() => void head().then((b) => engine.onHead(b, BASE_FEE)).catch(() => {}), 100);
  const pay = (minUsd: number) => payOut({
    nodes: [node], contract: c.address, split: c.split, tokens: [ADDR.usdc, ADDR.wmon, ADDR.native], minUsd,
    usd: (t, x) => (t === ADDR.usdc ? Number(x) / 1e6 : null), run: (to, data) => engine.errand(to, data),
    log: (s) => {
      lines.push(s);
      console.log(s);
    },
  });
  assert.equal(await pay(1000), true);
  assert.deepEqual(lines, [], "too little to bother");
  assert.equal(await pay(1), true, lines.join("\n"));
  const got = (await Promise.all([me, ana, ben].map(usdcOf))).map((x, i) => x - start[i]!);
  const total = got.reduce((a, b) => a + b);
  console.log(`paid out ${got.map((x) => `$${Number(x) / 1e6}`).join(", ")}`);
  assert.ok(total > 5_900_000n, `only ${total}`);
  assert.ok(Math.abs(Number(got[0]! * 10n - total * 4n)) < 40 && got[1] === got[2], got.join(" "));
  assert.equal(await usdcOf(c.address), 0n);
  lines.length = 0;
  assert.equal(await pay(0), true);
  assert.deepEqual(lines, [], "nothing left, so nothing is sent");
  clearInterval(beat);
  while (!engine.idle) await engine.onHead(await head(), BASE_FEE);

  // MON that ended up in the contract is shared as well; the bot's own MON goes back to the owner.
  await rpc("anvil_setBalance", c.address, hex(parseEther("10")));
  const mon = await Promise.all([me, ana].map(monOf));
  const next = settings(`${me}:25,${ana}:25,${ben}:25,${eve}:25`, "retire");
  await retire(next, [node], bot, [ADDR.usdc, ADDR.wmon], console.log);
  assert.equal((await monOf(ana)) - mon[1]!, parseEther("3"));
  assert.ok((await monOf(me)) - mon[0]! > parseEther("1900"));
  assert.ok(!existsSync(join(home, "contract.json")) && !existsSync(join(home, "split.json")));
  assert.ok(readdirSync(home).includes(`contract-${getAddress(c.address)}.json`));

  await rpc("anvil_setBalance", bot.address, hex(parseEther("2000")));
  const again = await ensureContract({ ...next, mode: "live" }, [node], bot, console.log);
  assert.ok("address" in again && again.split && again.address !== c.address && again.split !== c.split);
});
