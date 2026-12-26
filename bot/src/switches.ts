import { existsSync, readFileSync } from "node:fs";
import { save } from "./setup.ts";

export const SWITCHES = ["liquidations", "tries", "dex", "rfq"] as const;
export type SwitchName = (typeof SWITCHES)[number];

export interface Budget {
  /** For early tries, per day. */
  usd: number;
  /** The daily loss limit that goes with it. */
  lossUsd: number;
}

/** The only budgets that can be picked from Telegram, besides the one in the settings. */
const BUDGETS = [1, 2, 5];

/** The loss limit grows by as much as the budget does, so that tries never use up what is meant for trades. */
export function budgets(settings: { dailyTriesUsd: number; dailyLossUsd: number }): Budget[] {
  const { dailyTriesUsd: tries, dailyLossUsd: loss } = settings;
  return [...new Set([...BUDGETS, tries])].sort((a, b) => a - b).map((usd) => ({ usd, lossUsd: loss + Math.max(0, usd - tries) }));
}

/**
 * What a person has changed while the bot runs: trades held back, and which of the fixed budgets early tries get. What the
 * settings leave out stays out. Kept on disk, so a restart never turns something back on.
 */
export class Switches {
  private readonly path: string;
  private off = new Set<SwitchName>();
  paused = false;
  /** null: the one in the settings. */
  triesUsd: number | null = null;
  /** False when the last change is only in memory. */
  saved = true;

  constructor(path: string) {
    this.path = path;
    if (!existsSync(path)) return;
    try {
      const s = JSON.parse(readFileSync(path, "utf8")) as { paused: boolean; off: SwitchName[]; triesUsd?: number | null };
      this.paused = s.paused !== false;
      this.off = new Set(SWITCHES.filter((x) => s.off.includes(x)));
      this.triesUsd = s.triesUsd ?? null;
    } catch {
      // Nobody can say what was turned off, so nothing trades until a person decides.
      this.paused = true;
    }
  }

  /** Early tries are liquidations too, so they are off with them. */
  on(name: SwitchName): boolean {
    return !this.off.has(name) && !(name === "tries" && this.off.has("liquidations"));
  }

  /** Why a trade of this kind must not be sent, or null if it may. */
  refuse(name: SwitchName): string | null {
    if (this.paused) return "paused";
    return this.on(name) ? null : `${name} is switched off`;
  }

  set(name: SwitchName, on: boolean): void {
    if (on) this.off.delete(name);
    else this.off.add(name);
    this.keep();
  }

  pause(paused: boolean): void {
    this.paused = paused;
    this.keep();
  }

  budget(usd: number): void {
    this.triesUsd = usd;
    this.keep();
  }

  private keep(): void {
    try {
      save(this.path, JSON.stringify({ paused: this.paused, off: [...this.off], triesUsd: this.triesUsd }));
      this.saved = true;
    } catch {
      this.saved = false;
    }
  }
}
