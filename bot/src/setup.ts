import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionResult, encodeFunctionData, getAddress, getContractAddress, keccak256, parseAbi, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ADDR, CHAIN_ID } from "./config.ts";
import { deployData } from "./contract.ts";
import { hex, must } from "./market.ts";
import type { Endpoint } from "./rpc.ts";
import type { Settings } from "./settings.ts";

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
  tx: Hex;
}

const nonceAndBalance = async (nodes: Endpoint[], who: Address) => {
  const [nonce, balance] = await must(nodes, [
    { method: "eth_getTransactionCount", params: [who, "latest"] },
    { method: "eth_getBalance", params: [who, "latest"] },
  ]);
  return { nonce: Number(nonce), balance: BigInt(balance) };
};

async function sendAndWait(
  nodes: Endpoint[], account: PrivateKeyAccount, tx: { to?: Address; data?: Hex; value?: bigint; gas: bigint; nonce: number }, chainId: number,
): Promise<{ status: Hex; transactionHash: Hex }> {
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

/**
 * Finds the contract, or deploys it once the executor has enough MON. Returns a message instead of an address while
 * it waits for money. Safe to call again at any time: the address is worked out and saved before anything is sent.
 */
export async function ensureContract(
  cfg: Settings, nodes: Endpoint[], account: PrivateKeyAccount, log: (s: string) => void, chainId = CHAIN_ID,
): Promise<{ address: Address } | { waiting: string }> {
  const owner = cfg.owner!;
  if (owner.toLowerCase() === account.address.toLowerCase()) throw new Error("KUROI_OWNER must not be the bot's own wallet");
  const path = join(cfg.dataDir, "contract.json");
  const known = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Deployed) : null;
  if (known) {
    if (known.owner.toLowerCase() !== owner.toLowerCase())
      throw new Error(`the contract belongs to ${known.owner}, but KUROI_OWNER is ${owner}; its owner cannot be changed`);
    const [code] = await must(nodes, [{ method: "eth_getCode", params: [known.address, "latest"] }]);
    if (code !== "0x") return { address: known.address };
    // It was there once, so the node is wrong or behind. Deploying again would leave the profit in the first one.
    if (known.tx !== "0x") throw new Error(`no code at ${known.address}, which was deployed in ${known.tx}; not deploying a second one`);
  }

  const [chain] = await must(nodes, [{ method: "eth_chainId", params: [] }]);
  if (Number(chain) !== chainId) throw new Error(`wrong chain: ${Number(chain)}`);
  const { nonce, balance } = await nonceAndBalance(nodes, account.address);
  const data = deployData(owner, account.address);
  const [estimate, price] = await must(nodes, [
    { method: "eth_estimateGas", params: [{ from: account.address, data }, "latest", { [account.address]: { balance: hex(10n ** 24n) } }] },
    { method: "eth_gasPrice", params: [] },
  ]);
  const gas = (BigInt(estimate) * 11n) / 10n;
  const need = gas * BigInt(price) * 2n + BigInt(Math.ceil(cfg.limits.minBalanceMon * 1.5)) * 10n ** 18n;
  const mon = (x: bigint) => (Number(x) / 1e18).toFixed(2);
  if (balance < need) return { waiting: `${account.address} holds ${mon(balance)} MON and needs at least ${mon(need)}` };

  const address = getContractAddress({ from: account.address, nonce: BigInt(nonce) });
  log(`deploying the contract to ${address}, about ${mon(gas * BigInt(price))} MON`);
  save(path, JSON.stringify({ address, owner, tx: "0x" } satisfies Deployed));
  const r = await sendAndWait(nodes, account, { data, gas, nonce }, chainId);
  if (r.status !== "0x1") throw new Error(`deployment ${r.transactionHash} failed`);
  save(path, JSON.stringify({ address, owner, tx: r.transactionHash } satisfies Deployed));
  log(`deployed in ${r.transactionHash}`);
  return { address };
}

const abi = parseAbi([
  "function sweep(address token)",
  "function withdrawKuru(address token, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
  "function rootAccountIdOf(address) view returns (uint40)",
  "function getBalance(uint40, address) view returns (uint256)",
]);

/** Sends every token the contract holds, and then the bot's own MON, to the owner. */
export async function retire(
  cfg: Settings, nodes: Endpoint[], account: PrivateKeyAccount, tokens: readonly Address[], log: (s: string) => void, chainId = CHAIN_ID,
): Promise<void> {
  const path = join(cfg.dataDir, "contract.json");
  const owner = cfg.owner!;
  if (existsSync(path)) {
    const known = JSON.parse(readFileSync(path, "utf8")) as Deployed;
    if (known.owner.toLowerCase() !== owner.toLowerCase()) throw new Error(`the contract belongs to ${known.owner}, not KUROI_OWNER`);
    const to = getAddress(known.address);
    const read = async (at: Address, functionName: string, args: unknown[]) => {
      const data = encodeFunctionData({ abi, functionName, args } as never);
      const [r] = await must(nodes, [{ method: "eth_call", params: [{ to: at, data }, "latest"] }]);
      return BigInt(decodeFunctionResult({ abi, functionName, data: r as Hex } as never) as bigint);
    };
    const run = async (functionName: string, args: unknown[], what: string) => {
      const data = encodeFunctionData({ abi, functionName, args } as never);
      const [est] = await must(nodes, [{ method: "eth_estimateGas", params: [{ from: account.address, to, data }] }]);
      const { nonce } = await nonceAndBalance(nodes, account.address);
      const r = await sendAndWait(nodes, account, { to, data, gas: (BigInt(est) * 12n) / 10n, nonce }, chainId);
      log(`${what}: ${r.status === "0x1" ? "sent to the owner" : "FAILED"} in ${r.transactionHash}`);
    };
    const kuruAccount = await read(ADDR.accountCore, "rootAccountIdOf", [to]);
    const onKuru = kuruAccount > 0n ? await read(ADDR.accountCore, "getBalance", [Number(kuruAccount), ADDR.usdc]) : 0n;
    if (onKuru > 0n) await run("withdrawKuru", [ADDR.usdc, onKuru], `${Number(onKuru) / 1e6} USDC on Kuru`);
    for (const t of tokens) if ((await read(t, "balanceOf", [to])) > 0n) await run("sweep", [t], `token ${t}`);
    const [native] = await must(nodes, [{ method: "eth_getBalance", params: [to, "latest"] }]);
    if (BigInt(native) > 0n) await run("sweep", [ADDR.native], "MON in the contract");
  }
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
