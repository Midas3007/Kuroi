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

  /**
   * Every node refused the transaction, so its nonce is free again. False when a later one is already in use: then the
   * hole has to be filled, or everything behind it waits for ever.
   */
  release(nonce: number): boolean {
    if (nonce !== this.next - 1) return false;
    this.pending.delete(nonce);
    this.next = nonce;
    return true;
  }

  settle(nonce: number): void {
    this.pending.delete(nonce);
  }
}
