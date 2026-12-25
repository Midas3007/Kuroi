import { keccak256, type Hex } from "viem";
import { ROUTES, type Route } from "./config.ts";
import type { Head } from "./feed.ts";

/** Events of the price feeds that lending markets read: Chainlink's AnswerUpdated and its two NewTransmission forms. */
export const PRICE_UPDATE: readonly Hex[] = [
  "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f",
  "0xf6a97944f31ea060dfde0566e4167c1a1082551e64b60ecb14d599a9d023d451",
  "0xc797025feeeaf2cd924c99e9205acb8ec04d5cad21c41ce637a38fb6dee6016a",
];

/** The three bits an address or topic sets in a block's log filter. */
function bitsOf(item: Hex): number[] {
  const h = Buffer.from(keccak256(item).slice(2), "hex");
  return [0, 2, 4].map((i) => ((h[i]! << 8) | h[i + 1]!) & 2047);
}

/** Whether a block may have logged this address or topic. Sometimes yes by accident, never no by mistake. */
export const mayHold = (bloom: Hex | null, ...items: Hex[]): boolean => {
  const b = Buffer.from(bloom?.slice(2) ?? "", "hex");
  return b.length !== 256 || items.every((x) => hasBits(b, bitsOf(x)));
};

const hasBits = (bloom: Buffer, bits: number[]) => bits.every((b) => (bloom[255 - (b >> 3)]! >> (b & 7)) & 1);

/** Everything is checked again after this many blocks (about 10 s), for whatever moves without an event, such as interest. */
const FULL_EVERY = 33;
/** Loans more often (about 3 s): some markets on Morpho use price feeds that announce a change in ways we do not know. */
const LOANS_EVERY = 11;

/**
 * Knows what has to be read again. Each block header has a filter of the addresses and topics that logged something in
 * that block. It can raise a false alarm but never misses one. A missed block or a header without a filter means
 * reading everything.
 */
export class Changes {
  /** Route index, or -1 for the loans, and the block that last touched it. */
  private readonly due = new Map<number, number>();
  private readonly routeBits: number[][][];
  private readonly priceBits = PRICE_UPDATE.map(bitsOf);
  private last = 0;
  /** The last block in which a price feed moved, while the loans have not been read since. */
  private priced = 0;

  constructor(routes: readonly Route[] = ROUTES) {
    this.routeBits = routes.map((r) => [bitsOf(r.market), bitsOf(r.poolId)]);
  }

  onHead(h: Pick<Head, "number" | "bloom">): void {
    const missed = h.number !== this.last + 1;
    const all = missed || h.bloom === null || h.number % FULL_EVERY === 0;
    this.last = h.number;
    const bloom = Buffer.from(h.bloom?.slice(2) ?? "", "hex");
    const moved = (items: number[][]) => all || bloom.length !== 256 || items.some((bits) => hasBits(bloom, bits));
    this.routeBits.forEach((items, i) => moved(items) && this.due.set(i, h.number));
    if (h.number % LOANS_EVERY === 0 || moved(this.priceBits)) this.due.set(-1, h.number);
    if (missed || bloom.length !== 256 || this.priceBits.some((bits) => hasBits(bloom, bits))) this.priced = h.number;
  }

  get routes(): number[] {
    return [...this.due.keys()].filter((i) => i >= 0).sort((a, b) => a - b);
  }

  get loans(): boolean {
    return this.due.has(-1);
  }

  /** Whether loans may just have gone under, rather than only being due for a routine look. Every millisecond counts then. */
  get urgent(): boolean {
    return this.priced > 0;
  }

  /** Call when the set of loans to watch has changed. */
  touchLoans(): void {
    this.due.set(-1, this.last);
  }

  /** Call after a good read at `block`. Anything touched after that block stays due. */
  done(block: number, routes: number[], loans: boolean): void {
    if (loans && this.priced <= block) this.priced = 0;
    for (const i of loans ? [...routes, -1] : routes) if (this.due.get(i)! <= block) this.due.delete(i);
  }
}
