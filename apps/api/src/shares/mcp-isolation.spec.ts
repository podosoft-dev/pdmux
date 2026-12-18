import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import "reflect-metadata";
import type { DataSource } from "typeorm";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { Host } from "../hosts/host.entity";
import { HostService } from "../hosts/host-service.entity";
import { HostsService } from "../hosts/hosts.service";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { McpAuthorityService } from "../mcp/mcp-authority.service";
import type { McpUserIdentity } from "../mcp/user-mcp-keys.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import type { WorkflowEngine } from "../workflows/workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "../workflows/workflow.entity";
import { WorkflowsService } from "../workflows/workflows.service";
import { actor, shareWorld, who } from "./share-world";

/**
 * An MCP token never reaches a host or a workflow shared to its person's team. The gateway is the real one
 * over the real host and workflow services, on the share world's database (real share rows); only what lies
 * past the scope check (an agent, a terminal) is a recorder that refuses a foreign scope as the real one does.
 */

let world: Awaited<ReturnType<typeof shareWorld>>;
let sharedHost = "";
let memberHost = "";
let sharedWorkflow = "";
const reached: string[] = [];
const createRun = mock(async () => { throw new Error("no run may start"); });

beforeEach(async () => {
  reached.length = 0;
  createRun.mockClear();
  world = await shareWorld();
  sharedHost = await world.host("personal:owner", "owner-box");
  memberHost = await world.host("personal:member", "member-box");
  sharedWorkflow = await world.workflow("personal:owner", "owner-flow");
  await world.shares.create(who("owner"), actor("owner"), { resourceType: "host", hostId: sharedHost, teamId: "t1", level: "operate", confirmOperate: true });
  await world.shares.create(who("owner"), actor("owner"), { resourceType: "workflow", workflowId: sharedWorkflow, teamId: "t1", level: "run" });
  // The share is live for a signed-in member: what the token must not see is really there.
  expect((await world.access.host(who("member"), sharedHost, "operate")).level).toBe("operate");
});
afterEach(async () => world.close());

function gateway(organizationId: string): ApiFleetGateway {
  const db = world.db;
  const hosts = new HostsService(db.getRepository(Host), db.getRepository(HostService), db.getRepository(HostGitRoot), new FleetSettingsService(db.getRepository(FleetSetting)), fakeAgentReleases(), db);
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
  const workflows = new WorkflowsService(repos, { applySchedule: async () => undefined, createRun } as unknown as WorkflowEngine);
  // The sibling services take the scope and find the host in it first, as the real ones do (`hosts.get`);
  // only past that do they count as reached. Metrics are scope-free: the gateway checks before it asks.
  const past = (what: string) => mock(async (scope: string, hostId: unknown) => {
    await hosts.get(scope, String(hostId));
    reached.push(what);
    return [];
  });
  const scopeFree = (what: string) => mock(async () => {
    reached.push(what);
    return [];
  });
  const identity: McpUserIdentity = {
    keyId: "tok-member", userId: "member", organizationId, tier: "admin", effectiveTier: "admin", keyName: "laptop", canApprove: false, credential: "mcp-token",
  } as McpUserIdentity;
  return new ApiFleetGateway(identity, {
    hosts,
    hostServices: { list: past("services") } as never,
    metrics: { series: scopeFree("metrics"), latest: scopeFree("metrics") } as never,
    git: { listRepos: past("repos") } as never,
    enrollments: { create: past("enrollment"), current: past("enrollment"), latest: past("enrollment") } as never,
    exec: { run: past("exec") } as never,
    updates: { request: past("update"), status: past("update") } as never,
    origin: "http://localhost:5001",
    scopeLabel: "member",
    audit: () => undefined,
    workflows: { service: workflows, enabled: async () => true, programs: { catalog: async () => [] }, connections: { list: async () => [] }, nameOf: async () => "member name" } as never,
  });
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return "answered";
}

describe("MCP tokens never reach a team share", () => {
  it("[TC-PDTEAM-067] the host list has no shared host, and every host tool answers a shared id as no such host", async () => {
    for (const scope of ["personal:member", "org-1"]) {
      const tools = gateway(scope);
      const listed = (await tools.listHosts({})).map((host) => host.id);
      expect(listed).not.toContain(sharedHost);
      if (scope === "personal:member") expect(listed).toEqual([memberHost]);
      for (const call of [
        () => tools.detail(sharedHost),
        () => tools.metrics(sharedHost, 3_600, false),
        () => tools.sessions(sharedHost),
        () => tools.services(sharedHost),
        () => tools.repos(sharedHost),
        () => tools.run(sharedHost, { command: "id", args: [] }),
        () => tools.updateHost(sharedHost, { label: "mine now" }),
        () => tools.deleteHost(sharedHost),
      ]) {
        expect(await code(call())).toBe("HOST_NOT_FOUND");
      }
    }
    expect(reached).toEqual([]);
    expect((await world.db.query(`SELECT "label", "organizationId" FROM "hosts" WHERE "id" = ?`, [sharedHost]))[0]).toEqual({ label: "owner-box", organizationId: "personal:owner" });
  });

  it("[TC-PDTEAM-068] the workflow tools answer a shared workflow as no such workflow, and no run starts", async () => {
    const tools = gateway("personal:member");
    expect(((await tools.workflowsList()) as { workflows: { id: string }[] }).workflows.map((workflow) => workflow.id)).toEqual([]);
    expect(await code(tools.workflowGet(sharedWorkflow))).toBe("WORKFLOW_NOT_FOUND");
    expect(await code(tools.workflowExport(sharedWorkflow))).toBe("WORKFLOW_NOT_FOUND");
    expect(await code(tools.workflowRunStart(sharedWorkflow, {}))).toBe("WORKFLOW_NOT_FOUND");
    expect(createRun).not.toHaveBeenCalled();
    expect(await world.db.getRepository(WorkflowRun).count()).toBe(0);
  });

  it("[TC-PDTEAM-069] the token's authority reads no share: the same answer before a share, after it and past the cache", async () => {
    const seen: string[] = [];
    // The authority's raw reads are PostgreSQL's ($1); the share world is SQLite (?).
    const db = { query: (sql: string, params: unknown[]) => { seen.push(sql); return world.db.query(sql.replace(/\$\d+/g, "?"), params); } } as unknown as DataSource;
    const ask = async (authority: McpAuthorityService) => [await authority.ceilingFor("member", "personal:owner"), await authority.ceilingFor("member", "personal:member")];

    await world.shares.revoke(who("owner"), actor("owner"), (await world.rows()).find((row) => row.resourceType === "host")!.id);
    const before = await ask(new McpAuthorityService(db));
    await world.shares.create(who("owner"), actor("owner"), { resourceType: "host", hostId: sharedHost, teamId: "t1", level: "operate", confirmOperate: true });
    const cached = new McpAuthorityService(db);
    const after = await ask(cached);
    const later = Date.now() + 4_000;
    const clock = spyOn(Date, "now").mockReturnValue(later);
    try {
      expect(await ask(cached)).toEqual(before);
    } finally {
      clock.mockRestore();
    }
    expect(before).toEqual([null, "admin"]);
    expect(after).toEqual(before);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((sql) => /resource_shares|teamMember/i.test(sql))).toEqual([]);
  });
});
