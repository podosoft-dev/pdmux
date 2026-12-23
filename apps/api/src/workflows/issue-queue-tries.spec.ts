import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { ISSUE_SKIP_COUNT_STATUSES } from "@pdmux/core";

import { closeHarnesses, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";
import { WorkflowRun } from "./workflow.entity";

/** Which runs count as a try at an issue (`skip.countStatuses`) and what starts the count again (`skip.resetOnChange`). */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const FAILS_COUNT = ["failed", "cancelled"];

/** One try: the run takes what it finds and ends as `how`. Says what the find said, and lets `later` pass. */
async function attempt(h: IssueHarness, workflowId: string, how: "go" | "fail" | "hand" | "cancel" = "fail", later = MIN): Promise<Json> {
  const run = await h.start(workflowId);
  const output = await h.output(run);
  if (output.found === true) {
    if (how === "cancel") await h.service.cancelRun(ORG, run, OWNER);
    else await h.answer(run, how);
    await h.settle();
  }
  h.clock.now += later;
  return output;
}

async function queue(skip: Json, kind: "github" | "jira" = "github", options: { cleanup?: Json[]; cloud?: boolean } = {}): Promise<{ h: IssueHarness; id: string }> {
  const h = await issueHarness({ ...(options.cloud === undefined ? {} : { cloud: options.cloud }) });
  const workflow = await h.service.create(ORG, OWNER, queueFlow({ skip }, { kind, ...(options.cleanup ? { cleanup: options.cleanup } : {}) }));
  return { h, id: workflow.id };
}

const why = (output: Json): unknown => (output.skipped as { reasons?: unknown } | undefined)?.reasons ?? null;
const statuses = async (h: IssueHarness): Promise<string[]> => (await h.db.getRepository(WorkflowRun).find({ order: { createdAt: "ASC" } })).map((run) => run.status);

describe("[TC-PDFLOW-779] countStatuses names the endings that are a try", () => {
  it("[TC-PDFLOW-779] runs that succeeded do not use up the tries when only failures and cancellations count", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 2, countStatuses: FAILS_COUNT });
    h.github.add(1, h.clock.now - DAY);
    for (let n = 0; n < 3; n++) expect((await attempt(h, id, "go")).key).toBe("acme/app#1");
    expect(await statuses(h)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(await attempt(h, id, "go")).toMatchObject({ found: true, key: "acme/app#1" });
  });

  it("[TC-PDFLOW-780] failed and cancelled runs do, and the issue is passed over as tried too often", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 2, countStatuses: FAILS_COUNT });
    h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "fail");
    await attempt(h, id, "hand");
    await attempt(h, id, "cancel");
    expect(await statuses(h)).toEqual(["failed", "handed-over", "cancelled"]);
    expect(await attempt(h, id)).toMatchObject({ found: false, skipped: { total: 1, reasons: { attempts: 1 }, keys: [{ key: "acme/app#1", reason: "attempts" }] } });
  });

  it("[TC-PDFLOW-781] a definition without it counts every ending, as before", async () => {
    for (const how of ["go", "fail", "hand", "cancel"] as const) {
      const { h, id } = await queue({ held: "workflow", maxAttempts: 1 });
      h.github.add(1, h.clock.now - DAY);
      expect((await attempt(h, id, how)).found).toBe(true);
      expect({ how, why: why(await attempt(h, id)) }).toEqual({ how, why: { held: 0, attempts: 1, cooldown: 0, subject: 0, created: 0 } });
    }
    expect(ISSUE_SKIP_COUNT_STATUSES).toHaveLength(4);
  });

  it("[TC-PDFLOW-782] the cool-down follows a run that is no try all the same", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 2, countStatuses: ["failed"], cooldownMinutes: 30 });
    h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "go", 29 * MIN);
    expect(await attempt(h, id, "go", 2 * MIN)).toMatchObject({ found: false, skipped: { reasons: { cooldown: 1 } } });
    expect((await attempt(h, id, "go")).key).toBe("acme/app#1");
  });
});

describe("[TC-PDFLOW-788] resetOnChange counts the tries again once the issue changed", () => {
  const rule = { held: "workflow", maxAttempts: 2, resetOnChange: true };

  it("[TC-PDFLOW-788] [TC-PDFLOW-789] [TC-PDFLOW-795] takes an issue at its limit again after a change, up to the limit, and says it counts again", async () => {
    const { h, id } = await queue(rule);
    const issue = h.github.add(1, h.clock.now - DAY);
    const first = [await attempt(h, id), await attempt(h, id), await attempt(h, id)];
    expect(first.map((output) => [output.found, output.attemptsReset])).toEqual([[true, undefined], [true, undefined], [false, undefined]]);

    h.clock.now += 10 * MIN;
    issue.updated = h.clock.now;
    h.clock.now += MIN;
    const then = [await attempt(h, id), await attempt(h, id), await attempt(h, id), await attempt(h, id)];
    // Two more tries, the first of them saying that the count began again; then the limit holds as it did.
    expect(then.map((output) => [output.found, output.attemptsReset])).toEqual([[true, true], [true, undefined], [false, undefined], [false, undefined]]);
    expect(why(then[2]!)).toMatchObject({ attempts: 1 });
    const runs = await h.db.getRepository(WorkflowRun).find({ where: { subjectKey: "acme/app#1" }, order: { createdAt: "ASC" } });
    expect(runs.map((run) => run.subjectReset)).toEqual([false, false, true, false]);
  });

  it("[TC-PDFLOW-790] a change the run or its clean-up made is not one that counts", async () => {
    // The clean-up takes ten minutes of the clock and writes the issue at its end.
    const { h, id } = await queue({ ...rule, maxAttempts: 1 }, "github", {
      cleanup: [{ id: "rest", type: "delay", config: { ms: 10 * MIN } }, { id: "back", type: "issue.update", config: { connection: "github", issue: "{{ subject.key }}", assignee: "ana" } }],
    });
    const issue = h.github.add(1, h.clock.now - DAY);
    const run = await h.start(id);
    issue.updated = h.clock.now;
    await h.answer(run, "fail");
    const ended = await h.run(run);
    expect(ended).toMatchObject({ status: "failed", cleanupStatus: "running" });
    // [TC-PDFLOW-791] While the clean-up runs nothing that happens to the issue starts the count again.
    h.clock.now += 5 * MIN;
    issue.updated = h.clock.now;
    expect(why(await h.output(await h.start(id)))).toMatchObject({ attempts: 1 });
    h.clock.now += 5 * MIN;
    await h.settle();
    expect((await h.run(run)).cleanupStatus).toBe("succeeded");
    expect(issue.updated - ended.finishedAt!.getTime()).toBe(10 * MIN);
    h.clock.now += 5 * MIN;
    expect(why(await h.output(await h.start(id)))).toMatchObject({ attempts: 1 });
    // The same change by somebody else, after it.
    issue.updated = h.clock.now;
    h.clock.now += MIN;
    expect(await h.output(await h.start(id))).toMatchObject({ found: true, attemptsReset: true });
  });

  it("[TC-PDFLOW-790] nor is one that came within a minute of the run's end: the tracker's own answer to what it wrote", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1 });
    const issue = h.github.add(1, h.clock.now - DAY);
    const run = await h.start(id);
    await h.answer(run, "fail");
    const end = (await h.run(run)).finishedAt!.getTime();
    h.clock.now += 10 * MIN;
    for (const [after, found] of [[-1_000, false], [60_000, false], [61_000, true]] as const) {
      issue.updated = end + after;
      const output = await h.output(await h.start(id, { dryRun: true }));
      expect({ after, found: output.found }).toEqual({ after, found });
    }
  });

  it("[TC-PDFLOW-791] an ended run whose clean-up still runs keeps the count, however the issue changed", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1 }, "github", { cleanup: [{ id: "rest", type: "delay", config: { ms: 10 * MIN } }] });
    const issue = h.github.add(1, h.clock.now - DAY);
    const run = await h.start(id);
    await h.answer(run, "fail");
    h.clock.now += 5 * MIN;
    issue.updated = h.clock.now;
    expect(why(await h.output(await h.start(id)))).toMatchObject({ attempts: 1 });
    h.clock.now += 5 * MIN;
    await h.settle();
    h.clock.now += 5 * MIN;
    issue.updated = h.clock.now;
    expect(await h.output(await h.start(id))).toMatchObject({ found: true, attemptsReset: true });
  });

  it("[TC-PDFLOW-792] a changed issue still rests first", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1, cooldownMinutes: 30 });
    const issue = h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "fail", 10 * MIN);
    issue.updated = h.clock.now;
    expect(why(await attempt(h, id, "fail", 21 * MIN))).toEqual({ held: 0, attempts: 0, cooldown: 1, subject: 0, created: 0 });
    expect(await attempt(h, id)).toMatchObject({ found: true, attemptsReset: true });
  });

  it("[TC-PDFLOW-793] without it a change brings nothing back", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1 });
    const issue = h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "fail", 10 * MIN);
    issue.updated = h.clock.now;
    expect(why(await attempt(h, id))).toMatchObject({ attempts: 1 });
  });

  it("[TC-PDFLOW-794] a time that cannot be read is no change", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1 });
    const issue = h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "fail", 10 * MIN);
    issue.updated = h.clock.now;
    const wire = h.github.wire.bind(h.github);
    for (const said of ["soon", null, undefined, 5]) {
      h.github.wire = (each) => ({ ...wire(each), updated_at: said });
      expect(await attempt(h, id)).toMatchObject({ found: false, skipped: { reasons: { attempts: 1 } } });
    }
  });

  it("[TC-PDFLOW-798] GitHub is judged from the list it answers, without another call", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1 });
    const issue = h.github.add(1, h.clock.now - DAY);
    await attempt(h, id, "fail", 10 * MIN);
    issue.updated = h.clock.now;
    h.github.sent.length = 0;
    expect(await attempt(h, id)).toMatchObject({ found: true, attemptsReset: true, updatedAt: new Date(issue.updated).toISOString() });
    expect(h.github.sent.map((sent) => `${sent.method} ${sent.path}`)).toEqual(["GET /repos/acme/app/issues"]);
  });

  it("[TC-PDFLOW-799] a dry run judges the same and is no try itself", async () => {
    const { h, id } = await queue({ ...rule, maxAttempts: 1 });
    const issue = h.github.add(1, h.clock.now - DAY);
    const dry = await h.start(id, { dryRun: true });
    expect((await h.output(dry)).found).toBe(true);
    await h.answer(dry, "fail");
    h.clock.now += MIN;
    expect((await attempt(h, id, "fail", 10 * MIN)).key).toBe("acme/app#1");
    expect(why(await h.output(await h.start(id, { dryRun: true })))).toMatchObject({ attempts: 1 });
    issue.updated = h.clock.now;
    h.clock.now += MIN;
    const again = await h.start(id, { dryRun: true });
    expect(await h.output(again)).toMatchObject({ found: true, attemptsReset: true });
    await h.answer(again, "fail");
    h.clock.now += MIN;
    // The dry run counted nothing and started no count: the real run is the one that does.
    expect(await attempt(h, id)).toMatchObject({ found: true, attemptsReset: true });
  });
});

describe("[TC-PDFLOW-796] Jira: what the runs remember never goes into the query", () => {
  for (const cloud of [true, false]) {
    it(`[TC-PDAUTO-726] ${cloud ? "Cloud" : "Data Center"}: report an early edit even when the next search is much later`, async () => {
      const { h, id } = await queue({ held: "workflow", maxAttempts: 1, resetOnChange: true }, "jira", { cloud });
      const issue = h.jira.add(1, h.clock.now - DAY);
      const run = await h.start(id);
      await h.answer(run, "fail");
      const end = (await h.run(run)).finishedAt!.getTime();
      h.clock.now += 15 * MIN;
      const skipped = { key: issue.key, reason: "attempts" };
      for (const after of [0, 30_000, 60_000]) {
        issue.updated = end + after;
        const output = await attempt(h, id);
        expect(output.found).toBe(false);
        expect(output.skipped).toEqual({
          total: 1, reasons: { held: 0, attempts: 1, cooldown: 0, subject: 0, created: 0 },
          keys: [after === 0 ? skipped : { ...skipped, changedWithinGrace: true }], leftOut: 0,
        });
      }
      issue.updated = end + 60_001;
      expect(await attempt(h, id)).toMatchObject({ found: true, attemptsReset: true });
    });

    it(`[TC-PDFLOW-796] ${cloud ? "Cloud" : "Data Center"}: of the issues at their limit only the one changed since comes back`, async () => {
      const { h, id } = await queue({ held: "workflow", maxAttempts: 1, resetOnChange: true }, "jira", { cloud });
      const first = h.jira.add(1, h.clock.now - DAY);
      const second = h.jira.add(2, h.clock.now - DAY + MIN);
      expect([(await attempt(h, id)).key, (await attempt(h, id, "fail", 10 * MIN)).key]).toEqual(["OPS-1", "OPS-2"]);
      second.updated = h.clock.now;
      const output = await attempt(h, id);
      expect(output).toMatchObject({ found: true, key: "OPS-2", title: "Issue OPS-2", attemptsReset: true, skipped: { total: 1, reasons: { attempts: 1 }, keys: [{ key: first.key, reason: "attempts" }] } });
    });
  }

  it("[TC-PDFLOW-796] a deleted issue the runs remember does not fail the find", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1, resetOnChange: true }, "jira");
    h.jira.add(1, h.clock.now - DAY);
    h.jira.add(2, h.clock.now - DAY + MIN);
    await attempt(h, id);
    h.jira.issues.shift();
    expect(await attempt(h, id)).toMatchObject({ found: true, key: "OPS-2" });
    const queries = h.jira.sent.filter((sent) => sent.path.endsWith("/search/jql")).map((sent) => String(sent.body.jql));
    expect(queries).toHaveLength(2);
    expect(new Set(queries)).toEqual(new Set(["statusCategory != Done ORDER BY created ASC, key ASC"]));
  });

  it("[TC-PDFLOW-796] reads only the issue it takes in full, and goes on over the pages Jira answers in", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1 }, "jira");
    h.jira.pageMax = 2;
    for (let n = 1; n <= 5; n++) h.jira.add(n, h.clock.now - DAY + n * MIN);
    for (let n = 1; n <= 4; n++) await attempt(h, id);
    h.jira.sent.length = 0;
    expect(await attempt(h, id)).toMatchObject({ key: "OPS-5", skipped: { total: 4 } });
    expect(h.jira.sent.map((sent) => [sent.method, sent.path, sent.body.nextPageToken])).toEqual([
      ["POST", "/rest/api/3/search/jql", undefined], ["POST", "/rest/api/3/search/jql", "2"], ["POST", "/rest/api/3/search/jql", "4"], ["GET", "/rest/api/3/issue/OPS-5", undefined],
    ]);
    expect(h.jira.sent[0]?.body.fields).toEqual(["created", "updated"]);
  });

  it("[TC-PDFLOW-796] an issue deleted between the list and the read is passed by", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1 }, "jira");
    h.jira.add(1, h.clock.now - DAY);
    h.jira.add(2, h.clock.now - DAY + MIN);
    const answer = h.jira.answer.bind(h.jira);
    h.jira.answer = (sent) => (sent.path.endsWith("/issue/OPS-1") ? { status: 404, json: { errorMessages: ["Issue does not exist"] } } : answer(sent));
    expect((await attempt(h, id)).key).toBe("OPS-2");
  });

  it("[TC-PDFLOW-797] says why each issue was passed over, by count and by key", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1, countStatuses: ["failed"], cooldownMinutes: 30 }, "jira");
    for (let n = 1; n <= 4; n++) h.jira.add(n, h.clock.now - DAY + n * MIN);
    await attempt(h, id, "fail");
    await attempt(h, id, "go");
    await h.start(id);
    const output = await h.output(await h.start(id));
    expect(output).toMatchObject({
      key: "OPS-4",
      skipped: { total: 3, leftOut: 0, reasons: { held: 1, attempts: 1, cooldown: 1, subject: 0 }, keys: [{ key: "OPS-1", reason: "attempts" }, { key: "OPS-2", reason: "cooldown" }, { key: "OPS-3", reason: "held" }] },
    });
  });

  it("[TC-PDFLOW-797] a list that ended at its bound says so", async () => {
    const { h, id } = await queue({ held: "workflow", maxAttempts: 1 }, "jira");
    const keep = h.jira.add(1, h.clock.now - DAY);
    await attempt(h, id);
    // Every page holds the same tried issue and says there is more.
    h.jira.answer = (sent) => (sent.path.endsWith("/search/jql") ? { status: 200, json: { issues: Array.from({ length: 100 }, () => h.jira.wire(keep, ["created", "updated"])), nextPageToken: "more" } } : { status: 404 });
    expect(await attempt(h, id)).toMatchObject({ found: false, skipped: { total: 500, boundReached: true } });
  });
});
