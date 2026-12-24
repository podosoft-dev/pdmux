import { afterEach, describe, expect, it, mock } from "bun:test";
import "reflect-metadata";

import { LiveOutputs } from "../agents/live-output";
import { AppException } from "../common/app-exception";
import { engineFlow } from "../workflows/engine.fixture";
import { WorkflowRun, WorkflowStep } from "../workflows/workflow.entity";
import { cleanFixtures, fixture, ORG, type Fixture } from "../workflows/workflow-http.fixture";
import { ApiFleetGateway, type FleetWorkflowTools } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/** A running command's output, a run's clean-up and the lock groups, over the workflow service the routes use. */

afterEach(cleanFixtures);

const HOST = "11111111-1111-4111-8111-111111111111";
const COMMAND = "command-1";

async function setup() {
  const f = await fixture();
  const live = new LiveOutputs();
  const registry = { isConnected: () => true, commandAbility: () => undefined };
  const audit = mock();
  const as = (tier: McpUserIdentity["effectiveTier"], userId = "owner", organizationId = ORG) => {
    const identity: McpUserIdentity = { keyId: "tok-1", userId, organizationId, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
    const workflows = { service: f.service, enabled: async () => true, nameOf: async () => "Someone", liveOutput: { live, registry } } as unknown as FleetWorkflowTools;
    return new ApiFleetGateway(identity, { audit, workflows, origin: "https://pdmux.example.test", scopeLabel: "my fleet" } as never);
  };
  const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true, person: true }, engineFlow([], [], { concurrency: { group: "release", mode: "exclusive" } }), { enabled: true });
  const run = await f.service.runManual(ORG, workflow.id, { id: "owner", name: "Owner", canManage: true, person: true }, {});
  return { f, as, live, audit, runId: run.id };
}

/** A step of the run that runs a command on a host now. */
async function running(f: Fixture, runId: string): Promise<string> {
  const steps = f.db.getRepository(WorkflowStep);
  const id = crypto.randomUUID();
  await steps.insert({ id, runId, organizationId: ORG, nodeId: "build", nodeType: "host.exec", status: "running", attempt: 1, wakes: 0, hostId: HOST, dispatchId: COMMAND });
  return id;
}

const cleaning = (f: Fixture, runId: string) => f.db.getRepository(WorkflowRun).update({ id: runId }, { cleanupStatus: "running" });
const cleanupOf = async (f: Fixture, runId: string) => (await f.db.getRepository(WorkflowRun).findOneByOrFail({ id: runId })).cleanupStatus;
const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "accepted", (error: unknown) => (error instanceof AppException ? error.code : String((error as { code?: unknown }).code)));

describe("[TC-PDMCP-297] what a running command printed", () => {
  it("[TC-PDMCP-297] is given as the run page gets it, and not again when unchanged", async () => {
    const { f, as, live, runId } = await setup();
    const stepId = await running(f, runId);
    live.begin(COMMAND, HOST, stepId, true);
    await live.take(HOST, { commandId: COMMAND, seq: 0, stdout: "building\n", stderr: "", stdoutCut: false, stderrCut: false } as never);
    const first = (await as("operate").workflowStepOutput(runId, stepId)).output;
    expect(first).toMatchObject({ state: "live", connected: true, stdout: [{ text: "building\n" }] });
    expect((await as("operate").workflowStepOutput(runId, stepId, first.version!)).output).toMatchObject({ unchanged: true });
    expect(await codeOf(as("operate", "owner", "org-b").workflowStepOutput(runId, stepId))).toBe("RUN_NOT_FOUND");
  });
});

describe("[TC-PDMCP-298] a command's output is not for the read tier", () => {
  it("[TC-PDMCP-298] is refused by the gateway too", async () => {
    const { f, as, runId } = await setup();
    const stepId = await running(f, runId);
    expect(await codeOf(as("read").workflowStepOutput(runId, stepId))).toBe("MCP_TIER_INSUFFICIENT");
  });
});

describe("[TC-PDMCP-299] stopping a clean-up is planned first", () => {
  it("[TC-PDMCP-299] says what would stop, and stops it once confirmed", async () => {
    const { f, as, runId } = await setup();
    await cleaning(f, runId);
    expect(await as("operate").workflowCleanupStopPlan(runId)).toMatchObject({ reversible: false, retryWith: { runId, confirm: true }, willDestroy: [{ type: "cleanup", id: runId }] });
    expect(await cleanupOf(f, runId)).toBe("running");
    await as("operate").workflowCleanupStop(runId);
    expect(await cleanupOf(f, runId)).toBe("cancelled");
  });
});

describe("[TC-PDMCP-300] another person's clean-up is an administrator's to stop", () => {
  it("[TC-PDMCP-300] refuses the operate tier, both the plan and the stop", async () => {
    const { f, as, runId } = await setup();
    await cleaning(f, runId);
    expect(await codeOf(as("operate", "somebody").workflowCleanupStopPlan(runId))).toBe("WORKFLOW_FORBIDDEN");
    expect(await codeOf(as("operate", "somebody").workflowCleanupStop(runId))).toBe("WORKFLOW_FORBIDDEN");
    expect(await cleanupOf(f, runId)).toBe("running");
    await as("admin", "somebody").workflowCleanupStop(runId);
    expect(await cleanupOf(f, runId)).toBe("cancelled");
  });
});

describe("[TC-PDMCP-301] without a running clean-up there is nothing to stop", () => {
  it("[TC-PDMCP-301] refuses with the route's code", async () => {
    const { as, runId } = await setup();
    expect(await codeOf(as("operate").workflowCleanupStopPlan(runId))).toBe("CLEANUP_NOT_RUNNING");
    expect(await codeOf(as("operate").workflowCleanupStop(runId))).toBe("CLEANUP_NOT_RUNNING");
  });
});

describe("[TC-PDMCP-302] the lock groups of the organization", () => {
  it.each(["read", "operate", "admin"] as const)("[TC-PDMCP-302] are given to the %s tier, its own only", async (tier) => {
    const { f, as } = await setup();
    const { groups } = (await as(tier).workflowGroups()) as { groups: Array<{ name: string }> };
    expect(groups).toEqual((await f.service.lockGroups(ORG)) as never);
    expect(groups.map((group) => group.name)).toEqual(["release"]);
    expect(await as(tier, "owner", "org-b").workflowGroups()).toEqual({ groups: [] });
  });
});

describe("[TC-PDMCP-303] stopping is on the trail, reading is not", () => {
  it("[TC-PDMCP-303] audits the plan and the stop only", async () => {
    const { f, as, audit, runId } = await setup();
    const stepId = await running(f, runId);
    await as("operate").workflowStepOutput(runId, stepId);
    await as("operate").workflowGroups();
    expect(audit).not.toHaveBeenCalled();
    await cleaning(f, runId);
    await as("operate").workflowCleanupStopPlan(runId);
    await as("operate").workflowCleanupStop(runId);
    expect(audit.mock.calls.map(([row]) => (row as { tool: string }).tool)).toEqual(["workflow_cleanup_stop", "workflow_cleanup_stop"]);
  });
});
