import { afterEach, describe, expect, it, mock } from "bun:test";
import "reflect-metadata";
import type { DataSource } from "typeorm";

import { programCatalog } 
from "../ai-programs/ai-program-profiles";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { AiProgramsService } from "../ai-programs/ai-programs.service";
import { WorkflowAisService } from "../ais/workflow-ais.service";
import { restAi } from "../automation/ai-rest";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { AppException } from "../common/app-exception";
import { FakeRepository } from "../testing/fake-repository";
import { engineFlow } from "../workflows/engine.fixture";
import { cleanFixtures, fixture, ORG } from "../workflows/workflow-http.fixture";
import { ApiFleetGateway, type FleetAdminTools, type FleetWorkflowTools } from "./fleet-gateway";
import { McpAuthorityService } from "./mcp-authority.service";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * The AI program and AI tools over the services their settings pages call, so a limit, a taken name or a use
 * is the server's own answer.
 */

afterEach(cleanFixtures);

const HOST = "11111111-1111-4111-8111-111111111111";
const TEAM = "org-a";
const CLI = { id: "tool", label: "Tool", command: "tool" };

/** The person's standing: a server `user` or `admin`, and a member of `TEAM`. */
function authRows(userId: string, role: string): DataSource {
  return {
    query: async (sql: string, [asked, organizationId]: unknown[]) => {
      if (asked !== userId) return [];
      if (sql.includes('FROM "user"')) return [{ role, banned: false, banExpires: null }];
      return organizationId === TEAM ? [{ one: 1 }] : [];
    },
  } as unknown as DataSource;
}

async function setup(options: { tier?: McpUserIdentity["effectiveTier"]; scope?: string; role?: string } = {}) {
  const f = await fixture();
  const programs = new AiProgramsService(new FakeRepository<AiProgram>().asRepository());
  const authority = new McpAuthorityService(authRows("owner", options.role ?? "admin"));
  const admin = { programs, assertMayManageFleet: (key) => authority.assertMayManageFleet(key) } satisfies Partial<FleetAdminTools> as unknown as FleetAdminTools;
  const slots = new AutomationSlots(f.db, f.db.getRepository(AutomationSlot));
  const ais = new WorkflowAisService(f.db, async () => programCatalog([]), slots);
  const workflows = { service: f.service, programs, ais, installs: null } as unknown as FleetWorkflowTools;
  const audit = mock();
  const tier = options.tier ?? "admin";
  const identity: McpUserIdentity = { keyId: "tok-1", userId: "owner", organizationId: options.scope ?? ORG, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
  const hosts = { list: async () => [] };
  const gateway = new ApiFleetGateway(identity, { audit, admin, workflows, hosts, origin: "https://pdmux.example.test", scopeLabel: "my fleet" } as never);
  /** A workflow whose step names the AI. */
  const naming = (ai: string) => f.service.create(ORG, { id: "owner", name: "Owner", canManage: true, person: true }, engineFlow([{ id: "pick", type: "session.pick", config: { want: "shell", ai } }], [["start", "pick"]]));
  return { f, gateway, programs, slots, audit, naming };
}

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "accepted", (error: unknown) => (error instanceof AppException ? error.code : String((error as { code?: unknown }).code)));
const actions = (audit: ReturnType<typeof mock>): string[] => audit.mock.calls.map(([row]) => (row as { tool: string }).tool);
const listed = async (gateway: ApiFleetGateway) => ((await gateway.ais()) as { ais: Array<{ key: string; enabled: boolean; label: string; spec: Record<string, unknown>; resting: unknown }> }).ais;

describe("[TC-PDMCP-271] a program is defined as the settings page defines it", () => {
  it("[TC-PDMCP-271] stores it in the token's organization with blanks dropped", async () => {
    const { gateway, programs } = await setup();
    await gateway.aiProgramCreate({ ...CLI, models: [" large ", ""] });
    expect((await programs.specs(ORG)).map((spec) => [spec.id, spec.command, spec.models])).toEqual([["tool", "tool", ["large"]]]);
    expect(await programs.specs(TEAM)).toEqual([]);
  });
});

describe("[TC-PDMCP-272] the list holds the definitions as saved", () => {
  it("[TC-PDMCP-272] gives the organization's own beside the catalog", async () => {
    const { gateway, programs } = await setup({ tier: "read" });
    await programs.create(ORG, CLI as never);
    const answer = (await gateway.aiPrograms()) as { programs: Array<{ id: string }>; defined: Array<Record<string, unknown>> };
    expect(JSON.stringify(answer.defined)).toBe(JSON.stringify(await programs.specs(ORG)));
    expect(answer.programs.map((program) => program.id)).toContain("tool");
  });
});

describe("[TC-PDMCP-273] an update changes what it names", () => {
  it("[TC-PDMCP-273] keeps the other fields and the id", async () => {
    const { gateway, programs } = await setup();
    await gateway.aiProgramCreate({ ...CLI, models: ["large"], planArgs: ["--plan"] });
    await gateway.aiProgramUpdate("tool", { label: "Better", planArgs: [] });
    expect((await programs.specs(ORG))[0]).toMatchObject({ id: "tool", label: "Better", command: "tool", models: ["large"], planArgs: [] });
  });
});

describe("[TC-PDMCP-274] deleting answers with what is gone", () => {
  it("[TC-PDMCP-274] returns the definition, and refuses one that is not there", async () => {
    const { gateway, programs } = await setup();
    await gateway.aiProgramCreate(CLI);
    const before = (await programs.specs(ORG))[0];
    expect(await gateway.aiProgramDelete("tool")).toEqual({ deleted: before! });
    expect(await programs.specs(ORG)).toEqual([]);
    expect(await codeOf(gateway.aiProgramDelete("tool"))).toBe("AI_PROGRAM_NOT_FOUND");
    expect(await codeOf(gateway.aiProgramUpdate("tool", { label: "x" }))).toBe("AI_PROGRAM_NOT_FOUND");
  });
});

describe("[TC-PDMCP-275] who may not change the settings page defines no program", () => {
  it.each([
    [{ tier: "read" as const }, "MCP_TIER_INSUFFICIENT"],
    [{ tier: "operate" as const }, "MCP_TIER_INSUFFICIENT"],
    [{ scope: TEAM, role: "user" }, "FLEET_ADMIN_REQUIRED"],
  ])("[TC-PDMCP-275] refuses %p", async (options, code) => {
    const { gateway, programs } = await setup(options);
    const scope = "scope" in options ? options.scope : ORG;
    await programs.create(scope, { ...CLI, id: "kept" } as never);
    for (const work of [gateway.aiProgramCreate(CLI), gateway.aiProgramUpdate("kept", { label: "x" }), gateway.aiProgramDelete("kept")]) {
      expect(await codeOf(work)).toBe(code);
    }
    expect((await programs.specs(scope)).map((spec) => [spec.id, spec.label])).toEqual([["kept", "Tool"]]);
  });
});

describe("[TC-PDMCP-276] the route's refusals come back by name", () => {
  it("[TC-PDMCP-276] a taken id, a pattern it cannot take, and the limit", async () => {
    const { gateway, programs } = await setup();
    await gateway.aiProgramCreate(CLI);
    expect(await codeOf(gateway.aiProgramCreate(CLI))).toBe("AI_PROGRAM_ID_TAKEN");
    expect(await codeOf(gateway.aiProgramCreate({ ...CLI, id: "other", readyPattern: "x".repeat(600) }))).toBe("AI_PROGRAM_INVALID");
    expect(await codeOf(gateway.aiProgramUpdate("tool", { busyPattern: "x".repeat(600) }))).toBe("AI_PROGRAM_INVALID");
    for (let n = 0; (await programs.specs(ORG)).length < 16 && n < 16; n++) {
      if ((await codeOf(programs.create(ORG, { ...CLI, id: `tool-${n}` } as never))) !== "accepted") break;
    }
    expect(await codeOf(gateway.aiProgramCreate({ ...CLI, id: "one-more" }))).toBe("AI_PROGRAM_LIMIT");
  });
});

describe("[TC-PDMCP-277] program changes are on the trail", () => {
  it("[TC-PDMCP-277] audits create, update and delete", async () => {
    const { gateway, audit } = await setup();
    await gateway.aiProgramCreate(CLI);
    await gateway.aiProgramUpdate("tool", { label: "Better" });
    await gateway.aiProgramDelete("tool");
    expect(actions(audit)).toEqual(["ai_program_create", "ai_program_update", "ai_program_delete"]);
  });
});

describe("[TC-PDMCP-278] an AI made here is the list's", () => {
  it("[TC-PDMCP-278] shows the AI and the list that holds it", async () => {
    const { gateway } = await setup();
    await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } });
    await gateway.aiCreate({ key: "all", kind: "list", label: "All", spec: { members: ["top"] } });
    expect((await listed(gateway)).map((ai) => ai.key)).toEqual(["all", "top"]);
  });
});

describe("[TC-PDMCP-279] an AI update changes what it names, at the revision read", () => {
  it("[TC-PDMCP-279] keeps the rest and refuses an old revision", async () => {
    const { gateway } = await setup();
    await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude", model: "opus" } });
    await gateway.aiUpdate("top", { label: "Best", revision: 1 }, false);
    expect((await listed(gateway))[0]).toMatchObject({ label: "Best", spec: { program: "claude", model: "opus" } });
    expect(await codeOf(gateway.aiUpdate("top", { label: "Mine", revision: 1 }, false))).toBe("AI_CHANGED");
    expect((await listed(gateway))[0]?.label).toBe("Best");
  });
});

describe("[TC-PDMCP-280] switching off or deleting what is used says who uses it", () => {
  it("[TC-PDMCP-280] plans with the users and changes nothing until confirmed", async () => {
    const { gateway, naming } = await setup();
    await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } });
    await naming("top");
    const off = await gateway.aiUpdatePlan("top", { enabled: false });
    expect(off?.willDestroy.map((item) => item.type)).toEqual(["workflow"]);
    expect(off?.retryWith).toEqual({ key: "top", enabled: false, confirm: true });
    const gone = await gateway.aiDeletePlan("top");
    expect(gone).toMatchObject({ reversible: false, retryWith: { key: "top", confirm: true } });
    expect((await listed(gateway))[0]).toMatchObject({ enabled: true });
    expect(await codeOf(gateway.aiUpdate("top", { enabled: false }, false))).toBe("AI_IN_USE");
    expect(await codeOf(gateway.aiDelete("top", false))).toBe("AI_IN_USE");
    await gateway.aiUpdate("top", { enabled: false }, true);
    expect((await listed(gateway))[0]).toMatchObject({ enabled: false });
    await gateway.aiDelete("top", true);
    expect(await listed(gateway)).toEqual([]);
  });
});

describe("[TC-PDMCP-281] an unused AI goes at once, and leaves its lists", () => {
  it("[TC-PDMCP-281] asks nothing for an unused one and takes a deleted one out of a list", async () => {
    const { gateway } = await setup();
    await gateway.aiCreate({ key: "spare", kind: "ai", label: "Spare", spec: { program: "claude" } });
    expect(await gateway.aiDeletePlan("spare")).toBeNull();
    expect(await gateway.aiUpdatePlan("spare", { enabled: false })).toBeNull();
    await gateway.aiDelete("spare", false);
    await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } });
    await gateway.aiCreate({ key: "all", kind: "list", label: "All", spec: { members: ["top"] } });
    expect((await gateway.aiDeletePlan("top"))?.willDestroy.map((item) => item.type)).toEqual(["ai-list"]);
    expect(await gateway.aiDelete("top", true)).toMatchObject({ key: "top", lists: ["all"] });
    expect((await listed(gateway)).map((ai) => [ai.key, ai.spec.members])).toEqual([["all", []]]);
  });
});

describe("[TC-PDMCP-282] a resting AI can be used again", () => {
  it("[TC-PDMCP-282] ends the rest a failure started", async () => {
    const { gateway, slots } = await setup();
    const { ai } = (await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } })) as { ai: { id: string } };
    await restAi(slots, { aiId: ai.id, organizationId: ORG, hostId: HOST, runId: HOST, why: "start-failed" }, Date.now());
    expect((await listed(gateway))[0]?.resting).not.toBeNull();
    expect(await gateway.aiRested("top")).toMatchObject({ key: "top", hosts: 1 });
    expect((await listed(gateway))[0]?.resting).toBeNull();
  });
});

describe("[TC-PDMCP-283] who may not change the settings page changes no AI", () => {
  it.each([
    [{ tier: "read" as const }, "MCP_TIER_INSUFFICIENT"],
    [{ tier: "operate" as const }, "MCP_TIER_INSUFFICIENT"],
    [{ scope: TEAM, role: "user" }, "FLEET_ADMIN_REQUIRED"],
  ])("[TC-PDMCP-283] refuses %p", async (options, code) => {
    const { gateway } = await setup(options);
    const made = gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } });
    for (const work of [made, gateway.aiUpdate("top", {}, false), gateway.aiDelete("top", true), gateway.aiRested("top"), gateway.aiDeletePlan("top")]) {
      expect(await codeOf(work)).toBe(code);
    }
    expect(await listed(gateway)).toEqual([]);
  });
});

describe("[TC-PDMCP-284] AI changes are on the trail", () => {
  it("[TC-PDMCP-284] audits create, update, rest and delete with what was there", async () => {
    const { gateway, audit } = await setup();
    await gateway.aiCreate({ key: "top", kind: "ai", label: "Top", spec: { program: "claude" } });
    await gateway.aiUpdate("top", { label: "Best" }, false);
    await gateway.aiRested("top");
    await gateway.aiDelete("top", false);
    expect(actions(audit)).toEqual(["ai_create", "ai_update", "ai_rested", "ai_delete"]);
    expect(audit.mock.calls[1]?.[0]).toMatchObject({ metadata: { before: { label: "Top" }, after: { label: "Best" } } });
  });
});

describe("[TC-PDMCP-306] a name the database cannot hold is refused", () => {
  it.each(["a\u0000", "\ud83d"])("[TC-PDMCP-306] stores no program and no AI named %p", async (bad) => {
    const { gateway, programs } = await setup();
    expect(await codeOf(gateway.aiProgramCreate({ ...CLI, label: bad }))).toBe("TEXT_NOT_STORABLE");
    expect(await codeOf(gateway.aiCreate({ key: "top", kind: "ai", label: bad, spec: { program: "claude" } }))).not.toBe("accepted");
    expect([await programs.specs(ORG), await listed(gateway)]).toEqual([[], []]);
  });
});
