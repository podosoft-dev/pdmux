import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { ISSUE_STATE_LIMITS } from "@pdmux/core";

import { FakeComments, type FakePerson } from "../issue-trackers/comments.fixture";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, type IssueHarness, type Json } from "./issue-flow.fixture";
import { WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord, WorkflowRun } from "./workflow.entity";

/** What a workflow remembers of each issue: `subject.set`, the templates and the filter that read it, its limits, and a dry run's. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const HANA: FakePerson = { id: "hana", name: "Hana Kim" };
const ISSUES: Json = { issues: { state: ["judged", "watch"] } };
const KEY = (number: number): string => `acme/app#${number}`;

const read = (id = "get", issue = KEY(1)): Json => ({ id, type: "issue.get", config: { connection: "github", issue } });
const set = (values: Json, id = "remember"): Json => ({ id, type: "subject.set", config: { values } });
const say = (message: string): Json => ({ id: "tell", type: "notify", config: { title: "Read", message } });

interface Bench {
  h: IssueHarness;
  said: FakeComments;
  /** Saves a workflow of these steps one after another. */
  flow(steps: Json[], extra?: Json): Promise<string>;
  rows(): Promise<Array<{ key: string; state: Json }>>;
  message(runId: string): Promise<string | undefined>;
}

async function bench(): Promise<Bench> {
  const h = await issueHarness();
  const said = new FakeComments();
  const answer = h.github.answer.bind(h.github);
  const wire = h.github.wire.bind(h.github);
  h.github.wire = (issue) => ({ ...wire(issue), comments: said.count(issue.key) });
  h.github.answer = (sent) => said.github(sent.method, sent.path, sent.query) ?? answer(sent);
  for (const number of [1, 2, 3]) h.github.add(number, h.clock.now - DAY + number * MIN, {});
  return {
    h, said,
    async flow(steps, extra = ISSUES) {
      const ids = ["start", ...steps.map((step) => String(step.id))];
      return (await h.service.create(ORG, OWNER, definition(steps, steps.map((step, index) => [ids[index] ?? "", String(step.id), ...(index > 0 && steps[index - 1]?.type === "issue.find" ? ["found"] : [])] as [string, string, string?]), extra))).id;
    },
    rows: async () => (await h.db.getRepository(WorkflowIssueRecord).find({ order: { subjectKey: "ASC" } })).map(({ subjectKey, state }) => ({ key: subjectKey, state })),
    async message(runId) {
      const sent = (await h.output(runId, "tell")).wouldSend as { message?: string } | undefined;
      return sent?.message ?? h.notes.at(-1)?.message;
    },
  };
}

describe("[TC-PDAUTO-653] subject.set", () => {
  it("[TC-PDAUTO-653] writes the values of the run's own issue, keeps the others and clears with an empty text", async () => {
    const b = await bench();
    const flow = await b.flow([read(), set({ judged: "{{ nodes.get.output.lastComment.id }}", watch: "yes" })]);
    const comment = b.said.say(KEY(1), HANA, b.h.clock.now - MIN);
    const run = await b.h.start(flow);
    expect(await b.h.output(run, "remember")).toEqual({ subject: KEY(1), values: { judged: String(comment.id), watch: "yes" }, cleared: [] });
    expect(await b.rows()).toEqual([{ key: KEY(1), state: { judged: String(comment.id), watch: "yes" } }]);
    const memory = new WorkflowIssueMemory(b.h.db.getRepository(WorkflowIssueRecord), () => b.h.clock.now);
    await memory.write({ workflowId: flow, organizationId: ORG, subject: { key: KEY(1), url: null } }, { values: {}, cleared: ["watch"] });
    expect(await b.rows()).toEqual([{ key: KEY(1), state: { judged: String(comment.id) } }]);
    // Clearing what was never written leaves nothing behind.
    await memory.write({ workflowId: flow, organizationId: ORG, subject: { key: KEY(2), url: null } }, { values: {}, cleared: ["watch"] });
    expect(await b.rows()).toHaveLength(1);
  });

  it("[TC-PDAUTO-653] a value over 500 characters fails, writes none of them and is not repeated in the error", async () => {
    const b = await bench();
    b.said.say(KEY(1), HANA, b.h.clock.now - MIN, "🗂".repeat(501));
    const long = await b.h.start(await b.flow([read(), set({ watch: "x", judged: "{{ nodes.get.output.comments.0.body }}" })]));
    const step = await b.h.step(long, "remember");
    expect(step).toMatchObject({ status: "failed", code: "SUBJECT_VALUE_TOO_LONG" });
    expect(JSON.stringify(step)).not.toContain("🗂");
    expect(await b.rows()).toEqual([]);
  });

  it("[TC-PDAUTO-653] a run about no issue fails with SUBJECT_MISSING", async () => {
    const b = await bench();
    expect(await b.h.step(await b.h.start(await b.flow([set({ watch: "x" })])), "remember")).toMatchObject({ status: "failed", code: "SUBJECT_MISSING" });
  });

  it("[TC-PDAUTO-653] what a stranger wrote is remembered as text and never read as a template", async () => {
    const b = await bench();
    b.said.say(KEY(1), HANA, b.h.clock.now - MIN, "{{ run.id }} 🗂");
    const run = await b.h.start(await b.flow([read(), set({ judged: "{{ nodes.get.output.comments.0.body }}" }), say("[{{ subject.state.judged }}]")]));
    expect(await b.message(run)).toBe("[{{ run.id }} 🗂]");
  });
});

describe("[TC-PDAUTO-654] reading what is remembered", () => {
  it("[TC-PDAUTO-654] a later run reads it, and before anything was written or without an issue it is an empty text", async () => {
    const b = await bench();
    const asks: Json = { id: "any", type: "condition", config: { left: "[{{ subject.state.watch }}]", op: "eq", right: "[]" } };
    const before = await b.h.start(await b.flow([asks]));
    expect(await b.h.step(before, "any")).toMatchObject({ status: "succeeded", branch: "true" });
    const flow = await b.flow([read(), say("[{{ subject.state.watch }}]"), set({ watch: "seen" })]);
    expect(await b.message(await b.h.start(flow))).toBe("[]");
    expect(await b.message(await b.h.start(flow))).toBe("[seen]");
    // Another workflow's is its own.
    expect(await b.message(await b.h.start(await b.flow([read(), say("[{{ subject.state.watch }}]")])))).toBe("[]");
  });
});

describe("[TC-PDAUTO-655] issue.find by what is remembered", () => {
  const find = (state: Json, more: Json = {}): Json => ({ id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", state, ...more } });

  it("[TC-PDAUTO-655] finds the first issue whose value is the one asked for, or is not", async () => {
    const b = await bench();
    const flow = await b.flow([find({ watch: { is: "" } }), set({ watch: "seen" })]);
    for (const number of [1, 2, 3]) expect((await b.h.output(await b.h.start(flow), "find")).key).toBe(KEY(number));
    expect(await b.h.output(await b.h.start(flow), "find")).toEqual({ found: false });
    // No comment was read, and no account asked for: nothing needed them.
    expect([b.said.read, b.said.accountsAsked]).toEqual([[], 0]);
  });

  it("[TC-PDAUTO-655] compares with the newest comment: an issue is found again once somebody writes", async () => {
    const b = await bench();
    for (const more of [{}, { skip: { held: "any" } }]) {
      const flow = await b.flow([find({ judged: { isNot: "@lastComment" } }, more), set({ judged: "{{ nodes.find.output.lastComment.id }}" })]);
      const found = async (): Promise<unknown> => (await b.h.output(await b.h.start(flow), "find")).key;
      // Without a comment both are empty, so there is nothing to judge.
      if (b.said.count(KEY(2)) === 0) expect(await found()).toBeUndefined();
      b.said.say(KEY(2), HANA, b.h.clock.now - MIN);
      expect([await found(), await found()]).toEqual([KEY(2), undefined]);
      b.said.say(KEY(2), HANA, b.h.clock.now);
      expect([await found(), await found()]).toEqual([KEY(2), undefined]);
    }
  });
});

describe("[TC-PDAUTO-656] how long and how much is remembered", () => {
  it("[TC-PDAUTO-656] outlives the runs and goes with the workflow", async () => {
    const b = await bench();
    const flow = await b.flow([read(), say("[{{ subject.state.watch }}]"), set({ watch: "seen" })]);
    await b.h.start(flow);
    await b.h.db.getRepository(WorkflowRun).delete({ workflowId: flow });
    expect(await b.message(await b.h.start(flow))).toBe("[seen]");
    await b.h.db.getRepository(WorkflowRun).delete({ workflowId: flow });
    await b.h.service.remove(ORG, flow, OWNER);
    expect(await b.rows()).toEqual([]);
  });

  it("[TC-PDAUTO-656] when it is full an issue untouched for a year gives way, and without one the step says so and forgets nothing", async () => {
    const b = await bench();
    const flow = await b.flow([read(), set({ watch: "seen" })]);
    const repo = b.h.db.getRepository(WorkflowIssueRecord);
    const young = new Date(b.h.clock.now - (ISSUE_STATE_LIMITS.idleDays - 1) * DAY);
    const rows = Array.from({ length: ISSUE_STATE_LIMITS.issues }, (_, index) => ({ workflowId: flow, organizationId: ORG, subjectKey: `acme/old#${index}`, subjectUrl: null, state: { watch: "x" }, tries: null, triesFrom: null, revision: 1, createdAt: young, updatedAt: young }));
    for (let from = 0; from < rows.length; from += 500) await repo.insert(rows.slice(from, from + 500));
    expect(await b.h.step(await b.h.start(flow), "remember")).toMatchObject({ status: "failed", code: "SUBJECT_STATE_FULL" });
    expect(await repo.count()).toBe(ISSUE_STATE_LIMITS.issues);
    await repo.update({ workflowId: flow, subjectKey: "acme/old#7" }, { updatedAt: new Date(young.getTime() - 2 * DAY) });
    expect(await b.h.step(await b.h.start(flow), "remember")).toMatchObject({ status: "succeeded" });
    expect([await repo.count(), await repo.countBy({ subjectKey: "acme/old#7" }), await repo.countBy({ subjectKey: KEY(1) })]).toEqual([ISSUE_STATE_LIMITS.issues, 0, 1]);
  });
});

describe("[TC-PDAUTO-658] a dry run", () => {
  it("[TC-PDAUTO-658] writes nothing, says what it would have, and its later steps read that", async () => {
    const b = await bench();
    const flow = await b.flow([read(), set({ watch: "seen", judged: "" }), say("[{{ subject.state.watch }}]")]);
    const run = await b.h.start(flow, { dryRun: true });
    expect(await b.h.output(run, "remember")).toEqual({ subject: KEY(1), values: { watch: "seen" }, cleared: ["judged"], sent: false, wouldSend: { kind: "subject-state", values: { watch: "seen", judged: "" } } });
    expect(await b.message(run)).toBe("[seen]");
    expect(await b.rows()).toEqual([]);
  });
});
