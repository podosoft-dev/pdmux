import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeHarnesses, definition, dropSchema, issueHarness, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";

/** `issue.update` with `assignee: "@none"`: the issue is left with nobody, and the tracker's own answer is what says so. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;

/** One run of an update that clears the assignee of `issue`; the step's status, code, message and output. */
async function clear(h: IssueHarness, kind: "github" | "jira", issue: string, options: { dryRun?: boolean } = {}): Promise<{ status?: string; code: string | null; message: string | null; output: Json }> {
  const flow = definition([{ id: "back", type: "issue.update", config: { connection: kind, issue, assignee: "@none" } }], [["start", "back"]]);
  const run = await h.start((await h.service.create(ORG, OWNER, flow)).id, options);
  const step = await h.step(run, "back");
  return { status: step?.status, code: step?.code ?? null, message: step?.message ?? null, output: await h.output(run, "back") };
}

describe("[TC-PDFLOW-802] GitHub: @none takes every assignee off", () => {
  it("[TC-PDFLOW-802] [TC-PDFLOW-803] sends an empty list, two people are gone, and the output says so", async () => {
    const h = await issueHarness();
    const one = h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    const two = h.github.add(2, h.clock.now - DAY, { assignees: ["ana", "ben"] });
    for (const issue of [one, two]) {
      h.github.sent.length = 0;
      const done = await clear(h, "github", issue.key);
      expect(done).toMatchObject({ status: "succeeded", output: { key: issue.key, assignee: null, unassigned: true, status: null, comment: null } });
      expect(issue.assignees).toEqual([]);
      expect(h.github.sent.map((sent) => [sent.method, sent.path, sent.body])).toEqual([["PATCH", `/repos/acme/app/issues/${issue.key.split("#")[1]}`, { assignees: [] }]]);
    }
  });

  it("[TC-PDFLOW-807] a connection that may not write is answered 200 with nothing changed, and the step fails", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    h.github.mayWrite = false;
    const done = await clear(h, "github", issue.key);
    expect(done).toMatchObject({ status: "failed", code: "ISSUE_ASSIGNEE_REFUSED" });
    expect(done.message).toContain("did not clear the assignees of acme/app#1");
  });

  it("[TC-PDFLOW-807] one that refuses outright (422) fails the step the same way, with its reason", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    const answer = h.github.answer.bind(h.github);
    h.github.answer = (sent) => (sent.method === "PATCH" ? { status: 422, json: { message: "Validation Failed" } } : answer(sent));
    const done = await clear(h, "github", issue.key);
    expect(done).toMatchObject({ status: "failed", code: "ISSUE_ASSIGNEE_REFUSED" });
    expect(done.message).toContain("Validation Failed");
  });

  it("[TC-PDFLOW-806] an answer that does not say who is assigned is not read as nobody", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    const wire = h.github.wire.bind(h.github);
    h.github.wire = (issue) => ({ ...wire(issue), assignees: undefined });
    expect(await clear(h, "github", "acme/app#1")).toMatchObject({ status: "failed", code: "ISSUE_TRACKER_ANSWER_INVALID" });
  });
});

describe("[TC-PDFLOW-804] Jira: @none is a null account, read back", () => {
  for (const cloud of [true, false]) {
    it(cloud ? "[TC-PDFLOW-804] Cloud: accountId null, then the issue is read" : "[TC-PDFLOW-805] Data Center: name null, then the issue is read", async () => {
      const h = await issueHarness({ cloud });
      const issue = h.jira.add(1, h.clock.now - DAY, { assignees: ["5b10a2844c20165700ede21g"] });
      expect(await clear(h, "jira", "OPS-1")).toMatchObject({ status: "succeeded", output: { key: "OPS-1", assignee: null, unassigned: true } });
      expect(issue.assignees).toEqual([]);
      const base = `/rest/api/${cloud ? 3 : 2}/issue/OPS-1`;
      expect(h.jira.sent.map((sent) => [sent.method, sent.path, sent.body, sent.query.get("fields")])).toEqual([
        ["PUT", `${base}/assignee`, cloud ? { accountId: null } : { name: null }, null], ["GET", base, {}, "assignee"],
      ]);
    });
  }

  it("[TC-PDFLOW-806] an accepted request that changed nothing fails the step", async () => {
    const h = await issueHarness();
    h.jira.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    h.jira.ignoresAssignee = true;
    expect(await clear(h, "jira", "OPS-1")).toMatchObject({ status: "failed", code: "ISSUE_ASSIGNEE_REFUSED" });
  });

  it("[TC-PDFLOW-806] an answer without the field is not read as nobody", async () => {
    const h = await issueHarness();
    h.jira.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    h.jira.ignoresAssignee = true;
    const wire = h.jira.wire.bind(h.jira);
    h.jira.wire = (issue, fields) => wire(issue, fields.filter((field) => field !== "assignee"));
    expect(await clear(h, "jira", "OPS-1")).toMatchObject({ status: "failed", code: "ISSUE_TRACKER_ANSWER_INVALID" });
  });

  it("[TC-PDFLOW-808] a project that needs an assignee answers 400, and the sentence says where to look", async () => {
    const h = await issueHarness();
    const issue = h.jira.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    h.jira.needsAssignee = true;
    const done = await clear(h, "jira", "OPS-1");
    expect(done).toMatchObject({ status: "failed", code: "ISSUE_ASSIGNEE_REFUSED" });
    expect(done.message).toContain("check that its project allows issues without an assignee: ");
    expect(done.message).toContain("Issues must be assigned.");
    expect(issue.assignees).toEqual(["ana"]);
  });
});

describe("[TC-PDFLOW-809] an issue that has no assignee stays a success", () => {
  it("[TC-PDFLOW-809] on both trackers", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    h.jira.add(1, h.clock.now - DAY);
    for (const [kind, key] of [["github", "acme/app#1"], ["jira", "OPS-1"]] as const) expect(await clear(h, kind, key)).toMatchObject({ status: "succeeded", output: { unassigned: true } });
  });
});

describe("[TC-PDFLOW-812] a dry run says it and does not do it", () => {
  it("[TC-PDFLOW-812] nothing is sent and wouldSend keeps @none", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    const done = await clear(h, "github", issue.key, { dryRun: true });
    expect(done).toMatchObject({ status: "succeeded", output: { sent: false, assignee: null, wouldSend: { kind: "issue", key: issue.key, assignee: "@none" } } });
    expect(done.output).not.toHaveProperty("unassigned");
    expect(h.github.sent).toEqual([]);
    expect(issue.assignees).toEqual(["ana"]);
  });
});

describe("[TC-PDFLOW-813] the clean-up of a run that failed gives the issue back to the queue", () => {
  it("[TC-PDFLOW-813] clears the assignee of the run's own issue", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { assignees: ["ana"] });
    const flow = queueFlow({ skip: { held: "workflow" } }, { cleanup: [{ id: "back", type: "issue.update", config: { connection: "github", issue: "{{ subject.key }}", assignee: "@none" } }] });
    const run = await h.start((await h.service.create(ORG, OWNER, flow)).id);
    expect(issue.assignees).toEqual(["ana"]);
    await h.answer(run, "fail");
    expect(await h.run(run)).toMatchObject({ status: "failed", cleanupStatus: "succeeded" });
    expect(await h.output(run, "back")).toMatchObject({ key: "acme/app#1", unassigned: true });
    expect(issue.assignees).toEqual([]);
  });
});
