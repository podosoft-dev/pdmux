import { afterAll, afterEach, expect, it, setDefaultTimeout } from "bun:test";
import { closeHarnesses, definition, dropSchema, issueHarness, ORG, OWNER, type IssueHarness, type Json } from "./issue-flow.fixture";
import { WorkflowIssueRecord } from "./workflow.entity";
import { WorkflowIssueMove } from "./issue-move.entity";
import { randomUUID } from "node:crypto";
import { IssueLedger } from "./issue-ledger";

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const key = "acme/app#1";
const extra = { issues: { stages: [
  { id: "next", github: { state: "open" } },
  { id: "work", github: { state: "open", label: "in progress" } },
  { id: "closed", github: { state: "closed" }, peopleOnly: true },
] } };
const move = (config: Json = {}): Json => ({ id: "move", type: "issue.move", config: { connection: "github", from: ["next"], to: "work", ...config } });
const find = (config: Json = {}): Json => ({ id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", stage: ["next"], ...config } });

async function flow(h: IssueHarness, nodes: Json[]): Promise<string> {
  const edges = nodes.map((node, index): [string, string, string?] => {
    const prev = nodes[index - 1];
    return prev ? [String(prev.id), String(node.id), prev.type === "issue.find" ? "found" : "moved"] : ["start", String(node.id)];
  });
  return (await h.service.create(ORG, OWNER, definition(nodes, edges, extra))).id;
}

it("[TC-PDAUTO-667] a dry move shows its intent but writes neither tracker nor ledger", async () => {
  const h = await issueHarness();
  h.github.add(1, h.clock.now);
  const id = await h.start(await flow(h, [find(), move({ comment: "taking it" })]), { dryRun: true });
  expect(await h.output(id, "find")).toMatchObject({ found: true, key, stage: "next" });
  expect(await h.output(id, "move")).toMatchObject({ sent: false, wouldSend: { kind: "issue-move", key, from: "next", to: "work", comment: "taking it" } });
  expect(h.github.sent.every((r) => r.method === "GET")).toBe(true);
  expect(await h.db.getRepository(WorkflowIssueMove).count()).toBe(0);
  expect(await h.db.getRepository(WorkflowIssueRecord).count()).toBe(0);
});

it("[TC-PDAUTO-677] counting rechecks labels and assignment and never takes the issue", async () => {
  const h = await issueHarness();
  h.github.add(1, h.clock.now, { labels: ["in progress"] });
  h.github.add(2, h.clock.now, { assignees: ["someone"] });
  h.github.add(3, h.clock.now);
  h.github.add(4, h.clock.now);
  const id = await h.start(await flow(h, [find({ peek: true, count: true, assignee: "@none" })]));
  expect(await h.output(id, "find")).toMatchObject({ found: true, count: 2, countMore: false });
  expect((await h.run(id)).subjectKey).toBeNull();
});

it("[TC-PDAUTO-677] a bounded count reports the rest as unknown", async () => {
  const h = await issueHarness();
  for (let number = 1; number <= 91; number++) h.github.add(number, h.clock.now - number);
  const id = await h.start(await flow(h, [find({ peek: true, count: true })]));
  expect(await h.output(id, "find")).toMatchObject({ count: 90, countMore: true });
});

it("[TC-PDAUTO-707] another workflow counts claims separately from unassigned issues in the same stage", async () => {
  const h = await issueHarness();
  h.github.add(1, h.clock.now, { labels: ["in progress"] });
  h.github.add(2, h.clock.now, { labels: ["in progress"] });
  const take = await flow(h, [move({ issue: key, from: ["work"], giveBack: true }),
    { id: "hold", type: "approval", config: { title: "Ready?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] } }]);
  const taking = await h.start(take);
  expect((await h.step(taking, "hold"))?.status).toBe("waiting");
  const look = await flow(h, [find({ stage: ["work"], assignee: "@none", peek: true, count: true })]);
  const watching = await h.start(look);
  expect(await h.output(watching, "find")).toMatchObject({ count: 2, claimedCount: 1, countMore: false });
  expect((await h.run(watching)).subjectKey).toBeNull();
  await h.answer(taking, "yes");
  expect(await h.output(await h.start(look), "find")).toMatchObject({ count: 2, claimedCount: 0 });
});

it("[TC-PDAUTO-665] a claim outlives an ended run until cleanup lets it go", async () => {
  const h = await issueHarness();
  h.github.add(1, h.clock.now - 100);
  h.github.add(2, h.clock.now);
  const workflowId = await flow(h, [find()]);
  await h.db.getRepository(WorkflowIssueRecord).insert({
    workflowId, organizationId: ORG, subjectKey: key, stage: "next", state: {}, revision: 1, claimRunId: randomUUID(),
    createdAt: new Date(h.clock.now), updatedAt: new Date(h.clock.now),
  });
  const id = await h.start(workflowId);
  expect((await h.run(id)).subjectKey).toBe("acme/app#2");
});

it("[TC-PDAUTO-666] after a stop between the write and its receipt, read the tracker without sending twice", async () => {
  const h = await issueHarness();
  h.github.add(1, h.clock.now, { labels: ["in progress"] });
  const workflowId = await flow(h, [move({ issue: key })]);
  const runId = await h.start(workflowId);
  const step = await h.step(runId, "move");
  expect(step?.code).toBe("ISSUE_ELSEWHERE");
  const at = new Date(h.clock.now - 600_000);
  const id = randomUUID();
  await h.db.getRepository(WorkflowIssueRecord).insert({
    workflowId, organizationId: ORG, subjectKey: key, state: {}, revision: 1, stage: "next", claimRunId: runId, createdAt: at, updatedAt: at,
  });
  await h.db.getRepository(WorkflowIssueMove).insert({
    id, workflowId, organizationId: ORG, subjectKey: key, runId, stepId: step!.id, kind: "move", fromStage: "next", toStage: "work", status: "sending", createdAt: at,
  });
  h.clock.now += 600_000;
  await h.engine.sweep();
  await h.engine.sweep();
  expect(await h.db.getRepository(WorkflowIssueMove).findOneBy({ id })).toMatchObject({ status: "done" });
  expect(await h.db.getRepository(WorkflowIssueRecord).findOneBy({ workflowId, subjectKey: key })).toMatchObject({ stage: "work", claimRunId: null });
  expect(h.github.sent.every((r) => r.method === "GET")).toBe(true);
});

it("[TC-PDAUTO-666] a lost read after a write leaves a receipt to reconcile and never replays the move", async () => {
  const h = await issueHarness();
  const issue = h.github.add(1, h.clock.now);
  const answer = h.github.answer.bind(h.github);
  let offline = false;
  h.github.answer = (request) => {
    if (request.method === "POST" && request.path.endsWith("/labels")) {
      issue.labels = ["in progress"];
      offline = true;
      return { status: 200, json: issue.labels.map((name) => ({ name })) };
    }
    if (offline) return { status: 503, json: {} };
    return answer(request);
  };
  const id = await h.start(await flow(h, [move({ issue: key })]));
  expect((await h.step(id, "move"))?.code).toBe("ISSUE_UNCONFIRMED");
  offline = false;
  h.clock.now += 600_000;
  await h.engine.sweep();
  expect(await h.db.getRepository(WorkflowIssueMove).findBy({ runId: id })).toMatchObject([{ status: "done" }]);
  expect(h.github.sent.filter((r) => r.method !== "GET")).toHaveLength(1);
});

it("[TC-PDAUTO-663] moving a run's subject records the before and after and a second move is a no-op", async () => {
  const h = await issueHarness();
  const issue = h.github.add(1, h.clock.now);
  const answer = h.github.answer.bind(h.github);
  h.github.answer = (request) => {
    if (request.method === "POST" && request.path.endsWith("/labels") && Array.isArray(request.body.labels)) {
      issue.labels = request.body.labels.map(String);
      return { status: 200, json: issue.labels.map((name) => ({ name })) };
    }
    return answer(request);
  };
  const id = await h.start(await flow(h, [find(), move(), { ...move({ from: ["work"] }), id: "again" }]));
  expect(await h.output(id, "move")).toMatchObject({ key, from: "next", to: "work", moved: true });
  expect(await h.output(id, "again")).toMatchObject({ key, moved: false });
  expect(h.github.sent.filter((r) => r.method !== "GET")).toHaveLength(1);
  expect(await h.db.getRepository(WorkflowIssueMove).findBy({ runId: id, kind: "move" })).toMatchObject([{ status: "done", fromStage: "next", toStage: "work" }]);
  const ledger = new IssueLedger(h.db.manager, (await h.run(id)).workflowId, () => h.clock.now);
  expect(await ledger.list({ stage: "work" }, false)).toMatchObject({ total: 1, issues: [{ stage: { id: "work" }, claim: null }] });
  expect(await ledger.list({ stage: "next" }, false)).toMatchObject({ total: 0 });
  await h.db.getRepository(WorkflowIssueMove).update({ runId: id }, { assigneeBefore: "one", assigneeAfter: "two" });
  expect((await ledger.moves(key, true)).moves).toMatchObject([{ assigneeBefore: null, assigneeAfter: null }]);
  expect((await ledger.moves(key, false)).moves).toMatchObject([{ assigneeBefore: "one", assigneeAfter: "two" }]);
});

it("[TC-PDAUTO-724] renders a destination from a read and rejects undeclared and protected destinations before sending", async () => {
  for (const target of ["{{ nodes.find.output.stage }}", "{{ nodes.find.output.key }}", "{{ nodes.find.output.stage }}-unknown"]) {
    const h = await issueHarness();
    h.github.add(1, h.clock.now);
    const id = await h.start(await flow(h, [find(), move({ to: target })]));
    if (target === "{{ nodes.find.output.stage }}") expect(await h.output(id, "move")).toMatchObject({ to: "next", moved: false });
    else expect(await h.step(id, "move")).toMatchObject({ status: "failed", code: "STAGE_UNKNOWN" });
    expect(h.github.sent.every((r) => r.method === "GET")).toBe(true);
  }
});
