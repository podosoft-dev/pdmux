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

function flow(giveBack: GiveBackEnd[], clean: boolean, skip: Json = { held: "any", maxAttempts: 1, resetOnChange: true }, cleanMove = false, restore?: string): Json {
  const issues = { stages: [
    { id: "waiting", github: { state: "open" } },
    { id: "working", github: { state: "open", label: "working" } },
    { id: "waiting-closed", github: { state: "closed" }, peopleOnly: true },
  ] };
  return definition([
    { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip } },
    { id: "check", type: "condition", config: { left: "{{ nodes.find.output.stage }}", op: "exists" } },
    { id: "claim", type: "issue.move", config: { connection: "github", to: "working", from: ["waiting"], assignee: "bot", giveBack } },
    { id: "hold", type: "approval", config: { title: "Finish?", options: ["go", "fail", "hand"].map((id) => ({ id, label: id })) } },
    { id: "broken", type: "http.request", config: { connection: "nobody", method: "GET", path: "/" } },
    { id: "over", type: "handoff", config: { message: "Yours" } },
    restore ? { id: "well", type: "issue.move", config: { connection: "github", to: restore, assignee: "@none" } }
      : { id: "well", type: "condition", config: { left: "a", op: "exists" } },
    ...(clean ? [
      { id: "clean", type: "cleanup.start", config: { timeoutSec: 10 } },
      { id: "wait", type: "delay", config: { ms: 1000 } },
      cleanMove ? { id: "report", type: "issue.move", config: { connection: "github", to: "working", assignee: "reviewer" } }
        : { id: "report", type: "notify", config: { title: "Return {{ end.giveBack }}" } },
    ] : []),
  ], [
    ["start", "find"], ["find", "check", "found"], ["check", "claim", "true"], ["claim", "hold", "moved"],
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
async function claimed(clean = false, giveBack = ends, cleanMove = false, restore?: string): Promise<ClaimFixture> {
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
  const { id: workflowId } = await h.service.create(ORG, OWNER, flow(giveBack, clean, undefined, cleanMove, restore));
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

async function resume(h: ClaimFixture, nodeId: string): Promise<string> {
  const next = await h.service.continueRun(ORG, h.runId, OWNER, { nodeId }, { allowDisabled: true });
  await h.settle();
  return next.id;
}

it("[TC-PDAUTO-719] holds a handed-over issue without a second write, and returns it on failure or cancellation", async () => {
  for (const outcome of ["fail", "cancel"]) {
    const h = await claimed(false, ["failed", "cancelled"]);
    await h.answer(h.runId, "hand");
    const id = await resume(h, "hold");
    expect(await h.row()).toMatchObject({ claimRunId: id, claim: { from: "waiting", to: "working", giveBack: ["failed", "cancelled"] } });
    expect(h.github.sent.every((each) => each.method === "GET")).toBe(true);
    if (outcome === "fail") await h.answer(id, "fail");
    else await h.service.cancelRun(ORG, id, OWNER);
    expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
    expect(await h.row()).toMatchObject({ claimRunId: null });
  }
});

it("[TC-PDAUTO-719] [TC-PDAUTO-723] reports a changed handover, and never claims it on a later advance", async () => {
  const h = await claimed(true, ["failed", "cancelled"]);
  await h.answer(h.runId, "hand");
  h.clock.now += 1_000;
  await h.settle();
  h.issue.assignees = ["person"];
  const id = await resume(h, "hold");
  expect((await h.step(id, "hold"))?.status).toBe("waiting");
  expect((await h.row()).claimRunId).toBeNull();
  expect(await h.service.getRun(ORG, id)).toMatchObject({ giveBack: { code: "ISSUE_NOT_RECLAIMED" } });
  h.issue.assignees = ["bot"];
  await h.answer(id, "fail");
  expect(await h.output(id, "clean")).toMatchObject({ giveBackReason: "not-reclaimed" });
  expect(h.github.sent.every((each) => each.method === "GET")).toBe(true);
});

it.each(["claim", "check"])("[TC-PDAUTO-720] makes the only take at the claim step when continuing at %s", async (nodeId) => {
  const h = await claimed();
  await h.answer(h.runId, "fail");
  h.github.sent.length = 0;
  const id = await resume(h, nodeId);
  expect(await h.step(id, "claim")).toMatchObject({ status: "succeeded", branch: "moved" });
  expect((await h.step(id, "hold"))?.status).toBe("waiting");
  expect(await h.db.getRepository(WorkflowIssueMove).findBy({ runId: id, kind: "claim" })).toHaveLength(1);
  await h.answer(id, "fail");
  expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
});

it("[TC-PDAUTO-721] a move in the same clean-up is a known source, a later reassignment is not", async () => {
  for (const changed of [false, true]) {
    const h = await claimed(true, ends, true);
    await h.answer(h.runId, "fail");
    h.clock.now += 1_000;
    await h.settle();
    expect(h.issue).toMatchObject({ labels: ["other", "working"], assignees: ["reviewer"] });
    if (changed) h.issue.assignees = ["person"];
    const id = await resume(h, "hold");
    if (changed) {
      expect(await h.run(id)).toMatchObject({ code: "ISSUE_ELSEWHERE" });
      expect(h.issue.assignees).toEqual(["person"]);
    } else {
      expect((await h.row()).claimRunId).toBe(id);
      expect(h.issue.assignees).toEqual(["bot"]);
      await h.answer(id, "fail");
      expect(h.issue.assignees).toEqual([]);
    }
  }
});

it("[TC-PDAUTO-720] [TC-PDAUTO-721] replays the take after its own clean-up and still owes the original return", async () => {
  for (const changed of ["", "person", "original"]) {
    const h = await claimed(true, ends, true);
    await h.answer(h.runId, "fail");
    h.clock.now += 1_000;
    await h.settle();
    if (changed === "person") h.issue.assignees = ["person"];
    if (changed === "original") Object.assign(h.issue, { labels: ["other"], assignees: [] });
    h.github.sent.length = 0;
    const id = await resume(h, "check");
    if (changed) {
      expect(await h.run(id)).toMatchObject({ code: "ISSUE_ELSEWHERE" });
      expect(h.github.sent.every((each) => each.method === "GET")).toBe(true);
      expect(h.issue.assignees).toEqual(changed === "person" ? ["person"] : []);
    } else {
      expect((await h.step(id, "claim"))?.branch).toBe("moved");
      expect(await h.row()).toMatchObject({ claimRunId: id, claim: { from: "waiting", assigneeBefore: null } });
      await h.answer(id, "fail");
      expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
    }
  }
});

it("[TC-PDAUTO-722] [TC-PDAUTO-723] reads the current issue in clean-up, without taking a subject or saving files", async () => {
  const h = await issueHarness();
  h.github.add(7, h.clock.now, { assignees: ["owner"] });
  const read = (save: boolean) => definition([
    { id: "bad", type: "http.request", config: { connection: "missing", method: "GET", path: "/" } },
    { id: "clean", type: "cleanup.start" },
    { id: "read", type: "issue.get", config: { issue: subjectKey, connection: "github", comments: 0, ...(save ? { save: { folder: "/tmp/out" } } : {}) } },
    { id: "tell", type: "notify", config: { title: "{{ end.giveBackReason }} {{ nodes.read.output.stage }} {{ nodes.read.output.assigneeId }}" } },
  ], [["start", "bad"], ["clean", "read"], ["read", "tell"]], { issues: { stages: [{ id: "waiting", github: { state: "open" } }] } });
  const invalid = parseWorkflow(read(true));
  expect(invalid.ok ? [] : invalid.issues.map((each) => each.code)).toContain("CLEANUP_KIND");
  const id = await h.start((await h.service.create(ORG, OWNER, read(false))).id);
  expect((await h.run(id)).subjectKey).toBeNull();
  expect(h.notes.map((note) => note.title)).toContain("never-held waiting owner");
  expect(h.github.sent.every((each) => each.method === "GET")).toBe(true);
});

it("[TC-PDAUTO-723] distinguishes an intentional release from an actual return", async () => {
  const h = await claimed(true, ["cancelled"]);
  await h.answer(h.runId, "fail");
  expect(await h.output(h.runId, "clean")).toMatchObject({ giveBackReason: "released" });
  const returned = await claimed(true);
  await returned.answer(returned.runId, "fail");
  expect(await returned.output(returned.runId, "clean")).toMatchObject({ giveBack: "done", giveBackReason: "" });
});

it("[TC-PDAUTO-718] [TC-PDAUTO-723] compensates a Jira transition when assignment fails, without undoing a person's edit", async () => {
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
    expect(await h.output(id, "clean")).toMatchObject(scenario === "refused" ? { giveBackReason: "take-failed" } : { giveBack: changed ? "left" : "done" });
    expect(h.jira.sent.filter((s) => s.method === "PUT")).toHaveLength(scenario === "refused" ? 0 : 1);
  }
});

it("[TC-PDAUTO-724] moves back to the earlier read, preserving any intervening change", async () => {
  for (const scenario of ["restore", "assignee", "stage", "protected", "empty"]) {
    const to = scenario === "protected" ? "{{ nodes.find.output.stage }}-closed" : scenario === "empty" ? "{{ nodes.find.output.missing }}" : "{{ nodes.find.output.stage }}";
    const h = await claimed(false, ends, false, to);
    if (scenario === "assignee") h.issue.assignees = ["person"];
    if (scenario === "stage") h.issue.labels = ["other"];
    await h.answer(h.runId, "go");
    if (scenario === "restore") {
      expect(await h.output(h.runId, "well")).toMatchObject({ moved: true, from: "working", to: "waiting" });
      expect(h.issue).toMatchObject({ labels: ["other"], assignees: [] });
    } else {
      expect((await h.step(h.runId, "well"))?.status).toBe("failed");
      if (scenario === "assignee" || scenario === "stage") {
        expect((await h.step(h.runId, "well"))?.code).toBe("ISSUE_ELSEWHERE");
        expect(h.github.sent.every((r) => r.method === "GET")).toBe(true);
      } else {
        expect(h.github.sent.every((request) => request.method !== "POST")).toBe(true);
      }
    }
  }
});
