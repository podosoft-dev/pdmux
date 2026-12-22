import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { ISSUE_STATE_LIMITS, parseWorkflow, type GiveBackEnd } from "@pdmux/core";
import { WorkflowIssueMemory } from "./workflow-issues";

import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, type FakeIssue, type IssueHarness, type Json } from "./issue-flow.fixture";
import { WorkflowIssueMove } from "./issue-move.entity";
import { WorkflowIssueRecord } from "./workflow.entity";

afterEach(closeHarnesses);
afterAll(dropSchema);

const subjectKey = "acme/app#7";
const ends: GiveBackEnd[] = ["failed", "cancelled", "handed-over"];

function flow(giveBack: GiveBackEnd[], clean: boolean, skip: Json = { held: "any", maxAttempts: 1, resetOnChange: true }): Json {
  const issues = { stages: [
    { id: "waiting", github: { state: "open" } },
    { id: "working", github: { state: "open", label: "working" } },
    { id: "done", github: { state: "closed" }, peopleOnly: true },
  ] };
  return definition([
    { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip } },
    { id: "claim", type: "issue.move", config: { connection: "github", to: "working", from: ["waiting"], assignee: "bot", giveBack } },
    { id: "hold", type: "approval", config: { title: "Finish?", options: ["go", "fail", "hand"].map((id) => ({ id, label: id })) } },
    { id: "broken", type: "http.request", config: { connection: "nobody", method: "GET", path: "/" } },
    { id: "over", type: "handoff", config: { message: "Yours" } },
    { id: "well", type: "condition", config: { left: "a", op: "exists" } },
    ...(clean ? [
      { id: "clean", type: "cleanup.start", config: { timeoutSec: 10 } },
      { id: "wait", type: "delay", config: { ms: 1000 } },
      { id: "report", type: "notify", config: { title: "Return {{ end.giveBack }}" } },
    ] : []),
  ], [
    ["start", "find"], ["find", "claim", "found"], ["claim", "hold", "moved"],
    ["hold", "well", "go"], ["hold", "broken", "fail"], ["hold", "over", "hand"],
    ...(clean ? [["clean", "wait"] as [string, string], ["wait", "report"] as [string, string]] : []),
  ], { issues });
}

interface ClaimFixture extends IssueHarness {
  issue: FakeIssue;
  workflowId: string;
  runId: string;
  row(): Promise<WorkflowIssueRecord>;
  returned(): Promise<WorkflowIssueMove[]>;
  disconnect(value: boolean): void;
  delay(ms: number): void;
}

/** Take an issue through the tracker and the engine, then wait for the run to ask how to finish. */
async function claimed(clean = false, giveBack = ends): Promise<ClaimFixture> {
  const h = await issueHarness();
  const issue = h.github.add(7, h.clock.now, { labels: ["other"], assignees: [] });
  const original = h.github.answer.bind(h.github);
  let offline = false;
  let delayed = 0;
  h.github.answer = (request) => {
    const { path, method, body } = request;
    if (delayed) {
      h.clock.now += delayed;
      delayed = 0;
    }
    if (offline) return { status: 503 };
    if (path.endsWith("/issues/7/labels/working") && method === "DELETE") {
      issue.labels = issue.labels?.filter((label) => label !== "working") ?? [];
      issue.updated = h.clock.now;
      return { status: 200, json: issue.labels.map((name) => ({ name })) };
    }
    if (path.endsWith("/issues/7/labels") && method === "POST" && Array.isArray(body.labels)) {
      issue.labels = [...new Set([...(issue.labels ?? []), ...body.labels.map(String)])];
      issue.updated = h.clock.now;
      return { status: 200, json: issue.labels.map((name) => ({ name })) };
    }
    return original(request);
  };
  const { id: workflowId } = await h.service.create(ORG, OWNER, flow(giveBack, clean));
  const runId = await h.start(workflowId);
  const moves = h.db.getRepository(WorkflowIssueMove);
  const rows = h.db.getRepository(WorkflowIssueRecord);
  expect(await moves.findBy({ runId, kind: "claim" })).toMatchObject([{ status: "done", fromStage: "waiting", toStage: "working" }]);
  expect(await rows.findOneBy({ workflowId, subjectKey })).toMatchObject({ claimRunId: runId, claim: { giveBack, assigneeBefore: null, assigneeAfter: "bot" } });
  expect(issue).toMatchObject({ labels: ["other", "working"], assignees: ["bot"] });
  expect((await h.step(runId, "hold"))?.status).toBe("waiting");
  h.github.sent.length = 0;
  return {
    ...h, workflowId, runId, issue,
    row: () => rows.findOneByOrFail({ workflowId, subjectKey }),
    returned: () => moves.findBy({ runId, kind: "give-back" }),
    disconnect: (value: boolean) => { offline = value; },
    delay: (ms: number) => { delayed = ms; },
  };
}

describe("return an unfinished issue", () => {
  it("[TC-PDAUTO-669] returns it before clean-up, which keeps the claim and gets its full time", async () => {
    const h = await claimed(true);
    h.delay(12_000);
    await h.answer(h.runId, "fail");
    expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
    expect(await h.output(h.runId, "clean")).toMatchObject({ giveBack: "done" });
    expect(await h.row()).toMatchObject({ stage: "waiting", claimRunId: h.runId });
    expect(await h.run(h.runId)).toMatchObject({ cleanupStatus: "running", cleanupDeadlineAt: new Date(h.clock.now + 10_000) });
    h.clock.now += 1_000;
    await h.settle();
    expect((await h.run(h.runId)).cleanupStatus).toBe("succeeded");
    expect(h.notes.map((note) => note.title)).toContain("Return done");
    expect(await h.row()).toMatchObject({ claimRunId: null, claim: null });
  });

  it("[TC-PDAUTO-669] also returns on cancellation and a selected handover, only once", async () => {
    for (const how of ["cancel", "hand"]) {
      const h = await claimed();
      if (how === "cancel") await h.service.cancelRun(ORG, h.runId, OWNER);
      else await h.answer(h.runId, how);
      await h.engine.sweep();
      expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
      expect(await h.row()).toMatchObject({ stage: "waiting", claimRunId: null, claim: null });
      expect(await h.returned()).toMatchObject([{ status: "done" }]);
    }
  });

  it("[TC-PDAUTO-669] never evicts a claim at capacity, even when the run is old", async () => {
    const h = await claimed();
    const rows = h.db.getRepository(WorkflowIssueRecord);
    const space = new WorkflowIssueMemory(rows, () => h.clock.now);
    const count = spyOn(rows, "count").mockResolvedValue(ISSUE_STATE_LIMITS.issues);
    try {
      await rows.update({ workflowId: h.workflowId, subjectKey }, { stageSeenAt: null, updatedAt: new Date(0) });
      await expect(space.makeRoom(h.workflowId)).rejects.toMatchObject({ code: "SUBJECT_STATE_FULL" });
      expect((await h.row()).claimRunId).toBe(h.runId);
    } finally {
      count.mockRestore();
    }
  });

  it("[TC-PDAUTO-669] leaves a success and an unselected handover in place", async () => {
    for (const how of ["go", "hand"]) {
      const h = await claimed(false, ["failed"]);
      await h.answer(h.runId, how);
      expect(h.github.sent).toHaveLength(0);
      expect(await h.row()).toMatchObject({ stage: "working", claimRunId: null, claim: null });
      expect(await h.service.getRun(ORG, h.runId)).toMatchObject({ giveBack: { state: "kept" } });
    }
  });

  it("[TC-PDAUTO-670] never overwrites a change to the stage or the assignee", async () => {
    for (const change of [{ closed: true, labels: [] }, { assignees: ["person"] }]) {
      const h = await claimed();
      Object.assign(h.issue, change);
      await h.answer(h.runId, "fail");
      expect(h.github.sent.map((request) => request.method)).toEqual(["GET"]);
      expect(h.issue).toMatchObject(change);
      expect(await h.returned()).toMatchObject([{ status: "left", code: "ISSUE_ELSEWHERE" }]);
      expect(await h.row()).toMatchObject({ giveBackCode: "ISSUE_ELSEWHERE", claimRunId: null });
    }
  });

  it("[TC-PDAUTO-671] retries across a day, warns once and holds deletion until the last try", async () => {
    const h = await claimed(true);
    const warnings: string[] = [];
    h.engine.setPorts({ events: {
      run() {}, stepFailed() {}, approval() {}, reminded() {}, decided() {},
      issueNotGivenBack: (run) => { warnings.push(run.id); },
    } });
    h.disconnect(true);
    await h.answer(h.runId, "fail");
    expect(await h.output(h.runId, "clean")).toMatchObject({ giveBack: "later" });
    h.clock.now += 1000;
    await h.settle();
    expect((await h.run(h.runId)).cleanupStatus).toBe("succeeded");
    await expect(h.service.remove(ORG, h.workflowId, OWNER)).rejects.toMatchObject({ code: "WORKFLOW_ISSUES_PENDING", statusCode: 409 });
    const end = (await h.run(h.runId)).finishedAt!.getTime();
    for (const minutes of [1, 10, 60, 360, 1440]) {
      expect((await h.row()).giveBackDueAt).toEqual(new Date(end + minutes * MIN));
      expect(warnings).toEqual([]);
      h.clock.now = end + minutes * MIN;
      await h.engine.sweep();
    }
    await h.engine.sweep();
    expect(h.github.sent).toHaveLength(6);
    expect(warnings).toEqual([h.runId]);
    expect(await h.row()).toMatchObject({ claim: null, giveBackDueAt: null, giveBackCode: "ISSUE_TRACKER_UNAVAILABLE" });
    expect(await h.service.getRun(ORG, h.runId)).toMatchObject({ giveBack: { state: "left", code: "ISSUE_TRACKER_UNAVAILABLE" } });
    await h.service.remove(ORG, h.workflowId, OWNER);
  });

  it("[TC-PDAUTO-670] a new worker checks the owner's access again before a delayed return", async () => {
    const h = await claimed();
    h.disconnect(true);
    await h.answer(h.runId, "fail");
    h.disconnect(false);
    h.github.sent.length = 0;
    h.clock.now += MIN;
    await h.newEngine({ authority: { ceilingFor: async () => null } }).sweep();
    expect(h.github.sent).toHaveLength(0);
    expect(await h.row()).toMatchObject({ claimRunId: null, giveBackCode: "OWNER_AUTHORITY_REDUCED", giveBackDueAt: null });
  });

  it("[TC-PDAUTO-671] reconciles a return sent just before the worker stopped without another write", async () => {
    const h = await claimed();
    h.disconnect(true);
    await h.answer(h.runId, "fail");
    h.disconnect(false);
    h.github.sent.length = 0;
    h.clock.now += MIN;
    h.issue.labels = ["other"];
    h.issue.assignees = [];
    await h.newEngine().sweep();
    expect(h.github.sent.map((request) => request.method)).toEqual(["GET"]);
    expect(await h.returned()).toMatchObject([{ status: "done" }]);
    expect(await h.row()).toMatchObject({ claimRunId: null, giveBackCode: null, giveBackDueAt: null });
  });

  it("[TC-PDAUTO-672] a delayed return does not reset the attempt counter, but a later edit does", async () => {
    const h = await claimed();
    h.disconnect(true);
    await h.answer(h.runId, "fail");
    h.clock.now += 10 * MIN;
    h.disconnect(false);
    await h.engine.sweep();
    expect(await h.row()).toMatchObject({ ownWriteAt: new Date(h.clock.now), claimRunId: null });
    expect(await h.output(await h.start(h.workflowId))).toMatchObject({ found: false, skipped: { reasons: { attempts: 1 } } });
    h.clock.now += 2 * MIN;
    h.issue.updated = h.clock.now;
    expect(await h.output(await h.start(h.workflowId))).toMatchObject({ found: true, attemptsReset: true });
  });

  it("[TC-PDAUTO-672] an issue returned to the queue needs an attempt limit", () => {
    const parsed = parseWorkflow(flow(ends, false, { held: "any" }));
    expect(parsed.ok ? [] : parsed.issues.map((issue) => issue.code)).toContain("GIVE_BACK_NO_LIMIT");
  });

  it("[TC-PDAUTO-673] refuses a retry, takes back a continued issue before any step, and refuses to take it from a person", async () => {
    for (const moved of [false, true]) {
      const h = await claimed();
      await h.answer(h.runId, "fail");
      const run = await h.run(h.runId);
      const step = await h.step(h.runId, "broken");
      await expect(h.service.retryStep(ORG, h.runId, step!.id, OWNER, run.revision)).rejects.toMatchObject({ code: "ISSUE_GIVEN_BACK", statusCode: 409 });
      if (moved) h.issue.assignees = ["human"];
      h.github.sent.length = 0;
      const next = await h.service.continueRun(ORG, h.runId, OWNER, { nodeId: "hold" }, { allowDisabled: true });
      await h.settle();
      if (moved) {
        expect(await h.run(next.id)).toMatchObject({ status: "failed", code: "ISSUE_ELSEWHERE" });
        expect(await h.step(next.id, "hold")).toBeUndefined();
        expect(h.github.sent.map((request) => request.method)).toEqual(["GET"]);
      } else {
        expect((await h.step(next.id, "hold"))?.status).toBe("waiting");
        expect(h.issue).toMatchObject({ labels: ["other", "working"], assignees: ["bot"] });
        expect(await h.row()).toMatchObject({ claimRunId: next.id, stage: "working" });
      }
    }
  });
});

it("[TC-PDAUTO-718] compensates a Jira transition when assignment fails, without undoing a person's edit", async () => {
  for (const scenario of ["partial", "changed", "refused"]) {
    const h = await issueHarness();
    const item = h.jira.add(7, h.clock.now, { assignees: ["owner"] });
    const original = h.jira.answer.bind(h.jira);
    let status = "1";
    let failed = false;
    let reads = 0;
    h.jira.answer = (request) => {
      if (request.path.endsWith("/transitions")) {
        if (request.method === "GET") return { status: 200, json: { transitions: ["1", "2"].map((id) => ({ id, name: id, to: { id, name: id } })) } };
        if (scenario === "refused") return { status: 400, json: {} };
        status = String((request.body.transition as Json).id);
        return { status: 204 };
      }
      if (request.method === "PUT" && request.path.endsWith("/assignee")) {
        failed = true;
        return { status: 400, json: { errorMessages: ["Refused"] } };
      }
      if (request.method === "GET" && request.path.endsWith("/issue/OPS-7")) {
        if (failed && ++reads > 1 && scenario === "changed") item.assignees = ["person"];
        return { status: 200, json: { key: item.key, fields: { status: { id: status, name: status }, assignee: { accountId: item.assignees?.[0] } } } };
      }
      return original(request);
    };
    const stages = [{ id: "waiting", jira: { statuses: ["1"] } }, { id: "working", jira: { statuses: ["2"] } }];
    const spec = definition([
      { id: "take", type: "issue.move", config: { issue: item.key, connection: "jira", to: "working", assignee: "bot", giveBack: true } },
      { id: "clean", type: "cleanup.start" },
      { id: "note", type: "notify", config: { title: "Outcome {{ end.giveBack }}" } },
    ], [["start", "take"], ["clean", "note"]], { issues: { stages } });
    const id = await h.start((await h.service.create(ORG, OWNER, spec)).id);
    expect(await h.run(id)).toMatchObject({ status: "failed" });
    const changed = scenario === "changed";
    expect(status).toBe(changed ? "2" : "1");
    if (scenario !== "refused") {
      expect(await h.db.getRepository(WorkflowIssueMove).findOneBy({ runId: id, kind: "claim" })).toMatchObject({ code: "ISSUE_PARTIAL" });
    }
    expect(item.assignees).toEqual([changed ? "person" : "owner"]);
    if (scenario !== "refused") expect(await h.output(id, "clean")).toMatchObject({ giveBack: changed ? "left" : "done" });
    expect(h.jira.sent.filter((s) => s.method === "PUT")).toHaveLength(scenario === "refused" ? 0 : 1);
  }
});
