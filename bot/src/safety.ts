import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface SafetyLimits {
  /** Stop once the day's net result falls this far below zero. */
  dailyLossUsd: number;
  /** The part of it that may go on tries sent before a loan can be liquidated. 0 turns them off. */
  dailyTriesUsd: number;
  /** Arbitrage rests for an hour after this many losing transactions in a row. */
  maxFailsInARow: number;
}

interface State {
  day: string;
  netUsd: number;
  /** Spent today on tries that found nothing. Not part of `netUsd`. */
  triesUsd?: number;
  failsInARow: number;
  trades: number;
  /** Why the bot stopped itself. Only a person clears this. */
  halted: string | null;
  /** Losing often is normal here, so a losing streak only means a rest. In ms. */
  restUntil?: number;
  /** The last KUROI_RESUME value that was acted on, so that each value clears one stop only. */
  resumed?: string;
}

const today = () => new Date().toISOString().slice(0, 10);
const REST_MS = 3600_000;
/** Share of the day's profit that tries may use on top of their budget. Good days for them come in bursts. */
const REINVEST = 0.25;

/**
 * Stops the bot by itself. Its state is on disk, so a crash or restart does not reset the day's losses, and a
 * bot that has stopped stays stopped until someone resumes it.
 */
export class Safety {
  private state: State;
  /** Set while the state cannot be written. Trading on would forget losses at the next restart. */
  private unsaved = false;
  private limits: SafetyLimits;
  private readonly statePath: string;
  private readonly stopFile: string;

  constructor(limits: SafetyLimits, statePath: string, stopFile: string) {
    this.limits = limits;
    this.statePath = statePath;
    this.stopFile = stopFile;
    mkdirSync(dirname(statePath), { recursive: true });
    this.state = existsSync(statePath)
      ? (JSON.parse(readFileSync(statePath, "utf8")) as State)
      : { day: today(), netUsd: 0, triesUsd: 0, failsInARow: 0, trades: 0, halted: null };
  }

  get snapshot(): Readonly<State> {
    return this.state;
  }

  get daily(): { lossUsd: number; triesUsd: number } {
    return { lossUsd: this.limits.dailyLossUsd, triesUsd: this.limits.dailyTriesUsd };
  }

  /** What was already lost or spent today still counts, and a stop stays a stop. */
  setDaily(lossUsd: number, triesUsd: number): void {
    this.limits = { ...this.limits, dailyLossUsd: lossUsd, dailyTriesUsd: triesUsd };
  }

  /** What keeps every trade back until a person does something, or null. */
  stopped(): string | null {
    if (this.state.halted) return this.state.halted;
    if (existsSync(this.stopFile)) return "stop file present";
    if (this.unsaved) this.save();
    return this.unsaved ? "cannot save its state, is the disk full?" : null;
  }

  /** Returns why a trade that could cost `worstUsd` must not be sent, or null if it may. Only arbitrage takes rests. */
  refuse(worstUsd: number, rests = true, now = Date.now()): string | null {
    const stop = this.stopped();
    if (stop) return stop;
    if (rests && now < (this.state.restUntil ?? 0))
      return `${this.limits.maxFailsInARow} losing transactions in a row, resting until ${new Date(this.state.restUntil!).toISOString().slice(11, 16)} UTC`;
    return worstUsd > this.leftUsd() ? "would pass the daily loss limit" : null;
  }

  /** The same for a try. These nearly always find nothing, so they have a budget of their own and never cause a rest. */
  refuseTry(costUsd: number): string | null {
    const stop = this.stopped();
    if (stop) return stop;
    if (costUsd > this.leftUsd()) return "would pass the daily loss limit";
    return costUsd > this.leftForTriesUsd() ? "today's budget for tries is used up" : null;
  }

  /** How much more may go on tries today. */
  leftForTriesUsd(): number {
    const left = this.leftUsd();
    return Math.min(left, this.limits.dailyTriesUsd + REINVEST * Math.max(0, this.state.netUsd) - (this.state.triesUsd ?? 0));
  }

  /** How much more may be lost today. */
  leftUsd(): number {
    this.roll();
    return this.limits.dailyLossUsd + this.state.netUsd - (this.state.triesUsd ?? 0);
  }

  /** @param rests Whether a loss counts towards a losing streak. */
  record(netUsd: number, won: boolean, rests = true, now = Date.now()): void {
    this.roll();
    this.state.netUsd += netUsd;
    this.state.trades++;
    if (rests) this.state.failsInARow = won ? 0 : this.state.failsInARow + 1;
    if (-this.state.netUsd >= this.limits.dailyLossUsd) this.state.halted = "daily loss limit reached";
    else if (this.state.failsInARow >= this.limits.maxFailsInARow) {
      this.state.restUntil = now + REST_MS;
      this.state.failsInARow = 0;
    }
    this.save();
  }

  recordTry(costUsd: number): void {
    this.roll();
    this.state.triesUsd = (this.state.triesUsd ?? 0) + costUsd;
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

  /** The same, for a person who is there to decide. Today's losses still count, so a limit that is used up stays used up. */
  startAgain(): void {
    this.state.halted = null;
    this.state.failsInARow = 0;
    this.state.restUntil = 0;
    this.save();
  }

  halt(reason: string): void {
    this.state.halted ??= reason;
    this.save();
  }

  private roll(): void {
    if (this.state.day === today()) return;
    this.state.day = today();
    this.state.netUsd = 0;
    this.state.triesUsd = 0;
    this.state.trades = 0;
    this.save();
  }

  private save(): void {
    try {
      writeFileSync(`${this.statePath}.tmp`, JSON.stringify(this.state));
      renameSync(`${this.statePath}.tmp`, this.statePath);
      this.unsaved = false;
    } catch {
      this.unsaved = true;
    }
  }
}
