import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { NAMES, render, type MoneyView, type Page, type Screen, type View } from "./panel.ts";
import { save } from "./setup.ts";
import { SWITCHES, type SwitchName } from "./switches.ts";

/** All that a message or a button can do. There is no way from here to the wallet, the contracts or the limits. */
export interface Controls {
  view: () => View;
  money: () => Promise<MoneyView>;
  /** Both return false when the change will not survive a restart. */
  set: (name: SwitchName, on: boolean) => boolean;
  pause: () => boolean;
  /** Ends a pause, and a stop the bot made itself. */
  start: () => boolean;
}

interface Link {
  /** The Telegram bot this belongs to. A new token starts afresh, which is also how a lost account is replaced. */
  bot: number;
  /** The one person who may use it. In a private chat, the chat has the same number. */
  owner: number | null;
  panel: number | null;
  group: number | null;
}

interface User {
  id: number;
}
interface Message {
  message_id: number;
  from?: User;
  chat: { id: number; type: string };
  text?: string;
}
interface Update {
  update_id: number;
  message?: Message;
  callback_query?: { id: string; from: User; data?: string; message?: Message };
}

class TelegramError extends Error {
  readonly code: number;
  readonly retryAfter: number;
  readonly movedTo: number | null;
  constructor(code: number, description: string, retryAfter = 0, movedTo: number | null = null) {
    super(description);
    this.code = code;
    this.retryAfter = retryAfter;
    this.movedTo = movedTo;
  }
}

const POLL_S = 50;
const REDRAW_MS = 60_000;
const CONFIRM_MS = 120_000;
const MAX_WAITING = 50;
const PAGES: Page[] = ["main", "today", "money", "problems", "help", "confirm"];
const PRIVATE = "This bot is private.";
const LOST = " It could not be saved, so a restart will forget it.";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** One panel in the owner's private chat, messages when something matters, and an optional group that only reads. */
export class Telegram {
  private readonly token: string;
  private readonly path: string;
  private readonly controls: Controls;
  private readonly log: (s: string) => void;
  private readonly api: string;
  private readonly retryMs: number;
  /** Sent to the bot by whoever can read the log, which makes them the owner. */
  private readonly code = randomBytes(12).toString("hex");
  private link: Link = { bot: 0, owner: null, panel: null, group: null };
  private name = "";
  private page: Page = "main";
  private shown = "";
  private confirm = { code: "", until: 0 };
  private waiting: { to: "owner" | "group"; text: string; silent: boolean }[] = [];
  private flushing = false;
  /** Drawings go one after the other, or an older one could arrive last and stay. */
  private drawing: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly ended = new AbortController();
  private lastError = "";

  constructor(o: { token: string; path: string; controls: Controls; log: (s: string) => void; api?: string; retryMs?: number }) {
    this.token = o.token;
    this.path = o.path;
    this.controls = o.controls;
    this.log = o.log;
    this.api = o.api ?? "https://api.telegram.org";
    this.retryMs = o.retryMs ?? 10_000;
  }

  /** Runs until stopped. Never throws: the bot trades on whether Telegram works or not. */
  async run(): Promise<void> {
    while (!this.stopped && !(await this.guard(() => this.hello()))) await this.rest();
    if (this.stopped) return;
    this.timer = setInterval(() => void this.guard(() => this.draw()), REDRAW_MS);
    void this.guard(() => this.draw());
    void this.flush();
    let offset = 0;
    // Taps made while the bot was away may be hours old. Until those are through, only what stops trades is obeyed.
    let old = true;
    while (!this.stopped) {
      const ok = await this.guard(async () => {
        const updates = await this.call<Update[]>("getUpdates", { offset, timeout: old ? 0 : POLL_S, allowed_updates: ["message", "callback_query"] }, (POLL_S + 15) * 1000);
        for (const u of updates) {
          offset = u.update_id + 1;
          await this.guard(() => this.handle(u, old));
        }
        if (updates.length === 0) old = false;
      });
      if (!ok) await this.rest();
    }
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.ended.abort();
  }

  /** Queues a message. Kept until Telegram takes it, as long as the process lives. */
  say(text: string, o: { group?: boolean; silent?: boolean } = {}): void {
    for (const to of o.group ? (["owner", "group"] as const) : (["owner"] as const)) this.waiting.push({ to, text, silent: o.silent ?? false });
    this.waiting = this.waiting.slice(-MAX_WAITING);
    void this.flush();
  }

  /** For a process that is about to end, or that shows no panel. */
  async sayAndWait(text: string): Promise<void> {
    if (await this.guard(() => this.identify())) {
      this.say(text, { group: true });
      for (let i = 0; i < 20 && this.waiting.length > 0; i++) await sleep(500);
    }
  }

  private async rest(): Promise<void> {
    await Promise.race([sleep(this.retryMs), new Promise((ok) => this.ended.signal.addEventListener("abort", ok, { once: true }))]);
  }

  /** Runs something that may fail. Says so in the log once, not at every attempt. */
  private async guard(f: () => Promise<unknown>): Promise<boolean> {
    try {
      await f();
      this.lastError = "";
      return true;
    } catch (e) {
      if (this.stopped) return false;
      const code = e instanceof TelegramError ? e.code : 0;
      const why = code === 409 ? "another program is using this Telegram token. Make a separate bot for Kuroi with @BotFather"
        : code === 401 || code === 404 ? "Telegram does not know this token. Check KUROI_TELEGRAM_TOKEN"
        : String((e as Error).message).replaceAll(this.token, "***").slice(0, 160);
      if (why !== this.lastError) this.log(`telegram: ${why}`);
      this.lastError = why;
      if (e instanceof TelegramError && e.retryAfter > 0) await sleep(Math.min(e.retryAfter, 60) * 1000);
      return false;
    }
  }

  private async call<T>(method: string, body: object, timeoutMs = 15_000): Promise<T> {
    const r = await fetch(`${this.api}/bot${this.token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), this.ended.signal]),
    });
    const j = (await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }))) as {
      ok: boolean; result: T; error_code?: number; description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number };
    };
    if (!j.ok) throw new TelegramError(j.error_code ?? r.status, j.description ?? "", j.parameters?.retry_after, j.parameters?.migrate_to_chat_id);
    return j.result;
  }

  private async identify(): Promise<void> {
    const me = await this.call<User & { username: string }>("getMe", {});
    this.name = me.username;
    this.link.bot = me.id;
    if (!existsSync(this.path)) return;
    const saved = JSON.parse(readFileSync(this.path, "utf8")) as Link;
    if (saved.bot === me.id) this.link = saved;
  }

  private async hello(): Promise<void> {
    await this.identify();
    await this.call("setMyCommands", { commands: [{ command: "menu", description: "Show the panel" }, { command: "pause", description: "Stop trading" }] });
    this.log(this.link.owner ? `telegram: connected as @${this.name}`
      : `telegram: open https://t.me/${this.name}?start=${this.code} and press Start to connect your account. Do not share this link`);
  }

  private keep(): void {
    try {
      save(this.path, JSON.stringify(this.link));
    } catch {
      this.log("telegram: the connected account could not be saved, so it has to connect again after a restart");
    }
  }

  private async handle(u: Update, old: boolean): Promise<void> {
    if (u.callback_query) return this.tapped(u.callback_query, old);
    const m = u.message;
    if (!m?.from || !m.text) return;
    const [first = "", arg = ""] = m.text.trim().split(/\s+/);
    const command = first.split("@")[0]!.toLowerCase();
    if (this.link.owner === null) {
      if (m.chat.type !== "private" || command !== "/start" || arg !== this.code) return;
      this.link.owner = m.from.id;
      this.waiting = []; // news from before anyone was there to read it
      this.keep();
      this.log("telegram: account connected");
      return this.draw(true);
    }
    // Everyone else is ignored, in every chat.
    if (m.from.id !== this.link.owner) return;
    if (m.chat.type !== "private") return this.inGroup(m.chat.id, command);
    let note = "";
    if (command === "/pause") note = this.pause();
    this.page = "main";
    await this.draw(true);
    if (note) await this.call("sendMessage", { chat_id: this.link.owner, text: note });
  }

  private async inGroup(chat: number, command: string): Promise<void> {
    if (command === "/friends") {
      this.link.group = chat;
      this.keep();
      await this.call("sendMessage", { chat_id: chat, text: "This group now gets Kuroi's daily summary and payouts." });
    } else if (command === "/friends_off" && this.link.group === chat) {
      this.link.group = null;
      this.keep();
      await this.call("sendMessage", { chat_id: chat, text: "No more messages here." });
    }
  }

  private pause(): string {
    const kept = this.controls.pause();
    return `Paused. No new trades.${kept ? "" : LOST}`;
  }

  /** Buttons say what they want, not "flip", so a double tap or an old panel cannot do the opposite. */
  private async tapped(q: NonNullable<Update["callback_query"]>, old: boolean): Promise<void> {
    const say = (text = "", alert = false) => this.call("answerCallbackQuery", { callback_query_id: q.id, text, show_alert: alert }).catch(() => null);
    if (this.link.owner === null || q.from.id !== this.link.owner) return void (await say(PRIVATE));
    const [what = "", value = ""] = (q.data ?? "").split(":");
    if (q.message && q.message.message_id !== this.link.panel) {
      this.link.panel = q.message.message_id;
      this.shown = "";
      this.keep();
    }
    let answer = "";
    if (what === "pause") answer = this.pause();
    else if (what === "page" && PAGES.includes(value as Page)) {
      this.page = value as Page;
      if (value === "confirm") this.confirm = { code: randomBytes(6).toString("hex"), until: Date.now() + CONFIRM_MS };
    } else if (what === "go") {
      this.page = "main";
      const good = !old && value !== "" && value === this.confirm.code && Date.now() < this.confirm.until;
      this.confirm = { code: "", until: 0 };
      answer = good ? `Trading is on.${this.controls.start() ? "" : LOST}` : "That was too long ago. Please tap it again.";
    } else if ((SWITCHES as readonly string[]).includes(what) && (value === "on" || value === "off")) {
      const name = what as SwitchName;
      const on = value === "on";
      const now = this.controls.view().switches;
      if (now[name] === undefined) answer = "This is not part of the bot's settings.";
      else if (on && old) answer = "The bot was away when you tapped this. Please tap it again.";
      else if (on && name === "tries" && now.liquidations === false) answer = "Turn Liquidations on first.";
      else answer = `${NAMES[name]}: ${on ? "on" : "off"}.${this.controls.set(name, on) ? "" : LOST}`;
    }
    // The switch has been set by now. Telling Telegram may be slow or fail without changing that.
    await say(answer, answer.includes(LOST));
    await this.draw();
  }

  /** @param fresh Send it again at the bottom of the chat, and take the old one away. */
  private draw(fresh = false): Promise<void> {
    const next = this.drawing.then(() => this.drawNow(fresh));
    this.drawing = next.catch(() => null);
    return next;
  }

  private async drawNow(fresh: boolean): Promise<void> {
    if (this.link.owner === null) return;
    const money = this.page === "money" ? await this.controls.money().catch(() => null) : null;
    const s: Screen = render(this.page, this.controls.view(), money, this.confirm.code);
    const body = { chat_id: this.link.owner, text: s.text, reply_markup: { inline_keyboard: s.buttons } };
    const same = JSON.stringify(s);
    if (!fresh && this.link.panel !== null) {
      if (same === this.shown) return;
      try {
        await this.call("editMessageText", { ...body, message_id: this.link.panel });
        this.shown = same;
        return;
      } catch (e) {
        if (!(e instanceof TelegramError) || e.code !== 400) throw e;
        if (/not modified/i.test(e.message)) return void (this.shown = same);
        // Anything else means the message is gone.
      }
    }
    const before = this.link.panel;
    const m = await this.call<Message>("sendMessage", { ...body, disable_notification: !fresh });
    this.link.panel = m.message_id;
    this.shown = same;
    this.keep();
    if (before !== null) await this.call("deleteMessage", { chat_id: this.link.owner, message_id: before }).catch(() => null);
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.link.bot === 0) return;
    this.flushing = true;
    try {
      while (this.waiting.length > 0 && !this.stopped) {
        const next = this.waiting[0]!;
        const chat = this.link[next.to];
        // Nobody to tell yet. Messages for a group that does not exist are simply dropped.
        if (chat === null && next.to === "owner") return;
        const sent = chat === null || (await this.guard(() => this.deliver(chat, next)));
        if (sent) this.waiting = this.waiting.filter((x) => x !== next);
        else await this.rest();
      }
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(chat: number, m: { to: "owner" | "group"; text: string; silent: boolean }): Promise<void> {
    try {
      await this.call("sendMessage", { chat_id: chat, text: m.text, disable_notification: m.silent });
    } catch (e) {
      if (!(e instanceof TelegramError)) throw e;
      if (m.to === "group" && e.movedTo !== null) {
        this.link.group = e.movedTo;
        this.keep();
        throw e; // sent to the new address at the next attempt
      }
      if (e.code !== 400 && e.code !== 403) throw e;
      // It will never arrive. The bot was removed from the group, or blocked.
      this.log(`telegram: the ${m.to} cannot be reached: ${e.message}`);
      if (m.to !== "group") return;
      this.link.group = null;
      this.keep();
      this.say("The friends group can no longer be reached, so it gets no more messages. Send /friends there to connect it again.");
    }
  }
}
