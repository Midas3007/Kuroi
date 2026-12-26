import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAddress } from "viem";
import { dollars, NAMES, render, short, type MoneyView, type Page, type Screen, type View } from "./panel.ts";
import { save } from "./setup.ts";
import { SWITCHES, type SwitchName } from "./switches.ts";

/** All that a message or a button can do. There is no way from here to the wallet or the contracts. */
export interface Controls {
  view: () => View;
  money: () => Promise<MoneyView>;
  /** Both return false when the change will not survive a restart. */
  set: (name: SwitchName, on: boolean) => boolean;
  pause: () => boolean;
  /** Sets the daily budget for early tries to one of those in the view. */
  budget: (usd: number) => boolean;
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
  /** Friends who only read along: their wallet in small letters, and their private chat. */
  members: Record<string, number>;
  /** Accounts the owner has removed. They are not answered. */
  removed: number[];
}

interface User {
  id: number;
  username?: string;
  first_name?: string;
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
const MAX_WAITING = 300;
/** Answers to people who are not the owner, per hour: for one person, and for all of them. */
const ANSWERS = 10;
const ANSWERS_ALL = 200;
/** Those a button can open. The page that asks before raising the budget needs to know the amount first. */
const PAGES: Page[] = ["main", "today", "money", "problems", "help", "confirm", "budget"];
const PRIVATE = "This bot is private.";
const HELLO = "Hi! This is Kuroi. Send me your Monad wallet address (it starts with 0x), the one that gets your share. "
  + "You will then get its alerts, payouts and a daily summary.\n\nOnly the address. Never send anyone a private key or a recovery phrase.";
const LOST = " It could not be saved, so a restart will forget it.";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** People choose these themselves, so they are cut short and only ever shown as plain text. */
const nameOf = (u: User) => (u.username ? `@${u.username}` : u.first_name || "Someone").replace(/\s+/g, " ").slice(0, 40);

interface Waiting {
  /** A number is a friend's private chat. */
  to: "owner" | "group" | number;
  text: string;
  silent: boolean;
}

/** What the friends get: the same text, another one, or one made for the wallets of each. */
export type ForMembers = boolean | string | ((wallets: string[]) => string);

/** One panel in the owner's private chat, messages when something matters, and friends or a group who only read. */
export class Telegram {
  private readonly token: string;
  private readonly path: string;
  private readonly controls: Controls;
  private readonly log: (s: string) => void;
  private readonly api: string;
  private readonly retryMs: number;
  /** Sent to the bot by whoever can read the log, which makes them the owner. */
  private readonly code = randomBytes(12).toString("hex");
  private link: Link = { bot: 0, owner: null, panel: null, group: null, members: {}, removed: [] };
  /** Wallets that share the profit, without the owner's, in small letters. */
  private readonly wallets: string[];
  private answered = { hour: 0, all: 0, by: new Map<number, number>() };
  private name = "";
  private page: Page = "main";
  private shown = "";
  /** What a second tap is waited for: starting to trade, or with an amount, raising the budget to it. */
  private confirm: { code: string; until: number; usd: number | null } = { code: "", until: 0, usd: null };
  private waiting: Waiting[] = [];
  private flushing = false;
  /** Drawings go one after the other, or an older one could arrive last and stay. */
  private drawing: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly ended = new AbortController();
  private lastError = "";

  constructor(o: { token: string; path: string; controls: Controls; log: (s: string) => void; members?: readonly string[]; api?: string; retryMs?: number }) {
    this.token = o.token;
    this.path = o.path;
    this.controls = o.controls;
    this.log = o.log;
    this.wallets = (o.members ?? []).map((w) => w.toLowerCase());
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
  say(text: string, o: { group?: boolean; silent?: boolean; members?: ForMembers } = {}): void {
    const silent = o.silent ?? false;
    this.waiting.push({ to: "owner", text, silent });
    if (o.group) this.waiting.push({ to: "group", text, silent });
    const { members = false } = o;
    if (members !== false)
      for (const chat of new Set(Object.values(this.link.members))) {
        const theirs = typeof members === "function" ? members(this.walletsOf(chat)) : members === true ? text : members;
        this.waiting.push({ to: chat, text: theirs, silent });
      }
    this.waiting = this.waiting.slice(-MAX_WAITING);
    void this.flush();
  }

  /** For a process that is about to end, or that shows no panel. */
  async sayAndWait(text: string): Promise<void> {
    if (await this.guard(() => this.identify())) {
      this.say(text, { group: true, members: true });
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
    if (saved.bot !== me.id) return;
    // A wallet that no longer has a share is dropped.
    const members = Object.fromEntries(Object.entries(saved.members ?? {}).filter(([w]) => this.wallets.includes(w)));
    this.link = { ...saved, members, removed: saved.removed ?? [] };
  }

  /** What people see when they type "/". The owner's two only show for the owner. */
  private async commands(): Promise<void> {
    if (this.wallets.length > 0) await this.call("setMyCommands", { commands: [{ command: "start", description: "Get alerts" }, { command: "stop", description: "No more alerts" }] });
    else await this.call("deleteMyCommands", {});
    if (this.link.owner === null) return;
    const commands = [{ command: "menu", description: "Show the panel" }, { command: "pause", description: "Stop trading" }];
    await this.call("setMyCommands", { commands, scope: { type: "chat", chat_id: this.link.owner } });
  }

  private walletsOf(chat: number): string[] {
    return Object.entries(this.link.members).filter(([, c]) => c === chat).map(([w]) => w);
  }

  private async hello(): Promise<void> {
    await this.identify();
    await this.commands();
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
      await this.draw(true);
      return this.commands();
    }
    // Everyone else can at most sign up to read along, in a private chat.
    if (m.from.id !== this.link.owner) return m.chat.type === "private" ? this.friend(m, m.from, command) : undefined;
    if (m.chat.type !== "private") return this.inGroup(m.chat.id, command);
    let note = "";
    if (command === "/pause") note = this.pause();
    this.page = "main";
    await this.draw(true);
    if (note) await this.call("sendMessage", { chat_id: this.link.owner, text: note });
  }

  /** Someone other than the owner. All they can do is start and stop getting messages. */
  private async friend(m: Message, from: User, command: string): Promise<void> {
    if (this.wallets.length === 0 || this.link.removed.includes(from.id) || !this.mayAnswer(from.id)) return;
    const say = (text: string) => this.call("sendMessage", { chat_id: from.id, text });
    const text = m.text!.trim();
    if (/(^|[^0-9a-f])(0x)?[0-9a-f]{64}([^0-9a-f]|$)/i.test(text) || (text.split(/\s+/).length >= 12 && /^[a-z\s]+$/i.test(text))) {
      await this.call("deleteMessage", { chat_id: from.id, message_id: m.message_id }).catch(() => null);
      return void (await say("That looks like a private key or a recovery phrase, so I tried to delete it and kept nothing. Whoever has it can take everything in that wallet. "
        + "Please move your money to a new wallet and tell Kuroi's owner your new address. I only ever need the address."));
    }
    const mine = this.walletsOf(from.id);
    if (command === "/stop") {
      for (const w of mine) delete this.link.members[w];
      this.keep();
      return void (await say("No more messages. Send your address again to get them back."));
    }
    const found = /0x[0-9a-f]{40}(?![0-9a-z])/i.exec(text)?.[0];
    if (!found) return void (await say(mine.length > 0 && command !== "/start" ? "You get Kuroi's alerts, and only its owner can control it. /stop ends them." : HELLO));
    if (!isAddress(found)) return void (await say("There is a typing error in that address. Please copy it from your wallet and send it again."));
    const wallet = found.toLowerCase();
    if (!this.wallets.includes(wallet)) return void (await say(`${short(found)} is not one of the wallets that share the profit. Check with Kuroi's owner which address they have for you.`));
    const holder = this.link.members[wallet];
    if (holder === from.id) return void (await say("You are already connected."));
    if (holder !== undefined) return void (await say("That wallet is already connected to another account. If that is not you, tell Kuroi's owner."));
    this.link.members[wallet] = from.id;
    this.keep();
    this.log(`telegram: ${short(found)} now gets alerts`);
    await say(`Connected to ${short(found)}. You will get wins, payouts with your share, a daily summary, and word when it stops. You cannot change anything here. /stop ends it.`);
    // An address is no proof: all of them can be seen on the blockchain. So the owner hears who it is, and can undo it.
    await this.call("sendMessage", { chat_id: this.link.owner, ...this.notice(wallet, from.id, nameOf(from)) });
  }

  private notice(wallet: string, id: number, name: string) {
    const button = { text: "Not them? Remove", callback_data: `drop:${id}` };
    return { text: `${name} now gets alerts as ${short(wallet)}. They cannot control anything.`, reply_markup: { inline_keyboard: [[button]] } };
  }

  /** The owner's button under a notice: removes an account for good, or lets it back in. */
  private async removal(what: string, value: string, m: Message | undefined): Promise<string> {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || id === this.link.owner) return "";
    const removed = what === "drop";
    this.link.removed = [...this.link.removed.filter((x) => x !== id), ...(removed ? [id] : [])].slice(-500);
    if (removed) for (const w of this.walletsOf(id)) delete this.link.members[w];
    this.waiting = this.waiting.filter((x) => x.to !== id);
    this.keep();
    const text = removed ? "Removed. That account gets nothing more and cannot sign up again." : "That account can sign up again by sending its address.";
    const button = { text: removed ? "Let them back in" : "Remove again", callback_data: `${removed ? "back" : "drop"}:${id}` };
    if (m) await this.call("editMessageText", { chat_id: m.chat.id, message_id: m.message_id, text, reply_markup: { inline_keyboard: [[button]] } }).catch(() => null);
    return text;
  }

  /** Anyone on Telegram can write to a bot. This keeps them from using up what Telegram lets it send. */
  private mayAnswer(id: number): boolean {
    const hour = Math.floor(Date.now() / 3600_000);
    if (this.answered.hour !== hour) this.answered = { hour, all: 0, by: new Map() };
    const n = this.answered.by.get(id) ?? 0;
    if (n >= ANSWERS || this.answered.all >= ANSWERS_ALL) return false;
    this.answered.by.set(id, n + 1);
    this.answered.all++;
    return true;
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

  private ask(usd: number | null): void {
    this.confirm = { code: randomBytes(6).toString("hex"), until: Date.now() + CONFIRM_MS, usd };
  }

  /** Whether this is the second tap that was asked for. It works once. */
  private confirmed(code: string, old: boolean): boolean {
    const good = !old && code !== "" && code === this.confirm.code && Date.now() < this.confirm.until;
    this.confirm = { code: "", until: 0, usd: null };
    return good;
  }

  /** Buttons say what they want, not "flip", so a double tap or an old panel cannot do the opposite. */
  private async tapped(q: NonNullable<Update["callback_query"]>, old: boolean): Promise<void> {
    const say = (text = "", alert = false) => this.call("answerCallbackQuery", { callback_query_id: q.id, text, show_alert: alert }).catch(() => null);
    if (this.link.owner === null || q.from.id !== this.link.owner) return void (await say(PRIVATE));
    const [what = "", value = ""] = (q.data ?? "").split(":");
    if (what === "drop" || what === "back") return void (await say(await this.removal(what, value, q.message)));
    if (q.message && q.message.message_id !== this.link.panel) {
      this.link.panel = q.message.message_id;
      this.shown = "";
      this.keep();
    }
    let answer = "";
    if (what === "pause") answer = this.pause();
    else if (what === "page" && PAGES.includes(value as Page)) {
      this.page = value as Page;
      if (value === "confirm") this.ask(null);
    } else if (what === "budget") {
      const b = this.controls.view().budget;
      const usd = Number(value);
      if (!b?.options.some((o) => o.usd === usd)) answer = "This is not part of the bot's settings.";
      else if (usd > b.usd) {
        this.page = "raise";
        this.ask(usd);
      } else {
        this.page = "budget";
        answer = usd === b.usd ? `It is already ${dollars(usd)} a day.` : `Early tries: ${dollars(usd)} a day.${this.controls.budget(usd) ? "" : LOST}`;
      }
    } else if (what === "raise") {
      this.page = "budget";
      const { usd } = this.confirm;
      const good = usd !== null && this.confirmed(value, old);
      answer = good ? `Early tries: ${dollars(usd)} a day.${this.controls.budget(usd) ? "" : LOST}` : "That was too long ago. Please tap it again.";
    } else if (what === "go") {
      this.page = "main";
      const good = this.confirm.usd === null && this.confirmed(value, old);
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
    const friends = this.wallets.length > 0 && { connected: Object.keys(this.link.members), invite: `https://t.me/${this.name}` };
    const s: Screen = render(this.page, this.controls.view(), money && { ...money, ...friends }, this.confirm.code, this.confirm.usd);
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
        const chat = typeof next.to !== "number" ? this.link[next.to] : this.walletsOf(next.to).length > 0 ? next.to : null;
        // Nobody to tell yet. Messages for a group or a friend no longer there are simply dropped.
        if (chat === null && next.to === "owner") return;
        const sent = chat === null || (await this.guard(() => this.deliver(chat, next)));
        if (sent) this.waiting = this.waiting.filter((x) => x !== next);
        else await this.rest();
      }
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(chat: number, m: Waiting): Promise<void> {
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
      this.log(`telegram: ${typeof m.to === "number" ? "a friend" : `the ${m.to}`} cannot be reached: ${e.message}`);
      if (typeof m.to === "number" && e.code === 403) {
        const gone = this.walletsOf(m.to);
        for (const w of gone) delete this.link.members[w];
        this.keep();
        this.say(`${gone.map(short).join(" and ")} has blocked the bot, so it gets no more alerts.`);
      }
      if (m.to !== "group") return;
      this.link.group = null;
      this.keep();
      this.say("The friends group can no longer be reached, so it gets no more messages. Send /friends there to connect it again.");
    }
  }
}
