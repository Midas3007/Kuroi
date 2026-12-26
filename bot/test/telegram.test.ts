import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, daily, money, paidText, paidToYou, render, type MoneyView, type View } from "../src/panel.ts";
import { budgets, Switches } from "../src/switches.ts";
import { Safety } from "../src/safety.ts";
import { Telegram } from "../src/telegram.ts";
import { Today } from "../src/today.ts";

const TOKEN = `123456:${"a".repeat(35)}`;
const ME = 1001;
const STRANGER = 2002;
const NOW = Date.parse("2026-12-25T14:03:00Z");
const temp = () => mkdtempSync(join(tmpdir(), "kuroi-tg-"));

function view(over: Partial<View> = {}): View {
  return {
    now: NOW, live: true, blockAt: NOW, halted: null, blocked: null, restUntil: 0, waitingFor: null, ready: true, paused: false,
    switches: { liquidations: true, tries: true, dex: true, rfq: true }, mon: 240, minMon: 10, gasTarget: 300, lossUsed: 0.4, lossLimit: 2,
    budget: { usd: 1, options: budgets({ dailyTriesUsd: 1, dailyLossUsd: 2 }) },
    today: {
      day: "2026-12-25", counts: { blocks: 48_790, rivals: 2, rivalUsd: 0.31, quotes: 979, tries: 40 }, under: ["aave::0x01"],
      gaps: { "MON v4>kuru": { n: 1, best: 0.2337 } }, won: 3, lost: 9, netUsd: 1.84, triesUsd: 0.08, errors: {}, seen: NOW,
    },
    ...over,
  };
}
const MONEY: MoneyView = {
  waitingUsd: 1.84, hostingDueUsd: 0.49, minUsd: 1, owner: "0x00000000000000000000000000000000000000A1",
  shares: [{ wallet: "0x00000000000000000000000000000000000000A1", pct: 40 }], last: null,
};
const labels = (v: View) => render("main", v, null).buttons.map((row) => row.map((b) => b.text));

test("the first page says what matters, and its buttons show the state", () => {
  const { text } = render("main", view(), null);
  for (const line of ["KUROI · LIVE · healthy", "Today: +$1.84 (3 won, 9 lost)", "Loss limit: $0.40 of $2.00 used", "Gas: 240 of 300 MON", "Updated 14:03 UTC"])
    assert.ok(text.split("\n").includes(line), `${line} is missing in:\n${text}`);
  assert.deepEqual(labels(view()), [
    ["Pause all trading"], ["Liquidations: ON", "Early tries: ON"], ["Tries budget: $1 a day"], ["DEX arb: ON", "RFQ quotes: ON"], ["Today", "Money", "Problems", "Help"],
  ]);
  // Watching only: there is nothing to pause, and it must not look like trading.
  const watch = view({ live: false, ready: false, mon: null });
  assert.match(render("main", watch, null).text, /^KUROI · WATCH ONLY · healthy/);
  assert.doesNotMatch(render("main", watch, null).text, /Loss limit|won/);
  assert.equal(labels(watch)[0]![0], "Liquidations: ON");
  // Strategies that the settings leave out have no switch.
  assert.deepEqual(labels(view({ switches: { dex: false }, budget: null }))[1], ["DEX arb: OFF"]);
});

test("amounts are short, and tiny ones do not turn into zero or minus zero", () => {
  assert.deepEqual([0, 0.00001, -0.00001, 0.0021, -0.0021, 0.08, 0.2337, -1.5, 1234.5].map(money), ["$0.00", "$0.00", "$0.00", "$0.0021", "-$0.0021", "$0.08", "$0.23", "-$1.50", "$1234.50"]);
});

test("the headline is the most serious thing, and what needs a person is counted", () => {
  const head = (o: Partial<View>) => render("main", view(o), null).text.split("\n")[0]!.split(" · ")[2];
  assert.equal(head({ blockAt: null }), "starting");
  assert.equal(head({ blockAt: NOW - 200_000, halted: "x" }), "NO NEW BLOCKS");
  assert.equal(head({ halted: "daily loss limit reached", paused: true }), "STOPPED");
  assert.equal(head({ blocked: "stop file present" }), "STOPPED");
  assert.equal(head({ paused: true }), "PAUSED");
  assert.equal(head({ ready: false, waitingFor: "0xabc holds 0 MON" }), "WAITING FOR MON");
  assert.equal(head({ mon: 9 }), "OUT OF GAS");
  assert.equal(head({ restUntil: NOW + 60_000 }), "arbitrage rests until 14:04 UTC");
  assert.ok(labels(view({ halted: "daily loss limit reached" })).flat().includes("Problems (1)"));
  assert.equal(labels(view({ halted: "x" }))[0]![0], "Start again");
  assert.equal(labels(view({ paused: true }))[0]![0], "Start trading again");
  // A file on the server stops it. No button can change that, so none is offered as if it could.
  assert.equal(labels(view({ blocked: "stop file present" }))[0]![0], "Pause all trading");
});

test("errors are explained, and separated from what a person should look at", () => {
  const today = { ...view().today, errors: { scan: { n: 6, last: NOW }, payout: { n: 1, last: NOW }, odd: { n: 2, last: NOW } } };
  const { text } = render("problems", view({ today }), null);
  assert.match(text, /Nothing needs you right now/);
  assert.match(text, /Worth watching:\n• A payout step failed\..* 1 time, last at 14:03 UTC/);
  assert.match(text, /handled by itself:\n• A block's prices could not be read in time\..* 6 times[^]*"odd" failed\. 2 times/);
});

test("the money page and the daily messages", () => {
  const last = { at: NOW, gasUsd: 1.51, hostingUsd: 0.49, sharedUsd: 98, to: { "0x00000000000000000000000000000000000000A1": 98 } } as const;
  const { text } = render("money", view(), { ...MONEY, last });
  for (const x of ["Profit waiting: $1.84", "Hosting due: $0.49", "Paid out $98.00 after gas $1.51 and hosting $0.49", "0x0000…00A1: 40.00%"]) assert.ok(text.includes(x), `${x} is missing in:\n${text}`);
  assert.match(render("money", view(), null).text, /could not be read just now/);
  assert.match(render("money", view({ ready: false }), MONEY).text, /not set up yet/);
  assert.match(paidText({ at: 0, gasUsd: 0, hostingUsd: 0, sharedUsd: 3, to: {} }), /^Paid out \$3\.00$/);
  assert.match(daily(view().today, true), /^KUROI · 25 Dec\n[^]*Result after gas: \+\$1\.84[^]*MON v4>kuru: 1, best \$0\.23/);
  assert.match(daily(view().today, false), /WATCH ONLY[^]*would have made: 40/);
});

test("every page fits in a Telegram message", () => {
  const errors = Object.fromEntries(["scan", "catch-up", "settle", "loans", "morpho", "sweep", "price", "rfq", "tries", "taken", "payout", "setup", "save"].map((x) => [x, { n: 99_999, last: NOW }]));
  const v = view({ today: { ...view().today, errors }, halted: "x".repeat(100), blocked: "y".repeat(100), waitingFor: "z".repeat(200), mon: 1, blockAt: 1 });
  const shares = Array.from({ length: 50 }, (_, i) => ({ wallet: `0x${String(i).padStart(40, "0")}` as const, pct: 2 }));
  const last = { at: NOW, gasUsd: 1, hostingUsd: 1, sharedUsd: 1, to: Object.fromEntries(shares.map((s) => [s.wallet, 1000])) };
  for (const p of ["main", "today", "money", "problems", "help", "confirm", "budget", "raise"] as const) {
    const s = render(p, v, { ...MONEY, shares, last }, "0123456789ab", 5);
    assert.ok(s.text.length <= 4096, `${p}: ${s.text.length}`);
    for (const b of s.buttons.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
  }
});

test("alerts come once, and wins are bundled", () => {
  const a = { all: new Alerts(), won: (r: string, usd: number) => a.all.won(r, usd), check: (v: View) => a.all.check(v).map((x) => x.text) };
  assert.deepEqual(a.check(view()), []);
  assert.match(a.check(view({ halted: "daily loss limit reached" }))[0]!, /stopped itself: daily loss limit reached/);
  assert.deepEqual(a.check(view({ halted: "daily loss limit reached" })), []);
  assert.match(a.check(view({ mon: 25 }))[0]!, /low on gas: 25 of 300 MON/);
  assert.deepEqual([...a.check(view({ mon: 35 })), ...a.check(view({ mon: 25 }))], [], "around the same number it stays quiet");
  a.check(view({ mon: 300 }));
  assert.equal(a.check(view({ mon: 25 })).length, 1);
  a.check(view());

  assert.match(a.check(view({ blockAt: NOW - 200_000 }))[0]!, /no new block since 13:59 UTC/);
  assert.match(a.check(view())[0]!, /sees new blocks again/);

  assert.match(a.check(view({ ready: false, waitingFor: "0xabc needs 16 MON" }))[0]!, /needs MON: 0xabc needs 16 MON/);
  assert.deepEqual(a.check(view({ ready: false })), [], "deploying");
  assert.match(a.check(view())[0]!, /is live/);

  a.won("MON", 0.23);
  assert.deepEqual(a.check(view()), ["Won $0.23 after gas (MON)"]);
  a.won("MON", 0.5);
  a.won("aave", 1);
  assert.deepEqual(a.check(view({ now: NOW + 60_000, blockAt: NOW + 60_000 })), []);
  assert.deepEqual(a.check(view({ now: NOW + 600_000, blockAt: NOW + 600_000 })), ["2 wins, $1.50 after gas"]);
});

test("friends hear what happens, and only the owner what the owner has to do", () => {
  const members = (o: Partial<View>) => new Alerts().check(view(o))[0]!.members;
  assert.equal(members({ mon: 25 }), false);
  assert.equal(members({ ready: false, waitingFor: "0xabc needs 16 MON" }), false);
  assert.equal(members({ blockAt: NOW - 200_000 }), true);
  const stopped = members({ halted: "daily loss limit reached" });
  assert.match(String(stopped), /stopped itself: daily loss limit reached\. Its owner/);
  assert.doesNotMatch(String(stopped), /tap/i);
  const a = new Alerts();
  a.won("MON", 1);
  assert.equal(a.check(view())[0]!.members, true);

  const [x, y] = ["0x00000000000000000000000000000000000000A1", "0x00000000000000000000000000000000000000b2"] as const;
  const text = paidToYou({ at: 0, gasUsd: 1, hostingUsd: 0, sharedUsd: 10, to: { [x]: 6, [y]: 4 } }, [y]);
  assert.equal(text, "Paid out $10.00 after gas $1.00\nYour share: $4.00, sent to 0x0000…00b2");
  const { text: page } = render("money", view(), { ...MONEY, wallet: x, connected: [x.toLowerCase()], invite: "https://t.me/b" });
  assert.ok(page.includes(`The bot's wallet, for gas only:\n${x}`), "in full, so that it can be copied");
  assert.match(page, /00A1: 40\.00% · gets alerts\n\nFor your friends: open https:\/\/t\.me\/b,/);
});

test("switches survive a restart, and a broken file means paused", () => {
  const path = join(temp(), "switches.json");
  const s = new Switches(path);
  assert.equal(s.refuse("dex"), null);
  s.set("dex", false);
  assert.match(s.refuse("dex")!, /switched off/);
  s.set("liquidations", false);
  assert.ok(s.refuse("tries"), "tries are liquidations too");
  assert.equal(new Switches(path).on("dex"), false);
  s.set("dex", true);
  s.pause(true);
  assert.equal(new Switches(path).refuse("dex"), "paused");
  writeFileSync(path, "{");
  assert.equal(new Switches(path).refuse("rfq"), "paused");
  const lost = new Switches(join(temp(), "no", "folder.json"));
  lost.pause(true);
  assert.equal(lost.saved, false);
  assert.equal(lost.refuse("dex"), "paused", "it still holds until the restart");
});

test("the day's numbers survive a restart and are handed over once at midnight", () => {
  const path = join(temp(), "today.json");
  const t = new Today(path, NOW);
  t.follow("blocks", 100);
  t.follow("blocks", 150);
  t.gap("MON", 0.1, true);
  t.gap("MON", 0.3, false);
  const landed = { route: "MON", blocksWaited: 1 };
  t.landed({ ...landed, lane: "trade", won: true, grossUsd: 1, feeUsd: 0.1 });
  t.landed({ ...landed, lane: "trade", won: false, grossUsd: 0, feeUsd: 0.1 });
  t.landed({ ...landed, lane: "try", won: false, grossUsd: 0, feeUsd: 0.05 });
  t.landed({ ...landed, lane: "payout", won: true, grossUsd: 0, feeUsd: 0.05 });
  t.error("scan", NOW);
  t.wentUnder("aave::0x01");
  t.save(NOW);
  const u = new Today(path, NOW);
  assert.deepEqual(u.state, t.state);
  assert.deepEqual([u.state.won, u.state.lost, Number(u.state.netUsd.toFixed(9)), u.state.triesUsd], [1, 1, 0.7, 0.05]);
  assert.deepEqual(u.state.gaps, { MON: { n: 1, best: 0.3 } });
  u.wentUnder("aave::0x01"); // found again by the new process
  u.wentUnder("aave::0x02");
  assert.equal(u.state.under.length, 2);
  u.follow("blocks", 10); // a new process counts from zero
  assert.equal(u.state.counts.blocks, 160);
  assert.equal(u.roll(NOW), null);
  const next = Date.parse("2026-12-26T00:00:01Z");
  assert.equal(u.roll(next)!.counts.blocks, 160);
  assert.equal(u.roll(next), null);
  u.follow("blocks", 13);
  assert.equal(u.state.counts.blocks, 3);
});

// ─── A pretend Telegram ───────────────────────────────────────────────────────────────────────────────

interface Call {
  method: string;
  body: any;
}

async function pretend(t: TestContext, members: string[] = []) {
  const calls: Call[] = [];
  const queue: object[] = [];
  const fail: { method: string; reply: object; times: number }[] = [];
  let ids = 10;
  let update = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const [, bot, method] = req.url!.split("/");
    assert.equal(bot, `bot${TOKEN}`);
    const body = JSON.parse(raw);
    const reply = (x: object) => res.end(JSON.stringify(x));
    if (method !== "getUpdates") calls.push({ method: method!, body });
    const f = fail.find((x) => x.method === method && x.times > 0);
    if (f) {
      f.times--;
      return reply({ ok: false, ...f.reply });
    }
    if (method === "getMe") return reply({ ok: true, result: { id: 77, username: "kuroi_test_bot" } });
    if (method === "sendMessage") return reply({ ok: true, result: { message_id: ++ids, chat: { id: body.chat_id } } });
    if (method !== "getUpdates") return reply({ ok: true, result: true });
    // Everything below the offset is confirmed, as on the real one.
    while (queue.length > 0 && (queue[0] as { update_id: number }).update_id < body.offset) queue.shift();
    if (queue.length === 0 && body.timeout > 0) await new Promise((ok) => setTimeout(ok, 20));
    return reply({ ok: true, result: queue });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const path = join(temp(), "telegram.json");
  const log: string[] = [];
  const did: string[] = [];
  let v = view();
  const bots: Telegram[] = [];
  const start = () => {
    const bot = new Telegram({
      token: TOKEN, path, members, log: (s) => log.push(s), api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, retryMs: 20,
      controls: {
        view: () => v, money: async () => MONEY,
        set: (name, on) => {
          did.push(`${name}:${on}`);
          v = { ...v, switches: { ...v.switches, [name]: on } };
          return true;
        },
        budget: (usd) => {
          did.push(`budget:${usd}`);
          v = { ...v, budget: { ...v.budget!, usd } };
          return true;
        },
        pause: () => {
          did.push("pause");
          v = { ...v, paused: true };
          return true;
        },
        start: () => {
          did.push("start");
          v = { ...v, paused: false, halted: null };
          return true;
        },
      },
    });
    bots.push(bot);
    void bot.run();
    return bot;
  };
  t.after(() => {
    for (const b of bots) b.stop();
    server.closeAllConnections();
    server.close();
  });
  const until = async (what: string, ok: () => unknown) => {
    for (let i = 0; i < 250; i++) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`never happened: ${what}\n${JSON.stringify(calls.slice(-6), null, 1)}\n${log.join("\n")}`);
  };
  /** Sends one update and waits until the bot has finished with it. */
  const give = async (x: object) => {
    queue.push({ update_id: ++update, ...x });
    await until("the update is read", () => queue.length === 0);
  };
  const write = (from: number, text: string, chat: object = { id: from, type: "private" }) => give({ message: { message_id: ++ids, from: { id: from, username: `user${from}` }, chat, text } });
  const tap = (from: number, data: string, message = panel()) =>
    give({ callback_query: { id: String(++ids), from: { id: from }, data, message: { message_id: message, chat: { id: ME, type: "private" } } } });
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  const panel = (): number => saved().panel;
  const connect = async () => {
    await until("the link is logged", () => log.some((l) => l.includes("?start=")));
    await write(ME, `/start ${log.at(-1)!.match(/start=(\w+)/)![1]}`);
  };
  const last = (method: string) => calls.filter((c) => c.method === method).at(-1)?.body;
  return { calls, queue, fail, log, did, path, start, until, write, tap, give, saved, panel, connect, last, set: (o: Partial<View>) => void (v = { ...v, ...o }), next: () => ++update };
}

test("only whoever has the link from the log can connect, and nobody else is answered after that", async (t) => {
  const p = await pretend(t);
  p.start();
  await p.until("the link", () => p.log.some((l) => l.includes("https://t.me/kuroi_test_bot?start=")));
  await p.write(STRANGER, "/start");
  await p.write(STRANGER, "/start 000000000000000000000000");
  await p.write(STRANGER, "/pause");
  assert.equal(p.calls.filter((c) => c.method === "sendMessage").length, 0);
  assert.ok(!existsSync(p.path));
  await p.connect();
  assert.equal(p.saved().owner, ME);
  assert.equal(p.last("sendMessage").chat_id, ME);

  const before = p.calls.length;
  await p.write(STRANGER, "/menu");
  await p.write(STRANGER, `/start ${p.log[0]!.match(/start=(\w+)/)![1]}`);
  await p.write(STRANGER, "/friends", { id: -5, type: "group" });
  assert.equal(p.calls.length, before);
  await p.tap(STRANGER, "pause");
  assert.equal(p.last("answerCallbackQuery").text, "This bot is private.");
  assert.deepEqual(p.did, []);
  assert.equal(p.saved().owner, ME);
  assert.ok(p.log.every((l) => !l.includes(TOKEN)));
});

test("buttons switch, change the same message, and starting again needs a second, recent tap", async (t) => {
  const p = await pretend(t);
  p.start();
  await p.connect();
  const id = p.panel();
  await p.tap(ME, "dex:off");
  await p.tap(ME, "dex:off"); // a double tap
  assert.deepEqual(p.did, ["dex:false", "dex:false"]);
  assert.equal(p.last("answerCallbackQuery").text, "DEX arb: off.");
  assert.equal(p.last("editMessageText").message_id, id);
  assert.match(JSON.stringify(p.last("editMessageText").reply_markup), /DEX arb: OFF","callback_data":"dex:on"/);

  await p.tap(ME, "liquidations:off");
  p.did.length = 0;
  await p.tap(ME, "tries:on");
  assert.equal(p.last("answerCallbackQuery").text, "Turn Liquidations on first.");
  await p.tap(ME, "money:1");
  await p.tap(ME, "go:");
  await p.tap(ME, "go:guess");
  assert.deepEqual(p.did, [], "nothing that was not offered does anything");

  await p.tap(ME, "pause");
  await p.tap(ME, "page:confirm");
  assert.deepEqual(p.did, ["pause"]);
  const yes = p.last("editMessageText").reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(yes, /^go:[0-9a-f]{12}$/);
  await p.tap(ME, yes);
  assert.deepEqual(p.did, ["pause", "start"]);
  await p.tap(ME, yes);
  assert.deepEqual(p.did, ["pause", "start"], "each confirmation works once");
  assert.equal(p.calls.filter((c) => c.method === "sendMessage").length, 1, "all of this happened in one message");

  await p.write(ME, "/menu");
  assert.notEqual(p.panel(), id);
  assert.equal(p.last("deleteMessage").message_id, id);
  await p.write(ME, "/pause");
  assert.equal(p.did.at(-1), "pause");
  assert.equal(p.last("sendMessage").text, "Paused. No new trades.");
});

test("the tries budget goes down at once, and up only with a second, recent tap", async (t) => {
  const p = await pretend(t);
  p.start();
  await p.connect();
  const keys = () => p.last("editMessageText").reply_markup.inline_keyboard;
  await p.tap(ME, "page:budget");
  assert.deepEqual(keys()[0].map((b: { text: string }) => b.text), ["$1 (now)", "$2", "$5"]);
  await p.tap(ME, "budget:5");
  assert.deepEqual(p.did, [], "asks first");
  assert.match(p.last("editMessageText").text, /spend \$5 a day instead of \$1, and Kuroi can lose up to \$6 a day/);
  const yes = keys()[0][0].callback_data;
  assert.match(yes, /^raise:[0-9a-f]{12}$/);
  await p.tap(ME, yes.replace("raise", "go"));
  assert.deepEqual(p.did, [], "a yes to this is not a yes to trading");
  await p.tap(ME, yes);
  assert.deepEqual(p.did, ["budget:5"]);
  assert.equal(p.last("answerCallbackQuery").text, "Early tries: $5 a day.");
  await p.tap(ME, yes);
  assert.deepEqual(p.did, ["budget:5"], "works once");

  await p.tap(ME, "budget:2");
  assert.deepEqual(p.did, ["budget:5", "budget:2"]);
  for (const x of ["budget:2", "budget:100", "budget:-1", "budget:", "raise:", "raise:guess", "page:raise"]) await p.tap(ME, x);
  await p.tap(STRANGER, "budget:1");
  assert.equal(p.did.length, 2);
  // A yes to trading again does not raise anything either.
  await p.tap(ME, "pause");
  await p.tap(ME, "page:confirm");
  await p.tap(ME, keys()[0][0].callback_data.replace("go", "raise"));
  assert.deepEqual(p.did.slice(2), ["pause"]);
});

test("the budget survives a restart, moves the loss limit along, and starts no trading by itself", () => {
  const dir = temp();
  const path = join(dir, "switches.json");
  const limits = { dailyTriesUsd: 1, dailyLossUsd: 2, maxFailsInARow: 3 };
  assert.deepEqual(budgets(limits), [{ usd: 1, lossUsd: 2 }, { usd: 2, lossUsd: 3 }, { usd: 5, lossUsd: 6 }]);
  assert.deepEqual(budgets({ dailyTriesUsd: 3, dailyLossUsd: 4 }).map((b) => b.lossUsd), [4, 4, 4, 6], "never below the settings");
  writeFileSync(path, JSON.stringify({ paused: false, off: ["rfq"] })); // from before there was a budget
  const s = new Switches(path);
  assert.deepEqual([s.triesUsd, s.on("rfq")], [null, false]);
  s.budget(5);
  assert.deepEqual([new Switches(path).triesUsd, new Switches(path).on("rfq")], [5, false]);

  const safety = new Safety(limits, join(dir, "safety.json"), join(dir, "STOP"));
  safety.recordTry(0.9);
  assert.ok(safety.refuseTry(0.2));
  safety.setDaily(6, 5);
  assert.equal(safety.refuseTry(0.2), null);
  assert.ok(Math.abs(safety.leftForTriesUsd() - 4.1) < 1e-9, "what was spent today still counts");
  safety.setDaily(2, 1);
  assert.ok(safety.refuseTry(0.2));
  safety.record(-3, false);
  safety.setDaily(6, 5);
  assert.match(safety.refuse(0)!, /daily loss limit/, "a stop stays a stop");
});

test("a panel that was deleted is sent again", async (t) => {
  const p = await pretend(t);
  p.start();
  await p.connect();
  const id = p.panel();
  p.fail.push({ method: "editMessageText", times: 1, reply: { error_code: 400, description: "Bad Request: message to edit not found" } });
  await p.tap(ME, "dex:off");
  assert.notEqual(p.panel(), id);
});

test("after time away, old taps can stop trades but never start them", async (t) => {
  const p = await pretend(t);
  const first = p.start();
  await p.connect();
  first.stop();
  const from = { id: ME };
  const message = { message_id: p.panel(), chat: { id: ME, type: "private" } };
  p.set({ switches: { liquidations: true, tries: true, dex: false, rfq: true }, paused: true });
  for (const data of ["dex:on", "rfq:off", "go:000000000000", "pause"]) p.queue.push({ update_id: p.next(), callback_query: { id: "1", from, data, message } });
  p.start();
  await p.until("the old taps are read", () => p.queue.length === 0);
  assert.deepEqual(p.did, ["rfq:false", "pause"]);
  // Tapped now, it works.
  await p.tap(ME, "dex:on");
  assert.equal(p.did.at(-1), "dex:true");
});

test("the friends group reads along, and only the owner can add it", async (t) => {
  const p = await pretend(t);
  const bot = p.start();
  await p.connect();
  const group = { id: -500, type: "group" };
  bot.say("nobody there yet", { group: true });
  await p.until("told the owner", () => p.last("sendMessage").text === "nobody there yet");
  await p.write(ME, "/friends@kuroi_test_bot", group);
  assert.equal(p.saved().group, -500);
  bot.say("summary", { group: true, silent: true });
  await p.until("both are told", () => p.calls.filter((c) => c.body.text === "summary").length === 2);
  assert.deepEqual(p.calls.filter((c) => c.body.text === "summary").map((c) => [c.body.chat_id, c.body.disable_notification]), [[ME, true], [-500, true]]);
  bot.say("private news");
  await p.until("told", () => p.last("sendMessage").text === "private news");
  assert.equal(p.calls.filter((c) => c.body.text === "private news").length, 1);
  await p.tap(ME, "pause", 999); // the group never gets buttons, so this is the owner's own older panel
  assert.equal(p.did.at(-1), "pause");

  // Telegram gives a group a new number when it grows.
  const of = (n: number) => ({ method: "sendMessage", times: n, reply: { error_code: 400, description: "group chat was upgraded", parameters: { migrate_to_chat_id: -100500 } } });
  await p.write(ME, "/friends_off", group);
  assert.equal(p.saved().group, null);
  await p.write(ME, "/friends", group);
  bot.say("one"); // takes the owner's turn, so that the next failure hits the group
  await p.until("one", () => p.last("sendMessage").text === "one");
  (bot as any).waiting.push({ to: "group", text: "moved", silent: false });
  p.fail.push(of(1));
  bot.say("two");
  await p.until("sent to the new number", () => p.calls.some((c) => c.body.text === "moved" && c.body.chat_id === -100500));
  assert.equal(p.saved().group, -100500);
  await p.until("two", () => p.calls.some((c) => c.body.text === "two"));
  (bot as any).waiting.push({ to: "group", text: "gone", silent: false });
  p.fail.push({ method: "sendMessage", times: 1, reply: { error_code: 403, description: "Forbidden: bot was kicked from the group chat" } });
  bot.say("three");
  await p.until("the owner hears of it", () => p.calls.some((c) => /can no longer be reached/.test(c.body.text ?? "")));
  assert.equal(p.saved().group, null);
});

const ANA = "0xafd46e3549CC63d7a240D6177D056857679e6F99";
const BEN = "0x752481f35bB1D44d786c7B4dbe40dB4a4266f96f";
/** What one chat was sent. */
const heard = (p: { calls: Call[] }, chat: number) => p.calls.filter((c) => c.method === "sendMessage" && c.body.chat_id === chat).map((c) => c.body.text as string);

test("a friend sends their address, gets the news and their own share, and can control nothing", async (t) => {
  const p = await pretend(t, [ANA, BEN]);
  const first = p.start();
  await p.until("the link", () => p.log.some((l) => l.includes("?start=")));
  await p.write(STRANGER, ANA);
  assert.deepEqual(heard(p, STRANGER), [], "the owner comes first");
  await p.connect();

  await p.write(STRANGER, "/start");
  assert.match(heard(p, STRANGER).at(-1)!, /Send me your Monad wallet address[^]*Never send anyone a private key/);
  await p.write(STRANGER, ANA.replace(/[a-f](?=[^a-f]*$)/i, (x) => (x === x.toLowerCase() ? x.toUpperCase() : x.toLowerCase())));
  assert.match(heard(p, STRANGER).at(-1)!, /typing error/);
  await p.write(STRANGER, "0x00000000000000000000000000000000000000b2");
  assert.match(heard(p, STRANGER).at(-1)!, /not one of the wallets/);
  await p.write(STRANGER, `it is ${ANA.toLowerCase()}, thanks`);
  assert.match(heard(p, STRANGER).at(-1)!, /^Connected to 0xafd4…6f99/);
  assert.deepEqual(p.saved().members, { [ANA.toLowerCase()]: STRANGER });
  assert.match(heard(p, ME).at(-1)!, /^@user2002 now gets alerts as 0xafd4…6f99/);

  await p.write(3003, ANA);
  assert.match(heard(p, 3003).at(-1)!, /already connected to another account/);
  const n = heard(p, 3003).length;

  for (const x of ["/pause", "/menu", "dex:off"]) await p.write(STRANGER, x);
  await p.tap(STRANGER, "pause");
  await p.tap(STRANGER, `drop:${ME}`);
  assert.deepEqual(p.did, []);
  assert.match(heard(p, STRANGER).at(-1)!, /only its owner can control it/);
  assert.ok(p.calls.every((c) => c.body.chat_id !== STRANGER || c.body.reply_markup === undefined), "they never get a button");

  first.stop();
  const bot = p.start();
  await p.until("the second start", () => p.log.filter((l) => l.includes("connected as")).length === 1);
  bot.say("for all", { members: true });
  bot.say("yours", { members: (w) => `theirs ${w.join()}` });
  bot.say("for the owner");
  await p.until("all are told", () => heard(p, ME).includes("for the owner"));
  assert.deepEqual(heard(p, STRANGER).slice(-2), ["for all", `theirs ${ANA.toLowerCase()}`]);
  assert.equal(heard(p, 3003).length, n);

  await p.write(STRANGER, "/stop");
  assert.deepEqual(p.saved().members, {});
  bot.say("later", { members: true });
  await p.until("the owner is told", () => heard(p, ME).includes("later"));
  assert.ok(!heard(p, STRANGER).includes("later"));
});

test("the owner can remove someone, a blocked bot is noticed, and strangers cannot flood it", async (t) => {
  const p = await pretend(t, [ANA, BEN]);
  const bot = p.start();
  await p.connect();
  const panel = p.panel();
  await p.write(STRANGER, ANA);
  const drop = p.last("sendMessage").reply_markup.inline_keyboard[0][0].callback_data;
  assert.equal(drop, `drop:${STRANGER}`);
  await p.tap(ME, drop, 555);
  assert.deepEqual([p.saved().members, p.saved().removed, p.saved().panel], [{}, [STRANGER], panel]);
  const n = heard(p, STRANGER).length;
  await p.write(STRANGER, ANA);
  assert.equal(heard(p, STRANGER).length, n, "no answer any more");
  await p.write(3003, ANA);
  assert.equal(p.saved().members[ANA.toLowerCase()], 3003, "the real one can take the place");
  await p.tap(ME, `back:${STRANGER}`, 555);
  await p.write(STRANGER, BEN);
  assert.equal(p.saved().members[BEN.toLowerCase()], STRANGER);

  p.fail.push({ method: "sendMessage", times: 1, reply: { error_code: 403, description: "Forbidden: bot was blocked by the user" } });
  (bot as any).waiting.push({ to: 3003, text: "gone", silent: false });
  void (bot as any).flush();
  await p.until("the owner hears of it", () => heard(p, ME).some((x) => /0xafd4…6f99 has blocked the bot/.test(x)));
  assert.deepEqual(Object.keys(p.saved().members), [BEN.toLowerCase()]);

  await p.write(4004, `my key ${"ab".repeat(32)}`);
  assert.equal(p.last("deleteMessage").chat_id, 4004);
  assert.match(heard(p, 4004).at(-1)!, /looks like a private key/);
  assert.ok(!p.log.join().includes("abab"));
  for (let i = 0; i < 15; i++) await p.write(5005, "hello");
  assert.equal(heard(p, 5005).length, 10);
});

test("messages wait while Telegram is down, and problems with the token are explained without showing it", async (t) => {
  const p = await pretend(t);
  p.fail.push({ method: "getMe", times: 2, reply: { error_code: 401, description: "Unauthorized" } });
  const bot = p.start();
  bot.say("from before anyone was connected");
  await p.connect();
  assert.equal(p.log.filter((l) => l.includes("does not know this token")).length, 1);
  p.fail.push({ method: "sendMessage", times: 3, reply: { error_code: 500, description: "Internal Server Error" } });
  bot.say("important");
  await p.until("it arrives", () => p.calls.filter((c) => c.body.text === "important").length === 4);
  assert.ok(!p.calls.some((c) => c.body.text === "from before anyone was connected"));
  p.fail.push({ method: "getUpdates", times: 2, reply: { error_code: 409, description: "Conflict: terminated by other getUpdates request" } });
  await p.until("the conflict is logged", () => p.log.some((l) => l.includes("another program is using this Telegram token")));
  assert.ok(p.log.every((l) => !l.includes(TOKEN)));
  await p.tap(ME, "pause");
  assert.deepEqual(p.did, ["pause"], "and it carries on");
});
