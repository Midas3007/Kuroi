import { keccak256, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { CHAIN_ID } from "./config.ts";
import type { Head, Line } from "./feed.ts";
import { must } from "./market.ts";
import { host, type Endpoint } from "./rpc.ts";

/** A plain transfer of nothing to ourselves. Costs about two thousandths of a MON. */
const GAS = 21_000n;
const TIP = 2n * 10n ** 9n;
const REPEATS = 6;

interface Way {
  name: string;
  /** Milliseconds after the block arrived. */
  delay: number;
  send: (raw: Hex) => void;
}

export interface ProbeDeps {
  account: PrivateKeyAccount;
  nodes: Endpoint[];
  http: Endpoint[];
  lines: Line[];
  /** Resolves with the next block we are told about. */
  nextHead: () => Promise<Head>;
  log: (s: string) => void;
  repeats?: number;
}

/**
 * Measures, from where the bot runs, how many blocks later a transaction lands: for each node, for open and new connections, and
 * for how long after a block it was sent. One at a time, and nothing else may be sent meanwhile. Costs about a tenth of a cent.
 */
export async function probe(d: ProbeDeps): Promise<void> {
  const { account, nodes, lines, http, log } = d;
  const call = (raw: Hex) => [{ method: "eth_sendRawTransaction", params: [raw] }];
  const over = (to: { batch: (c: ReturnType<typeof call>, ms?: number) => Promise<unknown> }[]) => (raw: Hex) => {
    for (const n of to) void n.batch(call(raw), 3000).catch(() => {});
  };
  const ways: Way[] = [
    ...[0, 40, 80, 120, 160, 200].map((delay) => ({ name: `sockets +${delay} ms`, delay, send: over(lines) })),
    ...[0, 80].map((delay) => ({ name: `web +${delay} ms`, delay, send: over(http) })),
    ...lines.map((l) => ({ name: `only ${host(l.url)}`, delay: 0, send: over([l]) })),
  ];
  // What the same small question costs each way, asked after a pause as long as those between trades.
  for (const [name, list] of [["socket", lines], ["web", http]] as const) {
    const took = await Promise.all(list.map(async (n) => {
      const ms: number[] = [];
      for (let i = 0; i < 6; i++) {
        await new Promise((ok) => setTimeout(ok, i < 3 ? 250 : 5500));
        const t = performance.now();
        await n.batch([{ method: "eth_chainId", params: [] }], 3000).catch(() => null);
        ms.push(performance.now() - t);
      }
      const mid = (a: number[]) => a.sort((x, y) => x - y)[1]!.toFixed(0);
      return `${host(n.url)} ${mid(ms.slice(0, 3))}/${mid(ms.slice(3))}`;
    }));
    log(`probe: ${name}, ms when busy/after 5.5 s of quiet: ${took.join(", ")}`);
  }

  const me: Address = account.address;
  const landed = new Map<string, number[]>(ways.map((w) => [w.name, []]));
  let nonce = Number((await must(nodes, [{ method: "eth_getTransactionCount", params: [me, "latest"] }]))[0]);
  for (let i = 0; i < (d.repeats ?? REPEATS); i++) {
    for (const w of ways) {
      const before = await d.nextHead();
      // Signed beforehand, so that only the sending is timed.
      const raw = await account.signTransaction({
        type: "eip1559", chainId: CHAIN_ID, nonce, to: me, gas: GAS, maxPriorityFeePerGas: TIP, maxFeePerGas: before.baseFee * 2n + TIP,
      });
      const head = await d.nextHead();
      if (w.delay > 0) await new Promise((ok) => setTimeout(ok, w.delay));
      w.send(raw);
      const receipt = { method: "eth_getTransactionReceipt", params: [keccak256(raw)] };
      let at: number | null = null;
      for (let tries = 0; at === null && tries < 60; tries++) {
        await new Promise((ok) => setTimeout(ok, 500));
        const [r] = await must(nodes, [receipt]).catch(() => [null]);
        if (r) at = Number(r.blockNumber) - head.number;
      }
      if (at === null) throw new Error(`probe: "${w.name}" did not land`);
      nonce++;
      landed.get(w.name)!.push(at);
    }
  }
  for (const [name, blocks] of landed) log(`probe: ${name.padEnd(30)} landed after ${blocks.join(" ")} blocks`);
}
