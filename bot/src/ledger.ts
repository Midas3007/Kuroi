import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Append-only JSON lines, one file per UTC day, so nothing is lost if the process dies. */
export class Ledger {
  private readonly dir: string;
  private readonly prefix: string;

  constructor(dir: string, prefix: string) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.prefix = prefix;
  }

  write(row: object): void {
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    appendFileSync(join(this.dir, `${this.prefix}-${day}.jsonl`), line + "\n");
  }
}
