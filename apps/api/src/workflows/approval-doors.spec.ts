import { afterEach, describe, expect, it } from "bun:test";

import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion, type WorkflowStepStatus } from "./workflow.entity";
import { at, cleanFixtures, fixture, mcpOf, ORG, withKey, type Fixture } from "./workflow-http.fixture";

afterEach(cleanFixtures);

const OWNER = { id: "owner", name: "Owner", canManage: true };
const GO_HOLD = { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "hold", label: "Hold" }] };

/** start → ask (an approval) → act on `go`, → note on `hold`. */
function gated(name = "Gate later"): Record<string, unknown> {
  return {
    schema: WORKFLOW_SCHEMA, name, inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "ask", type: "approval", config: GO_HOLD, position: at },
      { id: "act", type: "delay", config: { ms: 1_000 }, position: at },
      { id: "note", type: "delay", config: { ms: 1_000 }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "ask", when: "success" }, { id: "e2", from: "ask", to: "act", when: "go" }, { id: "e3", from: "ask", to: "note", when: "hold" }],
  };
}

/** The same workflow without its approval: what a key would save to get past it. */
function ungated(): Record<string, unknown> {
  return {
    schema: WORKFLOW_SCHEMA, name: "Gate later", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "act", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "act", when: "success" }],
  };
}

/** A workflow whose approval grants a permission: what no key may bring in itself. */
function granting(): Record<string, unknown> {
  return {
    schema: WORKFLOW_SCHEMA, name: "Grants", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
      { id: "ask", type: "approval", config: { title: "Push?", options: [{ id: "ship", label: "Ship", grants: ["push-main"] }, { id: "stop", label: "Hold" }] }, position: at },
      { id: "done", type: "lease.release", config: {}, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "ask", when: "success" }, { id: "e3", from: "ask", to: "done", when: "ship" }, { id: "e4", from: "ask", to: "done", when: "stop" }],
  };
}

const codeOf = async (response: Response): Promise<unknown> => ((await response.json()) as { error?: { code?: string } }).error?.code;
const refusalOf = async (promise: Promise<unknown>): Promise<unknown> => ((await promise.then(() => null, (error: unknown) => error)) as { code?: string } | null)?.code;
const refusedRows = (f: Fixture): unknown[] => f.audited.filter((row) => JSON.stringify(row.target).includes("refused"));

async function startedRun(f: Fixture, workflowId: string): Promise<string> {
  const started = await f.handle(`/workflows/${workflowId}/runs`, "{}");
  expect(started.status).toBe(202);
  return ((await started.json()) as { run: { id: string } }).run.id;
}

describe("[TC-PDFLOW-710] a key without the approval right does not save or edit its way past an approval over REST, as over MCP", () => {
  it("refuses a run edit that changes an approval still ahead with MCP's code, and audits it", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    const runId = await startedRun(f, workflow.id);
    withKey(f, "key-w", "deploy script");
    const change = { revision: 0, action: "update" as const, nodeId: "ask", node: { type: "approval", config: { ...GO_HOLD, title: "Ship anyway?" } } };
    const edit = JSON.stringify(change);

    const overMcp = await refusalOf(mcpOf(f, "admin", { keyId: "key-w", keyName: "deploy script", canApprove: false }).workflowRunEdit(runId, change));
    const overRest = await f.handle(`/workflows/runs/${runId}/edits`, edit);
    expect(overMcp).toBe("APPROVAL_NEEDS_PERSON");
    expect(overRest.status).toBe(403);
    expect(await codeOf(overRest)).toBe("APPROVAL_NEEDS_PERSON");
    expect(refusedRows(f)).toEqual([{ action: "workflow.run.update", target: { type: "workflow-run", id: runId, metadata: { action: "update", nodeId: "ask", refused: "APPROVAL_NEEDS_PERSON" } } }]);

    // A person signed in is not asked (the stand-in engine answers the edit).
    f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    expect((await f.handle(`/workflows/runs/${runId}/edits`, edit)).status).toBe(200);
  });

  it("refuses a new version that drops the approval, and an import or a create that brings a grant", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    withKey(f, "key-w", "deploy script");
    const put = await f.put(`/workflows/${workflow.id}`, JSON.stringify({ definition: ungated() }));
    expect(put.status).toBe(403);
    expect(await codeOf(put)).toBe("APPROVAL_NEEDS_PERSON");
    expect(await f.db.getRepository(WorkflowVersion).countBy({ workflowId: workflow.id })).toBe(1);
    expect(refusedRows(f)).toEqual([{ action: "workflow.update", target: { type: "workflow", id: workflow.id, metadata: { refused: "APPROVAL_NEEDS_PERSON" } } }]);

    for (const response of [await f.handle("/workflows", JSON.stringify({ definition: granting() })), await f.handle("/workflows/import", JSON.stringify(granting()))]) {
      expect(response.status).toBe(403);
      expect(await codeOf(response)).toBe("APPROVAL_NEEDS_PERSON");
    }
    expect(await f.db.getRepository(Workflow).count()).toBe(1);
  });
});

describe("[TC-PDFLOW-730] a key with the approval right does not edit its way past an approval over REST either", () => {
  it("refuses an edit that rewords an approval still ahead or swaps what its answers do, as MCP does, and audits it", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    const runId = await startedRun(f, workflow.id);
    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    const edits = [
      { revision: 0, action: "update" as const, nodeId: "ask", node: { type: "approval", config: { ...GO_HOLD, title: "Ship anyway?" } } },
      // The person who presses Hold would ship. (Taking a branching approval out is refused to anybody by the engine: NODE_BRANCHES.)
      { revision: 0, action: "update" as const, nodeId: "ask", node: { type: "approval", config: { ...GO_HOLD, options: [{ id: "go", label: "Hold" }, { id: "hold", label: "Ship" }] } } },
    ];
    for (const edit of edits) {
      const overMcp = await refusalOf(mcpOf(f, "admin", { keyId: "key-a", keyName: "approver", canApprove: true }).workflowRunEdit(runId, edit));
      const overRest = await f.handle(`/workflows/runs/${runId}/edits`, JSON.stringify(edit));
      expect(overMcp).toBe("APPROVAL_NEEDS_PERSON");
      expect(overRest.status).toBe(403);
      expect(await codeOf(overRest)).toBe("APPROVAL_NEEDS_PERSON");
    }
    expect(refusedRows(f)).toEqual(edits.map(({ action }) => (
      { action: `workflow.run.${action}`, target: { type: "workflow-run", id: runId, metadata: { action, nodeId: "ask", refused: "APPROVAL_NEEDS_PERSON" } } })));
  });

  it("lets it edit a step that leaves the approval as it is, and a person edit the approval", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    const runId = await startedRun(f, workflow.id);
    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    const note = { revision: 0, action: "update", nodeId: "note", node: { type: "delay", config: { ms: 2_000 } } };
    expect((await f.handle(`/workflows/runs/${runId}/edits`, JSON.stringify(note))).status).toBe(200);

    f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    expect((await f.handle(`/workflows/runs/${runId}/edits`, JSON.stringify({ revision: 0, action: "update", nodeId: "ask", node: { type: "approval", config: { ...GO_HOLD, title: "Ship anyway?" } } }))).status).toBe(200);
  });
});

describe("[TC-PDFLOW-731] a key with the approval right does not save its way past an approval over REST either", () => {
  it("refuses a version that drops the approval, and a create or an import that brings a grant", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    const refused = [
      await f.put(`/workflows/${workflow.id}`, JSON.stringify({ definition: ungated() })),
      await f.handle("/workflows", JSON.stringify({ definition: granting() })),
      await f.handle("/workflows/import", JSON.stringify(granting())),
      await f.handle("/workflows/import", JSON.stringify({ ...granting(), enabled: true })),
    ];
    for (const response of refused) {
      expect(response.status).toBe(403);
      expect(await codeOf(response)).toBe("APPROVAL_NEEDS_PERSON");
    }
    expect(refusedRows(f)).toHaveLength(refused.length);
    expect(await f.db.getRepository(WorkflowVersion).countBy({ workflowId: workflow.id })).toBe(1);
    expect(await f.db.getRepository(Workflow).count()).toBe(1);
  });

  it("still saves what keeps the approval, turned on, and turns a workflow on", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated());
    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    expect((await f.put(`/workflows/${workflow.id}`, JSON.stringify({ definition: { ...gated(), name: "Renamed" } }))).status).toBe(200);
    const imported = await f.handle("/workflows/import", JSON.stringify({ ...gated("Imported on"), enabled: true }));
    expect(imported.status).toBe(201);
    expect(((await imported.json()) as { enabled: boolean }).enabled).toBe(true);
    const on = await f.patch(`/workflows/${workflow.id}`, JSON.stringify({ enabled: true }));
    expect(on.status).toBe(200);
    expect(refusedRows(f)).toEqual([]);
  });
});

describe("[TC-PDFLOW-711] a key without the approval right does not turn a workflow on over REST; it turns one off", () => {
  it("refuses PATCH on and an import asked on with MCP's code, saves a create turned off, and lets a key with the right do both", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, gated(), { enabled: false });
    withKey(f, "key-w", "deploy script");

    const on = await f.patch(`/workflows/${workflow.id}`, JSON.stringify({ enabled: true }));
    expect(on.status).toBe(403);
    expect(await codeOf(on)).toBe("APPROVAL_KEY_NOT_ALLOWED");
    expect(await refusalOf(mcpOf(f, "admin", { keyId: "key-w", keyName: "deploy script", canApprove: false }).workflowSetEnabled(workflow.id, true))).toBe("APPROVAL_KEY_NOT_ALLOWED");
    expect((await f.db.getRepository(Workflow).findOneByOrFail({ id: workflow.id })).enabled).toBe(false);
    expect(refusedRows(f)).toEqual([{ action: "workflow.enable", target: { type: "workflow", id: workflow.id, metadata: { enabled: true, refused: "APPROVAL_KEY_NOT_ALLOWED" } } }]);

    const imported = await f.handle("/workflows/import", JSON.stringify({ ...gated("Imported on"), enabled: true }));
    expect(imported.status).toBe(403);
    expect(await codeOf(imported)).toBe("APPROVAL_KEY_NOT_ALLOWED");
    const created = await f.handle("/workflows", JSON.stringify({ definition: gated("Made by a key") }));
    expect(created.status).toBe(201);
    expect(((await created.json()) as { enabled: boolean }).enabled).toBe(false);

    const live = await f.service.create(ORG, OWNER, gated("Live"));
    expect((await f.patch(`/workflows/${live.id}`, JSON.stringify({ enabled: false }))).status).toBe(200);
    expect((await f.db.getRepository(Workflow).findOneByOrFail({ id: live.id })).enabled).toBe(false);

    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    expect((await f.patch(`/workflows/${workflow.id}`, JSON.stringify({ enabled: true }))).status).toBe(200);
    const byApprover = await f.handle("/workflows", JSON.stringify({ definition: gated("Made by an approver") }));
    expect(((await byApprover.json()) as { enabled: boolean }).enabled).toBe(true);
  });
});

/** An ended run whose approval `ask` ended as given: answered with an option, or timed out with nobody's answer. */
async function endedAt(f: Fixture, ask: { option: string } | "timed-out"): Promise<string> {
  const workflow = await f.service.create(ORG, OWNER, gated());
  const runId = await startedRun(f, workflow.id);
  await f.db.getRepository(WorkflowRun).update({ id: runId }, { status: "failed" });
  const answered = ask !== "timed-out";
  const step = (nodeId: string, nodeType: string, status: WorkflowStepStatus, branch: string | null, extra: Record<string, unknown> = {}) => ({
    id: crypto.randomUUID(), runId, organizationId: ORG, nodeId, nodeType, status, branch, code: null, message: null, attempt: 1, wakes: 0, wakeKey: null, wakeAt: null,
    dispatchId: null, hostId: null, wakeKind: null, deadlineAt: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, output: {}, startedAt: new Date(), finishedAt: new Date(), ...extra,
  });
  await f.db.getRepository(WorkflowStep).insert([
    step("start", "trigger.manual", "succeeded", null),
    answered
      ? step("ask", "approval", "succeeded", ask.option, { decision: { option: ask.option, byId: "owner", byName: "Owner", at: new Date().toISOString() } })
      : step("ask", "approval", "failed", "timeout", { code: "APPROVAL_TIMED_OUT" }),
    step(answered && ask.option === "go" ? "act" : "note", "delay", "failed", null),
  ]);
  return runId;
}

describe("[TC-PDFLOW-712] a key without the approval right does not continue a run past an approval nobody granted in it", () => {
  it("refuses a continue from after an approval answered the other way or timed out, over REST and MCP, and not after one granted", async () => {
    const f = await fixture();
    for (const ask of [{ option: "hold" }, "timed-out"] as const) {
      const runId = await endedAt(f, ask);
      withKey(f, "key-w", "deploy script");
      const overRest = await f.handle(`/workflows/runs/${runId}/continue`, JSON.stringify({ nodeId: "act" }));
      expect(overRest.status).toBe(403);
      expect(await codeOf(overRest)).toBe("APPROVAL_NEEDS_PERSON");
      const mcp = mcpOf(f, "admin", { keyId: "key-w", keyName: "deploy script", canApprove: false });
      expect(await refusalOf(mcp.workflowRunContinue(runId, "act", true))).toBe("APPROVAL_NEEDS_PERSON");
      expect(await refusalOf(mcp.workflowRunContinuePlan(runId, "act"))).toBe("APPROVAL_NEEDS_PERSON");
      f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    }
    expect(await f.db.getRepository(WorkflowRun).countBy({ trigger: "continue" })).toBe(0);
    expect(refusedRows(f).length).toBe(2);

    // Granted in that run, the same continue goes on; from the approval itself, it asks again.
    const granted = await endedAt(f, { option: "go" });
    withKey(f, "key-w", "deploy script");
    expect((await f.handle(`/workflows/runs/${granted}/continue`, JSON.stringify({ nodeId: "act" }))).status).toBe(202);
    const mcp = mcpOf(f, "admin", { keyId: "key-w", keyName: "deploy script", canApprove: false });
    await mcp.workflowRunContinue(granted, "act", true);
    expect(await f.db.getRepository(WorkflowRun).countBy({ trigger: "continue" })).toBe(2);

    const held = await endedAt(f, { option: "hold" });
    withKey(f, "key-w", "deploy script");
    expect((await f.handle(`/workflows/runs/${held}/continue`, JSON.stringify({ nodeId: "ask" }))).status).toBe(202);
    // A person signed in, and a key with the right, are not asked.
    withKey(f, "key-a", "approver", [WORKFLOW_APPROVE_SCOPE]);
    expect((await f.handle(`/workflows/runs/${held}/continue`, JSON.stringify({ nodeId: "act" }))).status).toBe(202);
    f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    expect((await f.handle(`/workflows/runs/${held}/continue`, JSON.stringify({ nodeId: "act" }))).status).toBe(202);
  });
});
