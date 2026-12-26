import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, erc20Abi, getAddress, getContractAddress, keccak256, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEPLOYER, HELPERS, useDeployed } from "./bundle.ts";
import { ADDR, CHAIN_ID } from "./config.ts";
import type { Log } from "./arbs.ts";
import { deployData, splitData } from "./contract.ts";
import { hex, must } from "./market.ts";
import type { Endpoint } from "./rpc.ts";
import { payOut } from "./payout.ts";
import { TOKENS } from "./plan.ts";
import type { Costs, Settings, Share } from "./settings.ts";

/** Written so that a crash halfway never leaves a broken file. */
export function save(path: string, text: string, mode = 0o644): void {
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
}

/** The bot's own key. Made here on first start, kept in the data folder, never printed. */
export function executorAccount(cfg: Pick<Settings, "key" | "dataDir" | "durable">): PrivateKeyAccount {
  if (cfg.key) return privateKeyToAccount(cfg.key);
  const path = join(cfg.dataDir, "executor.key");
  if (!existsSync(path)) {
    // Money sent to a key that vanishes at the next deploy is gone for good.
    if (!cfg.durable) throw new Error("no volume attached: a key made here would be lost at the next deploy");
    mkdirSync(cfg.dataDir, { recursive: true });
    save(path, generatePrivateKey(), 0o600);
  }
  return privateKeyToAccount(readFileSync(path, "utf8").trim() as Hex);
}

interface Deployed {
  address: Address;
  owner: Address;
  /** Where the contract sends all profit. */
  payee: Address;
  tx: Hex;
}

interface DeployedSplit {
  address: Address;
  shares: Share[];
  costs: Costs;
  /** The trading contract it asks for the bot's wallet. */
  contract: Address;
  tx: Hex;
}

const load = <T>(cfg: Settings, name: string): T | null => {
  const path = join(cfg.dataDir, name);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
};
const store = (cfg: Settings, name: string, value: Deployed | DeployedSplit) => save(join(cfg.dataDir, name), JSON.stringify(value));

const nonceAndBalance = async (nodes: Endpoint[], who: Address) => {
  const [nonce, balance] = await must(nodes, [
    { method: "eth_getTransactionCount", params: [who, "latest"] },
    { method: "eth_getBalance", params: [who, "latest"] },
  ]);
  return { nonce: Number(nonce), balance: BigInt(balance) };
};

async function sendAndWait(
  nodes: Endpoint[], account: PrivateKeyAccount, tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint; nonce: number }, chainId: number,
): Promise<{ status: Hex; transactionHash: Hex; logs: Log[] }> {
  const [price] = await must(nodes, [{ method: "eth_gasPrice", params: [] }]);
  const raw = await account.signTransaction({
    type: "eip1559", chainId, maxPriorityFeePerGas: 2n * 10n ** 9n, maxFeePerGas: (BigInt(price) * 3n) / 2n + 2n * 10n ** 9n, ...tx,
  });
  const hash = keccak256(raw);
  let error = "";
  for (let i = 0; i < 60; i++) {
    // Sending the same signed bytes again is harmless, and covers a node that dropped them.
    if (i % 10 === 0) {
      const tries = await Promise.allSettled(nodes.map((n) => n.batch([{ method: "eth_sendRawTransaction", params: [raw] }])));
      for (const t of tries) if (t.status === "fulfilled" && t.value[0]?.error) error = t.value[0].error.message;
    }
    const [r] = await must(nodes, [{ method: "eth_getTransactionReceipt", params: [hash] }]);
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  throw new Error(`transaction ${hash} did not land in a minute${error ? `: ${error}` : ""}`);
}

const mon = (x: bigint) => (Number(x) / 1e18).toFixed(2);
const terms = (shares: Share[] | null, c: Costs) => JSON.stringify([shares, c.gasTargetMon, c.hostingUsdMonth, c.hostingWallet ?? null]);
const unchanged = (s: DeployedSplit, cfg: Settings) => terms(s.shares, s.costs) === terms(cfg.split, cfg.costs);
const NEW_SHARES = "the shares and costs are fixed once deployed. To change them set KUROI_REPLACE to the address of the contract that shares the profit now, which pays everyone first";

/** Whether a contract we deployed is there. Throws rather than let a second one be made. */
async function exists(nodes: Endpoint[], known: { address: Address; tx: Hex }): Promise<boolean> {
  const [code] = await must(nodes, [{ method: "eth_getCode", params: [known.address, "latest"] }]);
  if (code !== "0x") return true;
  // It was there once, so the node is wrong or behind. Deploying again would leave the profit in the first one.
  if (known.tx !== "0x") throw new Error(`no code at ${known.address}, which was deployed in ${known.tx}; not deploying a second one`);
  return false;
}

/**
 * Finds the contract, or deploys it once the executor has enough MON. Returns a message instead of an address while
 * it waits for money. Safe to call again at any time: the address is worked out and saved before anything is sent.
 * When the profit is shared, the contract that shares it comes first, because the trading contract pays it for good.
 */
export async function ensureContract(
  cfg: Settings, nodes: Endpoint[], account: PrivateKeyAccount, log: (s: string) => void, chainId = CHAIN_ID,
): Promise<{ address: Address; split: Address | null } | { waiting: string }> {
  const owner = cfg.owner!;
  const me = account.address.toLowerCase();
  if (owner.toLowerCase() === me) throw new Error("KUROI_OWNER must not be the bot's own wallet");
  if (cfg.split?.some((s) => s.wallet.toLowerCase() === me)) throw new Error("KUROI_SPLIT must not name the bot's own wallet");
  // The bot turns its USDC into MON for gas, so the hosting money would be gone.
  if (cfg.costs.hostingWallet?.toLowerCase() === me) throw new Error("KUROI_HOSTING_WALLET must not be the bot's own wallet");
  const old = load<DeployedSplit>(cfg, "split.json");
  // The new ones have other addresses, so this happens once for each value.
  if (old && cfg.replace && old.address.toLowerCase() === cfg.replace.toLowerCase()) {
    log(`replacing ${old.address}${unchanged(old, cfg) ? " with the same shares" : ", because the shares or costs have changed"}. Its members are paid first`);
    await retire(cfg, nodes, account, Object.values(TOKENS), log, chainId, true);
  }
  const known = load<Deployed>(cfg, "contract.json");
  let split = load<DeployedSplit>(cfg, "split.json");
  if (known && known.owner.toLowerCase() !== owner.toLowerCase())
    throw new Error(`the contract belongs to ${known.owner}, but KUROI_OWNER is ${owner}; its owner cannot be changed`);
  if (split ? !unchanged(split, cfg) : known && cfg.split)
    throw new Error(`KUROI_SPLIT, KUROI_GAS_TARGET_MON, KUROI_HOSTING_USD_MONTH or KUROI_HOSTING_WALLET has changed, but ${NEW_SHARES}`);
  if (known && (await exists(nodes, known))) return { address: known.address, split: split?.address ?? null };

  const [chain] = await must(nodes, [{ method: "eth_chainId", params: [] }]);
  if (Number(chain) !== chainId) throw new Error(`wrong chain: ${Number(chain)}`);
  const { nonce, balance } = await nonceAndBalance(nodes, account.address);
  const nth = (n: number) => getContractAddress({ from: account.address, nonce: BigInt(n) });
  // The splitter names the trading contract before that exists. One that names another address is no use, and still empty.
  const reuse = split !== null && (await exists(nodes, split)) && split.contract === nth(nonce);
  const kuroi = nth(reuse ? nonce : nonce + 1);
  const create = cfg.split && !reuse ? splitData(cfg.split, cfg.costs, kuroi, owner) : null;
  const gasFor = async (data: Hex) => {
    const [estimate] = await must(nodes, [
      { method: "eth_estimateGas", params: [{ from: account.address, data }, "latest", { [account.address]: { balance: hex(10n ** 24n) } }] },
    ]);
    return (BigInt(estimate) * 11n) / 10n;
  };
  // Any address costs the same to deploy with, and the real one is not known yet.
  const splitGas = create ? await gasFor(create) : 0n;
  const gas = await gasFor(deployData(owner, account.address, split?.address ?? owner));
  const [price] = await must(nodes, [{ method: "eth_gasPrice", params: [] }]);
  const need = (gas + splitGas) * BigInt(price) * 2n + BigInt(Math.ceil(cfg.limits.minBalanceMon * 1.5)) * 10n ** 18n;
  if (balance < need) return { waiting: `${account.address} holds ${mon(balance)} MON and needs at least ${mon(need)}` };

  const deploy = async (data: Hex, gasLimit: bigint, at: number, what: string, note: (address: Address, tx: Hex) => void): Promise<Address> => {
    const address = nth(at);
    log(`deploying the ${what} to ${address}, about ${mon(gasLimit * BigInt(price))} MON`);
    note(address, "0x");
    const r = await sendAndWait(nodes, account, { data, gas: gasLimit, nonce: at }, chainId);
    if (r.status !== "0x1") throw new Error(`deployment ${r.transactionHash} failed`);
    note(address, r.transactionHash);
    log(`deployed in ${r.transactionHash}`);
    return address;
  };
  if (create) {
    const shares = cfg.split!;
    const all = shares.reduce((t, s) => t + s.parts, 0);
    const { costs } = cfg;
    log(`costs first: gas up to ${costs.gasTargetMon} MON in the bot's wallet, then $${costs.hostingUsdMonth} a month for hosting to ${costs.hostingWallet ?? owner}`);
    for (const s of shares) log(`share: ${s.wallet} gets ${((s.parts / all) * 100).toFixed(2)}%`);
    await deploy(create, splitGas, nonce, "contract that shares the profit", (address, tx) => store(cfg, "split.json", (split = { address, shares, costs, contract: kuroi, tx })));
  }
  const payee = split?.address ?? owner;
  const address = await deploy(
    deployData(owner, account.address, payee), gas, nonce + (create ? 1 : 0), "contract", (at, tx) => store(cfg, "contract.json", { address: at, owner, payee, tx }),
  );
  return { address, split: split?.address ?? null };
}

/**
 * Uses the read-only helpers on chain where they exist, and with an account puts the missing ones there, for about 0.2 MON
 * together. Without them their code goes along with every request, which is most of what the bot sends and is billed for.
 * The bot works without them, so nothing here may keep it from trading.
 */
export async function ensureHelpers(
  nodes: Endpoint[], account: PrivateKeyAccount | null, keepMon: number, log: (s: string) => void, chainId = CHAIN_ID,
): Promise<void> {
  for (const h of HELPERS) {
    try {
      const there = async () => (await must(nodes, [{ method: "eth_getCode", params: [h.address, "latest"] }]))[0].toLowerCase() === h.code.toLowerCase();
      if (!(await there())) {
        if (!account) continue;
        const [est, price] = await must(nodes, [
          { method: "eth_estimateGas", params: [{ from: account.address, to: DEPLOYER, data: h.create }] }, { method: "eth_gasPrice", params: [] },
        ]);
        const gas = (BigInt(est) * 11n) / 10n;
        const { nonce, balance } = await nonceAndBalance(nodes, account.address);
        if (balance < gas * BigInt(price) * 2n + BigInt(Math.ceil(keepMon * 1.5)) * 10n ** 18n) {
          log("too little MON to put a helper on chain; its code is sent along with each request instead");
          continue;
        }
        const r = await sendAndWait(nodes, account, { to: DEPLOYER, data: h.create, gas, nonce }, chainId);
        log(`helper put on chain at ${h.address}, for ${mon(gas * BigInt(price))} MON, in ${r.transactionHash}`);
        // Give the slowest node time to have it too.
        await new Promise((ok) => setTimeout(ok, 3000));
        if (!(await there())) throw new Error("it is not there");
      }
      useDeployed(h);
    } catch (e) {
      log(`helper ${h.address} is not used: ${String(e).slice(0, 160)}`);
    }
  }
}

/**
 * Pays out every token the contract holds, then the bot's own MON: to everyone if the profit is shared, since it was
 * filled up from the profit, and otherwise to the owner.
 * @param keepGas The bot goes on with new contracts, so its wallet stays as it is.
 */
export async function retire(
  cfg: Settings, nodes: Endpoint[], account: PrivateKeyAccount, tokens: readonly Address[], log: (s: string) => void, chainId = CHAIN_ID, keepGas = false,
): Promise<void> {
  const owner = cfg.owner!;
  const known = load<Deployed>(cfg, "contract.json");
  const split = load<DeployedSplit>(cfg, "split.json");
  if (known) {
    if (known.owner.toLowerCase() !== owner.toLowerCase()) throw new Error(`the contract belongs to ${known.owner}, not KUROI_OWNER`);
    const send = async (to: Address, data: Hex) => {
      const [est] = await must(nodes, [{ method: "eth_estimateGas", params: [{ from: account.address, to, data }] }]);
      const { nonce } = await nonceAndBalance(nodes, account.address);
      const r = await sendAndWait(nodes, account, { to, data, gas: (BigInt(est) * 12n) / 10n, nonce }, chainId);
      log(`${r.status === "0x1" ? "sent" : "FAILED"} in ${r.transactionHash}`);
      return r.status === "0x1" ? r : null;
    };
    // One token that cannot leave must not hold up the others.
    const run = (to: Address, data: Hex) =>
      send(to, data).catch((e: Error) => {
        log(e.message.slice(0, 160));
        return null;
      });
    const payAll = async (all: readonly Address[]) => {
      const fine = await payOut({
        nodes, contract: getAddress(known.address), split: split?.address ?? null, tokens: all, last: true, minUsd: 0, usd: () => null, run, log,
      });
      if (!fine) throw new Error("not everything could be paid out; the bot keeps its MON so that it can try again");
    };
    await payAll([ADDR.native, ...tokens.filter((t) => t !== ADDR.native)]);
    // Gas money that was never turned into MON is part of it too.
    for (const token of split && !keepGas ? [ADDR.usdc, ADDR.wmon] : []) {
      const left = BigInt((await must(nodes, [{ method: "eth_call", params: [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account.address] }) }, "latest"] }]))[0]);
      if (left > 0n && !(await run(token, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [split!.address, left] }))))
        throw new Error("the bot's leftover gas money could not be sent");
      if (left > 0n) await payAll([token]);
    }
    if (split && !keepGas) {
      const { nonce, balance } = await nonceAndBalance(nodes, account.address);
      const [price] = await must(nodes, [{ method: "eth_gasPrice", params: [] }]);
      // Enough to send it and to share it out between the largest possible group. Less than a cent's worth stays behind.
      const value = balance - 5_000_000n * ((BigInt(price) * 3n) / 2n + 2n * 10n ** 9n);
      if (value > 0n) {
        const r = await sendAndWait(nodes, account, { to: split.address, value, gas: 60_000n, nonce }, chainId);
        if (r.status !== "0x1") throw new Error("the bot's leftover MON could not be sent");
        log(`the bot's leftover ${mon(value)} MON goes to everyone as well`);
        await payAll([ADDR.native]);
      }
    }
  }
  // Kept for the record, under names the bot no longer reads. The next start in live mode deploys new contracts.
  for (const [name, at] of [["contract", known?.address], ["split", split?.address]] as const)
    if (at) renameSync(join(cfg.dataDir, `${name}.json`), join(cfg.dataDir, `${name}-${at}.json`));
  if (keepGas || (known && split)) return;
  const { nonce, balance } = await nonceAndBalance(nodes, account.address);
  const [price] = await must(nodes, [{ method: "eth_gasPrice", params: [] }]);
  // More than 21,000 when the owner is a smart wallet.
  const [est] = await must(nodes, [{ method: "eth_estimateGas", params: [{ from: account.address, to: owner, value: "0x1" }] }]);
  const gas = BigInt(est) === 21_000n ? 21_000n : (BigInt(est) * 12n) / 10n;
  const fee = gas * ((BigInt(price) * 3n) / 2n + 2n * 10n ** 9n);
  if (balance <= fee) return log("no MON left to return");
  const r = await sendAndWait(nodes, account, { to: owner, value: balance - fee, gas, nonce }, chainId);
  log(`${Number(balance - fee) / 1e18} MON: ${r.status === "0x1" ? "sent to the owner" : "FAILED"} in ${r.transactionHash}`);
}
