import { afterEach, describe, expect, it } from "bun:test";
import type { Repository } from "typeorm";

import { WorkflowNotices } from "../notifications/workflow-notices";
import { PdmuxNotices } from "../notifications/pdmux-notices";
import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";
import type { Workflow, WorkflowStep } from "./workflow.entity";

/** A shared run is the owner's: it keeps the owner's scope, and the member who started it never approves it (`team-access.ts`). */
afterEach(cleanTeamFixtures);

async function code(response: Response): Promise<[number, string | null]> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
  return [response.status, body?.error?.code ?? null];
}

const answer = (f: TeamFixture, stepId: string, option = "go"): Promise<Response> => f.request("POST", `/workflows/approvals/${stepId}`, { option });

/** A workflow shared with `t1` at run, and a run of it the member started, waiting for an approval naming `approvers`. */
async function waiting(approvers: string[] = []): Promise<{ f: TeamFixture; id: string; runId: string; stepId: string }> {
  const f = await teamFixture();
  const id = await f.save(plainFlow({ nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "gate", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }], ...(approvers.length > 0 ? { approvers } : {}) }, position: { x: 0, y: 0 } },
  ], edges: [{ id: "e1", from: "start", to: "gate", when: "success" }] }));
  await f.share(id, "run");
  f.as("member");
  const started = await f.start(id);
  expect(started.status).toBe(202);
  const runId = ((await started.json()) as { run: { id: string } }).run.id;
  return { f, id, runId, stepId: await f.waitingApproval(runId, approvers) };
}

describe("a shared run acts as the owner's", () => {
  it("[TC-PDTEAM-120][TC-PDTEAM-121] it is filed in the owner's scope with the owner's authority, not the member's", async () => {
    const { f, runId } = await waiting();
    const run = await f.run(runId);
    // The engine finds hosts, connections and settings in `organizationId` and acts with `ownerId`'s ceiling there.
    expect([run.organizationId, run.ownerId, run.ownerName, run.startedById]).toEqual([OWNER_SCOPE, "owner", "Name of owner", "member"]);
    expect(f.starts.every((start) => start.workflowScope === OWNER_SCOPE && start.workflowOwner === "owner")).toBe(true);
  });

  it("[TC-PDTEAM-058] the start's audit row names the member, the owner and the team, and no input value", async () => {
    const f = await teamFixture();
    const id = await f.save(plainFlow({ inputs: [{ key: "target", label: "Target", type: "string", default: "" }] }));
    await f.share(id, "run");
    f.as("member");
    expect((await f.start(id, { target: "SECRET-TARGET" })).status).toBe(202);
    const row = f.audited.find((entry) => entry.action === "workflow.run.request");
    expect(row?.by).toBe("member");
    expect(row?.target.metadata).toMatchObject({ via: { teamId: "t1", level: "run", homeScope: OWNER_SCOPE }, ownerId: "owner", startedById: "member", inputKeys: ["target"] });
    expect(JSON.stringify(f.audited)).not.toContain("SECRET-TARGET");
    // The owner's own start has no `via`, as before.
    f.as("owner");
    expect((await f.start(id, { target: "x" })).status).toBe(202);
    expect(f.audited.filter((entry) => entry.action === "workflow.run.request").map((entry) => entry.target.metadata?.via ?? null)).toEqual([{ teamId: "t1", level: "run", homeScope: OWNER_SCOPE }, null]);
  });
});

describe("what a shared start leaves in the audit log", () => {
  it("[TC-PDTEAM-060] holds neither an input value nor a webhook's secret or address", async () => {
    const f = await teamFixture();
    const id = await f.save(plainFlow({
      inputs: [{ key: "token", label: "Token", type: "string", default: "DEFAULT-SECRET-SENTINEL" }],
      nodes: [{ id: "start", type: "trigger.webhook", config: { signature: true }, position: { x: 0, y: 0 } }, { id: "later", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 0 } }],
    }));
    await f.share(id, "run");
    f.as("member");
    expect((await f.start(id, { token: "RUN-SECRET-SENTINEL" })).status).toBe(202);
    const text = JSON.stringify(f.audited);
    expect(f.audited.some((entry) => entry.action === "workflow.run.request")).toBe(true);
    for (const forbidden of ["RUN-SECRET-SENTINEL", "DEFAULT-SECRET-SENTINEL", "http://", "https://", "/hooks/"]) expect(text).not.toContain(forbidden);
  });
});

describe("approving a shared run", () => {
  it("[TC-PDTEAM-122] the member who started it is refused and the step keeps waiting", async () => {
    const { f, stepId } = await waiting();
    expect(await code(await answer(f, stepId))).toEqual([403, "WORKFLOW_FORBIDDEN"]);
    expect((await f.step(stepId)).decision).toBeNull();
  });

  it("[TC-PDTEAM-123] the owner approves it and the run goes on", async () => {
    const { f, stepId } = await waiting();
    f.as("owner");
    expect((await answer(f, stepId)).status).toBe(200);
    expect((await f.step(stepId)).decision?.byId).toBe("owner");
  });

  it("[TC-PDTEAM-124] an approver the approval names, in the owner's team, approves it", async () => {
    const { f, stepId } = await waiting(["other"]);
    f.as("other");
    expect((await answer(f, stepId)).status).toBe(200);
    expect((await f.step(stepId)).decision?.byId).toBe("other");
    expect(f.audited.find((entry) => entry.action === "workflow.approval.decide")?.target.metadata).toMatchObject({ namedApprover: true, via: { teamId: "t1" } });
  });

  it("[TC-PDTEAM-125] the member who started it is refused even when the approval names them, and the run page offers them no answer", async () => {
    const { f, runId, stepId } = await waiting(["member"]);
    expect(await code(await answer(f, stepId, "stop"))).toEqual([403, "WORKFLOW_FORBIDDEN"]);
    expect((await f.step(stepId)).decision).toBeNull();
    const page = (await (await f.request("GET", `/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ id: string; answer?: { yours: boolean } }> } };
    expect(page.run.steps.find((step) => step.id === stepId)?.answer?.yours).toBe(false);
  });

  it("[TC-PDTEAM-126] another member of the team whom the approval does not name is refused", async () => {
    const { f, stepId } = await waiting(["owner"]);
    f.as("other");
    expect(await code(await answer(f, stepId))).toEqual([403, "WORKFLOW_FORBIDDEN"]);
    f.as("stranger");
    expect(await code(await answer(f, stepId))).toEqual([404, "APPROVAL_NOT_FOUND"]);
    expect((await f.step(stepId)).decision).toBeNull();
  });

  it("[TC-PDTEAM-127] a notification's button: refused to the member who started the run, taken from the owner", async () => {
    const { f, stepId } = await waiting(["member"]);
    const decided: string[] = [];
    const notices = new WorkflowNotices(new PdmuxNotices(async () => undefined, () => "https://pdmux.example.test"), {
      workflows: { findOne: async () => ({ id: "wf", name: "Deploy" }) } as unknown as Pick<Repository<Workflow>, "findOne">,
      steps: { findOne: async () => ({ ...(await f.step(stepId)), run: await f.run((await f.step(stepId)).runId) }) } as unknown as Pick<Repository<WorkflowStep>, "findOne">,
      // As `McpAuthorityService.compute` answers a personal scope: its owner is admin, nobody else is anything.
      authority: { ceilingFor: async (userId: string, scope: string) => (scope === `personal:${userId}` ? "admin" : null) },
      decide: async (_step: WorkflowStep, _option: string, by: { id: string }) => { decided.push(by.id); },
      userName: async (userId: string) => userId,
    });
    const { authorize } = notices.actionHandler();
    if (!authorize) throw new Error("an approval button is authorized");
    for (const via of ["link", "telegram"] as const) {
      expect(await authorize({ userId: "member", payload: { stepId, option: "go" }, label: "Go", via })).toBe(false);
      expect(await authorize({ userId: "owner", payload: { stepId, option: "go" }, label: "Go", via })).toBe(true);
    }
  });
});

describe("a share that ends", () => {
  it("[TC-PDTEAM-128][TC-PDTEAM-129] runs already started go on; a new start is the 404 of no such workflow and makes no run", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    await f.unshare(id);
    expect((await f.run(runId)).status).toBe("queued");
    const before = f.starts.length;
    expect(await code(await f.start(id))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(f.starts.length).toBe(before);
  });

  it("[TC-PDTEAM-130] the member no longer reads or cancels the run they started; the owner still does", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    await f.unshare(id);
    expect(await code(await f.request("GET", `/workflows/runs/${runId}`))).toEqual([404, "RUN_NOT_FOUND"]);
    expect(await code(await f.request("POST", `/workflows/runs/${runId}/cancel`, {}))).toEqual([404, "RUN_NOT_FOUND"]);
    expect(((await (await f.request("GET", `/workflows/runs?workflowId=${id}`)).json()) as { runs: unknown[] }).runs).toEqual([]);
    f.as("owner");
    expect((await f.request("GET", `/workflows/runs/${runId}`)).status).toBe(200);
    expect((await f.request("POST", `/workflows/runs/${runId}/cancel`, {})).status).toBe(200);
    expect((await f.run(runId)).status).toBe("cancelled");
  });

  it("[TC-PDTEAM-131] a run waiting for an approval keeps waiting, and the owner or a named approver still answers", async () => {
    for (const who of ["owner", "other"]) {
      const { f, stepId } = await waiting(["other"]);
      await f.unshare((await f.run((await f.step(stepId)).runId)).workflowId);
      expect((await f.step(stepId)).status).toBe("waiting");
      f.as("member");
      expect(await code(await answer(f, stepId))).toEqual([404, "APPROVAL_NOT_FOUND"]);
      f.as(who);
      expect([who, (await answer(f, stepId)).status]).toEqual([who, 200]);
      expect((await f.step(stepId)).decision?.byId).toBe(who);
    }
  });

  it("[TC-PDTEAM-132] when the member leaves the team their run goes on, and they start nothing more", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    f.state.teams.member = [];
    expect((await f.run(runId)).status).toBe("queued");
    expect(await code(await f.start(id))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(await code(await f.request("GET", `/workflows/runs/${runId}`))).toEqual([404, "RUN_NOT_FOUND"]);
  });
});
