import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeEngines, dropSchema, engineFixture, holding, ORG, OWNER, refusalOf, running, type EngineFixture } from "./run-places.fixture";
import { startLockKey } from "./run-places";
import { WorkflowRun } from "./workflow.entity";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const ONE = { concurrency: { maxRuns: 1 } };
const SCHEDULE = { type: "trigger.schedule", config: { cron: "*/5 * * * *" } };

/** Records a run of the workflow without letting its start job go. */
async function queued(h: EngineFixture, workflowId: string): Promise<string> {
  const run = await h.service.runManual(ORG, workflowId, OWNER, {});
  h.jobs.splice(0);
  return run.id;
}

async function statuses(h: EngineFixture, ids: string[]): Promise<string[]> {
  return Promise.all(ids.map(async (id) => (await h.run(id)).status));
}

describe("concurrency.maxRuns holds", () => {
  it("[TC-PDAUTO-134] two start jobs at once for a workflow of one run start one of them", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, holding("Deploy", ONE));
    const runs = [await queued(h, id), await queued(h, id)];
    await Promise.all(runs.map((runId) => h.engine.start({ runId })));
    expect((await statuses(h, runs)).sort()).toEqual(["queued", "running"]);
  });

  it("[TC-PDAUTO-135] a run beside a paused one stays in line, and starts when the paused one has ended", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, holding("Deploy", ONE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.service.pauseRun(ORG, first.id, OWNER, (await h.run(first.id)).revision);
    const second = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["paused", "queued"]);
    // The minute's sweep wakes it again, and finds no place either.
    h.clock.now += 5 * 60_000;
    await h.engine.sweep();
    await h.drain();
    expect((await h.run(second.id)).status).toBe("queued");
    await h.service.cancelRun(ORG, first.id, OWNER);
    await h.drain();
    expect((await h.run(second.id)).status).toBe("running");
  });

  it("[TC-PDAUTO-136] resuming the paused run is allowed and leaves one running", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, holding("Deploy", ONE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.service.pauseRun(ORG, first.id, OWNER, (await h.run(first.id)).revision);
    const second = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.service.resumeRun(ORG, first.id, OWNER, (await h.run(first.id)).revision);
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["running", "queued"]);
  });

  it("[TC-PDAUTO-137] trying a failed run's step again is refused while another run has the place, names it, and changes nothing", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, running("Deploy", "make", ONE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.answer("make", { exitCode: 2 });
    const second = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["failed", "running"]);
    const before = await h.run(first.id);
    const step = (await h.steps(first.id)).get("cmd")!;
    for (const act of [
      () => h.service.retryStep(ORG, first.id, step.id, OWNER, before.revision),
      () => h.service.skipStep(ORG, first.id, step.id, OWNER, before.revision),
    ]) {
      const refused = await refusalOf(act());
      expect(refused).toMatchObject({ code: "RUN_LIMIT_REACHED", status: 409, details: { maxRuns: 1, runs: [{ runId: second.id, status: "running" }] } });
    }
    expect(await h.run(first.id)).toEqual(before);
    expect((await h.steps(first.id)).get("cmd")).toEqual(step);
    // Once the other has ended there is a place, and the same retry goes through.
    await h.answer("make");
    expect((await h.run(second.id)).status).toBe("succeeded");
    await h.service.retryStep(ORG, first.id, step.id, OWNER, before.revision);
    expect((await h.run(first.id)).status).toBe("running");
  });

  it("[TC-PDAUTO-137] a retry and a new start at the same moment do not both get the place", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, running("Deploy", "make", ONE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.answer("make", { exitCode: 2 });
    const second = await queued(h, id);
    const step = (await h.steps(first.id)).get("cmd")!;
    await Promise.all([refusalOf(h.service.retryStep(ORG, first.id, step.id, OWNER, (await h.run(first.id)).revision)), h.engine.start({ runId: second })]);
    expect((await statuses(h, [first.id, second])).filter((status) => status === "running")).toHaveLength(1);
  });

  it("[TC-PDAUTO-137] a step that needs attention kept the run's place: it is tried again whatever waits", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, running("Deploy", "make", ONE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.answer("make", { exitCode: -1, code: "AGENT_SILENT", message: "no answer" });
    const second = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["needs-attention", "queued"]);
    const step = (await h.steps(first.id)).get("cmd")!;
    await h.service.retryStep(ORG, first.id, step.id, OWNER, (await h.run(first.id)).revision);
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["running", "queued"]);
  });

  it("[TC-PDAUTO-137] a limit raised since does not take the place of a run that needs attention", async () => {
    const h = await engineFixture();
    const made = await h.service.create(ORG, OWNER, running("Deploy", "make", ONE));
    const first = await h.service.runManual(ORG, made.id, OWNER, {});
    await h.drain();
    await h.answer("make", { exitCode: -1, code: "AGENT_SILENT", message: "no answer" });
    await h.service.update(ORG, made.id, OWNER, running("Deploy", "make", { concurrency: { maxRuns: 2 } }));
    const second = await h.service.runManual(ORG, made.id, OWNER, {});
    await h.drain();
    expect(await statuses(h, [first.id, second.id])).toEqual(["needs-attention", "running"]);
    // The first run's own version says one run, and another is open: it still has the place it never gave up.
    await h.service.retryStep(ORG, first.id, (await h.steps(first.id)).get("cmd")!.id, OWNER, (await h.run(first.id)).revision);
    expect((await h.run(first.id)).status).toBe("running");
  });

  it("[TC-PDAUTO-138] a schedule's tick counts the paused run, so it is skipped", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, holding("Nightly", ONE, SCHEDULE));
    const first = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.service.pauseRun(ORG, first.id, OWNER, (await h.run(first.id)).revision);
    h.clock.now += 5 * 60_000;
    await h.engine.start({ workflowId: id, scheduled: true });
    expect(await h.db.getRepository(WorkflowRun).count({ where: { workflowId: id } })).toBe(1);
  });

  it("[TC-PDAUTO-139] as many run together as the limit says, and the next starts when one ends", async () => {
    const h = await engineFixture();
    const { id } = await h.service.create(ORG, OWNER, holding("Issues", { concurrency: { maxRuns: 2 } }));
    const runs: string[] = [];
    for (let index = 0; index < 3; index++) {
      runs.push((await h.service.runManual(ORG, id, OWNER, {})).id);
      h.clock.now += 1_000;
    }
    await h.drain();
    expect(await statuses(h, runs)).toEqual(["running", "running", "queued"]);
    await h.choose(runs[0]!, "ok");
    expect(await statuses(h, runs)).toEqual(["succeeded", "running", "running"]);
  });

  it("[TC-PDAUTO-139] a run waiting behind a paused one does not keep another workflow's run from being woken", async () => {
    const h = await engineFixture();
    const paused = await h.service.create(ORG, OWNER, holding("Paused", ONE));
    const other = await h.service.create(ORG, OWNER, holding("Other", ONE));
    const first = await h.service.runManual(ORG, paused.id, OWNER, {});
    await h.drain();
    await h.service.pauseRun(ORG, first.id, OWNER, (await h.run(first.id)).revision);
    const blocked = await h.service.runManual(ORG, paused.id, OWNER, {});
    h.clock.now += 1_000;
    const busy = await h.service.runManual(ORG, other.id, OWNER, {});
    h.clock.now += 1_000;
    const next = await h.service.runManual(ORG, other.id, OWNER, {});
    await h.drain();
    await h.choose(busy.id, "ok");
    expect(await statuses(h, [blocked.id, next.id])).toEqual(["queued", "running"]);
  });

  it("[TC-PDAUTO-134] the lock's text has no NUL, which PostgreSQL refuses", () => {
    expect(startLockKey(ORG)).toBe("workflow-start|personal:owner");
  });
});
