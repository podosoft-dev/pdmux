import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, engineRun, flow, HOST, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { engineHarness, type EngineHarness } from "./engine.fixture";
import { FLOW_STEP_JOB, HOST_EXEC_CAPACITY } from "./workflow-engine";
import { WorkflowStep } from "./workflow.entity";

/** A step that waits for its retry starts when the retry is due: not before, whatever looks at it, and not never. */
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const one of harnesses.splice(0)) await one.close();
  await cleanEngineRuns();
});

const job = (delayMs: number, attempts = 10): Json =>
  flow([{ id: "job", type: "host.exec", retry: { attempts, delayMs }, config: { hostId: HOST, command: "job" } }], [["start", "job"]]);
const sent = (f: EngineRun): number => f.out.filter((one) => one.kind === "exec").length;
const stepOf = async (f: EngineRun | EngineHarness, runId: string): Promise<WorkflowStep> => (await f.steps(runId)).get("job")!;

/** A run whose command says "not yet" every time, after its first try. */
async function failing(delayMs: number, attempts = 10): Promise<{ f: EngineRun; runId: string }> {
  const f = await engineRun();
  f.answers.set("job", { exitCode: 75 });
  const { id } = await f.start(job(delayMs, attempts));
  expect(sent(f)).toBe(1);
  expect(await stepOf(f, id)).toMatchObject({ status: "queued", attempt: 1 });
  return { f, runId: id };
}
/** Time goes on by `ms`: what came due runs, and then the sweep when `swept`. */
async function pass(f: EngineRun, ms: number, swept = false): Promise<void> {
  f.clock.now += ms;
  await f.settle();
  if (!swept) return;
  await f.sweep();
  await f.settle();
}
/** When each command was sent, in seconds after the first, with the sweep every minute as the server runs it. */
async function sentAt(delayMs: number, attempts: number, minutes: number): Promise<number[]> {
  const { f } = await failing(delayMs, attempts);
  const times = [0];
  for (let half = 1; half <= minutes * 2; half++) {
    await pass(f, 30 * SECOND, half % 2 === 0);
    while (times.length < sent(f)) times.push(half * 30);
  }
  return times;
}

describe("a retry waits its whole delay", () => {
  it("[TC-PDAUTO-395] the minute sweep leaves the step alone until the retry is due", async () => {
    const { f, runId } = await failing(150 * SECOND);
    const before = await stepOf(f, runId);
    expect(before.wakeAt?.getTime()).toBe(f.clock.now + 150 * SECOND);
    for (let minute = 1; minute <= 2; minute++) {
      await pass(f, MINUTE + SECOND, true);
      expect(sent(f)).toBe(1);
      // Not even looked at: a wake each minute would write the row and queue a job for nothing.
      expect(await stepOf(f, runId)).toMatchObject({ status: "queued", wakes: before.wakes, wakeAt: before.wakeAt });
    }
    await pass(f, 28 * SECOND);
    expect(sent(f)).toBe(2);
  });

  it("[TC-PDAUTO-396] a retry whose job was lost starts at the first sweep after it is due, once", async () => {
    // Jobs queued for later never run in this harness: the sweep is all there is.
    const h = await engineHarness();
    harnesses.push(h);
    const { runId } = await h.start(job(150 * SECOND));
    await h.answerExec(0, { exitCode: 75 });
    const swept = async (ms: number): Promise<void> => {
      h.clock.now += ms;
      await h.engine.sweep();
      await h.drain();
    };
    await swept(149 * SECOND);
    expect(h.execs).toHaveLength(1);
    await swept(SECOND);
    expect(h.execs).toHaveLength(2);
    await swept(MINUTE + SECOND);
    expect(h.execs).toHaveLength(2);
    expect(await stepOf(h, runId)).toMatchObject({ status: "waiting", attempt: 1 });
  });

  it("[TC-PDAUTO-397] the deadline job of the attempt before does not start it", async () => {
    const { f, runId } = await failing(10 * MINUTE);
    const { wakes } = await stepOf(f, runId);
    // The first command's own deadline, three minutes after it was sent, is still on the queue.
    await pass(f, 3 * MINUTE);
    expect(sent(f)).toBe(1);
    expect(await stepOf(f, runId)).toMatchObject({ status: "queued", wakes });
    await pass(f, 7 * MINUTE - SECOND);
    expect(sent(f)).toBe(1);
    await pass(f, SECOND);
    expect(sent(f)).toBe(2);
  });

  it("[TC-PDAUTO-398] a pause and a resume do not cut it short", async () => {
    const { f, runId } = await failing(150 * SECOND);
    const paused = await f.engine.pause(await f.run(runId), (await f.run(runId)).revision, OWNER);
    await pass(f, 30 * SECOND);
    await f.engine.resume(paused, paused.revision, OWNER);
    await f.settle();
    expect(sent(f)).toBe(1);
    await pass(f, 119 * SECOND);
    expect(sent(f)).toBe(1);
    await pass(f, SECOND);
    expect(sent(f)).toBe(2);
  });

  it("[TC-PDAUTO-398] a retry that came due while the run was paused starts on the resume", async () => {
    const { f, runId } = await failing(150 * SECOND);
    const paused = await f.engine.pause(await f.run(runId), (await f.run(runId)).revision, OWNER);
    await pass(f, 200 * SECOND, true);
    expect(sent(f)).toBe(1);
    await f.engine.resume(paused, paused.revision, OWNER);
    await f.settle();
    expect(sent(f)).toBe(2);
  });

  it("[TC-PDAUTO-399] the first wait is delayMs, each later one is twice as long, and none is over ten minutes", async () => {
    expect(await sentAt(150 * SECOND, 4, 40)).toEqual([0, 150, 450, 1_050, 1_650]);
    expect(await sentAt(60 * MINUTE, 2, 25)).toEqual([0, 600, 1_200]);
  });
});

/** An engine whose commands are answered by hand. */
async function byHand(): Promise<{ f: EngineRun; commands: string[]; answer(index: number, exitCode: number): Promise<void> }> {
  const commands: string[] = [];
  const answers: Array<(what: ExecResult) => void> = [];
  const f = await engineRun({ exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((done) => { commands.push(input.command); answers.push(done); }) } });
  f.held = true;
  return {
    f, commands,
    async answer(index, exitCode) {
      answers[index]!({ commandId: "c", exitCode, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as unknown as ExecResult);
      // It is recorded off the job that sent it.
      for (let quiet = 0; quiet < 5; quiet++) {
        await Bun.sleep(2);
        await f.settle();
      }
    },
  };
}

describe("what is not waiting for a retry", () => {
  it("[TC-PDAUTO-400] a retry that started is not woken every minute for the time it was due", async () => {
    const { f, commands, answer } = await byHand();
    const { id } = await f.start(job(5 * SECOND));
    await answer(0, 75);
    await pass(f, 5 * SECOND);
    expect(commands).toHaveLength(2);
    const running = await stepOf(f, id);
    expect(running).toMatchObject({ status: "waiting", wakeKind: "exec", wakeAt: null });
    for (let minute = 1; minute <= 2; minute++) await pass(f, MINUTE, true);
    expect((await stepOf(f, id)).wakes).toBe(running.wakes);
  });

  it("[TC-PDAUTO-401] a step in line for a command's place is still looked at each minute, and starts when one is free", async () => {
    const { f, commands, answer } = await byHand();
    for (let place = 0; place < HOST_EXEC_CAPACITY; place++) await f.start(job(SECOND));
    const { id } = await f.start(job(SECOND));
    expect(commands).toHaveLength(HOST_EXEC_CAPACITY);
    expect(await stepOf(f, id)).toMatchObject({ status: "queued", wakeKind: "slot" });
    // A time left from what the step did before it stood in line is no retry.
    await f.db.getRepository(WorkflowStep).update({ runId: id, nodeId: "job" }, { wakeAt: new Date(f.clock.now + 30 * MINUTE), updatedAt: new Date(f.clock.now) });
    const { wakes } = await stepOf(f, id);
    await pass(f, MINUTE + SECOND, true);
    expect((await stepOf(f, id)).wakes).toBe(wakes + 1);
    await answer(0, 0);
    expect(commands).toHaveLength(HOST_EXEC_CAPACITY + 1);
  });

  it("[TC-PDAUTO-401] a step whose first wake was lost starts at the next sweep", async () => {
    const f = await engineRun();
    f.lost.job = FLOW_STEP_JOB;
    const { id } = await f.start(job(SECOND));
    f.lost.job = null;
    expect(await stepOf(f, id)).toMatchObject({ status: "queued", attempt: 0 });
    expect(sent(f)).toBe(0);
    await pass(f, MINUTE + SECOND, true);
    expect(sent(f)).toBe(1);
  });
});
