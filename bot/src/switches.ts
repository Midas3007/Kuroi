import { existsSync, readFileSync } from "node:fs";
import { save } from "./setup.ts";

export const SWITCHES = ["liquidations", "tries", "dex", "rfq"] as const;
export type SwitchName = (typeof SWITCHES)[number];

/**
 * What a person has turned off while the bot runs. It can only hold trades back: what the settings leave out stays out,
 * and no limit can be changed here. Kept on disk, so a restart never turns something back on.
 */
export class Switches {
  private readonly path: string;
  private off = new Set<SwitchName>();
  paused = false;
  /** False when the last change is only in memory. */
  saved = true;

  constructor(path: string) {
    this.path = path;
    if (!existsSync(path)) return;
    try {
      const s = JSON.parse(readFileSync(path, "utf8")) as { paused: boolean; off: SwitchName[] };
      this.paused = s.paused !== false;
      this.off = new Set(SWITCHES.filter((x) => s.off.includes(x)));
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

  private keep(): void {
    try {
      save(this.path, JSON.stringify({ paused: this.paused, off: [...this.off] }));
      this.saved = true;
    } catch {
      this.saved = false;
    }
  }
}
