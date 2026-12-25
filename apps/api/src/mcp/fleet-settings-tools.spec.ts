import { describe, expect, it, mock } from "bun:test";
import "reflect-metadata";
import type { DataSource } from "typeorm";

import { AppException } from "../common/app-exception";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { HttpConnectionsService } from "../http-connections/http-connections.service";
import { FakeRepository } from "../testing/fake-repository";
import { ApiFleetGateway, type FleetAdminTools } from "./fleet-gateway";
import { McpAuthorityService } from "./mcp-authority.service";
import { notifyChannelBriefs } from "./notify-admin";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * The admin tools that change settings: the application's switches, this fleet's HTTP
 * connections, and where notifications go.
 *
 * ⚠ WHAT THESE PIN DOWN IS WHAT THE GATEWAY ADDS on top of the services the routes call: the
 * scope it passes, the server-administrator check the server-wide routes make, the switch it
 * may not throw, and that no secret goes in or comes out. The connection service is the real
 * one, so "a header kept by name keeps its value" is the service's own rule, not a fake's.
 */

const SCOPE = "org-a";
const TARGET = "33333333-3333-4333-8333-333333333333";
const RULE = "44444444-4444-4444-8444-444444444444";

const IDENTITY: McpUserIdentity = {
  keyId: "tok-1",
  userId: "user-1",
  organizationId: SCOPE,
  tier: "admin",
  effectiveTier: "admin",
  keyName: "laptop",
  canApprove: false,
  credential: "mcp-token",
};

function targetView(patch: Record<string, unknown> = {}) {
  return {
    id: TARGET,
    name: "ops chat",
    channel: "telegram",
    enabled: true,
    settings: { chatId: "-100", locale: "" },
    secrets: { botToken: true },
    interactive: { available: true, botUsername: "ops_bot", lastPolledAt: null, lastError: null },
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
    ...patch,
  };
}

function ruleView(patch: Record<string, unknown> = {}) {
  return { id: RULE, event: "pdmux.host.offline", targetId: TARGET, minSeverity: "warning", throttleSeconds: 0, enabled: true, createdAt: "", updatedAt: "", ...patch };
}

/** The two tables the standing of a person is read from: the token's one is a member of `SCOPE` with this role, or gone (null). */
function authRows(role: string | null): DataSource {
  return {
    query: async (sql: string, [userId, organizationId]: unknown[]) => {
      if (userId !== IDENTITY.userId || role === null) return [];
      if (sql.includes('FROM "user"')) return [{ role, banned: false, banExpires: null }];
      if (sql.includes('FROM "member"')) return organizationId === SCOPE ? [{ one: 1 }] : [];
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as DataSource;
}

function setup(options: { tier?: McpUserIdentity["effectiveTier"]; serverAdmin?: boolean; role?: string | null } = {}) {
  const store = { values: { mcpEnabled: true, automationEnabled: false, workflowsEnabled: false, require2fa: false } as Record<string, boolean> };
  const flags = {
    flags: mock(async () => ({ ...store.values })),
    setMany: mock(async (update: Record<string, boolean | undefined>) => {
      for (const [name, value] of Object.entries(update)) if (typeof value === "boolean") store.values[name] = value;
      return { ...store.values };
    }),
  };
  const notify = {
    listTargets: mock(async () => [targetView()]),
    createTarget: mock(async (input: { name?: string; channel?: string }) => targetView({ name: input.name, channel: input.channel, secrets: {} })),
    updateTarget: mock(async (id: string, input: { name?: string }) => targetView({ id, ...(input.name ? { name: input.name } : {}) })),
    deleteTarget: mock(async () => undefined),
    listRules: mock(async () => [ruleView(), ruleView({ id: "other", targetId: "elsewhere", event: "pdmux.usage.high" })]),
    createRule: mock(async (input: Record<string, unknown>) => ruleView(input)),
    updateRule: mock(async (id: string, input: Record<string, unknown>) => ruleView({ id, ...input })),
    deleteRule: mock(async () => undefined),
  };
  const connections = new HttpConnectionsService(new FakeRepository<HttpConnection>().asRepository());
  const isServerAdmin = mock(async (userId: string) => userId === IDENTITY.userId && (options.serverAdmin ?? true));
  const fleetSettings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const managers = new McpAuthorityService(authRows(options.role === undefined ? "admin" : options.role));
  const assertMayManageFleet: FleetAdminTools["assertMayManageFleet"] = (key) => managers.assertMayManageFleet(key);
  // The real channels: which setting is a secret is the notifier's answer, not this spec's.
  const assertMayReadFleetSetup: FleetAdminTools["assertMayReadFleetSetup"] = (userId, scopeId) => managers.assertMayReadFleetSetup(userId, scopeId);
  // No tool of this file defines an AI program.
  const programs = {} as never;
  const admin: FleetAdminTools = { connections, isServerAdmin, assertMayManageFleet, assertMayReadFleetSetup, programs, fleetSettings, flags: flags as never, notify: { service: notify as never, channels: notifyChannelBriefs() } };
  const audit = mock();
  const tier = options.tier ?? "admin";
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
    audit,
    admin,
  });
  return { gateway, fleetSettings, flags, notify, connections, isServerAdmin, audit, store };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; details?: unknown }> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return { code: error.code, details: error.details };
    if (error instanceof Error && "code" in error) return { code: String((error as { code: unknown }).code) };
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("[TC-PDMCP-183] what the sessions nobody decided for follow", () => {
  it("[TC-PDMCP-183] every tier reads the two defaults, as any member reads the form", async () => {
    for (const tier of ["read", "operate", "admin"] as const) {
      const { gateway, fleetSettings } = setup({ tier });
      expect(await gateway.automationDefaults()).toEqual({ automatedInput: true, wakeOnNotes: true });
      await fleetSettings.update(SCOPE, { wakeOnNotesDefault: false });
      expect(await gateway.automationDefaults()).toEqual({ automatedInput: true, wakeOnNotes: false });
    }
  });

  it("[TC-PDMCP-183] an admin changes one and leaves the other and every other setting, and the record is the form's", async () => {
    const { gateway, fleetSettings, audit } = setup();
    const before = await fleetSettings.resolve(SCOPE);
    expect(await gateway.automationDefaultsSet({ automatedInput: false })).toEqual({ automatedInput: false, wakeOnNotes: true });
    expect(await gateway.automationDefaultsSet({ wakeOnNotes: false })).toEqual({ automatedInput: false, wakeOnNotes: false });
    const after = { ...before, automatedInputDefault: false, wakeOnNotesDefault: false };
    expect(await fleetSettings.resolve(SCOPE)).toEqual(after);
    expect(audit.mock.calls.at(-1)).toEqual([{ tool: "automation_defaults_set", target: { type: "fleet-settings" }, metadata: { settings: after } }]);
    await expect(gateway.automationDefaultsSet({})).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("[TC-PDMCP-183] refuses a lower tier, and whoever could not save the form even with an admin key", async () => {
    const answers: [Parameters<typeof setup>[0], string][] = [
      [{ tier: "read" }, "MCP_TIER_INSUFFICIENT"],
      [{ tier: "operate" }, "MCP_TIER_INSUFFICIENT"],
      // An admin key whose person was made an ordinary member, or is gone, since the key was last looked at.
      [{ tier: "admin", role: "user" }, "FLEET_ADMIN_REQUIRED"],
      [{ tier: "admin", role: null }, "FLEET_ADMIN_REQUIRED"],
    ];
    for (const [options, code] of answers) {
      const { gateway, fleetSettings, audit } = setup(options);
      expect([options, (await refusal(gateway.automationDefaultsSet({ automatedInput: false }))).code]).toEqual([options, code]);
      expect([(await fleetSettings.resolve(SCOPE)).automatedInputDefault, audit.mock.calls]).toEqual([true, []]);
    }
  });
});

describe("[TC-PDMCP-074] the application's switches", () => {
  it("[TC-PDMCP-074] reads only the application's switches, and says which one it cannot throw", async () => {
    const { gateway } = setup();
    const report = await gateway.appFlags();
    // PodoKit's authentication settings are not this tool's: not reported, not settable.
    expect(report.flags).toEqual({ mcpEnabled: true, automationEnabled: false, workflowsEnabled: false });
    expect(report.settable).toEqual(["automationEnabled", "workflowsEnabled"]);
    expect(report.locked.map((entry) => entry.name)).toEqual(["mcpEnabled"]);
  });

  it("[TC-PDMCP-074] keeps team sharing out: neither listed nor settable, even when it is on", async () => {
    const { gateway, flags, store } = setup();
    store.values.teamSharing = true;
    const report = await gateway.appFlags();
    expect(Object.keys(report.flags)).not.toContain("teamSharing");
    expect(report.settable).not.toContain("teamSharing");
    expect(report.locked.map((entry) => entry.name)).not.toContain("teamSharing");
    // Turning sharing on or off is a person's act on the admin Settings page.
    for (const value of [true, false]) {
      expect(await refusal(gateway.appFlagsSet({ teamSharing: value }))).toMatchObject({ code: "APP_FLAG_UNKNOWN", details: { unknown: ["teamSharing"] } });
      expect((await refusal(gateway.appFlagsSet({ automationEnabled: true, teamSharing: value }))).code).toBe("APP_FLAG_UNKNOWN");
    }
    expect(flags.setMany).not.toHaveBeenCalled();
    expect(store.values.teamSharing).toBe(true);
  });

  it("[TC-PDMCP-074] changes a switch through the settings service, as the Settings page does", async () => {
    const { gateway, flags, audit, store } = setup();
    const report = await gateway.appFlagsSet({ automationEnabled: true });
    expect(flags.setMany).toHaveBeenCalledWith({ automationEnabled: true });
    expect(store.values.automationEnabled).toBe(true);
    expect(report.flags.automationEnabled).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "app_flags_set", metadata: { flags: { automationEnabled: true } } }));
  });

  it("[TC-PDMCP-074] never turns MCP off, and never touches an authentication setting", async () => {
    const { gateway, flags, audit } = setup();
    expect(await refusal(gateway.appFlagsSet({ mcpEnabled: false }))).toMatchObject({ code: "MCP_FLAG_LOCKED", details: { locked: ["mcpEnabled"] } });
    // Mixed with an allowed one, the whole call is refused: nothing half-applies.
    expect((await refusal(gateway.appFlagsSet({ automationEnabled: true, mcpEnabled: true }))).code).toBe("MCP_FLAG_LOCKED");
    expect(await refusal(gateway.appFlagsSet({ require2fa: false }))).toMatchObject({ code: "APP_FLAG_UNKNOWN", details: { unknown: ["require2fa"] } });
    expect((await refusal(gateway.appFlagsSet({}))).code).toBe("VALIDATION_ERROR");
    expect(flags.setMany).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "app_flags_set", metadata: expect.objectContaining({ refused: "MCP_FLAG_LOCKED" }) }));
  });

  it("[TC-PDMCP-074] needs a server administrator to change one: a personal fleet's owner holds the admin tier and is not one", async () => {
    const owner = setup({ serverAdmin: false });
    // Reading is what any signed-in person sees on the capabilities route.
    await owner.gateway.appFlags();
    expect((await refusal(owner.gateway.appFlagsSet({ automationEnabled: true }))).code).toBe("ADMIN_REQUIRED");
    expect(owner.flags.setMany).not.toHaveBeenCalled();
    expect(owner.isServerAdmin).toHaveBeenCalledWith(IDENTITY.userId);
    // And the tier still comes first.
    expect((await refusal(setup({ tier: "operate" }).gateway.appFlagsSet({ automationEnabled: true }))).code).toBe("MCP_TIER_INSUFFICIENT");
  });
});

describe("[TC-PDMCP-075] HTTP connections, by header name", () => {
  it("[TC-PDMCP-075] defines a connection with no headers, in the token's scope", async () => {
    const { gateway, connections, audit } = setup();
    const created = await gateway.httpConnectionCreate({ name: "tracker", baseUrl: " https://tracker.example/api/ ", methods: ["GET"] });
    // The DTO the route uses trims, and the service normalises, as for the settings form.
    expect(created).toMatchObject({ name: "tracker", baseUrl: "https://tracker.example/api", origin: "https://tracker.example", headerNames: [], internal: false });
    expect((await connections.list(SCOPE)).map((row) => row.name)).toEqual(["tracker"]);
    expect(await connections.list("org-b")).toEqual([]);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ tool: "http_connection_create", metadata: { origin: "https://tracker.example", internal: false, headerCount: 0, kind: "http" } }));
    // The service's own rules answer with their own codes.
    expect((await refusal(gateway.httpConnectionCreate({ name: "plain", baseUrl: "http://tracker.example", methods: ["GET"] }))).code).toBe("CONNECTION_INVALID");
  });

  it("[TC-PDMCP-075] keeps a header's saved value when the edit names it, drops the ones it leaves out, and refuses a name with no value", async () => {
    const { gateway, connections } = setup();
    // A person set two header values on the settings screen.
    const made = await connections.create(SCOPE, { name: "tracker", baseUrl: "https://tracker.example/api", methods: ["GET"], headers: [{ name: "Authorization", value: "Bearer s3cret" }, { name: "X-Team", value: "ops" }] } as never, null);

    const moved = await gateway.httpConnectionUpdate("tracker", { baseUrl: "https://tracker.example/api/", methods: ["GET", "POST"] });
    expect(moved).toMatchObject({ baseUrl: "https://tracker.example/api", headerNames: ["Authorization", "X-Team"], methods: ["GET", "POST"] });
    expect((await connections.resolve(SCOPE, "tracker"))?.headers).toEqual({ Authorization: "Bearer s3cret", "X-Team": "ops" });
    expect(JSON.stringify(moved)).not.toContain("s3cret");

    const dropped = await gateway.httpConnectionUpdate("tracker", { headerNames: ["Authorization"] });
    expect(dropped.headerNames).toEqual(["Authorization"]);
    expect((await connections.resolve(SCOPE, "tracker"))?.headers).toEqual({ Authorization: "Bearer s3cret" });

    // A new name has no value, and only a person gives it one.
    const added = await refusal(gateway.httpConnectionUpdate("tracker", { headerNames: ["Authorization", "X-New"] }));
    expect(added).toMatchObject({ code: "CONNECTION_INVALID", details: { problems: [expect.objectContaining({ code: "CONNECTION_HEADER_VALUE_REQUIRED" })] } });
    expect((await connections.resolve(SCOPE, "tracker"))?.headers).toEqual({ Authorization: "Bearer s3cret" });
    expect((await refusal(gateway.httpConnectionUpdate("missing", {}))).code).toBe("CONNECTION_NOT_FOUND");
    expect(made.id).toBe(dropped.id);
  });

  it("[TC-PDMCP-075] plans a delete without deleting, then deletes it", async () => {
    const { gateway, connections } = setup();
    await connections.create(SCOPE, { name: "tracker", baseUrl: "https://tracker.example/api", methods: ["GET"], headers: [{ name: "Authorization", value: "Bearer s3cret" }] } as never, null);
    const plan = await gateway.httpConnectionDeletePlan("tracker");
    expect(plan.retryWith).toEqual({ name: "tracker", confirm: true });
    expect(plan.willDestroy).toContainEqual(expect.objectContaining({ type: "saved-header-value", count: 1 }));
    expect(await connections.list(SCOPE)).toHaveLength(1);
    expect(await gateway.httpConnectionDelete("tracker")).toMatchObject({ name: "tracker" });
    expect(await connections.list(SCOPE)).toEqual([]);
  });

  it("[TC-PDMCP-109] defines a GitHub or Jira tracker connection, and a change of kind drops the old kind's settings", async () => {
    const { gateway, connections } = setup();
    const jira = await gateway.httpConnectionCreate({ name: "jira", baseUrl: "https://api.atlassian.com/ex/jira/c-1", methods: ["GET", "POST", "PUT"], kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net" });
    expect(jira).toMatchObject({ kind: "jira", deployment: "cloud", siteUrl: "https://acme.atlassian.net", headerNames: [] });
    // Jira without a deployment, or GitHub without DELETE, is what the settings form refuses too.
    expect((await refusal(gateway.httpConnectionCreate({ name: "j2", baseUrl: "https://acme.atlassian.net", methods: ["GET", "POST", "PUT"], kind: "jira" }))).details).toMatchObject({ problems: [{ field: "deployment", code: "CONNECTION_DEPLOYMENT_REQUIRED" }] });
    expect((await refusal(gateway.httpConnectionCreate({ name: "gh", baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH"], kind: "github" }))).details).toMatchObject({ problems: [{ field: "methods", code: "CONNECTION_METHODS_TRACKER" }] });
    // Same connection, another tracker: the Jira settings go with the old kind instead of being refused.
    const github = await gateway.httpConnectionUpdate("jira", { baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github" });
    expect(github).toMatchObject({ kind: "github", deployment: null, siteUrl: null });
    expect((await connections.resolve(SCOPE, "jira"))?.kind).toBe("github");
  });

  it("[TC-PDMCP-075] is the admin tier's, as the route is a fleet administrator's", async () => {
    const { gateway } = setup({ tier: "operate" });
    expect((await refusal(gateway.httpConnectionCreate({ name: "tracker", baseUrl: "https://tracker.example", methods: ["GET"] }))).code).toBe("MCP_TIER_INSUFFICIENT");
    expect((await refusal(gateway.httpConnectionDelete("tracker"))).code).toBe("MCP_TIER_INSUFFICIENT");
  });
});

describe("[TC-PDMCP-076] notification targets and rules, without their secrets", () => {
  it("[TC-PDMCP-076] lists targets with which secrets are stored and never what they are, and each channel's settings", async () => {
    const { gateway } = setup();
    const { targets, channels } = await gateway.notifyTargets();
    expect(targets).toEqual([expect.objectContaining({ id: TARGET, secrets: { botToken: true }, settings: { chatId: "-100", locale: "" } })]);
    expect(targets[0]).not.toHaveProperty("interactive");
    const telegram = channels.find((channel) => channel.type === "telegram");
    expect(telegram?.fields).toContainEqual({ key: "botToken", kind: "secret", required: true, secret: true });
  });

  it("[TC-PDFLOW-585] refuses a notification target name with a NUL or a lone surrogate, in words, and stores nothing", async () => {
    const { gateway, notify } = setup();
    for (const bad of ["ops\u0000", "ops\ud800"]) {
      expect(await refusal(gateway.notifyTargetCreate({ name: bad, channel: "email", settings: { recipients: "ops@example.test" } }))).toMatchObject({ code: "TEXT_NOT_STORABLE" });
      expect((await refusal(gateway.notifyTargetUpdate(TARGET, { name: bad }))).code).toBe("TEXT_NOT_STORABLE");
    }
    expect(notify.createTarget).not.toHaveBeenCalled();
    expect(notify.updateTarget).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-076] refuses a secret setting on create and update, whatever its value, and passes the rest to the service as the token's person", async () => {
    const { gateway, notify, audit } = setup();
    expect(await refusal(gateway.notifyTargetCreate({ name: "ops", channel: "telegram", settings: { chatId: "-1", botToken: "123:abc" } }))).toMatchObject({ code: "NOTIFY_SECRET_NOT_ACCEPTED", details: { secret: ["botToken"] } });
    // Removing one is touching one.
    expect((await refusal(gateway.notifyTargetUpdate(TARGET, { settings: { botToken: null } }))).code).toBe("NOTIFY_SECRET_NOT_ACCEPTED");
    // A key that is a secret in any channel is refused in all of them.
    expect((await refusal(gateway.notifyTargetUpdate(TARGET, { settings: { webhookUrl: "https://hooks.example/x" } }))).code).toBe("NOTIFY_SECRET_NOT_ACCEPTED");
    expect(notify.createTarget).not.toHaveBeenCalled();
    expect(notify.updateTarget).not.toHaveBeenCalled();

    await gateway.notifyTargetCreate({ name: "ops mail", channel: "email", settings: { recipients: "ops@example.test" } });
    expect(notify.createTarget).toHaveBeenCalledWith({ name: "ops mail", channel: "email", settings: { recipients: "ops@example.test" } }, IDENTITY.userId);
    await gateway.notifyTargetUpdate(TARGET, { enabled: false });
    expect(notify.updateTarget).toHaveBeenCalledWith(TARGET, { enabled: false }, IDENTITY.userId);
    expect(JSON.stringify(audit.mock.calls)).not.toContain("123:abc");
  });

  it("[TC-PDMCP-076] plans a target's removal with the rules that go with it, and removes rules without asking", async () => {
    const { gateway, notify } = setup();
    const plan = await gateway.notifyTargetDeletePlan(TARGET);
    expect(plan.willDestroy).toEqual([
      { type: "notify-target", id: TARGET, label: "ops chat" },
      { type: "notify-rule", count: 1, note: "pdmux.host.offline" },
      { type: "stored-secret", count: 1, note: "only a person can set them again" },
    ]);
    expect(notify.deleteTarget).not.toHaveBeenCalled();
    await gateway.notifyTargetDelete(TARGET);
    expect(notify.deleteTarget).toHaveBeenCalledWith(TARGET, IDENTITY.userId);
    expect((await refusal(gateway.notifyTargetDeletePlan("55555555-5555-4555-8555-555555555555"))).code).toBe("TARGET_NOT_FOUND");

    await gateway.notifyRuleCreate({ event: "pdmux.*", targetId: TARGET, minSeverity: "critical" });
    expect(notify.createRule).toHaveBeenCalledWith({ event: "pdmux.*", targetId: TARGET, minSeverity: "critical" }, IDENTITY.userId);
    await gateway.notifyRuleUpdate(RULE, { enabled: false });
    await gateway.notifyRuleDelete(RULE);
    expect(notify.deleteRule).toHaveBeenCalledWith(RULE, IDENTITY.userId);
  });

  it("[TC-PDMCP-076] needs a server administrator for all of it, reading included, as the routes do", async () => {
    const { gateway, notify } = setup({ serverAdmin: false });
    for (const call of [gateway.notifyTargets(), gateway.notifyRules(), gateway.notifyRuleDelete(RULE), gateway.notifyTargetDelete(TARGET)]) {
      expect((await refusal(call)).code).toBe("ADMIN_REQUIRED");
    }
    expect(notify.listTargets).not.toHaveBeenCalled();
    expect(notify.deleteTarget).not.toHaveBeenCalled();
  });
});
