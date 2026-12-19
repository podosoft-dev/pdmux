import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import { EXEC_ATTEMPTS_KEPT, firstStartedAt, nextExecOutput, withoutTranscripts } from "./exec-attempts";
import { nextOutput } from "./judge-attempts";
import { runForReadKey, runForSharedReader } from "./run-redaction";
import { HOST_EXEC_CAPACITY } from "./workflow-engine";
import { runForReader, type RunDetail, type StepView } from "./workflows.service";
import type { WorkflowRun } from "./workflow.entity";

/** What a command step keeps of the attempts before the one it ended with. */
afterEach(cleanEngineRuns);

const T0 = Date.parse("2026-12-16T00:00:00Z");
const at = (seconds: number): string => new Date(T0 + seconds * 1_000).toISOString();
const person = { id: "owner", name: "Owner" };
const made = (step: { createdAt: Date }): string => step.createdAt.toISOString();
const work = (over: Json = {}, config: Json = {}, rest: Json[] = [], edges: Array<[string, string, string?]> = []): Json =>
  flow([{ id: "work", type: "host.exec", config: { hostId: HOST, command: "wait-for-it", ...config }, ...over }, ...rest], [["start", "work"], ...edges]);

type Answer = Partial<ExecResult> | AppException;
/** A host whose command takes three seconds and gives these answers in order, the last one from then on. */
async function host(...answers: Answer[]): Promise<EngineRun> {
  let asked = 0;
  const f: EngineRun = await engineRun({
    exec: {
      run: async () => {
        const answer = answers[Math.min(asked++, answers.length - 1)] ?? {};
        if (answer instanceof AppException) throw answer;
        f.clock.now += 3_000;
        return { commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...answer } as ExecResult;
      },
    },
  });
  return f;
}
const viewOf = async (f: EngineRun, run: WorkflowRun, nodeId = "work"): Promise<StepView> => {
  const step = (await f.service.getRun(ORG, run.id)).steps.find((one) => one.nodeId === nodeId);
  if (!step) throw new Error(`No step ${nodeId}`);
  return step;
};
const again = async (f: EngineRun, run: WorkflowRun): Promise<void> => {
  const now = await f.run(run.id);
  const step = (await f.steps(run.id)).get("work");
  if (!step) throw new Error("No step");
  await f.engine.retryStep(now, step, now.revision, person);
  await f.settle();
};
const attemptsOf = (step: StepView): Json[] => (step.output?.previousAttempts ?? []) as Json[];
const waits = async (f: EngineRun, ms: number): Promise<void> => {
  f.clock.now += ms;
  await f.settle();
};

describe("a command that is tried again by itself", () => {
  it("[TC-PDAUTO-351] keeps the three attempts that ended with 75, in order, when the fourth succeeds", async () => {
    const f = await host({ exitCode: 75, stdout: "not yet 1\n", stderr: "still running\n" }, { exitCode: 75, stdout: "not yet 2\n" }, { exitCode: 75, stdout: "not yet 3\n" }, { stdout: "done\n" });
    const run = await f.start(work({ retry: { attempts: 10, delayMs: 60_000 } }));
    for (const wait of [60_000, 120_000, 240_000]) await waits(f, wait);
    const step = await viewOf(f, run);
    expect(step).toMatchObject({ status: "succeeded", attempt: 3, output: { exitCode: 0, stdout: "done\n" } });
    const said = { code: "EXIT_NONZERO", message: "The command exited with 75", exitCode: 75, timedOut: false, durationMs: 3_000 };
    expect(attemptsOf(step)).toEqual([
      { ...said, startedAt: at(0), at: at(3), stdout: "not yet 1\n", stderr: "still running\n" },
      { ...said, startedAt: at(63), at: at(66), stdout: "not yet 2\n", stderr: "" },
      { ...said, startedAt: at(186), at: at(189), stdout: "not yet 3\n", stderr: "" },
    ]);
    expect(step.output).not.toHaveProperty("earlierAttempts");
  });

  it("[TC-PDAUTO-351] keeps them whichever way it ends: on an outcome, on one that matches nothing, and failed for good", async () => {
    const outcomes = [{ name: "ready", when: { exit: 3 } }];
    const after = { id: "after", type: "host.exec", config: { hostId: HOST, command: "after" } };
    for (const [exitCode, branch, status] of [[3, "ready", "succeeded"], [0, null, "succeeded"], [9, null, "failed"]] as const) {
      const f = await host({ exitCode: 75 }, { exitCode });
      const run = await f.start(work({ retry: { attempts: 1, delayMs: 1_000 } }, { outcomes }, [after], [["work", "after", "ready"]]));
      await waits(f, 1_000);
      const step = await viewOf(f, run);
      expect(step).toMatchObject({ status, branch, output: { exitCode } });
      expect(attemptsOf(step).map((one) => one.exitCode)).toEqual([75]);
    }
  });

  it("[TC-PDAUTO-351] another step reads them, as it reads a judge's", async () => {
    const f = await host({ exitCode: 75, stdout: "first words" }, {});
    const look = { id: "look", type: "condition", config: { left: "{{ nodes.work.output.previousAttempts.0.stdout }}", op: "eq", right: "first words" } };
    const run = await f.start(work({ retry: { attempts: 1, delayMs: 1_000 } }, {}, [look], [["work", "look"]]));
    await waits(f, 1_000);
    expect(await viewOf(f, run, "look")).toMatchObject({ status: "succeeded", branch: "true" });
  });
});

describe("how much of them is kept", () => {
  it("[TC-PDAUTO-352] the ten newest; of those dropped, how many, what they cost and when the first began", () => {
    let output: Json | null = null;
    for (let attempt = 1; attempt <= 13; attempt++) {
      output = nextExecOutput({ ...output, exitCode: attempt, stdout: "", stderr: "", timedOut: false, costUsd: attempt, launchedAt: at(attempt * 10) }, { at: new Date(T0 + attempt * 10_000 + 1), startedAt: new Date(T0 + attempt * 10_000), code: "EXIT_NONZERO", message: "x" });
    }
    const kept = output?.previousAttempts as Json[];
    expect(kept).toHaveLength(EXEC_ATTEMPTS_KEPT);
    expect(kept.map((one) => one.exitCode)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(output).toMatchObject({ earlierAttempts: 3, earlierCostUsd: 6, firstStartedAt: at(10) });
    // The attempt that begins now has nothing of its own yet.
    expect(Object.keys(output ?? {}).sort()).toEqual(["earlierAttempts", "earlierCostUsd", "firstStartedAt", "previousAttempts"]);
  });

  it("[TC-PDAUTO-352] the last 2048 characters of each stream, and no half of an emoji", () => {
    const of = (stdout: string, stderr: string): Json => (nextExecOutput({ exitCode: 1, stdout, stderr, timedOut: false }, { at: new Date(T0), startedAt: null, code: "EXIT_NONZERO", message: "x" }).previousAttempts as Json[])[0]!;
    // The emoji is the first character that stays in one, and the last that goes in the other.
    expect(of(`gone😀${"y".repeat(2_047)}`, `gone😀${"z".repeat(2_048)}`)).toMatchObject({ stdout: `😀${"y".repeat(2_047)}`, stderr: "z".repeat(2_048) });
    const emoji = "😀".repeat(3_000);
    expect(of(emoji, emoji)).toMatchObject({ stdout: "😀".repeat(2_048), stderr: "😀".repeat(2_048) });
    expect(of("", "short 😀")).toMatchObject({ stdout: "", stderr: "short 😀" });
    expect(of("a\u0000b", "")).toMatchObject({ stdout: "ab" });
  });
});

describe("a command that a person tries again, and one that did not run", () => {
  it("[TC-PDAUTO-353] a person's retry keeps the attempt before it, beside those the step had", async () => {
    const f = await host({ exitCode: 2, stderr: "no space" }, { exitCode: 3 }, { exitCode: 4 }, {});
    const run = await f.start(work({ retry: { attempts: 1, delayMs: 1_000 } }));
    await waits(f, 1_000);
    expect(await viewOf(f, run)).toMatchObject({ status: "failed", attempt: 1 });
    // An hour later. The attempt ended when the command did, not when somebody looked.
    f.clock.now += 3_600_000;
    await again(f, run);
    // The person's attempt failed too, and has the node's own retry after it.
    await waits(f, 1_000);
    const step = await viewOf(f, run);
    expect(step).toMatchObject({ status: "succeeded", attempt: 3 });
    expect(attemptsOf(step).map((one) => one.exitCode)).toEqual([2, 3, 4]);
    expect(attemptsOf(step)[0]).toMatchObject({ stderr: "no space", startedAt: at(0) });
    expect(attemptsOf(step)[1]).toMatchObject({ startedAt: at(4), at: at(7), durationMs: 3_000 });
  });

  it("[TC-PDAUTO-353] one that was never sent, or that the host does not know, has its times, its code and its sentence only", async () => {
    const f = await host(new AppException("HOST_OFFLINE", "The host is offline", 409), { exitCode: -1, code: "COMMAND_NOT_FOUND", message: "wait-for-it: not found" }, {});
    const run = await f.start(work());
    await waits(f, 60_000);
    expect(await viewOf(f, run)).toMatchObject({ status: "failed", code: "COMMAND_NOT_FOUND", output: { previousAttempts: [{ code: "HOST_OFFLINE" }] } });
    await again(f, run);
    const [offline, unknown] = attemptsOf(await viewOf(f, run));
    expect(offline).toEqual({ startedAt: at(0), at: at(0), code: "HOST_OFFLINE", message: "The host is offline" });
    expect(unknown).toEqual({ startedAt: expect.any(String), at: expect.any(String), code: "COMMAND_NOT_FOUND", message: "wait-for-it: not found" });
  });

  it("[TC-PDAUTO-353] a time-out and a signal are an attempt that ran", () => {
    const of = (output: Json, code: string): Json => (nextExecOutput({ stdout: "", stderr: "", timedOut: false, ...output }, { at: new Date(T0), startedAt: null, code, message: "x" }).previousAttempts as Json[])[0]!;
    expect(of({ exitCode: -1, timedOut: true }, "EXEC_TIMEOUT")).toMatchObject({ exitCode: -1, timedOut: true, stdout: "" });
    expect(of({ exitCode: -1 }, "EXIT_NONZERO")).toMatchObject({ exitCode: -1, timedOut: false });
    expect(of({ exitCode: -1 }, "EXEC_BUSY")).not.toHaveProperty("exitCode");
  });

  it("[TC-PDAUTO-353] one whose answer never came ended when the server gave it up", async () => {
    const f = await engineRun({ exec: { run: () => new Promise<ExecResult>(() => undefined) } });
    f.held = true;
    const run = await f.start(work());
    f.clock.now += 10 * 60_000;
    await f.engine.sweep();
    await f.settle();
    expect(await viewOf(f, run)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    f.clock.now += 3_600_000;
    await again(f, run);
    const [silent] = attemptsOf(await viewOf(f, run));
    expect(silent).toEqual({ startedAt: at(0), at: at(600), code: "EXEC_UNCONFIRMED", message: expect.any(String), commandId: expect.any(String) });
  });
});

describe("when a step began", () => {
  it("[TC-PDAUTO-354] its first start and its tries, also once the first attempt is dropped; the time limit is the attempt's own", async () => {
    const f = await host({ exitCode: 75 });
    const run = await f.start(work({}, { execTimeoutMs: 60_000 }));
    expect(await viewOf(f, run)).toMatchObject({ status: "failed", attempt: 0, firstStartedAt: at(0), startedAt: at(0) });
    const limit = Date.parse((await viewOf(f, run)).deadlineAt ?? "") - T0;
    for (let tries = 1; tries <= 11; tries++) {
      f.clock.now += 600_000;
      const began = f.clock.now;
      await again(f, run);
      const step = await viewOf(f, run);
      expect(step).toMatchObject({ attempt: tries, firstStartedAt: at(0), startedAt: new Date(began).toISOString() });
      expect(Date.parse(step.deadlineAt ?? "") - began).toBe(limit);
    }
    const step = await viewOf(f, run);
    expect(step.output).toMatchObject({ earlierAttempts: 1 });
    expect(attemptsOf(step)[0]?.startedAt).not.toBe(at(0));
  });

  it("[TC-PDAUTO-354] says it between two attempts, when the next has not begun", async () => {
    const f = await host({ exitCode: 75 });
    const run = await f.start(work({ retry: { attempts: 3, delayMs: 60_000 } }));
    expect(await viewOf(f, run)).toMatchObject({ status: "queued", attempt: 1, firstStartedAt: at(0), startedAt: null });
  });

  it("[TC-PDAUTO-354] of another kind of step: the earliest start that is known, and never when it was made", () => {
    // Made while the run was paused: it waited in line for an hour and a half.
    const step = { nodeType: "agent.prompt", attempt: 1, output: null, createdAt: new Date(T0 - 5_400_000), startedAt: new Date(T0 + 90_000) };
    expect(firstStartedAt(step)).toBe(at(90));
    expect(firstStartedAt({ ...step, startedAt: null })).toBeNull();
    const once = { ...step, attempt: 0 };
    expect(firstStartedAt(once)).toBe(at(90));
    expect(firstStartedAt({ ...once, startedAt: null })).toBeNull();
    // A key of that name is a command's alone.
    expect(firstStartedAt({ ...once, output: { firstStartedAt: at(7) } })).toBe(at(90));
    expect(firstStartedAt({ ...step, nodeType: "host.exec", output: { firstStartedAt: at(7) } })).toBe(at(7));
  });

  it("[TC-PDAUTO-354] of a judge: from when its first attempt ended and how long its CLI says it took", () => {
    const step = { nodeType: "agent.judge", attempt: 2, createdAt: new Date(T0 - 5_400_000), startedAt: new Date(T0 + 90_000) };
    const after = (...previousAttempts: unknown[]): string | null => firstStartedAt({ ...step, output: { previousAttempts } });
    expect(after({ at: at(40), durationMs: 10_000 }, { at: at(80), durationMs: 1_000 })).toBe(at(30));
    expect(firstStartedAt({ ...step, startedAt: null, output: { previousAttempts: [{ at: at(40), durationMs: 10_000 }] } })).toBe(at(30));
    // It did not say how long: it had begun when it ended.
    expect(after({ at: at(40), durationMs: null })).toBe(at(40));
    // What the CLI says is not believed past when the step was made, nor where it is no time.
    for (const durationMs of [1e12, 1e300]) expect(after({ at: at(40), durationMs })).toBe(made(step));
    for (const durationMs of [-5, "long", Number.NaN]) expect(after({ at: at(40), durationMs })).toBe(at(40));
    for (const broken of [{ at: "then" }, {}, null, "x"]) expect(after(broken)).toBe(at(90));
    // Carried over by a run that continues this one, it was made again after it had run.
    expect(firstStartedAt({ ...step, createdAt: new Date(T0 + 500_000), output: { previousAttempts: [{ at: at(40), durationMs: 10_000 }] } })).toBe(at(40));
  });

  it("[TC-PDAUTO-354] of a judge that stood in line while automation was paused, once it was tried again", async () => {
    let automationPaused = true;
    const f = await engineRun({ settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused }) } });
    f.answers.set("claude", { exitCode: 1, stderr: "no model" });
    const config = { hostId: HOST, prompt: "Ready?", choices: [{ id: "yes", description: "Go" }, { id: "no", description: "Stop" }] };
    const run = await f.start(flow([{ id: "judge", type: "agent.judge", config, retry: { attempts: 1, delayMs: 60_000 } }], [["start", "judge"]]));
    expect(await viewOf(f, run, "judge")).toMatchObject({ status: "queued", attempt: 0, startedAt: null });
    f.clock.now += 3_600_000;
    automationPaused = false;
    await f.sweep();
    await f.settle();
    expect(await viewOf(f, run, "judge")).toMatchObject({ status: "queued", attempt: 1, firstStartedAt: at(3_600) });
  });
});

/** A host that answers what `answers` still holds, at once, and nothing after that; `told` is how often the pages were told to read again. */
async function listened(...answers: Answer[]): Promise<{ f: EngineRun; told: () => number; look: (run: WorkflowRun, nodeId?: string) => Promise<string | undefined>; reply: (exitCode: number, newest?: boolean) => Promise<void> }> {
  const open: Array<(result: ExecResult) => void> = [];
  const of = (answer: Partial<ExecResult>): ExecResult => ({ commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...answer }) as ExecResult;
  const f = await engineRun({
    exec: {
      run: async () => {
        const answer = answers.shift();
        if (answer instanceof AppException) throw answer;
        return answer ? of(answer) : new Promise<ExecResult>((done) => open.push(done));
      },
    },
  });
  f.held = true;
  let count = 0;
  f.engine.onChange(() => (count += 1));
  return {
    f,
    told: () => {
      const since = count;
      count = 0;
      return since;
    },
    look: async (run, nodeId = "work") => {
      const step = (await f.steps(run.id)).get(nodeId);
      await f.engine.step({ stepId: step?.id });
      return (await f.steps(run.id)).get(nodeId)?.status;
    },
    reply: async (exitCode, newest = false) => {
      (newest ? open.pop() : open.shift())?.(of({ exitCode }));
      await quiet(f);
    },
  };
}
/** An answer is recorded off the job that sent the command, which a held fixture does not wait for. */
const quiet = async (f: EngineRun): Promise<void> => {
  for (let round = 0; round < 5; round++) {
    await Bun.sleep(2);
    await f.settle();
  }
};

describe("the pages that have the run open", () => {
  it("[TC-PDAUTO-391] are told once when the next attempt of a command begins, and not at each look at it", async () => {
    const { f, told, look } = await listened({ exitCode: 75 });
    const run = await f.start(work({ retry: { attempts: 3, delayMs: 60_000 } }));
    await quiet(f);
    expect(await viewOf(f, run)).toMatchObject({ status: "queued", attempt: 1 });
    told();
    await waits(f, 60_000);
    expect(await viewOf(f, run)).toMatchObject({ status: "waiting", attempt: 1, startedAt: at(60) });
    expect(told()).toBe(1);
    for (let again = 0; again < 3; again++) expect(await look(run)).toBe("waiting");
    expect(told()).toBe(0);
  });

  it("[TC-PDAUTO-391] are told of a first start once, as before", async () => {
    const { f, told } = await listened({ exitCode: 0 });
    const later = { id: "later", type: "host.exec", config: { hostId: HOST, command: "later" } };
    const run = await f.start(work({ retry: { attempts: 3, delayMs: 60_000 } }, {}, [{ id: "pause", type: "delay", config: { ms: 60_000 } }, later], [["work", "pause"], ["pause", "later"]]));
    await quiet(f);
    expect(await viewOf(f, run, "pause")).toMatchObject({ status: "waiting" });
    told();
    await waits(f, 60_000);
    expect(await viewOf(f, run, "later")).toMatchObject({ status: "waiting", attempt: 0 });
    // One for the step before it that ended, one for this start.
    expect(told()).toBe(2);
  });

  it("[TC-PDAUTO-391] are not told of a step that found no free place, until it has one", async () => {
    const { f, told, look, reply } = await listened();
    const others = Array.from({ length: HOST_EXEC_CAPACITY }, (_, index) => ({ id: `busy${index}`, type: "host.exec", config: { hostId: HOST, command: "busy" } }));
    await f.start(flow(others, others.map((one) => ["start", one.id])));
    const run = await f.start(work());
    expect(await viewOf(f, run)).toMatchObject({ status: "queued", attempt: 0, startedAt: at(0) });
    told();
    for (let again = 0; again < 3; again++) expect(await look(run)).toBe("queued");
    expect(told()).toBe(0);
    await reply(0);
    expect(await viewOf(f, run)).toMatchObject({ status: "waiting" });
    // One for the command that ended, one for this start.
    expect(told()).toBe(2);
  });

  it("[TC-PDAUTO-391] are told when a step of the clean-up begins", async () => {
    const { f, told } = await listened({ exitCode: 1 });
    const clean = [{ id: "clean", type: "cleanup.start" }, { id: "pause", type: "delay", config: { ms: 60_000 } }, { id: "reset", type: "host.exec", config: { hostId: HOST, command: "reset" } }];
    const run = await f.start(work({}, {}, clean, [["clean", "pause"], ["pause", "reset"]]));
    await quiet(f);
    expect(await f.run(run.id)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    told();
    await waits(f, 60_000);
    expect(await viewOf(f, run, "reset")).toMatchObject({ status: "waiting", cleanup: true, attempt: 0 });
    // One for the step before it that ended, one for this start.
    expect(told()).toBe(2);
  });

  it("[TC-PDAUTO-393] are told when an attempt failed and the next one waits its turn, however long that is", async () => {
    const { f, told, reply } = await listened();
    const run = await f.start(work({ retry: { attempts: 3, delayMs: 600_000 } }));
    expect(await viewOf(f, run)).toMatchObject({ status: "waiting", attempt: 0 });
    told();
    await reply(75);
    expect(told()).toBe(1);
    expect(await viewOf(f, run)).toMatchObject({ status: "queued", attempt: 1, startedAt: null, output: { previousAttempts: [{ exitCode: 75 }] } });
  });
});

describe("a command that stood in line for a free place on its host", () => {
  /** Every place of the host is taken until `free` is called; `reply` answers the command sent last. */
  async function full(...answers: Answer[]): Promise<{ f: EngineRun; free: () => Promise<void>; reply: (exitCode: number) => Promise<void> }> {
    const { f, reply } = await listened(...answers);
    const others = Array.from({ length: HOST_EXEC_CAPACITY }, (_, index) => ({ id: `busy${index}`, type: "host.exec", config: { hostId: HOST, command: "busy" } }));
    await f.start(flow(others, others.map((one) => ["start", one.id])));
    return { f, reply: (exitCode) => reply(exitCode, true), free: () => reply(0) };
  }

  it("[TC-PDAUTO-392] began when it was sent, and took as long as it ran", async () => {
    const { f, free, reply } = await full();
    const run = await f.start(work({ retry: { attempts: 1, delayMs: 60_000 } }, { execTimeoutMs: 60_000 }));
    expect(await viewOf(f, run)).toMatchObject({ status: "queued", startedAt: at(0) });
    f.clock.now += 600_000;
    await free();
    const running = await viewOf(f, run);
    expect(running).toMatchObject({ status: "waiting", attempt: 0, startedAt: at(600), firstStartedAt: at(600) });
    // The time limit counts from there, and the row keeps when the engine took the step up.
    expect(Date.parse(running.deadlineAt ?? "") - T0).toBeGreaterThanOrEqual(660_000);
    expect((await f.steps(run.id)).get("work")?.startedAt?.toISOString()).toBe(at(0));
    f.clock.now += 3_000;
    await reply(75);
    expect(attemptsOf(await viewOf(f, run))).toMatchObject([{ startedAt: at(600), at: at(603), durationMs: 3_000 }]);
    // The next attempt has a start of its own.
    await waits(f, 60_000);
    f.clock.now += 5_000;
    await reply(0);
    expect(await viewOf(f, run)).toMatchObject({ status: "succeeded", firstStartedAt: at(600), startedAt: at(663), finishedAt: at(668) });
  });

  it("[TC-PDAUTO-392] also when its answer never came and a person tried it again", async () => {
    const { f, free } = await full();
    const run = await f.start(work());
    f.clock.now += 600_000;
    await free();
    f.clock.now += 600_000;
    await f.engine.sweep();
    await f.settle();
    expect(await viewOf(f, run)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED", startedAt: at(600) });
    await again(f, run);
    expect(attemptsOf(await viewOf(f, run))).toMatchObject([{ code: "EXEC_UNCONFIRMED", startedAt: at(600), at: at(1_200) }]);
  });

  it("[TC-PDAUTO-392] a cost that comes in as the next attempt begins is not lost to the note of its start", async () => {
    const open: Array<(result: ExecResult) => void> = [];
    let before: (() => Promise<void>) | null = null;
    let sentAgain = (): void => undefined;
    const second = new Promise<void>((done) => (sentAgain = done));
    const f = await engineRun({
      exec: {
        run: () => new Promise<ExecResult>((done) => {
          if (open.push(done) === 2) sentAgain();
        }),
      },
      // Asked between the look at a queued step and its claim.
      settings: {
        resolve: async () => {
          const now = before;
          before = null;
          await now?.();
          return { ...FLEET_SETTING_DEFAULTS };
        },
      },
    });
    f.held = true;
    const run = await f.start(work({}, { report: true }));
    f.clock.now += 600_000;
    await f.engine.sweep();
    await f.settle();
    const costs = async (): Promise<unknown> => attemptsOf(await viewOf(f, run))[0]?.costUsd;
    before = async () => {
      // The late answer wakes the step too, and a step woken after it was read is read again: here that comes after the launch.
      const release = f.slots.releaseClaim.bind(f.slots);
      f.slots.releaseClaim = async (id) => {
        await second;
        return release(id);
      };
      f.clock.now += 5;
      open[0]!({ commandId: "c", exitCode: 0, stdout: 'pdmux-report: {"costUsd": 0.4}\n', stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult);
      for (let tries = 0; tries < 1_000 && (await costs()) === undefined; tries++) await Bun.sleep(1);
      expect(await costs()).toBe(0.4);
      f.clock.now += 5;
    };
    await again(f, run);
    expect(open).toHaveLength(2);
    expect(await costs()).toBe(0.4);
  });
});

describe("who reads them", () => {
  const PLACE = "/home/somebody/.claude/projects/x/1.jsonl";
  const attempt = { startedAt: at(0), at: at(3), code: "EXIT_NONZERO", message: "The command exited with 75", exitCode: 75, stdout: "ATTEMPT-WORDS", stderr: "", costUsd: 0.5, transcriptPath: PLACE };
  const step = { id: "s", nodeId: "work", nodeType: "host.exec", status: "succeeded", code: null, message: null, hostId: HOST, decision: null, firstStartedAt: at(0), startedAt: at(60), output: { exitCode: 0, stdout: "OWN-WORDS", transcriptPath: PLACE, firstStartedAt: at(0), previousAttempts: [attempt] } } as unknown as StepView;
  const run = { inputs: {}, steps: [step], stopped: [], typedSinceEnd: [], changes: [], definition: null } as unknown as RunDetail;

  it("[TC-PDAUTO-357] a read-tier key gets none, and still when the step began", () => {
    const [read] = runForReadKey(run).steps;
    expect(read).toMatchObject({ output: null, firstStartedAt: at(0), startedAt: at(60) });
    expect(JSON.stringify(read)).not.toContain("WORDS");
  });

  it("[TC-PDAUTO-357] a member who reads it through a share gets the words, as of the step itself, and no place on the owner's host", () => {
    const [read] = runForSharedReader(run).steps;
    expect(read?.output).toMatchObject({ stdout: "OWN-WORDS", previousAttempts: [{ stdout: "ATTEMPT-WORDS", exitCode: 75, costUsd: 0.5 }] });
    expect(JSON.stringify(read)).not.toContain(PLACE);
  });

  it("[TC-PDAUTO-357] below operate the place of a conversation is left out of them too", () => {
    expect(JSON.stringify(runForReader(run, true))).toContain(PLACE);
    const [read] = runForReader(run, false).steps;
    expect(JSON.stringify(read)).not.toContain(PLACE);
    expect(read?.output).toMatchObject({ stdout: "OWN-WORDS", previousAttempts: [{ stdout: "ATTEMPT-WORDS" }] });
    expect(withoutTranscripts({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("the other steps that carry something over", () => {
  it("[TC-PDAUTO-358] a judge, a task and a wait begin their next attempt as before, and every other step begins empty", () => {
    const end = { at: new Date(T0), startedAt: new Date(T0 - 5_000), code: "X", message: "x" };
    const output = { costUsd: 0.5, durationMs: 4, failure: { exitCode: 1 }, stdout: "words", exitCode: 1, previousAttempts: [{ code: "EARLIER", costUsd: 0.25 }] };
    expect(nextOutput("agent.judge", output, end)).toEqual({
      previousAttempts: [{ code: "EARLIER", costUsd: 0.25 }, { at: at(0), code: "X", message: "x", costUsd: 0.5, durationMs: 4, failure: { exitCode: 1 } }],
    });
    expect(nextOutput("agent.task", output, end)).toEqual({ desk: { costUsd: 0.5 } });
    expect(nextOutput("agent.wait", { ...output, costUsd: 0 }, end)).toBeNull();
    for (const other of ["http.request", "issue.get", "agent.prompt", "session.check"]) expect(nextOutput(other, output, end)).toBeNull();
  });
});
