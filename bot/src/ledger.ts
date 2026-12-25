import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzip } from "node:zlib";

const day = () => new Date().toISOString().slice(0, 10);
const COMPLAIN_EVERY_MS = 600_000;

/**
 * Append-only JSON lines, one file per UTC day, so nothing is lost if the process dies. Finished days are compressed to
 * about a tenth. When the disk is full, a ledger that may forget drops its own oldest day; one that may not only
 * complains. Writing never throws: a full disk must not stop the bot, least of all while a transaction is in flight.
 */
export class Ledger {
  private readonly dir: string;
  private readonly prefix: string;
  private readonly mayForget: boolean;
  private today = "";
  private complainedAt = 0;
  /** Told of every row of type "error". */
  onError: ((where: string) => void) | null = null;

  constructor(dir: string, prefix: string, mayForget = false) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.prefix = prefix;
    this.mayForget = mayForget;
  }

  /** Files of finished days, oldest first. */
  private finished(): string[] {
    const mine = new RegExp(`^${this.prefix}-\\d{4}-\\d\\d-\\d\\d\\.jsonl(\\.gz)?$`);
    return readdirSync(this.dir).filter((f) => mine.test(f) && !f.includes(day())).sort();
  }

  write(row: object): void {
    if (this.onError && "type" in row && row.type === "error" && "where" in row) this.onError(String(row.where));
    const text = JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n";
    const today = day();
    const path = join(this.dir, `${this.prefix}-${today}.jsonl`);
    try {
      try {
        appendFileSync(path, text);
      } catch (e) {
        const oldest = this.mayForget && (e as NodeJS.ErrnoException).code === "ENOSPC" ? this.finished()[0] : undefined;
        if (!oldest) throw e;
        unlinkSync(join(this.dir, oldest));
        console.error(`disk full: dropped ${oldest}`);
        appendFileSync(path, text);
      }
      if (this.today !== today) {
        this.today = today;
        this.compress();
      }
    } catch (e) {
      if (Date.now() - this.complainedAt < COMPLAIN_EVERY_MS) return;
      this.complainedAt = Date.now();
      console.error(`cannot write the ${this.prefix} log: ${String(e).slice(0, 160)}`);
    }
  }

  /** Off the main thread, so a day's file does not hold up a block. */
  private compress(): void {
    for (const f of this.finished().filter((x) => x.endsWith(".jsonl"))) {
      const from = join(this.dir, f);
      gzip(readFileSync(from), (err, out) => {
        if (err) return;
        try {
          writeFileSync(`${from}.gz.tmp`, out);
          renameSync(`${from}.gz.tmp`, `${from}.gz`);
          unlinkSync(from);
        } catch {
          // Tried again tomorrow. Until the last step the original is still there.
          if (existsSync(`${from}.gz.tmp`)) unlinkSync(`${from}.gz.tmp`);
        }
      });
    }
  }
}
