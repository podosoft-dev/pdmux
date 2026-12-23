import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";

import { LocalJobQueue } from "../jobs-local/local-job.queue";
import { cleanEngineRuns } from "./engine-run.fixture";
import { registerFlowJobs } from "./flow-jobs";
import { alive, openFleet, stopOpenFleets } from "./open-session.fixture";
import { FLOW_SESSIONS_JOB, FLOW_STEP_JOB } from "./workflow-engine";

/** The engine's jobs on the queue of the desktop app, which keeps the key of a job that is done and has one slot for all the others. */

setDefaultTimeout(20_000);
const open: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const nothing = async (): Promise<void> => undefined;

function localQueue(now?: () => number): LocalJobQueue {
  const sql = new SQL(":memory:");
  const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, ...(now ? { now } : {}) });
  open.push(() => queue.close(), () => sql.close());
  return queue;
}

async function until(what: () => boolean): Promise<void> {
  for (let n = 0; n < 400 && !what(); n++) await Bun.sleep(5);
}

describe("[TC-PDAUTO-784] the end of sessions on the local queue", () => {
  it("[TC-PDAUTO-784] an ending that did not work is tried again every minute, not once", async () => {
    const at = await openFleet();
    const host = at.add(A, { endsWith: "TERMINAL_TIMEOUT" });
    await at.beat(host);
    const queue = localQueue(() => at.f.clock.now);
    const jobs = at.f.engine["deps"].queue;
    const enqueue = jobs.enqueue;
    jobs.enqueue = (name, payload, options) => (name === FLOW_SESSIONS_JOB ? queue.enqueue(name, payload, options) : enqueue(name, payload, options));
    registerFlowJobs(queue, at.f.engine);
    const run = await at.start(await at.save());
    await at.answer(run);
    while (await queue.runOnce());
    const tried: number[] = [at.ended.length];
    for (let n = 0; n < 3; n++) {
      await at.sweep();
      while (await queue.runOnce());
      tried.push(at.ended.length);
    }
    expect(tried).toEqual([1, 2, 3, 4]);
    host.endsWith = null;
    await at.sweep();
    while (await queue.runOnce());
    expect([(await at.pick(run)).output?.sessionEnd, await at.remembered()]).toEqual(["ended", 0]);
    await at.beat(host);
    expect(alive(host)).toEqual([]);
  });

  it("[TC-PDAUTO-784] a look that waited longer than until the next one is not done twice", async () => {
    const at = await openFleet();
    const host = at.add(A, { endsWith: "TERMINAL_TIMEOUT" });
    await at.beat(host);
    const run = await at.start(await at.save());
    await at.answer(run);
    at.f.clock.now += 90_000;
    await at.f.engine.settleSessions({ runId: run, at: at.f.clock.now - 90_000 });
    expect(at.ended.length).toBe(1);
    await at.f.engine.settleSessions({ runId: run, at: at.f.clock.now });
    expect(at.ended.length).toBe(2);
  });

  it("[TC-PDAUTO-784] a host that does not answer holds up no step", async () => {
    const queue = localQueue();
    const steps: unknown[] = [];
    let asked = 0;
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    registerFlowJobs(queue, { start: nothing, advance: nothing, removeSaved: nothing, sweep: nothing, step: async (payload) => { steps.push(payload); }, settleSessions: () => { asked += 1; return answered; } });
    queue.start();
    await queue.enqueue(FLOW_SESSIONS_JOB, { runId: "a" });
    await until(() => asked === 1);
    await queue.enqueue(FLOW_STEP_JOB, { stepId: "b" });
    await until(() => steps.length === 1);
    expect([asked, steps]).toEqual([1, [{ stepId: "b" }]]);
    answer();
  });
});
