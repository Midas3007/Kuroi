import type { Address } from "viem";
import type { Budget, SwitchName } from "./switches.ts";
import type { DayState } from "./today.ts";

/** Everything the panel shows. Plain values, so that nothing in here can reach the wallet or the contracts. */
export interface View {
  now: number;
  live: boolean;
  /** When the last block arrived. null: none yet. */
  blockAt: number | null;
  /** The bot stopped itself, and a person may start it again. */
  halted: string | null;
  /** Something else keeps it from trading, which no button can clear. */
  blocked: string | null;
  restUntil: number;
  /** Not trading yet because it needs MON. */
  waitingFor: string | null;
  /** The contract is in place. */
  ready: boolean;
  paused: boolean;
  /** Strategies in the settings, and whether they are switched on. */
  switches: Partial<Record<SwitchName, boolean>>;
  mon: number | null;
  minMon: number;
  /** null: the wallet is not refilled from profit. */
  gasTarget: number | null;
  lossUsed: number;
  lossLimit: number;
  /** The daily budget for early tries, and what it can be set to. null: not trading, or no early tries. */
  budget: { usd: number; options: Budget[] } | null;
  today: DayState;
}

export interface PaidOut {
  at: number;
  gasUsd: number;
  hostingUsd: number;
  /** What went to people, in total and for each wallet. */
  sharedUsd: number;
  to: Record<Address, number>;
}

export interface MoneyView {
  /** null: it could not be read just now. */
  waitingUsd: number | null;
  hostingDueUsd: number | null;
  minUsd: number;
  /** The bot's own wallet, which only holds gas. */
  wallet?: Address;
  owner: Address | null;
  /** Percentages. Empty: everything goes to the owner. */
  shares: { wallet: Address; pct: number }[];
  /** Wallets whose holder gets messages, and the link that others can open for that. */
  connected?: readonly string[];
  invite?: string;
  last: PaidOut | null;
}

export type Page = "main" | "today" | "money" | "problems" | "help" | "confirm" | "budget" | "raise";
export interface Button {
  text: string;
  callback_data: string;
}
export interface Screen {
  text: string;
  buttons: Button[][];
}

export const NAMES: Record<SwitchName, string> = {
  liquidations: "Liquidations", tries: "Early tries", dex: "DEX arb", rfq: "RFQ quotes",
};

/** No block for this long means the bot is blind. Normally there are three a second. */
export const BLIND_MS = 180_000;
/** Low gas is this many times the MON the bot always keeps. */
const LOW = 3;

export const money = (x: number) => {
  const digits = Math.abs(x) >= 0.00005 && Math.abs(x) < 0.00995 ? 4 : 2;
  const text = Math.abs(x).toFixed(digits);
  return `${x < 0 && Number(text) !== 0 ? "-" : ""}$${text}`;
};
/** $1, and not $1.00. */
export const dollars = (x: number) => (Number.isInteger(x) ? `$${x}` : money(x));
const signed = (x: number) => (x > 0 ? `+${money(x)}` : money(x));
const clock = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;
const date = (t: number | string) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const many = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : more}`;
export const span = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 60 ? many(min, "minute") : min < 2880 ? `${Math.floor(min / 60)} h ${min % 60} min` : many(Math.round(min / 1440), "day");
};

const outOfGas = (v: View) => v.mon !== null && v.mon <= v.minMon;
const lowGas = (v: View) => v.mon !== null && v.mon < LOW * v.minMon;
const blind = (v: View) => v.blockAt !== null && v.now - v.blockAt > BLIND_MS;
const gas = (v: View) => (v.mon === null ? "" : `${v.mon.toFixed(0)}${v.gasTarget ? ` of ${v.gasTarget}` : ""} MON`);

/** What a person has to do something about, most urgent first. */
export function needsYou(v: View): string[] {
  const out: string[] = [];
  if (blind(v)) out.push(`No new block since ${clock(v.blockAt!)}. All the free nodes may be down, or the connection is.`);
  if (v.halted) out.push(`It stopped itself: ${v.halted}. Have a look, then tap Start again.`);
  if (v.blocked) out.push(`It is not trading: ${v.blocked}.`);
  if (v.waitingFor) out.push(`It needs MON to start: ${v.waitingFor}.`);
  if (outOfGas(v)) out.push(`Out of gas: ${gas(v)} left, and it always keeps ${v.minMon}. Send MON to the bot's wallet.`);
  else if (lowGas(v)) out.push(`Gas is low: ${gas(v)} left.`);
  return out;
}

function status(v: View): string {
  if (v.blockAt === null) return "starting";
  if (blind(v)) return "NO NEW BLOCKS";
  if (!v.live) return "healthy";
  if (v.halted || v.blocked) return "STOPPED";
  if (v.paused) return "PAUSED";
  if (v.waitingFor) return "WAITING FOR MON";
  if (!v.ready) return "setting up";
  if (outOfGas(v)) return "OUT OF GAS";
  if (v.now < v.restUntil) return `arbitrage rests until ${clock(v.restUntil)}`;
  return "healthy";
}

const result = (d: DayState) => `${signed(d.netUsd)} (${d.won} won, ${d.lost} lost)`;
const gapsOf = (d: DayState) => Object.entries(d.gaps).sort(([, a], [, b]) => b.best - a.best);

function mainPage(v: View): Screen {
  const d = v.today;
  const best = gapsOf(d)[0];
  const lines = [`KUROI · ${v.live ? "LIVE" : "WATCH ONLY"} · ${status(v)}`, ""];
  if (v.live) {
    lines.push(`Today: ${result(d)}`, `Loss limit: ${money(v.lossUsed)} of ${money(v.lossLimit)} used`);
    if (v.mon !== null) lines.push(`Gas: ${gas(v)}`);
    lines.push("Next payout: soon after 00:00 UTC");
  } else {
    lines.push(
      `Today: ${many(d.counts.blocks, "block")}, ${many(gapsOf(d).reduce((n, [, g]) => n + g.n, 0), "gap")}${best ? `, best ${money(best[1].best)}` : ""}`,
      "It only looks. Nothing can be bought or sold.",
    );
  }
  const urgent = needsYou(v);
  if (urgent.length > 0) lines.push("", ...urgent.map((x) => `! ${x}`));
  lines.push("", `Updated ${clock(v.now)}`);

  const sw = (name: SwitchName): Button[] => {
    const on = v.switches[name];
    return on === undefined ? [] : [{ text: `${NAMES[name]}: ${on ? "ON" : "OFF"}`, callback_data: `${name}:${on ? "off" : "on"}` }];
  };
  const trading: Button[] = v.paused || v.halted ? [{ text: v.halted ? "Start again" : "Start trading again", callback_data: "page:confirm" }]
    : v.live ? [{ text: "Pause all trading", callback_data: "pause" }] : [];
  const problems = urgent.length;
  return {
    text: lines.join("\n"),
    buttons: [
      trading,
      [...sw("liquidations"), ...sw("tries")],
      v.budget ? [{ text: `Tries budget: ${dollars(v.budget.usd)} a day`, callback_data: "page:budget" }] : [],
      [...sw("dex"), ...sw("rfq")],
      [
        { text: "Today", callback_data: "page:today" }, { text: "Money", callback_data: "page:money" },
        { text: problems > 0 ? `Problems (${problems})` : "Problems", callback_data: "page:problems" }, { text: "Help", callback_data: "page:help" },
      ],
    ].filter((row) => row.length > 0),
  };
}

function dayLines(d: DayState, live: boolean): string[] {
  const top = gapsOf(d).slice(0, 3);
  const c = d.counts;
  return [
    ...(live ? [`Result after gas: ${signed(d.netUsd)}`, `Trades: ${d.won} won, ${d.lost} lost`, `Early tries: ${c.tries} sent, ${money(d.triesUsd)} spent`]
      : [`Early tries it would have made: ${c.tries}`]),
    "",
    `Blocks watched: ${c.blocks.toLocaleString("en-US")}`,
    `Price gaps seen: ${gapsOf(d).reduce((n, [, g]) => n + g.n, 0)}`,
    ...top.map(([name, g]) => `  ${name}: ${g.n}, best ${money(g.best)}`),
    `Taken by rivals: ${c.rivals} (${money(c.rivalUsd)})`,
    `Loans that went under: ${d.under.length}`,
    `KyberSwap prices checked: ${c.quotes.toLocaleString("en-US")}`,
  ];
}

/** Sent once a day. */
export const daily = (d: DayState, live: boolean) => [`KUROI · ${date(d.day)}${live ? "" : " · WATCH ONLY"}`, "", ...dayLines(d, live)].join("\n");

export function paidText(p: PaidOut): string {
  const costs = [...(p.gasUsd > 0 ? [`gas ${money(p.gasUsd)}`] : []), ...(p.hostingUsd > 0 ? [`hosting ${money(p.hostingUsd)}`] : [])];
  return [
    `Paid out ${money(p.sharedUsd)}${costs.length > 0 ? ` after ${costs.join(" and ")}` : ""}`,
    ...Object.entries(p.to).map(([w, usd]) => `  ${short(w)}: ${money(usd)}`),
  ].join("\n");
}

/** For one of the friends: the total, and what went to their own wallet. */
export function paidToYou(p: PaidOut, wallets: readonly string[]): string {
  const mine = Object.entries(p.to).reduce((n, [w, usd]) => n + (wallets.includes(w.toLowerCase()) ? usd : 0), 0);
  return `${paidText({ ...p, to: {} })}\nYour share: ${money(mine)}, sent to ${wallets.map(short).join(" and ")}`;
}

export function moneyPage(v: View, m: MoneyView | null): Screen {
  const lines = ["MONEY", ""];
  if (!v.live) lines.push("Watching only, so no money is in play.");
  else if (!v.ready) lines.push("Trading is not set up yet, so there is nothing to pay out.");
  else {
    if (v.mon !== null) lines.push(`Gas: ${gas(v)}`);
    if (!m || m.waitingUsd === null) lines.push("Profit waiting: could not be read just now");
    else lines.push(`Profit waiting: ${money(m.waitingUsd)}`);
    if (m && m.hostingDueUsd !== null) lines.push(`Hosting due: ${money(m.hostingDueUsd)}, taken from the next USDC profit`);
    lines.push(`Next payout: soon after 00:00 UTC${m ? `, for each token worth ${money(m.minUsd)} or more` : ""}`);
    if (m?.last) lines.push("", `Last payout, ${date(m.last.at)} ${clock(m.last.at)}:`, paidText(m.last));
    else if (m) lines.push("", "No payout yet.");
  }
  if (m?.wallet) lines.push("", "The bot's wallet, for gas only:", m.wallet);
  if (m && m.shares.length > 0) {
    const on = (w: string) => (m.connected?.includes(w.toLowerCase()) ? " · gets alerts" : "");
    lines.push("", "Shares:", ...m.shares.map((s) => `  ${short(s.wallet)}: ${s.pct.toFixed(2)}%${on(s.wallet)}`));
    if (m.invite) lines.push("", `For your friends: open ${m.invite}, press Start and send their wallet address. They get alerts and cannot control anything.`);
  } else if (m?.owner) lines.push("", `Everything goes to ${short(m.owner)}`);
  return { text: lines.join("\n"), buttons: [BACK] };
}

/** What each kind of error means. The bot repeats all of this work by itself. */
const MEANING: Record<string, string> = {
  scan: "A block's prices could not be read in time. They are read again with the next block.",
  "catch-up": "Missed blocks could not be filled in. This only leaves a hole in the records.",
  settle: "Checking on a sent transaction or the gas balance failed. It is checked again at the next block.",
  loans: "The loan list could not be read. It is read again within a minute.",
  morpho: "Morpho's list of loans could not be read. It is read again in about 20 minutes.",
  sweep: "Looking up what rivals took failed. It is looked up again within a minute.",
  price: "Token prices could not be refreshed. It tries again within a minute.",
  rfq: "A KyberSwap price check failed. The next one follows in seconds.",
  tries: "An early try could not be prepared.",
  taken: "Looking up who took a loan failed. This only affects the records.",
  payout: "A payout step failed. The money is still in the contract, and it is sent with the next one.",
  setup: "Setting up trading failed. It tries again every minute. If this keeps coming back, look at the log.",
  save: "A file could not be written. If this keeps coming back, the disk is full.",
};
const SERIOUS = new Set(["payout", "setup", "save"]);

function problemsPage(v: View): Screen {
  const urgent = needsYou(v);
  const line = ([where, e]: [string, { n: number; last: number }]) => `• ${MEANING[where] ?? `Something in "${where}" failed.`} ${many(e.n, "time")}, last at ${clock(e.last)}`;
  const all = Object.entries(v.today.errors).sort(([, a], [, b]) => b.n - a.n);
  const serious = all.filter(([w]) => SERIOUS.has(w));
  const small = all.filter(([w]) => !SERIOUS.has(w));
  return {
    text: [
      "PROBLEMS TODAY", "",
      ...(urgent.length > 0 ? ["Needs you:", ...urgent.map((x) => `• ${x}`)] : ["Nothing needs you right now."]),
      ...(serious.length > 0 ? ["", "Worth watching:", ...serious.map(line)] : []),
      ...(small.length > 0 ? ["", "Normal with free nodes, handled by itself:", ...small.map(line)] : []),
    ].join("\n"),
    buttons: [BACK],
  };
}

const BACK: Button[] = [{ text: "Back", callback_data: "page:main" }];
const HELP = [
  "HELP", "",
  "Tap a switch to turn that kind of trade on or off. It works at once and survives restarts.", "",
  "Liquidations: closes risky loans for a bonus",
  "Early tries: tries loans just before prices update",
  "DEX arb: buys on one exchange and sells on another",
  "RFQ quotes: uses KyberSwap prices that beat the market", "",
  "Pause all trading stops new trades. One already sent cannot be called back. Watching and the daily payout go on.", "",
  "Tries budget sets how much early tries may spend a day. The daily loss limit moves with it. Going up asks for a second tap.", "",
  "No button here can send money or change the shares.", "",
  "/menu brings this panel to the bottom of the chat",
  "/pause stops trading",
  "Friends who share the profit can get alerts too. The link for them is under Money.", "",
  "/friends, sent in a group, posts the daily summary and payouts there. /friends_off ends it", "",
  "If \"Updated\" on the first page is more than a few minutes old, the bot is offline.",
].join("\n");

function confirmPage(v: View, code: string): Screen {
  const spent = v.lossUsed >= v.lossLimit;
  return {
    text: [
      "START TRADING AGAIN?", "",
      ...(v.halted ? [`It stopped itself: ${v.halted}.`] : []),
      spent ? "Today's loss limit is used up, so it will trade again after 00:00 UTC." : `It can lose up to ${money(v.lossLimit - v.lossUsed)} more today.`,
    ].join("\n"),
    buttons: [[{ text: "Yes, start trading", callback_data: `go:${code}` }, { text: "Cancel", callback_data: "page:main" }]],
  };
}

function budgetPage(b: NonNullable<View["budget"]>): Screen {
  return {
    text: [
      "TRIES BUDGET", "",
      "What early tries may spend each day. Most find nothing, so expect it to be spent on busy days.", "",
      ...b.options.map((o) => `${dollars(o.usd)} a day: can lose up to ${dollars(o.lossUsd)} a day in all${o.usd === b.usd ? " (now)" : ""}`), "",
      "Replayed on 59 big loans from last month, $1 won $171, $2 won $171 and $5 won $585. That is no promise.",
    ].join("\n"),
    buttons: [b.options.map((o) => ({ text: `${dollars(o.usd)}${o.usd === b.usd ? " (now)" : ""}`, callback_data: `budget:${o.usd}` })), BACK],
  };
}

function raisePage(b: NonNullable<View["budget"]>, to: Budget, code: string): Screen {
  return {
    text: [
      `RAISE TO ${dollars(to.usd)} A DAY?`, "",
      `Early tries may then spend ${dollars(to.usd)} a day instead of ${dollars(b.usd)}, and Kuroi can lose up to ${dollars(to.lossUsd)} a day in all.`,
    ].join("\n"),
    buttons: [[{ text: `Yes, ${dollars(to.usd)} a day`, callback_data: `raise:${code}` }, { text: "Cancel", callback_data: "page:budget" }]],
  };
}

/** @param raise The budget that is waiting for a second tap. */
export function render(page: Page, v: View, m: MoneyView | null, code = "", raise: number | null = null): Screen {
  if (page === "budget" && v.budget) return budgetPage(v.budget);
  const to = v.budget?.options.find((o) => o.usd === raise);
  if (page === "raise" && v.budget && to) return raisePage(v.budget, to, code);
  if (page === "today") return { text: [`TODAY · ${date(v.today.day)} (UTC)`, "", ...dayLines(v.today, v.live)].join("\n"), buttons: [BACK] };
  if (page === "money") return moneyPage(v, m);
  if (page === "problems") return problemsPage(v);
  if (page === "help") return { text: HELP, buttons: [BACK] };
  if (page === "confirm" && (v.paused || v.halted)) return confirmPage(v, code);
  return mainPage(v);
}

const WINS_EVERY_MS = 600_000;

export interface Alert {
  text: string;
  /** Whether the friends get it too, or what they get instead. What only the owner can act on is for the owner. */
  members: boolean | string;
}

/** Decides what is worth a message. A loss is not: losing often is normal here, and the daily summary has them. */
export class Alerts {
  private halted: string | null = null;
  private blocked: string | null = null;
  private blind = false;
  private low = false;
  private waiting = false;
  private wins: { n: number; usd: number; route: string } = { n: 0, usd: 0, route: "" };
  private winsAt = 0;

  won(route: string, usd: number): void {
    this.wins = { n: this.wins.n + 1, usd: this.wins.usd + usd, route };
  }

  /** Call often. Returns the messages to send now, each only once. */
  check(v: View): Alert[] {
    const out: Alert[] = [];
    const say = (text: string, members: boolean | string = true) => out.push({ text, members });
    if (v.halted && v.halted !== this.halted) say(`Kuroi stopped itself: ${v.halted}. Nothing is traded until you tap Start again.`, `Kuroi stopped itself: ${v.halted}. Its owner has been told.`);
    this.halted = v.halted;
    if (v.blocked && v.blocked !== this.blocked) say(`Kuroi is not trading: ${v.blocked}.`, "Kuroi is not trading right now. Its owner has been told.");
    this.blocked = v.blocked;

    if (blind(v) && !this.blind) say(`Kuroi has seen no new block since ${clock(v.blockAt!)}, so it cannot trade. It keeps trying.`);
    if (!blind(v) && this.blind) say("Kuroi sees new blocks again.");
    this.blind = blind(v);

    if (lowGas(v) && !this.low) say(`Kuroi is low on gas: ${gas(v)} left. It stops trading at ${v.minMon}.`, false);
    // Not at the same number, or a balance around it would send a message with every trade.
    if (lowGas(v) || (v.mon !== null && v.mon > 2 * LOW * v.minMon)) this.low = lowGas(v);

    if (v.waitingFor && !this.waiting) say(`Kuroi is ready to go live and needs MON: ${v.waitingFor}.`, false);
    if (v.ready && this.waiting) say("Kuroi is live. Its contract is deployed and trading has started.");
    this.waiting = v.waitingFor !== null || (this.waiting && !v.ready);

    // The first win at once, then together, so that a good hour is not fifty messages.
    if (this.wins.n > 0 && v.now - this.winsAt >= WINS_EVERY_MS) {
      const { n, usd, route } = this.wins;
      say(n === 1 ? `Won ${money(usd)} after gas (${route})` : `${n} wins, ${money(usd)} after gas`);
      this.wins = { n: 0, usd: 0, route: "" };
      this.winsAt = v.now;
    }
    return out;
  }
}
