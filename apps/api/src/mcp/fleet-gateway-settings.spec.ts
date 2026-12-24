import { describe, expect, it, mock } from "bun:test";
import "reflect-metadata";
import type { FleetSettingsChange } from "@pdmux/mcp";
import type { DataSource } from "typeorm";

import { AppException } from "../common/app-exception";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { FakeRepository } from "../testing/fake-repository";
import { ApiFleetGateway, type FleetAdminTools } from "./fleet-gateway";
import { McpAuthorityService } from "./mcp-authority.service";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * `fleet_settings_get` and `fleet_settings_set` over the real settings service and the real guard of
 * `PUT /fleet/settings`, so what is refused and what is stored are the server's own.
 */

const SCOPE = "org-a";
const USER = "user-1";

/** The two tables a person's standing is read from: a member of `SCOPE`, with this server role. */
function authRows(role: string): DataSource {
  return {
    query: async (sql: string, [userId, organizationId]: unknown[]) => {
      if (userId !== USER) return [];
      if (sql.includes('FROM "user"')) return [{ role, banned: false, banExpires: null }];
      return organizationId === SCOPE ? [{ one: 1 }] : [];
    },
  } as unknown as DataSource;
}

function setup(options: { tier?: McpUserIdentity["effectiveTier"]; role?: string } = {}) {
  const store = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const authority = new McpAuthorityService(authRows(options.role ?? "admin"));
  const admin = {
    fleetSettings: store,
    assertMayManageFleet: (key) => authority.assertMayManageFleet(key),
  } satisfies Partial<FleetAdminTools> as unknown as FleetAdminTools;
  const audit = mock();
  const tier = options.tier ?? "admin";
  const identity: McpUserIdentity = { keyId: "tok-1", userId: USER, organizationId: SCOPE, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
  const gateway = new ApiFleetGateway(identity, { audit, admin, origin: "https://pdmux.example.test", scopeLabel: "my fleet" } as never);
  return { gateway, store, audit };
}

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "accepted", (error: unknown) => (error instanceof AppException ? error.code : String((error as { code?: unknown }).code)));

describe("[TC-PDMCP-262] the fleet settings are read as the settings page reads them", () => {
  it.each(["read", "operate", "admin"] as const)("[TC-PDMCP-262] gives the %s tier every setting, and audits nothing", async (tier) => {
    const { gateway, store, audit } = setup({ tier });
    await store.update(SCOPE, { heartbeatSec: 7, gitRoots: ["~/code"] });
    expect(await gateway.fleetSettings()).toEqual(await store.resolve(SCOPE));
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("[TC-PDMCP-263] a change keeps what it does not name", () => {
  it("[TC-PDMCP-263] stores the given settings and leaves the rest", async () => {
    const { gateway, store } = setup();
    await store.update(SCOPE, { heartbeatSec: 7, gitLimit: 50, agentHooks: false });
    const saved = await gateway.fleetSettingsSet({ gitLimit: 100, gitRoots: ["~/work"] });
    expect(saved).toEqual(await store.resolve(SCOPE));
    expect([saved.heartbeatSec, saved.gitLimit, saved.gitRoots, saved.agentHooks]).toEqual([7, 100, ["~/work"], false]);
  });
});

describe("[TC-PDMCP-264] who may not save the settings page may not save here", () => {
  it.each(["read", "operate"] as const)("[TC-PDMCP-264] refuses the %s tier and stores nothing", async (tier) => {
    const { gateway, store } = setup({ tier });
    expect(await codeOf(gateway.fleetSettingsSet({ heartbeatSec: 9 }))).toBe("MCP_TIER_INSUFFICIENT");
    expect((await store.resolve(SCOPE)).heartbeatSec).not.toBe(9);
  });

  it("[TC-PDMCP-264] refuses a member whose key holds the admin tier", async () => {
    const { gateway, store } = setup({ role: "user" });
    expect(await codeOf(gateway.fleetSettingsSet({ heartbeatSec: 9 }))).toBe("FLEET_ADMIN_REQUIRED");
    expect(await codeOf(gateway.fleetSettingsSetPlan({ metricRetentionDays: 1 }))).toBe("FLEET_ADMIN_REQUIRED");
    expect((await store.resolve(SCOPE)).heartbeatSec).not.toBe(9);
  });
});

describe("[TC-PDMCP-265] a token does not switch fleet-wide tokens", () => {
  it.each([true, false])("[TC-PDMCP-265] refuses mcpUserTokens: %p with the whole change", async (value) => {
    const { gateway, store } = setup();
    const before = await store.resolve(SCOPE);
    expect(await codeOf(gateway.fleetSettingsSet({ mcpUserTokens: value, heartbeatSec: 9 }))).toBe("MCP_FLAG_LOCKED");
    expect(await codeOf(gateway.fleetSettingsSetPlan({ mcpUserTokens: value }))).toBe("MCP_FLAG_LOCKED");
    expect(await store.resolve(SCOPE)).toEqual(before);
  });
});

describe("[TC-PDMCP-266] what the settings route refuses is refused", () => {
  it.each([
    [{ heartbeatSec: 0 }, "VALIDATION_ERROR"],
    [{ workflowRunsPerOwner: 51 }, "VALIDATION_ERROR"],
    [{ nothingSuch: 1 }, "VALIDATION_ERROR"],
    [{}, "VALIDATION_ERROR"],
    [{ gitRoots: ["a\u0000b"] }, "TEXT_NOT_STORABLE"],
  ])("[TC-PDMCP-266] refuses %p and stores nothing", async (change, code) => {
    const { gateway, store } = setup();
    const before = await store.resolve(SCOPE);
    // Cast on purpose: these are what the type refuses and a client can still send.
    expect(await codeOf(gateway.fleetSettingsSet(change as FleetSettingsChange))).toBe(code);
    expect(await store.resolve(SCOPE)).toEqual(before);
  });
});

describe("[TC-PDMCP-267] turning host removal on or shortening it is planned first", () => {
  it("[TC-PDMCP-267] says hosts would be deleted, and changes nothing", async () => {
    const { gateway, store } = setup();
    const on = await gateway.fleetSettingsSetPlan({ staleHostRetentionDays: 30 });
    expect(on?.willDestroy.map((item) => item.type)).toEqual(["host"]);
    expect(on).toMatchObject({ reversible: false, retryWith: { staleHostRetentionDays: 30, confirm: true } });
    expect((await store.resolve(SCOPE)).staleHostRetentionDays).toBe(0);
    await store.update(SCOPE, { staleHostRetentionDays: 30 });
    expect((await gateway.fleetSettingsSetPlan({ staleHostRetentionDays: 7 }))?.willDestroy).toHaveLength(1);
    // Longer, the same, and off delete nothing.
    for (const days of [90, 30, 0]) expect(await gateway.fleetSettingsSetPlan({ staleHostRetentionDays: days })).toBeNull();
  });
});

describe("[TC-PDMCP-268] a shorter retention is planned first", () => {
  it.each([
    ["metricRetentionDays", "metric-history"],
    ["sessionNoteRetentionDays", "session-note"],
    ["workflowQuietRunRetentionDays", "workflow-run"],
  ] as const)("[TC-PDMCP-268] says what %s would delete, and changes nothing", async (name, type) => {
    const { gateway, store } = setup();
    await store.update(SCOPE, { [name]: 20 });
    const plan = await gateway.fleetSettingsSetPlan({ [name]: 2 });
    expect(plan?.willDestroy.map((item) => item.type)).toEqual([type]);
    expect((await store.resolve(SCOPE))[name]).toBe(20);
    expect(await gateway.fleetSettingsSetPlan({ [name]: 25 })).toBeNull();
  });
});

describe("[TC-PDMCP-269] switching automatic agent updates on is planned first", () => {
  it("[TC-PDMCP-269] asks only when it goes from off to on", async () => {
    const { gateway, store } = setup();
    expect(await gateway.fleetSettingsSetPlan({ agentAutoUpdate: true })).toBeNull();
    await store.update(SCOPE, { agentAutoUpdate: false });
    expect((await gateway.fleetSettingsSetPlan({ agentAutoUpdate: true }))?.willDestroy.map((item) => item.type)).toEqual(["agent-version"]);
    expect((await store.resolve(SCOPE)).agentAutoUpdate).toBe(false);
    expect(await gateway.fleetSettingsSetPlan({ agentAutoUpdate: false })).toBeNull();
  });
});

describe("[TC-PDMCP-270] changes, plans and refusals are on the trail", () => {
  it("[TC-PDMCP-270] audits each under the tool's name", async () => {
    const { gateway, audit } = setup();
    await gateway.fleetSettingsSet({ heartbeatSec: 9 });
    await gateway.fleetSettingsSetPlan({ staleHostRetentionDays: 5 });
    await codeOf(gateway.fleetSettingsSet({ mcpUserTokens: true }));
    const rows = audit.mock.calls.map(([row]) => row as { tool: string; metadata: Record<string, unknown> });
    expect(rows.map((row) => row.tool)).toEqual(["fleet_settings_set", "fleet_settings_set", "fleet_settings_set"]);
    expect(rows[0]?.metadata).toMatchObject({ fields: ["heartbeatSec"], settings: { heartbeatSec: 9 } });
    expect(rows[1]?.metadata).toMatchObject({ dryRun: true, confirmed: false });
    expect(rows[2]?.metadata).toEqual({ refused: "MCP_FLAG_LOCKED" });
  });

  it("[TC-PDMCP-270] audits a person refused by the settings guard", async () => {
    const { gateway, audit } = setup({ role: "user" });
    await codeOf(gateway.fleetSettingsSet({ heartbeatSec: 9 }));
    expect(audit).toHaveBeenCalledWith({ tool: "fleet_settings_set", metadata: { refused: "FLEET_ADMIN_REQUIRED" } });
  });
});
