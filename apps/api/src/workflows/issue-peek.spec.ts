import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { WorkflowDefinition } from "@pdmux/core";

import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";
import { runOnlyChecked } from "./run-acts";
import { WorkflowStep } from "./workflow.entity";

/** `issue.find` with `peek` and `recentMinutes`: is there anything, or anything new, without taking it. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const NEW = { peek: true, recentMinutes: 30 };

/** A flow that looks and does nothing else. */
const look = (find: Json, kind: "github" | "jira" = "github"): Json =>
  definition([{ id: "find", type: "issue.find", config: { connection: kind, ...(kind === "github" ? { project: "acme/app" } : {}), ...find } }], [["start", "find"]]);

async function looked(h: IssueHarness, find: Json, options: { kind?: "github" | "jira"; dryRun?: boolean } = {}): Promise<{ run: string; output: Json; branch: string | null; status?: string; code: string | null }> {
  const run = await h.start((await h.service.create(ORG, OWNER, look(find, options.kind))).id, options.dryRun ? { dryRun: true } : {});
  const step = await h.step(run, "find");
  return { run, output: (step?.output ?? {}) as Json, branch: step?.branch ?? null, status: step?.status, code: step?.code ?? null };
}

/** Whether the run would be kept as one that only checked, had a schedule started it. */
async function onlyChecked(h: IssueHarness, runId: string, raw: Json): Promise<boolean> {
  const steps = await h.db.getRepository(WorkflowStep).find({ where: { runId } });
  return runOnlyChecked({ ...(await h.run(runId)), trigger: "schedule" }, steps, raw as unknown as WorkflowDefinition);
}

describe("[TC-PDFLOW-995] peek looks and takes nothing", () => {
  it("[TC-PDFLOW-995] the issue is not the run's, and a queue that minds every workflow's runs takes it", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    // Still open, as a run that goes on to wait for something would be.
    const peeking = await h.service.create(ORG, OWNER, queueFlow({ peek: true }, { name: "Peek" }));
    const run = await h.start(peeking.id);
    expect(await h.output(run)).toMatchObject({ found: true, key: "acme/app#1", title: "Issue 1" });
    expect(await h.run(run)).toMatchObject({ subjectKey: null, subjectUrl: null });
    expect((await h.run(run)).status).not.toBe("succeeded");
    const queue = await h.service.create(ORG, OWNER, queueFlow({ skip: { held: "any" } }));
    expect(await h.output(await h.start(queue.id))).toMatchObject({ found: true, key: "acme/app#1" });
  });

  it("[TC-PDFLOW-996] a run that only peeked is one that only checked, and one that took the issue is not", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    const peeked = await looked(h, { peek: true });
    expect(peeked).toMatchObject({ status: "succeeded", branch: "found" });
    expect(await onlyChecked(h, peeked.run, look({ peek: true }))).toBe(true);
    const taken = await looked(h, {});
    expect(await onlyChecked(h, taken.run, look({}))).toBe(false);
  });

  it("[TC-PDFLOW-997] a definition without it takes the issue as before, and so does peek: false", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    for (const find of [{}, { peek: false }]) expect((await h.run((await looked(h, find)).run)).subjectKey).toBe("acme/app#1");
  });
});

describe("[TC-PDAUTO-108] recentMinutes asks for what is new", () => {
  for (const kind of ["github", "jira"] as const) {
    it(`[TC-PDAUTO-108] ${kind}: an issue made inside the time is found, an older one is not`, async () => {
      const h = await issueHarness();
      const tracker = h[kind];
      tracker.add(1, h.clock.now - 40 * MIN);
      expect(await looked(h, NEW, { kind })).toMatchObject({ status: "succeeded", branch: "none", output: { found: false, recentMinutes: 30 } });
      const key = tracker.add(2, h.clock.now - 20 * MIN).key;
      tracker.add(3, h.clock.now - 10 * MIN);
      const now = await looked(h, NEW, { kind });
      expect(now).toMatchObject({ status: "succeeded", branch: "found", output: { found: true, key } });
      expect(now.output).not.toHaveProperty("recentMinutes");
      expect((await h.run(now.run)).subjectKey).toBeNull();
      expect(String((await looked(h, { ...NEW, order: "newest" }, { kind })).output.key)).toEndWith("3");
    });
  }

  it("[TC-PDAUTO-115] a dry run reads the tracker as a real one does", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - MIN);
    expect(await looked(h, NEW, { dryRun: true })).toMatchObject({ branch: "found", output: { key: "acme/app#1" } });
    expect(h.github.sent).toHaveLength(1);
  });
});

describe("[TC-PDAUTO-109] GitHub: an old issue that became something to do again", () => {
  it("[TC-PDAUTO-109] opened again 10 minutes ago is new; opened again an hour ago, or closed since, is not", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { updated: h.clock.now - 10 * MIN });
    h.github.events = [{ event: "reopened", at: h.clock.now - 60 * MIN, key: issue.key }, { event: "closed", at: h.clock.now - 5 * MIN, key: issue.key }];
    expect((await looked(h, NEW)).branch).toBe("none");
    h.github.events.push({ event: "reopened", at: h.clock.now - 10 * MIN, key: issue.key });
    expect(await looked(h, NEW)).toMatchObject({ branch: "found", output: { key: issue.key, title: "Issue 1" } });
    issue.closed = true;
    expect((await looked(h, NEW)).branch).toBe("none");
  });

  it("[TC-PDAUTO-110] given the label the node asks for is new; given another label, or without its other label, is not", async () => {
    const h = await issueHarness();
    const issue = h.github.add(1, h.clock.now - DAY, { updated: h.clock.now - MIN, labels: ["PDMUX"] });
    const asking = { ...NEW, labels: ["pdmux"] };
    h.github.events = [{ event: "labeled", label: "later", at: h.clock.now - MIN, key: issue.key }];
    expect((await looked(h, asking)).branch).toBe("none");
    h.github.events.push({ event: "labeled", label: "PDMUX", at: h.clock.now - MIN, key: issue.key });
    expect(await looked(h, asking)).toMatchObject({ branch: "found", output: { key: issue.key } });
    // Without a label condition, a label is nothing new to do.
    expect((await looked(h, NEW)).branch).toBe("none");
    expect((await looked(h, { ...asking, labels: ["pdmux", "ready"] })).branch).toBe("none");
  });

  it("[TC-PDAUTO-111] an old issue somebody only commented on is not new, nor is a pull request", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY, { updated: h.clock.now - MIN });
    h.github.add(2, h.clock.now - MIN, { pullRequest: true });
    h.github.events = [{ event: "reopened", at: h.clock.now - MIN, key: "acme/app#2" }, { event: "mentioned", at: h.clock.now - MIN, key: "acme/app#1" }];
    expect(await looked(h, NEW)).toMatchObject({ status: "succeeded", branch: "none" });
  });

  it("[TC-PDAUTO-112] events that do not reach back to the start are 'not known', never 'nothing new'", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    h.github.events = Array.from({ length: 300 }, (_, n) => ({ event: "mentioned", at: h.clock.now - n * 1_000, key: "acme/app#1" }));
    const run = await looked(h, NEW);
    expect(run).toMatchObject({ status: "failed", code: "ISSUE_RECENT_UNKNOWN" });
    expect(h.github.sent.filter((sent) => sent.path.endsWith("/events")).map((sent) => [sent.query.get("per_page"), sent.query.get("page")])).toEqual([["100", "1"], ["100", "2"], ["100", "3"]]);
    // One event from before the time, inside the pages, is the proof that the rest was seen.
    h.github.events[299]!.at = h.clock.now - 31 * MIN;
    expect(await looked(h, NEW)).toMatchObject({ status: "succeeded", branch: "none" });
    // Something found needs no proof.
    h.github.events = h.github.events.map((event) => ({ ...event, at: h.clock.now - 1_000 }));
    h.github.events[0] = { event: "reopened", at: h.clock.now, key: "acme/app#1" };
    expect((await looked(h, NEW)).branch).toBe("found");
  });

  it("[TC-PDAUTO-112] neither are more changed issues than it reads", async () => {
    const h = await issueHarness();
    for (let n = 1; n <= 11; n++) {
      h.github.add(n, h.clock.now - DAY, { closed: true });
      h.github.events.push({ event: "reopened", at: h.clock.now - MIN, key: `acme/app#${n}` });
    }
    expect(await looked(h, NEW)).toMatchObject({ status: "failed", code: "ISSUE_RECENT_UNKNOWN" });
    h.github.events.pop();
    expect((await looked(h, NEW)).branch).toBe("none");
  });
});

describe("[TC-PDAUTO-113] Jira: one query with relative times", () => {
  it("[TC-PDAUTO-113] [TC-PDAUTO-114] asks for made or status changed, keeps the author's jql in its brackets and leaves out what is done", async () => {
    for (const cloud of [true, false]) {
      const h = await issueHarness({ cloud });
      h.jira.add(1, h.clock.now - DAY, { statusChanged: h.clock.now - 10 * MIN });
      const run = await looked(h, { ...NEW, project: "OPS", jql: "labels = a OR labels = b" }, { kind: "jira" });
      expect(run).toMatchObject({ branch: "found", output: { key: "OPS-1" } });
      expect(String(h.jira.sent[0]?.body.jql ?? h.jira.sent[0]?.query.get("jql"))).toBe(
        'project = "OPS" AND statusCategory != Done AND (labels = a OR labels = b) AND (created >= "-30m" OR status CHANGED AFTER "-30m") ORDER BY created ASC, key ASC',
      );
      expect(h.jira.sent).toHaveLength(1);
    }
  });
});
