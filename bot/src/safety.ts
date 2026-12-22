import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SafetyLimits {
  /** Stop once the day's net result falls this far below zero. */
  dailyLossUsd: number;
  /** Stop after this many losing transactions in a row. */
  maxFailsInARow: number;
}

interface State {
  day: string;
  netUsd: number;
  failsInARow: number;
  trades: number;
  /** Why the bot stopped itself. Only a person clears this. */
  halted: string | null;
  /** The last KUROI_RESUME value that was acted on, so that each value clears one stop only. */
  resumed?: string;
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Stops the bot by itself. Its state is on disk, so a crash or restart does not reset the day's losses, and a
 * bot that has stopped stays stopped until someone deletes the state file.
 */
export class Safety {
  private state: State;
  private readonly limits: SafetyLimits;
  private readonly statePath: string;
  private readonly stopFile: string;

  constructor(limits: SafetyLimits, statePath: string, stopFile: string) {
    this.limits = limits;
    this.statePath = statePath;
    this.stopFile = stopFile;
    mkdirSync(dirname(statePath), { recursive: true });
    this.state = existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, "utf8")) as State)
      : { day: today(), netUsd: 0, failsInARow: 0, trades: 0, halted: null };
  }

  get snapshot(): Readonly<State> {
    return this.state;
  }

  /** Returns why a trade that could cost `worstUsd` must not be sent, or null if it may. */
  refuse(worstUsd: number, inFlightUsd = 0): string | null {
    if (this.state.halted) return this.state.halted;
    if (existsSync(this.stopFile)) return "stop file present";
    this.roll();
    if (-this.state.netUsd + inFlightUsd + worstUsd > this.limits.dailyLossUsd) return "would pass the daily loss limit";
    return null;
  }

  /** How much more may be lost today. */
  leftUsd(): number {
    this.roll();
    return this.limits.dailyLossUsd + this.state.netUsd;
  }

  record(netUsd: number, won: boolean): void {
    this.roll();
    this.state.netUsd += netUsd;
    this.state.trades++;
    this.state.failsInARow = won ? 0 : this.state.failsInARow + 1;
    if (-this.state.netUsd >= this.limits.dailyLossUsd) this.state.halted = "daily loss limit reached";
    else if (this.state.failsInARow >= this.limits.maxFailsInARow)
      this.state.halted = `${this.state.failsInARow} losing transactions in a row`;
    this.save();
  }

  /** Clears a stop once per new token. Restarting with the same token changes nothing. */
  resume(token: string): boolean {
    if (!this.state.halted || this.state.resumed === token) return false;
    this.state.halted = null;
    this.state.failsInARow = 0;
    this.state.resumed = token;
    this.save();
    return true;
  }

  halt(reason: string): void {
    this.state.halted ??= reason;
    this.save();
  }

  private roll(): void {
    if (this.state.day === today()) return;
    this.state.day = today();
    this.state.netUsd = 0;
    this.state.trades = 0;
    this.save();
  }

  private save(): void {
    writeFileSync(`${this.statePath}.tmp`, JSON.stringify(this.state));
    renameSync(`${this.statePath}.tmp`, this.statePath);
  }
}
