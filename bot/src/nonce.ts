export interface Pending {
  nonce: number;
  sentBlock: number;
}

/**
 * Counts nonces locally, so a second trade never waits for a node to notice the first one. A public node may
 * accept a transaction with a nonce gap and then hold it without saying so, so the engine replaces any that wait too long.
 */
export class Nonces<T extends Pending> {
  private next: number;
  readonly pending = new Map<number, T>();

  constructor(chainNonce: number) {
    this.next = chainNonce;
  }

  peek(): number {
    return this.next;
  }

  add(tx: T): void {
    if (tx.nonce !== this.next) throw new Error(`nonce ${tx.nonce} used, expected ${this.next}`);
    this.pending.set(tx.nonce, tx);
    this.next++;
  }

  /** Every node refused the transaction, so its nonce is free again. Only safe for the newest one. */
  release(nonce: number): void {
    if (nonce !== this.next - 1) throw new Error(`cannot release nonce ${nonce}, a later one is in use`);
    this.pending.delete(nonce);
    this.next = nonce;
  }

  settle(nonce: number): void {
    this.pending.delete(nonce);
  }
}
