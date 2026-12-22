// Builds the list of everyone who has ever borrowed on Aave v3, then keeps those who still owe money.
// The bot ships with the result and keeps it current by itself from new Borrow events.
//
//   pnpm borrowers            (first run takes an hour or more on public nodes; it resumes if stopped)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import type { Log } from "../arbs.ts";
import { ADDR } from "../config.ts";
import { hex, must } from "../market.ts";
import { Endpoint, runAll } from "../rpc.ts";

const BORROW = "0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0";
const abi = parseAbi(["function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)"]);
const progress = "data/borrowers.json";
const out = "seed/aave-borrowers.json";
const nodes = (process.env.MONAD_HTTP_URLS?.split(",") ?? ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"]).map((u) => new Endpoint(u, 6));
const logNodes = (process.env.MONAD_LOG_URLS?.split(",") ?? ["https://rpc2.monad.xyz"]).map((u) => new Endpoint(u, 16));

const end = Number((await must(nodes, [{ method: "eth_blockNumber", params: [] }]))[0]) - 20;
const state: { next: number; users: string[] } = existsSync(progress)
  ? JSON.parse(readFileSync(progress, "utf8"))
  : { next: await deployedAt(), users: [] };
const users = new Set(state.users);
console.log(`from block ${state.next}, ${users.size} known`);

async function deployedAt(): Promise<number> {
  let [lo, hi] = [0, end];
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    const [code] = await must(nodes, [{ method: "eth_getCode", params: [ADDR.aavePool, hex(mid)] }]);
    if (code === "0x") lo = mid;
    else hi = mid;
  }
  return lo;
}

const STEP = 1000 * 1000;
while (state.next <= end) {
  const to = Math.min(state.next + STEP - 1, end);
  const ranges: number[] = [];
  for (let b = state.next; b <= to; b += 1000) ranges.push(b);
  const found = await must(
      logNodes,
      ranges.map((b) => ({
        method: "eth_getLogs",
        params: [{ address: ADDR.aavePool, topics: [BORROW], fromBlock: hex(b), toBlock: hex(Math.min(b + 999, to)) }],
      })),
      { batchSize: 1, perEndpoint: 6, maxAttempts: 60 },
  ).catch((e) => {
    console.log(`${String(e).slice(0, 80)}. Trying again in 30 s`);
    return null;
  });
  if (!found) {
    await new Promise((r) => setTimeout(r, 30_000));
    continue;
  }
  const logs = found.flat() as Log[];
  for (const l of logs) users.add(`0x${l.topics[2]!.slice(26)}`);
  state.next = to + 1;
  writeFileSync(progress, JSON.stringify({ next: state.next, users: [...users] }));
  console.log(`${new Date().toISOString().slice(11, 19)} to ${to}: ${users.size} borrowers`);
}

const all = [...users];
const res = await runAll(
  nodes,
  all.map((u) => ({
    method: "eth_call",
    params: [{ to: ADDR.aavePool, data: encodeFunctionData({ abi, functionName: "getUserAccountData", args: [u as Hex] }) }, "latest"],
  })),
);
const owing = all.filter((_, i) => {
  const r = res[i]!.result;
  if (typeof r !== "string") return true;
  // Aave's base currency has 8 decimals. Under $5 the bonus never covers the gas.
  return decodeFunctionResult({ abi, functionName: "getUserAccountData", data: r as Hex })[1] >= 5n * 10n ** 8n;
});
writeFileSync(out, JSON.stringify({ block: end, aave: owing.sort() }) + "\n");
console.log(`${owing.length} of ${all.length} still owe $5 or more; wrote ${out}`);
