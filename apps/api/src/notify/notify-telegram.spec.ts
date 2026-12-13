import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { JobQueue } from "@podosoft/podokit-runtime";
import type { QueryRunner } from "typeorm";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { TARGET_CHANNELS, type Outgoing } from "./notify-channels";
import { CALLBACK_PREFIX, NotifyService, refuseAction, type NotifyActionHandler } from "./notify-service";
import { LINK_CODE_TTL_SECONDS, TELEGRAM_LEASE_MS, TelegramUpdates, type TelegramUpdate } from "./notify-telegram";

// A stand-in for the Telegram Bot API: it records every call and serves scripted
// updates to getUpdates, holding the request for `holdMs` like a long poll, and
// answers 409 Conflict to a second getUpdates while one is open, as Telegram does.

type Call = { method: string; token: string; body: Record<string, unknown> };

const BOT_TOKEN = "123456:AAH-test-token-for-the-fake-api_0123";
const BOT_ID = "123456";

const fake = {
  calls: [] as Call[],
  updates: [] as TelegramUpdate[],
  holdMs: 0,
  open: 0,
  conflicts: 0,
  server: null as ReturnType<typeof Bun.serve> | null,
};

function calls(method: string): Call[] {
  return fake.calls.filter((call) => call.method === method);
}

let previousApiUrl: string | undefined;

beforeAll(() => {
  fake.server = Bun.serve({
    port: 0,
    async fetch(request) {
      const match = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(request.url).pathname);
      if (!match) return Response.json({ ok: false, description: "Not Found" }, { status: 404 });
      const [, token = "", method = ""] = match;
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      fake.calls.push({ method, token, body });
      if (method === "getUpdates") {
        if (fake.open > 0) {
          fake.conflicts += 1;
          return Response.json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }, { status: 409 });
        }
        fake.open += 1;
        try {
          if (fake.holdMs) await Bun.sleep(fake.holdMs);
          const offset = typeof body.offset === "number" ? body.offset : 0;
          return Response.json({ ok: true, result: fake.updates.filter((update) => update.update_id >= offset) });
        } finally {
          fake.open -= 1;
        }
      }
      if (method === "getMe") return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: "podokit_test_bot" } });
      if (method === "answerCallbackQuery") return Response.json({ ok: true, result: true });
      return Response.json({ ok: true, result: { message_id: fake.calls.length } });
    },
  });
  previousApiUrl = process.env.TELEGRAM_API_URL;
  // The Telegram channel reads TELEGRAM_API_URL from the process environment.
  process.env.TELEGRAM_API_URL = `http://localhost:${fake.server.port}`;
});

afterAll(() => {
  void fake.server?.stop(true);
  if (previousApiUrl === undefined) delete process.env.TELEGRAM_API_URL;
  else process.env.TELEGRAM_API_URL = previousApiUrl;
});

async function migrate(sql: SQL): Promise<void> {
  const runner = {
    connection: { options: { type: "better-sqlite3" } },
    query: (text: string) => sql.unsafe(text),
  } as unknown as QueryRunner;
  await new InitNotifyTargets1792200000000().up(runner);
  await new NotifyTelegramButtons1792300000000().up(runner);
  await new NotifyActionLocales1792400000000().up(runner);
  // The auth module's table, reduced to what the notifier reads.
  await sql.unsafe(`CREATE TABLE "user" ("id" text PRIMARY KEY, "name" text NOT NULL, "banned" boolean)`);
  await sql.unsafe(`INSERT INTO "user" ("id", "name", "banned") VALUES ('user-1', 'Alice', 0), ('user-2', 'Bob', 0), ('user-3', 'Mallory', 1)`);
}

let sql: SQL;
let now: number;
let handlers: Map<string, NotifyActionHandler>;
let ran: string[];
let vias: string[];
let withJobs: boolean;
/** What the second target of sendRefundQuestion (a recording "webhook") received. */
let recorded: Outgoing[];
/** The keyboard of the question sendRefundQuestion sent; a press carries it back. */
let sentKeyboard: TelegramButtonRow[] | undefined;

type TelegramButtonRow = Array<{ text: string; url?: string; callback_data?: string }>;

// A queue that is down: the service then delivers at once, and still has a jobs module.
const jobs = { enqueue: async () => { throw new Error("queue down"); } } as unknown as JobQueue;

function service(): NotifyService {
  return new NotifyService({
    sql,
    provider: "sqlite",
    jobs: () => (withJobs ? jobs : null),
    env: { NOTIFY_LINK_ORIGIN: "https://app.example.com" },
    logger: { warn: () => {} },
    now: () => now,
    actionHandlers: handlers,
    timeoutMs: 2_000,
    channels: {
      ...TARGET_CHANNELS,
      webhook: { fields: TARGET_CHANNELS.webhook.fields, send: async (outgoing) => void recorded.push(outgoing) },
    },
  });
}

function reader(notifier: NotifyService, owner = "reader-a"): TelegramUpdates {
  return new TelegramUpdates({
    sql,
    service: notifier,
    env: { TELEGRAM_API_URL: process.env.TELEGRAM_API_URL },
    logger: { warn: () => {} },
    now: () => now,
    sleep: async () => {},
    owner,
    budgetMs: 0,
  });
}

beforeEach(async () => {
  sql = new SQL(":memory:", { adapter: "sqlite" });
  await migrate(sql);
  now = Date.now();
  handlers = new Map();
  ran = [];
  vias = [];
  withJobs = true;
  recorded = [];
  sentKeyboard = undefined;
  fake.calls = [];
  fake.updates = [];
  fake.holdMs = 0;
  fake.conflicts = 0;
  handlers.set("refund", {
    run: async ({ label, userId, via }) => {
      ran.push(`${label}:${userId}`);
      vias.push(via);
      await Bun.sleep(10);
      return label === "Approve" ? "Refunded" : "Kept";
    },
  });
});

afterEach(async () => {
  await sql.close();
});

// Only the payload carries this. It is longer than the 16 random characters of a
// callback id, so a random id cannot contain it by chance (the order number 42 could:
// two characters of the id's own alphabet, about once in 270 runs).
const PAYLOAD_REF = "refund-request-0042-payload";

/**
 * An interactive Telegram target and a recording webhook target, a rule for every
 * event, and one notification with two actions. Returns the Telegram buttons and
 * the web links' tokens (from the webhook copy).
 */
async function sendRefundQuestion(notifier: NotifyService): Promise<{ rows: TelegramButtonRow[]; links: string[]; callbacks: string[]; tokens: string[] }> {
  for (const [name, channel, settings] of [
    ["ops", "telegram", { botToken: BOT_TOKEN, chatId: "-100200300", interactive: "true" }],
    ["hook", "webhook", { url: "https://203.0.113.10/hook" }],
  ] as const) {
    const target = await notifier.createTarget({ name, channel, settings }, null);
    await notifier.createRule({ event: "*", targetId: target.id }, null);
  }
  const { deliveryIds } = await notifier.notify({
    event: "refund.requested",
    title: "Refund order 42?",
    message: "The customer asked for a refund.",
    url: "https://app.example.com/orders/42",
    actions: [
      { handler: "refund", label: "Approve", payload: { order: 42, ref: PAYLOAD_REF }, style: "primary" },
      { handler: "refund", label: "Reject", payload: { order: 42, ref: PAYLOAD_REF }, style: "danger" },
    ],
  });
  for (let i = 0; i < 100 && (calls("sendMessage").length === 0 || recorded.length === 0); i += 1) await Bun.sleep(5);
  expect(deliveryIds).toHaveLength(2);
  const sent = calls("sendMessage")[0]?.body as { reply_markup?: { inline_keyboard: TelegramButtonRow[] } };
  sentKeyboard = sent.reply_markup?.inline_keyboard;
  const buttons = (sentKeyboard ?? []).flat();
  return {
    rows: sentKeyboard ?? [],
    links: buttons.filter((button) => button.url).map((button) => button.url as string),
    callbacks: buttons.filter((button) => button.callback_data).map((button) => button.callback_data as string),
    tokens: (recorded[0]?.links ?? []).filter((entry) => entry.url.includes("/notify/a/")).map((entry) => entry.url.split("/").pop() as string),
  };
}

let nextUpdate = 1000;

function press(data: string, fromId: number, messageText = "Refund order 42?\n\nThe customer asked for a refund."): TelegramUpdate {
  nextUpdate += 1;
  return {
    update_id: nextUpdate,
    callback_query: {
      id: `cq-${nextUpdate}`,
      from: { id: fromId, first_name: "Tester" },
      data,
      message: {
        message_id: 77,
        chat: { id: -100200300, type: "supergroup" },
        text: messageText,
        reply_markup: { inline_keyboard: sentKeyboard ?? [[{ text: "Approve", callback_data: data }]] },
      },
    },
  };
}

function start(text: string, fromId: number, chatType = "private"): TelegramUpdate {
  nextUpdate += 1;
  return {
    update_id: nextUpdate,
    message: { message_id: nextUpdate, chat: { id: fromId, type: chatType }, from: { id: fromId, username: `tg${fromId}` }, text },
  };
}

async function link(updates: TelegramUpdates, userId: string, telegramId: number): Promise<void> {
  const { code } = await updates.createLinkCode(userId);
  await updates.handle(BOT_TOKEN, start(`/start ${code}`, telegramId));
}

describe("buttons", () => {
  test("callback data is a short opaque id: at most 64 bytes, never the link token or the payload", async () => {
    const notifier = service();
    const { rows, callbacks, tokens } = await sendRefundQuestion(notifier);
    expect(callbacks).toHaveLength(2);
    expect(tokens).toHaveLength(2);
    // The notification's own link stays a link button, and each action is a row of the
    // button that decides in the chat and its signed web link: someone who has not
    // linked Telegram, or anyone while the reader is down, still decides on the web.
    expect(rows).toEqual([
      [{ text: "Open", url: "https://app.example.com/orders/42" }],
      [{ text: "Approve", callback_data: callbacks[0] as string }, { text: "Approve on the web", url: `https://app.example.com/notify/a/${tokens[0]}` }],
      [{ text: "Reject", callback_data: callbacks[1] as string }, { text: "Reject on the web", url: `https://app.example.com/notify/a/${tokens[1]}` }],
    ]);
    for (const data of callbacks) {
      expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
      expect(data).toMatch(new RegExp(`^${CALLBACK_PREFIX}[A-Za-z0-9_-]{16}$`));
      expect(data).not.toContain(PAYLOAD_REF);
      for (const token of tokens) expect(data).not.toContain(token.slice(0, 12));
    }
  });

  test("without a jobs module nothing reads the bot, so the switch sends web links only", async () => {
    withJobs = false;
    const notifier = service();
    const { rows, callbacks, tokens } = await sendRefundQuestion(notifier);
    expect(callbacks).toEqual([]);
    expect(rows.flat().map((button) => button.url)).toEqual([
      "https://app.example.com/orders/42",
      `https://app.example.com/notify/a/${tokens[0]}`,
      `https://app.example.com/notify/a/${tokens[1]}`,
    ]);
  });

  test("a target without the switch sends link buttons, as before", async () => {
    const notifier = service();
    const target = await notifier.createTarget({ name: "plain", channel: "telegram", settings: { botToken: BOT_TOKEN, chatId: "1" } }, null);
    await notifier.createRule({ event: "*", targetId: target.id }, null);
    await notifier.notify({ event: "x", title: "T", message: "M", actions: [{ handler: "refund", label: "Approve" }] });
    for (let i = 0; i < 50 && calls("sendMessage").length === 0; i += 1) await Bun.sleep(5);
    const body = JSON.stringify(calls("sendMessage")[0]?.body);
    expect(body).toContain("/notify/a/");
    expect(body).not.toContain("callback_data");
  });

  test("a press from an unlinked Telegram account is refused and decides nothing", async () => {
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks } = await sendRefundQuestion(notifier);
    // Someone else is linked; the presser is not.
    await link(updates, "user-1", 101);
    await updates.handle(BOT_TOKEN, press(callbacks[0] as string, 999));
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ show_alert: true, text: expect.stringContaining("Link your Telegram account") });
    expect(ran).toEqual([]);
    expect(calls("editMessageText")).toHaveLength(0);
    const [row] = await sql<{ usedAt: string | null }[]>`SELECT "usedAt" FROM "notify_actions" WHERE "label" = 'Approve'`;
    expect(row?.usedAt).toBeNull();
  });

  test("a linked account that the handler does not authorize, or that is banned, is refused", async () => {
    handlers.set("refund", { authorize: ({ userId }) => userId === "user-1", run: () => "Refunded" });
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks } = await sendRefundQuestion(notifier);
    await link(updates, "user-2", 202);
    await updates.handle(BOT_TOKEN, press(callbacks[0] as string, 202));
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: "You may not take this action." });
    // A banned user's code does not link.
    await link(updates, "user-3", 303);
    await updates.handle(BOT_TOKEN, press(callbacks[0] as string, 303));
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: expect.stringContaining("Link your Telegram account") });
    expect(calls("editMessageText")).toHaveLength(0);
  });

  test("a handler's refusal reaches the person in its words and leaves the buttons", async () => {
    handlers.set("refund", { run: () => { throw refuseAction("Already refunded by Bob"); } });
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks } = await sendRefundQuestion(notifier);
    await link(updates, "user-1", 101);
    await updates.handle(BOT_TOKEN, press(callbacks[0] as string, 101));
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: "Already refunded by Bob", show_alert: true });
    expect(calls("editMessageText")).toHaveLength(0);
    const [row] = await sql<{ usedAt: string | null }[]>`SELECT "usedAt" FROM "notify_actions" WHERE "label" = 'Approve'`;
    expect(row?.usedAt).toBeNull();
  });

  test("a press decides as the linked user, edits the message, and the web link then shows it used", async () => {
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks } = await sendRefundQuestion(notifier);
    await link(updates, "user-1", 101);
    expect(calls("sendMessage").at(-1)?.body.text).toContain("linked to Alice");
    await updates.handle(BOT_TOKEN, press(callbacks[0] as string, 101));
    expect(ran).toEqual(["Approve:user-1"]);
    // The handler is told the answer came from Telegram, to record it with the decision.
    expect(vias).toEqual(["telegram"]);
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: "Refunded" });
    const edit = calls("editMessageText").at(-1)?.body as { text: string; reply_markup?: { inline_keyboard: unknown[][] } };
    expect(edit.text).toEndWith("\n\nDecided: Approve by Alice");
    // Both deciding rows are gone, web links included; the notification's link stays.
    expect(edit.reply_markup?.inline_keyboard).toEqual([[{ text: "Open", url: "https://app.example.com/orders/42" }]]);
    const [row] = await sql<{ tokenHash: string }[]>`SELECT "tokenHash" FROM "notify_actions" WHERE "label" = 'Reject'`;
    expect(row).toBeDefined();
    // Pressing again answers with the decision and changes nothing.
    await updates.handle(BOT_TOKEN, press(callbacks[1] as string, 101));
    expect(calls("answerCallbackQuery").at(-1)?.body.text).toContain("Already answered. Decided: Approve by Alice");
    expect(ran).toHaveLength(1);
  });

  test("two presses at the same moment decide once", async () => {
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks } = await sendRefundQuestion(notifier);
    await link(updates, "user-1", 101);
    await link(updates, "user-2", 202);
    await Promise.all([
      updates.handle(BOT_TOKEN, press(callbacks[0] as string, 101)),
      updates.handle(BOT_TOKEN, press(callbacks[1] as string, 202)),
    ]);
    expect(ran).toHaveLength(1);
    const texts = calls("answerCallbackQuery").map((call) => String(call.body.text));
    expect(texts.filter((text) => text === "Refunded" || text === "Kept")).toHaveLength(1);
  });

  test("the web link and a button at the same moment decide once", async () => {
    const notifier = service();
    const updates = reader(notifier);
    const { callbacks, tokens } = await sendRefundQuestion(notifier);
    await link(updates, "user-1", 101);
    const outcomes = await Promise.allSettled([
      notifier.performAction(tokens[1] as string, "user-2"),
      updates.handle(BOT_TOKEN, press(callbacks[0] as string, 101)),
    ]);
    expect(ran).toHaveLength(1);
    const web = outcomes[0];
    if (web?.status === "fulfilled") {
      // The button lost: answered while the web choice was running, or after it.
      expect(calls("answerCallbackQuery").at(-1)?.body.text).toMatch(/Already answered|being answered/);
      expect(calls("editMessageText").every((call) => !String(call.body.text).includes("by Alice"))).toBe(true);
    } else {
      expect(web?.reason).toMatchObject({ code: "ACTION_USED" });
      expect(await notifier.describeAction(tokens[1] as string)).toMatchObject({ state: "used", chosen: "Approve" });
    }
  });
});

describe("linking", () => {
  test("a code links once, in a private chat, and not after it expires", async () => {
    const notifier = service();
    const updates = reader(notifier);
    const first = await updates.createLinkCode("user-1");
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Only a hash is stored.
    expect(JSON.stringify(await sql`SELECT * FROM "notify_telegram_codes"`)).not.toContain(first.code);
    // Sent in a group, where anyone could reuse it, the code stops working.
    await updates.handle(BOT_TOKEN, start(`/start ${first.code}`, 101, "group"));
    expect(calls("sendMessage").at(-1)?.body.text).toContain("no longer works");
    await updates.handle(BOT_TOKEN, start(`/start ${first.code}`, 202));
    expect((await updates.linkStatus("user-1")).linked).toBe(false);
    const second = await updates.createLinkCode("user-1");
    await updates.handle(BOT_TOKEN, start(`/start ${second.code}`, 101));
    expect(await updates.linkStatus("user-1")).toMatchObject({ linked: true, telegramName: "@tg101" });
    // Used up: another account cannot take it.
    await updates.handle(BOT_TOKEN, start(`/start ${second.code}`, 202));
    expect(calls("sendMessage").at(-1)?.body.text).toContain("not valid or has expired");
    expect((await sql`SELECT * FROM "notify_telegram_links"`)).toHaveLength(1);

    const late = await updates.createLinkCode("user-2");
    now += LINK_CODE_TTL_SECONDS * 1000 + 1;
    await updates.handle(BOT_TOKEN, start(`/start ${late.code}`, 202));
    expect(calls("sendMessage").at(-1)?.body.text).toContain("not valid or has expired");
    expect((await updates.linkStatus("user-2")).linked).toBe(false);

    await updates.unlink("user-1");
    expect((await updates.linkStatus("user-1")).linked).toBe(false);
  });
});

describe("reading updates", () => {
  async function interactiveTarget(notifier: NotifyService): Promise<void> {
    await notifier.createTarget({ name: "ops", channel: "telegram", settings: { botToken: BOT_TOKEN, chatId: "1", interactive: "true" } }, null);
  }

  test("one reader at a time: a second process backs off while the lease is held", async () => {
    const notifier = service();
    await interactiveTarget(notifier);
    fake.holdMs = 150;
    await Promise.all([reader(notifier, "reader-a").pollOnce(), reader(notifier, "reader-b").pollOnce()]);
    expect(calls("getUpdates")).toHaveLength(1);
    expect(fake.conflicts).toBe(0);
    // A lease left by a reader that died expires.
    await sql`UPDATE "notify_telegram_bots" SET "leaseOwner" = ${"dead"}, "leaseUntil" = ${new Date(now + 1000).toISOString()}`;
    await reader(notifier, "reader-b").pollOnce();
    expect(calls("getUpdates")).toHaveLength(1);
    now += TELEGRAM_LEASE_MS;
    await reader(notifier, "reader-b").pollOnce();
    expect(calls("getUpdates")).toHaveLength(2);
  });

  test("the offset is kept, so a restarted reader does not handle an update twice", async () => {
    const notifier = service();
    await interactiveTarget(notifier);
    const updates = reader(notifier, "before-restart");
    const { code } = await updates.createLinkCode("user-1");
    fake.updates = [start(`/start ${code}`, 101), start("/start", 101)];
    await updates.pollOnce();
    const replies = calls("sendMessage").length;
    expect(replies).toBe(2);
    const [row] = await sql<{ updateOffset: number | string }[]>`SELECT "updateOffset" FROM "notify_telegram_bots" WHERE "botId" = ${BOT_ID}`;
    expect(Number(row?.updateOffset)).toBe((fake.updates.at(-1)?.update_id ?? 0) + 1);
    // A new process (a restart) asks from the stored offset and handles nothing again.
    await reader(notifier, "after-restart").pollOnce();
    expect(calls("getUpdates").at(-1)?.body.offset).toBe(Number(row?.updateOffset));
    expect(calls("sendMessage")).toHaveLength(replies);
  });

  test("409 Conflict backs off and is reported on the target", async () => {
    const notifier = service();
    await interactiveTarget(notifier);
    fake.open = 1; // another consumer holds getUpdates
    await reader(notifier).pollOnce();
    fake.open = 0;
    const [target] = await notifier.listTargets();
    expect(target?.interactive).toMatchObject({ available: true, botUsername: "podokit_test_bot" });
    expect(target?.interactive?.lastError).toContain("409");
    // Backing off: the next run does not call Telegram.
    const before = calls("getUpdates").length;
    await reader(notifier).pollOnce();
    expect(calls("getUpdates")).toHaveLength(before);
    now += 31_000;
    await reader(notifier).pollOnce();
    expect(calls("getUpdates")).toHaveLength(before + 1);
    expect((await notifier.listTargets())[0]?.interactive?.lastError).toBeNull();
  });
});

describe("languages", () => {
  test("a private chat linked to a Korean-speaking account gets Korean text, buttons and answers", async () => {
    await sql.unsafe(`ALTER TABLE "user" ADD COLUMN "locale" text`);
    await sql.unsafe(`UPDATE "user" SET "locale" = 'ko' WHERE "id" = 'user-1'`);
    const notifier = service();
    const updates = reader(notifier);
    await link(updates, "user-1", 101);
    expect(calls("sendMessage").at(-1)?.body).toMatchObject({ chat_id: 101, text: expect.stringContaining("이 텔레그램 계정이 Alice 계정에 연결되었습니다") });
    const target = await notifier.createTarget(
      { name: "alice", channel: "telegram", settings: { botToken: BOT_TOKEN, chatId: "101", interactive: "true" } },
      null,
    );
    await notifier.createRule({ event: "*", targetId: target.id }, null);
    const before = calls("sendMessage").length;
    await notifier.notify({
      event: "refund.requested",
      title: "Refund order 42?",
      message: "The customer asked for a refund.",
      url: "https://app.example.com/orders/42",
      urlTitle: "Open order",
      localized: { ko: { title: "주문 42 환불?", message: "고객이 환불을 요청했습니다.", urlTitle: "주문 열기" } },
      actions: [{ handler: "refund", label: "Approve", labels: { ko: "승인" } }],
    });
    for (let i = 0; i < 100 && calls("sendMessage").length === before; i += 1) await Bun.sleep(5);
    const sent = calls("sendMessage").at(-1)?.body as { text: string; reply_markup: { inline_keyboard: TelegramButtonRow[] } };
    expect(sent.text).toBe("주문 42 환불?\n\n고객이 환불을 요청했습니다.");
    const rows = sent.reply_markup.inline_keyboard;
    expect(rows.map((row) => row.map((button) => button.text))).toEqual([["주문 열기"], ["승인", "웹에서 승인"]]);

    const data = rows[1]?.[0]?.callback_data as string;
    const pressed: TelegramUpdate = {
      update_id: 5000,
      callback_query: {
        id: "cq-ko",
        from: { id: 101, first_name: "Alice" },
        data,
        message: { message_id: 9, chat: { id: 101, type: "private" }, text: sent.text, reply_markup: { inline_keyboard: rows } },
      },
    };
    await updates.handle(BOT_TOKEN, pressed);
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: "Refunded" });
    expect((calls("editMessageText").at(-1)?.body as { text: string }).text).toEndWith("\n\n결정됨: 승인 (Alice)");
    const again = pressed.callback_query as NonNullable<TelegramUpdate["callback_query"]>;
    await updates.handle(BOT_TOKEN, { update_id: 5001, callback_query: { ...again, id: "cq-ko-2" } });
    expect(calls("answerCallbackQuery").at(-1)?.body).toMatchObject({ text: "이미 응답했습니다. 결정됨: 승인 (Alice)" });
  });
});
