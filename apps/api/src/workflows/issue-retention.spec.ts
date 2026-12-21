import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";

import { closeHarnesses, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";
import { expireRuns } from "./issue-retention";
import { WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord, WorkflowRun } from "./workflow.entity";

setDefaultTimeout(15_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const KEY = "acme/app#1";

async function queue(skip: Json): Promise<{ h: IssueHarness; id: string }> {
  const h = await issueHarness();
  const { id } = await h.service.create(ORG, OWNER, queueFlow({ skip }));
  h.github.add(1, h.clock.now - DAY);
  return { h, id };
}

async function take(h: IssueHarness, id: string, option = "go", dryRun = false): Promise<string> {
  const run = await h.start(id, { dryRun });
  expect(await h.output(run)).toMatchObject({ found: true, key: KEY });
  await h.answer(run, option);
  h.clock.now += MIN;
  return run;
}

async function refused(h: IssueHarness, id: string): Promise<void> {
  expect(await h.output(await h.start(id))).toMatchObject({ found: false, skipped: { reasons: { attempts: 1 } } });
}

describe("[TC-PDAUTO-660] keeping tries after the runs expire", () => {
  it("counts chosen endings across the 30-day sweep, ignores dry runs, and never counts a run twice", async () => {
    const { h, id } = await queue({ remember: "always", maxAttempts: 2, countStatuses: ["failed"] });
    await take(h, id, "go");
    await take(h, id, "hand");
    await take(h, id, "fail", true);
    const failed = await take(h, id, "fail");
    h.clock.now += 31 * DAY;
    await take(h, id, "fail");
    await refused(h, id);
    await h.engine.sweep();
    expect(await h.db.getRepository(WorkflowRun).countBy({ id: failed })).toBe(0);
    await refused(h, id);
    await h.engine.sweep();
    const row = await h.db.getRepository(WorkflowIssueRecord).findOneByOrFail({ workflowId: id });
    expect(row.tries).toMatchObject({ succeeded: 1, "handed-over": 1, failed: 1, cancelled: 0 });
    await h.service.forgetIssue(ORG, id, OWNER, { subject: KEY });
    await take(h, id, "fail");
    h.clock.now += 31 * DAY;
    await h.engine.sweep();
    expect((await h.db.getRepository(WorkflowIssueRecord).findOneByOrFail({ workflowId: id })).tries?.failed).toBe(1);
    await take(h, id, "fail");
    await refused(h, id);
  });

  it("forgets at expiry without the setting", async () => {
    const { h, id } = await queue({ maxAttempts: 1 });
    await take(h, id);
    h.clock.now += 31 * DAY;
    await h.engine.sweep();
    expect(await h.db.getRepository(WorkflowIssueRecord).count()).toBe(0);
    await take(h, id);
  });

  it("resets after a change and keeps only the new attempts, without dropping named values", async () => {
    const { h, id } = await queue({ remember: "always", maxAttempts: 1, resetOnChange: true });
    const issue = h.github.issues[0]!;
    await take(h, id);
    const memory = new WorkflowIssueMemory(h.db.getRepository(WorkflowIssueRecord), () => h.clock.now);
    await memory.write({ workflowId: id, organizationId: ORG, subject: { key: KEY, url: null } }, { values: { seen: "yes" }, cleared: [] });
    h.clock.now += 31 * DAY;
    await h.engine.sweep();
    await refused(h, id);
    issue.updated = h.clock.now;
    h.clock.now += MIN;
    const next = await take(h, id, "fail");
    expect((await h.run(next)).subjectReset).toBe(true);
    h.clock.now += 31 * DAY;
    await h.engine.sweep();
    await refused(h, id);
    expect((await h.service.issues(ORG, id, {}, false)).issues).toMatchObject([{ state: { seen: "yes" }, tries: { failed: 1, succeeded: 0 } }]);
  });

  it("rolls back the count if deletion fails, then folds exactly once even across two sweeps", async () => {
    const { h, id } = await queue({ remember: "always", maxAttempts: 1 });
    const runId = await take(h, id);
    const repo = h.db.getRepository(WorkflowRun);
    const expire = (): Promise<number> => expireRuns(repo, { id: runId }, h.clock.now);
    await h.db.query("CREATE TRIGGER refuse_delete BEFORE DELETE ON workflow_runs BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    await expect(expire()).rejects.toThrow("interrupted");
    expect(await repo.countBy({ id: runId })).toBe(1);
    expect(await h.db.getRepository(WorkflowIssueRecord).count()).toBe(0);
    await h.db.query("DROP TRIGGER refuse_delete");
    await Promise.all([expire(), expire()]);
    expect(await repo.countBy({ id: runId })).toBe(0);
    expect((await h.db.getRepository(WorkflowIssueRecord).findOneByOrFail({ workflowId: id })).tries?.succeeded).toBe(1);
  });

  it("also keeps a historical check-only run's attempt on the shorter sweep", async () => {
    const { h, id } = await queue({ remember: "always", maxAttempts: 2 });
    const a = await take(h, id);
    h.clock.now += 3 * DAY;
    const b = await take(h, id);
    const repo = h.db.getRepository(WorkflowRun);
    for (const run of [a, b]) await repo.update({ id: run }, { checkOnly: true });
    await h.engine.sweep();
    expect([await repo.countBy({ id: a }), await repo.countBy({ id: b })]).toEqual([0, 1]);
    await refused(h, id);
  });

  it("finds an older try beyond the first 5,000 newer rows", async () => {
    const { h, id } = await queue({ remember: "always", maxAttempts: 1 });
    const row = await h.run(await take(h, id));
    const runs = h.db.getRepository(WorkflowRun);
    const later = new Date(row.createdAt.getTime() + MIN);
    for (let n = 0; n < 50; n += 1) {
      await runs.insert(Array.from({ length: 100 }, () => ({ ...row, triggerData: null, changes: null, id: randomUUID(), subjectKey: "acme/app#2", createdAt: later })));
    }
    await refused(h, id);
  });
});
