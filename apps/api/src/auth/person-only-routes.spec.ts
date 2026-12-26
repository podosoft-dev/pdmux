import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { Elysia } from "elysia";
import type { QueryRunner } from "typeorm";
import type { JobQueue } from "@podosoft/podokit-runtime";
import { RequestGuardRegistry, type RequestIdentity } from "../core/services";
import { AppException } from "../common/app-exception";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { TARGET_CHANNELS } from "../notify/notify-channels";
import { CALLBACK_PREFIX, NotifyService } from "../notify/notify-service";
import { TelegramUpdates } from "../notify/notify-telegram";
import { notifierRoutes } from "../notify/notifier.module";
import type { NotifierSettings } from "../notify/notifier-config";
import { presentedApiKey } from "./api-key-policy";
import { refusesKey, registerPersonOnlyRoutes } from "./person-only-routes";

/**
 * PodoKit's own routes, service and Telegram reader behind the guard, with one notification that asks
 * a question. Only Telegram's servers are a stand-in. Who a request is from is settled before the
 * routes here: Alice, whether she signed in or a key of hers asks. How she proved it is answered as
 * the auth module answers it, a key for a request that carries one, so PodoKit's own person-only
 * check stands behind the block under test. `refused` is the block's answer (`surface`): without
 * the block a key would get PodoKit's (`person-only`), and the key tests fail.
 */

const BOT = "123456:AAH-test-token-for-the-fake-api_0123";
const ALICE = { id: "user-1", telegram: 101 };
const KEY = { "x-api-key": "pdk_alices-key" };
let telegram: ReturnType<typeof Bun.serve>;
let sql: SQL;
let updates: TelegramUpdates;
let chosen: string[];
let app: { handle(request: Request): Promise<Response> };
let question: { token: string; callback: string };

beforeAll(() => {
  telegram = Bun.serve({
    port: 0,
    fetch: (request) => Response.json({ ok: true, result: request.url.endsWith("/getMe") ? { id: 123456, is_bot: true, username: "bot" } : { message_id: 1 } }),
  });
});
afterAll(() => { void telegram.stop(true); });

beforeEach(async () => {
  sql = new SQL(":memory:", { adapter: "sqlite" });
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
  for (const Migration of [InitNotifyTargets1792200000000, NotifyTelegramButtons1792300000000, NotifyActionLocales1792400000000]) await new Migration().up(runner);
  await sql.unsafe(`CREATE TABLE "user" ("id" text PRIMARY KEY, "name" text NOT NULL, "banned" boolean)`);
  await sql`INSERT INTO "user" ("id", "name", "banned") VALUES (${ALICE.id}, 'Alice', 0)`;

  chosen = [];
  const env = { TELEGRAM_API_URL: `http://127.0.0.1:${telegram.port}`, NOTIFY_LINK_ORIGIN: "https://app.example.com" };
  const logger = { warn: () => undefined };
  const links: string[] = [];
  const service = new NotifyService({
    sql, provider: "sqlite", env, logger,
    // Down, so the service delivers at once; there only has to be one for a bot to be read.
    jobs: () => ({ enqueue: async () => { throw new Error("queue down"); } }) as unknown as JobQueue,
    actionHandlers: new Map([["approve", { run: ({ label, userId, via }) => { chosen.push(`${label} by ${userId} over ${via}`); return "Done"; } }]]),
    channels: {
      ...TARGET_CHANNELS,
      telegram: { ...TARGET_CHANNELS.telegram, send: async () => undefined },
      webhook: { ...TARGET_CHANNELS.webhook, send: async (outgoing) => { links.push(...(outgoing.links ?? []).map((link) => link.url)); } },
    },
  });
  updates = new TelegramUpdates({ sql, service, env, logger, sleep: async () => undefined, owner: "test", budgetMs: 0 });
  for (const [name, channel, settings] of [
    ["chat", "telegram", { botToken: BOT, chatId: "-100", interactive: "true" }],
    ["hook", "webhook", { url: "https://203.0.113.10/hook" }],
  ] as const) await service.createRule({ event: "*", targetId: (await service.createTarget({ name, channel, settings }, null)).id }, null);
  await service.notify({ event: "approval", title: "Deploy?", message: "Waiting", actions: [{ handler: "approve", label: "Approve" }] });
  for (let turn = 0; turn < 100 && links.length === 0; turn++) await Bun.sleep(5);
  const [row] = await sql<Array<{ callbackId: string }>>`SELECT "callbackId" FROM "notify_actions"`;
  question = { token: String(links.find((url) => url.includes("/notify/a/"))?.split("/").pop()), callback: String(row?.callbackId) };

  const identity = {
    userId: async () => ALICE.id,
    isAdmin: async () => false,
    credential: async (request: Request) => presentedApiKey(request.headers) === null ? "session" : "api-key",
  } as unknown as RequestIdentity;
  const guards = new RequestGuardRegistry();
  registerPersonOnlyRoutes(guards);
  app = new Elysia()
    .onRequest(({ request }) => guards.run({ request, setHeader: () => undefined }))
    .onError(({ error }) => error instanceof AppException
      ? Response.json({ code: error.code, details: error.details }, { status: error.statusCode })
      : undefined)
    .use(notifierRoutes({} as NotifierSettings, identity, service, undefined, undefined, updates));
});
afterEach(async () => { await sql.close(); });

async function ask(method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.handle(new Request(`http://localhost${path}`, { method, headers }));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}
const refused = { status: 403, body: { code: "API_KEY_FORBIDDEN", details: { reason: "surface" } } };
const linked = async (): Promise<unknown> => (await ask("GET", "/notify/telegram/link")).body.linked;
async function linkTelegram(code: string): Promise<void> {
  await updates.handle(BOT, { update_id: 1, message: { message_id: 1, chat: { id: ALICE.telegram, type: "private" }, from: { id: ALICE.telegram, username: "alice" }, text: `/start ${code}` } });
}

describe("what only a person does with notifications", () => {
  it("[TC-PDAUTO-228] a key neither links a Telegram account nor unlinks it", async () => {
    expect(await ask("POST", "/notify/telegram/link", KEY)).toEqual(refused);
    await linkTelegram(String((await ask("POST", "/notify/telegram/link")).body.code));
    expect(await ask("DELETE", "/notify/telegram/link", KEY)).toEqual(refused);
    expect(await linked()).toBe(true);
    // Whether one is linked is no secret from a key that reads.
    expect((await ask("GET", "/notify/telegram/link", KEY)).status).toBe(200);
  });

  it("[TC-PDAUTO-228] however the path is written", () => {
    for (const path of ["/notify/telegram/link", "/notify/telegram/link/", "//notify/telegram/link", "/Notify/telegram/link", "/%6eotify/telegram/link", "/notify%2ftelegram/link", "/notify/telegram/link?x=1"]) {
      expect([path, refusesKey(new Request(`http://localhost${path}`, { method: "POST", headers: KEY }))]).toEqual([path, true]);
    }
    for (const path of ["/notifications", "/hosts/notify/x", "/admin/notifier/rules"]) {
      expect([path, refusesKey(new Request(`http://localhost${path}`, { method: "POST", headers: KEY }))]).toEqual([path, false]);
    }
  });

  it("[TC-PDAUTO-229] a key presses no button of a notification, and the question stays open", async () => {
    expect(await ask("POST", `/notify/actions/${question.token}`, KEY)).toEqual(refused);
    expect(chosen).toEqual([]);
    expect((await ask("GET", `/notify/actions/${question.token}`)).body.state).toBe("ready");
  });

  it("[TC-PDAUTO-230] a signed-in person presses it, links and unlinks", async () => {
    expect((await ask("POST", `/notify/actions/${question.token}`)).status).toBe(200);
    expect(chosen).toEqual([`Approve by ${ALICE.id} over link`]);
    const made = await ask("POST", "/notify/telegram/link");
    expect(made.status).toBe(201);
    await linkTelegram(String(made.body.code));
    expect(await linked()).toBe(true);
    expect((await ask("DELETE", "/notify/telegram/link")).status).toBe(204);
    expect(await linked()).toBe(false);
  });

  it("[TC-PDAUTO-230] a button pressed in Telegram answers as its linked person", async () => {
    await linkTelegram(String((await ask("POST", "/notify/telegram/link")).body.code));
    await updates.handle(BOT, { update_id: 2, callback_query: {
      id: "press", from: { id: ALICE.telegram, first_name: "Alice" }, data: `${CALLBACK_PREFIX}${question.callback}`,
      message: { message_id: 7, chat: { id: -100, type: "supergroup" }, text: "Deploy?" },
    } });
    expect(chosen).toEqual([`Approve by ${ALICE.id} over telegram`]);
  });
});

describe("what only a person does in an organization", () => {
  it("[TC-PDAUTO-231] a key of no tier chooses who is in a team, however the path is written", () => {
    const asked = (path: string, headers: Record<string, string> = { "x-api-key": "pdk_a-key" }): boolean =>
      refusesKey(new Request(`http://localhost${path}`, { headers }));
    for (const path of ["/account/team-candidates?teamId=t", "/account/team-member", "/account/team-member/", "//account/team-manager", "/Account/Team-Manager", "/account/%74eam-member", "/account%2fteam-member", "/account/org-member", "/Account//org-member/"]) {
      expect([path, asked(path)]).toEqual([path, true]);
      expect([path, asked(path, { cookie: "login=1" })]).toEqual([path, false]);
    }
    // What a member may read there, a key may.
    for (const path of ["/account/teams", "/account/team-members?teamId=t"]) expect([path, asked(path)]).toEqual([path, false]);
  });

  it("[TC-PDMCP-489] a key reads the sign-in settings and does not write them, however the path is written", () => {
    const asked = (method: string, path: string): boolean => refusesKey(new Request(`http://localhost${path}`, { method, headers: KEY }));
    for (const path of ["/account/auth-config", "/account/auth-config/", "//account//auth-config", "/Account/Auth-Config", "/account/%61uth-config", "/account%2fauth-config?x=1"]) {
      expect([path, asked("PUT", path), asked("GET", path)]).toEqual([path, true, false]);
    }
    expect(asked("PUT", "/account/settings")).toBe(false);
  });

  it("[TC-PDMCP-523] a key is served the site's icon and does not change it, however the path is written", () => {
    const asked = (method: string, path: string): boolean => refusesKey(new Request(`http://localhost${path}`, { method, headers: KEY }));
    for (const path of ["/site/favicon", "/site/favicon/", "//site//favicon", "/Site/Favicon", "/site/%66avicon", "/site%2ffavicon?x=1"]) {
      expect([path, asked("POST", path), asked("DELETE", path), asked("GET", path)]).toEqual([path, true, true, false]);
    }
  });

  it("[TC-PDMCP-584] a key does not change a profile picture, however the path is written, and is served one", () => {
    const asked = (method: string, path: string, headers: Record<string, string> = KEY): boolean =>
      refusesKey(new Request(`http://localhost${path}`, { method, headers }));
    for (const path of ["/account/profile-image", "/account/profile-image/", "//account//profile-image", "/Account/Profile-Image", "/account/%70rofile-image", "/account%2fprofile-image?x=1"]) {
      expect([path, asked("POST", path), asked("DELETE", path)]).toEqual([path, true, true]);
      expect([path, asked("POST", path, { cookie: "login=1" })]).toEqual([path, false]);
    }
    expect(asked("GET", "/profile-images/a.png")).toBe(false);
  });
});
