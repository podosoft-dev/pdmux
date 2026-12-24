import { PDMUX_SERVER_ADMIN_TOOL_NAMES } from "@pdmux/mcp";
import { encryptSecret } from "@podosoft/podokit-auth";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { SQL } from "bun";
import "reflect-metadata";
import type { QueryRunner } from "typeorm";

import { ADMIN_SESSIONS, ADMIN_USERS, SITE_SETTINGS } from "../admin.module";
import { AdminSessionsService } from "../admin-sessions/admin-sessions.service";
import { AdminUsersService } from "../admin-users/admin-users.service";
import { AgentAuthFailure } from "../agents/agent-auth-failure.entity";
import { AgentAuthFailuresService } from "../agents/agent-auth-failures.service";
import { AuditService } from "../audit/audit.service";
import { AuthConfigService } from "../auth-config/auth-config.service";
import { AUTH_CONFIG } from "../auth/auth.module";
import type { ServiceRegistry } from "../core/services";
import { serverAdminTools as desktopServerAdminTools } from "../desktop/profile/excluded-modules";
import { InitAuditLogs1720300000000 } from "../migrations/1720300000000-InitAuditLogs";
import { InitAuthConfig1720500000000 } from "../migrations/1720500000000-InitAuthConfig";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { NotifyTelegramButtons1792300000000 } from "../migrations/1792300000000-NotifyTelegramButtons";
import { NotifyActionLocales1792400000000 } from "../migrations/1792400000000-NotifyActionLocales";
import { NotifierSettings } from "../notify/notifier-config";
import { setNotifierConfigSource } from "../notify/notifier";
import { NOTIFIER_SETTINGS, NOTIFY_SERVICE } from "../notify/notifier.module";
import { NotifyService } from "../notify/notify-service";
import { SiteSettingsService } from "../site-settings/site-settings.service";
import { FakeRepository } from "../testing/fake-repository";
import { ApiFleetGateway } from "./fleet-gateway";
import { serverAdminTools } from "./notify-admin";
import type { FleetServerAdminTools } from "./server-admin-tools";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * The server administration tools, over the services the admin routes call, each on a real
 * (in-memory) database. Every secret a table holds carries `SENTINEL`, so an answer that
 * holds one is seen.
 */

const SENTINEL = "SENTINEL";
const TARGET_MISSING = "55555555-5555-4555-8555-555555555555";
const FUTURE = "2999-01-01T00:00:00.000Z";

const IDENTITY: McpUserIdentity = {
  keyId: "tok-1",
  userId: "u-admin",
  organizationId: "org-a",
  tier: "admin",
  effectiveTier: "admin",
  keyName: "laptop",
  canApprove: false,
  credential: "mcp-token",
};

let sql: SQL;
let hook: ReturnType<typeof Bun.serve>;
let hookStatus: number;
let posted: string[];
let notifier: NotifierSettings;
let notify: NotifyService;
let audit: AuditService;
const savedEnv = { ...process.env };

async function migrate(db: SQL): Promise<void> {
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (text: string) => db.unsafe(text) } as unknown as QueryRunner;
  for (const migration of [InitAuditLogs1720300000000, InitAuthConfig1720500000000, InitNotifyTargets1792200000000, NotifyTelegramButtons1792300000000, NotifyActionLocales1792400000000]) {
    await new migration().up(runner);
  }
  await db`CREATE TABLE "app_setting" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "updatedAt" TEXT)`;
  await db`CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "email" TEXT NOT NULL, "role" TEXT,
    "emailVerified" INTEGER, "signupApproved" INTEGER, "banned" INTEGER, "banReason" TEXT, "banExpires" TEXT,
    "createdAt" TEXT NOT NULL, "password" TEXT)`;
  await db`CREATE TABLE "session" ("id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "token" TEXT NOT NULL,
    "ipAddress" TEXT, "userAgent" TEXT, "impersonatedBy" TEXT, "createdAt" TEXT NOT NULL, "expiresAt" TEXT NOT NULL)`;
}

async function seed(db: SQL): Promise<void> {
  const people: [string, string, string, string, number, string][] = [
    ["u-admin", "Ada", "ada@example.com", "admin", 0, "2026-01-01T00:00:00.000Z"],
    ["u-bob", "Bob", "bob@example.com", "user", 0, "2026-02-01T00:00:00.000Z"],
    ["u-cat", "Cat", "cat@example.com", "user", 1, "2026-03-01T00:00:00.000Z"],
  ];
  for (const [id, name, email, role, banned, createdAt] of people) {
    await db`INSERT INTO "user" VALUES (${id}, ${name}, ${email}, ${role}, 1, 1, ${banned}, NULL, NULL, ${createdAt}, ${`${SENTINEL}-password-${id}`})`;
  }
  const sessions: [string, string, string, string][] = [
    ["s-old", "u-bob", "2026-03-01T00:00:00.000Z", FUTURE],
    ["s-new", "u-admin", "2026-04-01T00:00:00.000Z", FUTURE],
    ["s-gone", "u-cat", "2026-05-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z"],
  ];
  for (const [id, userId, createdAt, expiresAt] of sessions) {
    await db`INSERT INTO "session" VALUES (${id}, ${userId}, ${`${SENTINEL}-token-${id}`}, '203.0.113.7', 'Agent', NULL, ${createdAt}, ${expiresAt})`;
  }
  await db`INSERT INTO "auth_config" ("key", "enabled", "config", "secret") VALUES
    ('social.github', 1, ${JSON.stringify({ clientId: "gh-id" })}, ${encryptSecret(`${SENTINEL}-github`)}),
    ('smtp', 1, ${JSON.stringify({ host: "mail.example.com", user: "mailer" })}, ${encryptSecret(`${SENTINEL}-smtp`)}),
    ('notify.pushover', 1, '{}', ${encryptSecret(JSON.stringify({ token: `${SENTINEL}-app`, userKey: `${SENTINEL}-key` }))}),
    ('notify.webhook', 1, '{}', ${encryptSecret(`http://127.0.0.1:${hook.port}/${SENTINEL}-hook`)})`;
  await db`INSERT INTO "app_setting" ("key", "value") VALUES ('site.name', 'Fleet'), ('site.internalNote', ${`${SENTINEL}-site`})`;
  await db`INSERT INTO "notify_deliveries" ("id", "event", "severity", "targetName", "channel", "status", "title", "payload", "createdAt")
    VALUES ('d-1', 'pdmux.host.offline', 'warning', 'ops', 'webhook', 'sent', 'Host offline', ${JSON.stringify({ message: `${SENTINEL}-body`, token: `${SENTINEL}-button` })}, '2026-06-01T00:00:00.000Z'),
           ('d-2', 'pdmux.usage.high', 'info', 'ops', 'webhook', 'failed', 'Usage high', NULL, '2026-06-02T00:00:00.000Z')`;
}

beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ||= "a-test-secret-long-enough-for-the-cipher";
  // The operator channels from the environment would reach real services: none here.
  for (const name of ["PUSHOVER_APP_TOKEN", "PUSHOVER_USER_KEY", "NOTIFY_EMAIL_TO", "NOTIFY_WEBHOOK_URL"]) delete process.env[name];
  posted = [];
  hookStatus = 200;
  hook = Bun.serve({
    port: 0,
    fetch: async (request) => {
      posted.push(await request.text());
      return new Response("", { status: hookStatus });
    },
  });
  process.env.PUSHOVER_API_URL = `http://127.0.0.1:${hook.port}/pushover`;
  sql = new SQL(":memory:", { adapter: "sqlite" });
  await migrate(sql);
  await seed(sql);
  notifier = new NotifierSettings(sql, "sqlite", {}, () => {});
  setNotifierConfigSource(() => notifier.config());
  notify = new NotifyService({ sql, provider: "sqlite", jobs: () => null, env: {}, logger: { warn: () => {} }, audit: () => {}, timeoutMs: 2_000 });
  audit = new AuditService(sql, { dialect: "sqlite", enabled: async () => true });
});

afterEach(async () => {
  setNotifierConfigSource(null);
  await hook.stop(true);
  await sql.close();
  process.env = { ...savedEnv };
});

interface Made {
  tier?: McpUserIdentity["effectiveTier"];
  serverAdmin?: boolean;
  /** Replaces services of the bundle; `null` is a runtime without the routes. */
  tools?: Partial<FleetServerAdminTools> | null;
}

/** The bundle as the server wires it, over the services above. */
function bundle(): FleetServerAdminTools {
  const failures = new FakeRepository<AgentAuthFailure>();
  failures.rows.push({
    id: "f-1", reason: "host_deleted", hostId: "h-1", sourceIp: "198.51.100.4", count: 12,
    firstSeenAt: new Date("2026-06-01T00:00:00.000Z"), lastSeenAt: new Date("2026-06-02T00:00:00.000Z"),
  });
  const hosts = { getById: async () => ({ label: "build-01", token: `${SENTINEL}-host` }) };
  const registry = new Map<unknown, unknown>([
    [ADMIN_USERS, new AdminUsersService(sql, "sqlite")],
    [ADMIN_SESSIONS, new AdminSessionsService(sql, "sqlite")],
    [SITE_SETTINGS, new SiteSettingsService(sql, {} as never)],
    [AUTH_CONFIG, new AuthConfigService(sql, "sqlite")],
    [NOTIFIER_SETTINGS, notifier],
    [NOTIFY_SERVICE, notify],
  ]);
  const services = { tryResolve: (key: unknown) => registry.get(key) } as unknown as ServiceRegistry;
  const made = serverAdminTools(services, { audit, agentAuthFailures: new AgentAuthFailuresService(failures.asRepository(), hosts as never) });
  if (!made) throw new Error("the bundle needs every admin service");
  return made;
}

function setup(options: Made = {}) {
  const recorded = mock();
  const tier = options.tier ?? "admin";
  const serverAdmin = options.tools === null ? null : { ...bundle(), ...options.tools };
  const gateway = new ApiFleetGateway({ ...IDENTITY, tier, effectiveTier: tier }, {
    hosts: {} as never,
    hostServices: {} as never,
    metrics: {} as never,
    git: {} as never,
    enrollments: {} as never,
    exec: {} as never,
    updates: {} as never,
    origin: "https://pdmux.example.test",
    scopeLabel: "my fleet",
    audit: recorded,
    admin: { isServerAdmin: async () => options.serverAdmin ?? true } as never,
    serverAdmin,
  });
  return { gateway, audit: recorded, serverAdmin };
}

/** Every tool called once, by name. A tool added without a line here fails the sweep. */
async function everyTool(gateway: ApiFleetGateway): Promise<Record<string, () => Promise<unknown>>> {
  const target = await notify.createTarget({ name: "ops", channel: "webhook", settings: { url: `http://${SENTINEL.toLowerCase()}.invalid/${SENTINEL}-target` } }, null);
  return {
    admin_users_list: () => gateway.adminUsers({}),
    admin_sessions_list: () => gateway.adminSessions({}),
    audit_logs_list: () => gateway.auditLogs({}),
    audit_actions_list: () => gateway.auditActions(),
    agent_auth_failures_list: () => gateway.agentAuthFailures(),
    site_settings_get: () => gateway.siteSettings(),
    site_settings_set: () => gateway.siteSettingsSet({ name: "Fleet 2" }),
    notifier_config_get: () => gateway.notifierConfig(),
    notifier_config_set: () => gateway.notifierConfigSet({ email: { enabled: false } }),
    notifier_test: () => gateway.notifierTest(),
    notifier_deliveries_list: () => gateway.notifierDeliveries({}),
    notify_targets_test: () => gateway.notifyTargetTest(target.id),
    auth_config_get: () => gateway.authConfig(),
  };
}

async function storedRows(table: "app_setting" | "auth_config"): Promise<string> {
  const rows = table === "app_setting"
    ? await sql`SELECT "key", "value" FROM "app_setting" ORDER BY "key"`
    : await sql`SELECT "key", "enabled", "config", "secret" FROM "auth_config" ORDER BY "key"`;
  return JSON.stringify([...rows]);
}

describe("users and sign-in sessions", () => {
  it("[TC-PDMCP-308] lists users with the route's search, status, role, order and page", async () => {
    const { gateway } = setup();
    expect((await gateway.adminUsers({})).items.map((user) => user.id)).toEqual(["u-cat", "u-bob", "u-admin"]);
    expect((await gateway.adminUsers({ search: "BOB" })).items.map((user) => user.id)).toEqual(["u-bob"]);
    expect((await gateway.adminUsers({ search: "Ada", searchField: "name" })).total).toBe(1);
    expect((await gateway.adminUsers({ status: "banned" })).items.map((user) => user.id)).toEqual(["u-cat"]);
    const page = await gateway.adminUsers({ role: "user", sortBy: "name", sortDirection: "asc", limit: 1, offset: 1 });
    expect([page.items.map((user) => user.id), page.total]).toEqual([["u-cat"], 2]);
  });

  it("[TC-PDMCP-309] lists live sessions newest first, pages with the cursor, and refuses a bad one by code", async () => {
    const { gateway } = setup();
    const first = await gateway.adminSessions({ limit: 1 });
    expect([first.items.map((session) => session.id), first.total]).toEqual([["s-new"], 2]);
    const second = await gateway.adminSessions({ limit: 1, cursor: first.nextCursor ?? "" });
    expect([second.items.map((session) => session.id), second.nextCursor]).toEqual([["s-old"], null]);
    expect((await gateway.adminSessions({ userId: "u-bob" })).total).toBe(1);
    await expect(gateway.adminSessions({ cursor: "nonsense" })).rejects.toMatchObject({ code: "ADMIN_SESSION_CURSOR_INVALID" });
  });

  it("[TC-PDMCP-310] answers only the named fields, whatever more a service hands over", async () => {
    const real = bundle();
    const leak = <T extends object>(row: T): T => ({ ...row, token: `${SENTINEL}-extra`, password: `${SENTINEL}-extra` });
    const { gateway } = setup({
      tools: {
        users: { list: async (query) => { const page = await real.users.list(query); return { ...page, items: page.items.map(leak) }; } },
        sessions: { list: async (query) => { const page = await real.sessions.list(query); return { ...page, items: page.items.map(leak) }; } },
      },
    });
    const answered = JSON.stringify([await gateway.adminUsers({}), await gateway.adminSessions({})]);
    expect(answered).toContain("s-new");
    expect(answered).not.toContain(SENTINEL);
  });
});

describe("the audit log and refused agents", () => {
  async function record(): Promise<void> {
    await audit.record({ action: "host.create", actorEmail: "ada@example.com", targetLabel: "build-01" });
    await audit.record({ action: "host.delete", actorEmail: "bob@example.com", targetLabel: "build-02" });
    await audit.record({ action: "host.create", actorEmail: "bob@example.com", targetLabel: "build-03" });
  }

  it("[TC-PDMCP-311] filters and pages as the route does, with the cursor of the next page", async () => {
    await record();
    const { gateway } = setup();
    const labels = async (query: Parameters<ApiFleetGateway["auditLogs"]>[0]) => (await gateway.auditLogs(query)).entries.map((entry) => entry.targetLabel);
    expect(await labels({ action: "host.delete" })).toEqual(["build-02"]);
    expect((await labels({ actor: "bob@example.com" })).sort()).toEqual(["build-02", "build-03"]);
    expect(await labels({ target: "build-01" })).toEqual(["build-01"]);
    const first = await gateway.auditLogs({ limit: 2, order: "asc" });
    expect(first.nextCursor).toBeString();
    const rest = await gateway.auditLogs({ limit: 2, order: "asc", cursor: first.nextCursor ?? "" });
    expect([first.entries.length, rest.entries.length, rest.nextCursor]).toEqual([2, 1, null]);
  });

  it("[TC-PDMCP-312] lists the recorded codes, and reading writes no audit line", async () => {
    await record();
    const { gateway, audit: recorded } = setup();
    expect(await gateway.auditActions()).toEqual(["host.create", "host.delete"]);
    await gateway.auditLogs({});
    await gateway.agentAuthFailures();
    await gateway.adminUsers({});
    await gateway.adminSessions({});
    await gateway.siteSettings();
    await gateway.notifierConfig();
    await gateway.notifierDeliveries({});
    await gateway.authConfig();
    expect(recorded).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-313] leaves out a metadata value kept under a secret's name, at any depth, and keeps a token's id", async () => {
    await audit.record({
      action: "x.y",
      metadata: {
        tokenId: "tok-9",
        hasSecret: true,
        sessionToken: `${SENTINEL}-1`,
        nested: [{ password: `${SENTINEL}-2`, clientSecret: `${SENTINEL}-3`, Cookie: `${SENTINEL}-4`, authorization: { value: `${SENTINEL}-5` }, userKey: `${SENTINEL}-6`, kept: "yes" }],
      },
    });
    const [entry] = (await setup().gateway.auditLogs({})).entries;
    expect(entry?.metadata).toEqual({ tokenId: "tok-9", hasSecret: true, nested: [{ kept: "yes" }] });
  });

  it("[TC-PDMCP-314] lists refused agent connections with their named fields", async () => {
    expect(await setup().gateway.agentAuthFailures()).toEqual([{
      id: "f-1", reason: "host_deleted", hostId: "h-1", hostLabel: "build-01", sourceIp: "198.51.100.4", count: 12,
      firstSeenAt: "2026-06-01T00:00:00.000Z", lastSeenAt: "2026-06-02T00:00:00.000Z",
    }]);
  });
});

describe("site settings", () => {
  it("[TC-PDMCP-315] reads the public keys and the favicon's presence, and no other site row", async () => {
    const read = await setup().gateway.siteSettings();
    expect(read.settings.name).toBe("Fleet");
    expect(read.settings.maintenanceMode).toBeNull();
    expect(Object.keys(read.settings)).not.toContain("internalNote");
    expect([read.hasFavicon, read.faviconVersion]).toEqual([false, null]);
  });

  it("[TC-PDMCP-316] saves what passes the route's checks, and nothing when one key does not", async () => {
    const { gateway } = setup();
    const before = await storedRows("app_setting");
    await expect(gateway.siteSettingsSet({ name: "New", brandColor: "red" })).rejects.toMatchObject({ code: "SITE_SETTING_INVALID" });
    await expect(gateway.siteSettingsSet({ name: "New", internalNote: "x" })).rejects.toMatchObject({ code: "SITE_SETTING_INVALID" });
    expect(await storedRows("app_setting")).toBe(before);
    const after = await gateway.siteSettingsSet({ name: "New", brandColor: "#abcdef" });
    expect([after.settings.name, after.settings.brandColor]).toEqual(["New", "#abcdef"]);
  });

  it("[TC-PDMCP-317] never opens or closes sign-up, and saves none of the call that tried", async () => {
    const { gateway, audit: recorded } = setup();
    const before = await storedRows("app_setting");
    for (const value of ["true", "false", ""]) {
      await expect(gateway.siteSettingsSet({ name: "New", allowSignup: value })).rejects.toMatchObject({ code: "SITE_SETTING_PERSON_ONLY" });
    }
    expect(await storedRows("app_setting")).toBe(before);
    expect(recorded).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-318] refuses a NUL or a lone surrogate in words and stores nothing", async () => {
    const { gateway } = setup();
    const before = await storedRows("app_setting");
    for (const value of ["a\u0000b", "half \ud83d"]) {
      await expect(gateway.siteSettingsSet({ description: "fine", footerText: value })).rejects.toMatchObject({ code: "TEXT_NOT_STORABLE" });
    }
    expect(await storedRows("app_setting")).toBe(before);
  });

  it("[TC-PDMCP-319] records the keys it changed and never their values", async () => {
    const { gateway, audit: recorded } = setup();
    await gateway.siteSettingsSet({ name: "Secret Plans", footerText: "quiet" });
    expect(recorded.mock.calls).toEqual([[{ tool: "site_settings_set", target: { type: "site-settings", id: "site", label: "Site settings" }, metadata: { keys: ["name", "footerText"] } }]]);
  });
});

describe("the operator notification settings", () => {
  it("[TC-PDMCP-320] reads on or off, the recipients and whether each secret is stored", async () => {
    expect(await setup().gateway.notifierConfig()).toEqual({
      pushover: { enabled: true, hasToken: true, hasUserKey: true },
      email: { enabled: false, recipients: [] },
      webhook: { enabled: true, hasUrl: true },
    });
  });

  it("[TC-PDMCP-321] changes on or off and the recipients, and keeps every stored secret", async () => {
    const { gateway } = setup();
    const changed = await gateway.notifierConfigSet({ pushover: { enabled: false }, email: { enabled: true, recipients: ["ops@example.com"] }, webhook: { enabled: false } });
    expect(changed).toEqual({
      pushover: { enabled: false, hasToken: true, hasUserKey: true },
      email: { enabled: true, recipients: ["ops@example.com"] },
      webhook: { enabled: false, hasUrl: true },
    });
    const stored = await notifier.config();
    notifier.invalidate();
    expect([stored.pushover.token, stored.pushover.userKey, stored.webhook.url.endsWith(`${SENTINEL}-hook`)]).toEqual([`${SENTINEL}-app`, `${SENTINEL}-key`, true]);
  });

  it("[TC-PDMCP-322] refuses a secret, null included, and an unknown key, and writes nothing", async () => {
    const { gateway, audit: recorded } = setup();
    const before = await storedRows("auth_config");
    for (const change of [{ pushover: { enabled: false, token: "t" } }, { pushover: { userKey: null } }, { webhook: { url: null } }, { email: { enabled: true }, webhook: { url: "https://x.example" } }]) {
      await expect(gateway.notifierConfigSet(change)).rejects.toMatchObject({ code: "NOTIFY_SECRET_NOT_ACCEPTED" });
    }
    await expect(gateway.notifierConfigSet({ email: { enabled: true, smtp: "x" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await storedRows("auth_config")).toBe(before);
    expect(recorded).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-323] refuses a bad address and a 21st recipient, and writes nothing", async () => {
    const { gateway } = setup();
    const before = await storedRows("auth_config");
    const many = Array.from({ length: 21 }, (_, index) => `p${index}@example.com`);
    for (const recipients of [["not an address"], many]) {
      await expect(gateway.notifierConfigSet({ email: { recipients } })).rejects.toMatchObject({ code: "NOTIFIER_CONFIG_INVALID" });
    }
    expect(await storedRows("auth_config")).toBe(before);
  });

  it("[TC-PDMCP-324] records the channels and fields it changed, never an address", async () => {
    const { gateway, audit: recorded } = setup();
    await gateway.notifierConfigSet({ email: { enabled: true, recipients: ["ops@example.com"] } });
    expect(recorded.mock.calls).toEqual([[{
      tool: "notifier_config_set",
      target: { type: "notifier-config", id: "operators", label: "Operator notifications" },
      metadata: { changed: { email: ["enabled", "recipients"] } },
    }]]);
  });
});

describe("deliveries and test notifications", () => {
  it("[TC-PDMCP-325] filters deliveries and answers them without the message or a button's token", async () => {
    const { gateway } = setup();
    expect((await gateway.notifierDeliveries({})).map((delivery) => delivery.id)).toEqual(["d-2", "d-1"]);
    expect((await gateway.notifierDeliveries({ status: "sent" })).map((delivery) => delivery.id)).toEqual(["d-1"]);
    expect((await gateway.notifierDeliveries({ limit: 1 })).map((delivery) => delivery.id)).toEqual(["d-2"]);
    expect((await gateway.notifierDeliveries({ before: "2026-06-02T00:00:00.000Z" })).map((delivery) => delivery.id)).toEqual(["d-1"]);
    expect(JSON.stringify(await gateway.notifierDeliveries({}))).not.toContain(SENTINEL);
  });

  it("[TC-PDMCP-326] sends the page's test notification to the channels that are on, and records it", async () => {
    const { gateway, audit: recorded } = setup();
    const result = await gateway.notifierTest();
    expect(result.ok).toBe(true);
    expect(result.channels.filter((channel) => !channel.skipped).map((channel) => channel.channel).sort()).toEqual(["pushover", "webhook"]);
    expect(posted).toHaveLength(2);
    expect(posted.join("\n")).toContain("This is a test sent from the admin Settings page.");
    expect(recorded.mock.calls[0]?.[0]).toMatchObject({ tool: "notifier_test", metadata: { ok: true } });
  });

  it("[TC-PDMCP-327] tests one target, records it, and says when there is none", async () => {
    const { gateway, audit: recorded } = setup();
    const target = await notify.createTarget({ name: "ops", channel: "webhook", settings: { url: "http://nowhere.invalid/hook" } }, null);
    expect(await gateway.notifyTargetTest(target.id)).toMatchObject({ ok: false });
    expect(recorded.mock.calls).toEqual([[{ tool: "notify_targets_test", target: { type: "notify-target", id: target.id }, metadata: { ok: false } }]]);
    await expect(gateway.notifyTargetTest(TARGET_MISSING)).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    expect(recorded).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-328] says a failed send failed, without the stored address or token", async () => {
    hookStatus = 500;
    const { gateway } = setup();
    const target = await notify.createTarget({ name: "ops", channel: "webhook", settings: { url: `http://nowhere.invalid/${SENTINEL}-target` } }, null);
    const operators = await gateway.notifierTest();
    const one = await gateway.notifyTargetTest(target.id);
    expect([operators.ok, one.ok]).toEqual([false, false]);
    expect(one.error).toBeString();
    expect(JSON.stringify([operators, one])).not.toContain(SENTINEL);
  });

  it("[TC-PDMCP-329] answers NOTIFY_UNAVAILABLE where the server has no notifier", async () => {
    const { gateway } = setup({ tools: { notifier: null } });
    for (const call of [() => gateway.notifierDeliveries({}), () => gateway.notifyTargetTest(TARGET_MISSING), () => gateway.notifierConfig(), () => gateway.notifierTest()]) {
      await expect(call()).rejects.toMatchObject({ code: "NOTIFY_UNAVAILABLE" });
    }
  });
});

describe("the sign-in configuration", () => {
  it("[TC-PDMCP-330] reads providers, mail and server switches, a secret only as stored or not", async () => {
    const read = await setup().gateway.authConfig();
    expect(read.social.github).toEqual({ id: "github", enabled: true, clientId: "gh-id", redirectURI: "", hasSecret: true });
    expect(read.smtp).toMatchObject({ enabled: true, host: "mail.example.com", user: "mailer", hasSecret: true });
    expect(read.server).toHaveProperty("requireSignupApproval");
    expect(read.catalog.map((provider) => provider.id)).toContain("github");
  });

  it("[TC-PDMCP-331] holds no client secret or mail password, from the database or the environment", async () => {
    process.env.GOOGLE_CLIENT_ID = "google-id";
    process.env.GOOGLE_CLIENT_SECRET = `${SENTINEL}-google`;
    process.env.SMTP_PASS = `${SENTINEL}-mailpass`;
    const read = await setup().gateway.authConfig();
    expect(read.social.google).toMatchObject({ clientId: "google-id", hasSecret: true });
    expect(JSON.stringify(read)).not.toContain(SENTINEL);
  });
});

describe("who may use them, and what never comes out", () => {
  it("[TC-PDMCP-334] refuses a lower tier before any service is asked", async () => {
    for (const tier of ["read", "operate"] as const) {
      const touched = mock();
      const trap = new Proxy({}, { get: () => touched }) as never;
      const { gateway } = setup({ tier, tools: { users: trap, sessions: trap, audit: trap, agentAuthFailures: trap, site: trap, authConfig: trap, notifier: trap } });
      for (const [name, call] of Object.entries(await everyTool(gateway))) {
        await expect(call(), name).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
      }
      expect(touched).not.toHaveBeenCalled();
      await sql`DELETE FROM "notify_targets"`;
    }
  });

  it("[TC-PDMCP-335] refuses an admin key whose person is not a server administrator", async () => {
    const { gateway, audit: recorded } = setup({ serverAdmin: false });
    const before = [await storedRows("app_setting"), await storedRows("auth_config")];
    for (const [name, call] of Object.entries(await everyTool(gateway))) {
      await expect(call(), name).rejects.toMatchObject({ code: "ADMIN_REQUIRED" });
    }
    expect([await storedRows("app_setting"), await storedRows("auth_config")]).toEqual(before);
    expect([posted, recorded.mock.calls]).toEqual([[], []]);
  });

  it("[TC-PDMCP-336] answers no session token, password or stored secret from any tool", async () => {
    await audit.record({ action: "x.y", metadata: { token: `${SENTINEL}-audit` } });
    hookStatus = 500;
    const calls = await everyTool(setup().gateway);
    expect(Object.keys(calls).sort()).toEqual([...PDMUX_SERVER_ADMIN_TOOL_NAMES].sort());
    for (const [name, call] of Object.entries(calls)) {
      expect(JSON.stringify(await call()), name).not.toContain(SENTINEL);
    }
  });

  it("[TC-PDMCP-338] is unavailable on a runtime without the admin routes", async () => {
    const { gateway } = setup({ tools: null });
    for (const [name, call] of Object.entries(await everyTool(gateway))) {
      await expect(call(), name).rejects.toMatchObject({ code: "ADMIN_TOOLS_UNAVAILABLE" });
    }
    // The desktop build's stand-in for the wiring answers nothing.
    expect(desktopServerAdminTools()).toBeNull();
    // A server that lacks one of the admin services has no bundle either.
    expect(serverAdminTools({ tryResolve: () => undefined } as unknown as ServiceRegistry, { audit, agentAuthFailures: {} as never })).toBeNull();
  });
});
