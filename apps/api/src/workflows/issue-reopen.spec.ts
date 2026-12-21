import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { renderJsonTemplate } from "@pdmux/core";

import { FakeComments, type FakeComment, type FakePerson } from "../issue-trackers/comments.fixture";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type FakeIssue, type IssueHarness, type Json } from "./issue-flow.fixture";
import { WorkflowIssueRecord } from "./workflow.entity";

afterEach(closeHarnesses);
afterAll(dropSchema);

const stages = [
  { id: "waiting", github: { state: "open" }, jira: { statuses: ["1"] } },
  { id: "review", github: { state: "closed" }, jira: { statuses: ["2"] } },
];
const rules = { issues: { stages } };
const human = { id: "reader" };
const bot = { id: "ci", app: true };
const me = { id: "flow-account" };
const template = "{{ subject.reopened }} | {{ subject.newCommentCount }} | {{ subject.newComments }}";

interface Bench {
  h: IssueHarness;
  issue: FakeIssue;
  said: FakeComments;
  workflow: string;
  say(person: FakePerson | null, body?: string): FakeComment;
  saved(): Promise<WorkflowIssueRecord | null>;
}

async function bench(kind: "github" | "jira", mode: "hold" | "tell" | "get" = "hold", maxAttempts = 1): Promise<Bench> {
  const h = await issueHarness();
  const said = new FakeComments();
  const issue = h[kind].add(1, h.clock.now - 60 * MIN);
  const github = h.github.answer.bind(h.github);
  const wire = h.github.wire.bind(h.github);
  h.github.wire = (item) => ({ ...wire(item), comments: said.count(item.key) });
  h.github.answer = (sent) => said.github(sent.method, sent.path, sent.query) ?? github(sent);
  const jira = h.jira.answer.bind(h.jira);
  const jiraWire = h.jira.wire.bind(h.jira);
  h.jira.wire = (item, fields) => {
    const value = jiraWire(item, fields);
    if (fields.includes("status")) (value.fields as Json).status = item.closed ? { id: "2", name: "Review" } : { id: "1", name: "Waiting" };
    return value;
  };
  h.jira.answer = (sent) => {
    const answer = said.jira(sent.method, sent.path, sent.query) ?? jira(sent);
    if (sent.path.endsWith("/search/jql") && answer.status === 200) {
      const page = answer.json as { issues: Json[] };
      const review = String(sent.body.jql).includes("status in (2)");
      page.issues = page.issues.filter(({ key }) => Boolean(h.jira.issues.find((one) => one.key === key)?.closed) === review);
    }
    return answer;
  };
  const config = {
    connection: kind, project: kind === "github" ? "acme/app" : "OPS", stage: ["waiting"], assignee: "@none",
    reopen: { stages: ["review"], quietMinutes: 10 }, skip: { held: "any", maxAttempts },
  };
  const flow = { ...queueFlow(config, { kind }), ...rules };
  if (mode === "get") {
    const edges = (flow as Json).edges as Json[];
    edges[1]!.to = "get";
    edges.push({ id: "read", from: "get", to: "hold", when: "success" });
    ((flow as Json).nodes as Json[]).push({ id: "get", type: "issue.get", position: { x: 0, y: 0 }, config: { connection: kind, issue: "{{ subject.key }}" } });
  }
  const tell = definition([
    { id: "check", type: "condition", config: { left: template, op: "eq", right: "false | 0 | " } },
    { id: "find", type: "issue.find", config },
    { id: "tell", type: "notify", config: { title: "Comments", message: template } },
  ], [["start", "check"], ["check", "find", "true"], ["find", "tell", "found"]], rules);
  const workflow = (await h.service.create(ORG, OWNER, mode === "tell" ? tell : flow)).id;
  return {
    h, issue, workflow, said,
    say(person, body) {
      issue.updated = h.clock.now;
      return said.say(issue.key, person, issue.updated, body);
    },
    saved: () => h.db.getRepository(WorkflowIssueRecord).findOneBy({ workflowId: workflow, subjectKey: issue.key }),
  };
}

for (const kind of ["github", "jira"] as const) {
  describe(kind, () => {
    it("[TC-PDAUTO-674] a quiet human reply to a previously handled issue takes priority and restarts its attempts", async () => {
      const { h, issue, workflow, say, said } = await bench(kind);
      await h.answer(await h.start(workflow), "go");
      say(me);
      say(bot);
      say(null);
      issue.closed = true;
      h.clock.now += 10 * MIN;
      expect((await h.output(await h.start(workflow))).found).toBe(false);
      const first = say(human, "one");
      say(bot);
      const second = say(human, "two");
      h.clock.now += 10 * MIN - 1;
      expect((await h.output(await h.start(workflow))).found).toBe(false);
      h.clock.now++;
      issue.closed = false;
      expect((await h.output(await h.start(workflow))).found).toBe(false);
      issue.closed = true;
      const stranger = h[kind].add(3, h.clock.now - 30 * MIN, { closed: true });
      said.say(stranger.key, human, h.clock.now - 20 * MIN);
      const fresh = h[kind].add(2, h.clock.now);
      const run = await h.start(workflow);
      expect(await h.output(run)).toMatchObject({
        found: true, key: issue.key, stage: "review", attemptsReset: true, reopened: true, newCommentCount: 2,
        newComments: [{ id: String(first.id), author: "reader", authorId: "reader", body: "one", bodyTruncated: false }, { id: String(second.id), body: "two" }],
      });
      expect((await h.run(run)).subjectReset).toBe(true);
      expect((await h.output(await h.start(workflow))).key).toBe(fresh.key);
      if (kind === "github") expect(h.github.sent.some((s) => s.path.endsWith("/issues/comments") && s.query.get("direction") === "desc")).toBe(true);
      else expect(h.jira.sent.some((s) => /status in \(2\).*updated >=/.test(String(s.body.jql)))).toBe(true);
    });

    it("[TC-PDAUTO-674] without the account a comment cannot be counted as somebody else's", async () => {
      const { h, workflow, said } = await bench(kind);
      said.me = 403;
      expect(await h.step(await h.start(workflow), "find")).toMatchObject({ status: "failed", code: "ISSUE_ACCOUNT_UNKNOWN" });
    });

    it("[TC-PDAUTO-676] acknowledges only successful work or hand-off, leaving a reply during work for next time", async () => {
      const { h, issue, workflow, say, saved } = await bench(kind, "hold", 3);
      const first = await h.start(workflow);
      const initial = issue.updated;
      const reply = say(human);
      issue.closed = true;
      await h.answer(first, "go");
      expect((await saved())?.seenCommentAt?.getTime()).toBe(initial);
      h.clock.now += 10 * MIN;
      expect(await h.output(await h.start(workflow, { dryRun: true }))).toMatchObject({ reopened: true, newCommentCount: 1 });
      expect((await saved())?.seenCommentAt?.getTime()).toBe(initial);
      const again = await h.start(workflow);
      await h.answer(again, "fail");
      expect((await saved())?.seenCommentAt?.getTime()).toBe(initial);
      h.clock.now += MIN;
      const retry = await h.start(workflow);
      expect((await h.run(retry)).subjectReset).toBe(false);
      expect(await h.output(retry)).toMatchObject({ reopened: true, newCommentCount: 1 });
      const last = say(human);
      await h.answer(retry, "hand");
      expect((await saved())?.seenCommentId).toBe(String(reply.id));
      h.clock.now += 10 * MIN;
      const follow = await h.start(workflow);
      expect(await h.output(follow)).toMatchObject({ reopened: true, newCommentCount: 1, newComments: [{ id: String(last.id) }] });
      await h.answer(follow, "go");
      expect((await saved())?.seenCommentId).toBe(String(last.id));
      expect((await h.output(await h.start(workflow))).found).toBe(false);
    });

    it("[TC-PDAUTO-676] the newest comment actually read breaks ties on the tracker's clock", async () => {
      const { h, issue, workflow, say, saved } = await bench(kind, "get");
      const read = say(human);
      const first = await h.start(workflow);
      issue.closed = true;
      const later = say(human);
      await h.answer(first, "go");
      expect((await saved())?.seenCommentId).toBe(String(read.id));
      h.clock.now += 10 * MIN;
      expect(await h.output(await h.start(workflow))).toMatchObject({ newCommentCount: 1, newComments: [{ id: String(later.id) }] });
    });
  });
}

it("[TC-PDAUTO-675] templates keep types without an issue, and show bounded, oldest-first comments as data", async () => {
  expect(renderJsonTemplate(["{{ subject.reopened }}", "{{ subject.newCommentCount }}", "{{ subject.newComments }}"], { inputs: {}, trigger: {}, nodes: {} })).toEqual({ ok: true, value: [false, 0, ""] });
  const { h, issue, workflow, say } = await bench("github", "tell");
  const first = await h.start(workflow);
  expect(await h.step(first, "check")).toMatchObject({ status: "succeeded", branch: "true" });
  expect(h.notes.at(-1)?.message?.trim()).toBe("false | 0 |");
  issue.closed = true;
  say(human, "first {{ run.id }}");
  say(human, "second " + "🧪".repeat(800));
  say(human, "last");
  h.clock.now += 10 * MIN;
  const run = await h.start(workflow);
  expect((await h.run(run)).status).toBe("succeeded");
  const message = h.notes.at(-1)?.message ?? "";
  expect(message).toContain("true | 3 | reader (");
  expect(message).toContain("first {{ run.id }}");
  expect(message).toContain("second 🧪");
  expect(message).not.toContain("�");
  expect(message).toContain("1 comment omitted");
  expect(Buffer.byteLength(message)).toBeLessThanOrEqual(2_000 + "true | 3 | ".length);
});
