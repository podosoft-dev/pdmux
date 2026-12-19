import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ExecResult } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { pendingView } from "./exec-pending";
import { runForReadKey, runForSharedReader } from "./run-redaction";
import { HOST_EXEC_CAPACITY } from "./workflow-engine";
import type { RunDetail, StepView } from "./workflows.service";
import { WorkflowStep } from "./workflow.entity";

/** A command that says by its exit code that it is not finished yet (`retry.pending`) is asked again, and is no failure. */
afterEach(cleanEngineRuns);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** What the host makes of one call. `silent`: its agent went away while the command ran. */
type Fate = "offline" | "silent" | Partial<ExecResult>;
const NOT_YET: Fate = { exitCode: 75, stdout: "still building\n" };
const DONE: Fate = { exitCode: 0, stdout: "built\n" };

interface Asked {
  f: EngineRun;
  /** When each command left for the host, in seconds after the first. */
  readonly sentAt: number[];
  /** When each command was to leave for the host, also one that did not, in seconds after the first. */
  readonly triedAt: number[];
  /** What the audit got of `go`: its exit code or error, and of the last of a row how many it says came between. */
  audited: string[];
  /** What failed or stopped for a person, as it was told. */
  told: string[];
  /** Time goes on by `ms`, half a minute at a time, with the sweep every minute as the server runs it. */
  pass(ms: number): Promise<void>;
  places(): Promise<number>;
}

/** The host treats the calls of `go` as `fates` says, in order, and the last of them from then on. Every other command does well. */
async function host(...fates: Fate[]): Promise<Asked> {
  const times: number[] = [];
  const tries: number[] = [];
  const told: string[] = [];
  const audited: string[] = [];
  let count = 0;
  const f: EngineRun = await engineRun({
    audit: ({ action, metadata }) => {
      if (action !== "workflow.exec" || metadata?.command !== "go") return;
      audited.push(`${String(metadata.code ?? metadata.exitCode)}${"alikeBetween" in metadata ? ` +${String(metadata.alikeBetween)} at ${(Date.parse(String(metadata.at)) - tries[0]!) / SECOND}` : ""}`);
    },
    exec: {
      run: async (_organizationId, _hostId, input) => {
        const fate = input.command === "go" ? fates[Math.min(count++, fates.length - 1)]! : DONE;
        if (input.command === "go") tries.push(f.clock.now);
        if (fate === "offline") throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
        if (input.command === "go") times.push(f.clock.now);
        const said = fate === "silent" ? { exitCode: -1, timedOut: true, code: "AGENT_SILENT", message: "The agent did not answer before the deadline" } : fate;
        return { commandId: input.commandId ?? "", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...said } as ExecResult;
      },
    },
  });
  f.engine.setPorts({
    events: {
      run: (_run, what) => { if (what === "failed" || what === "needs-attention") told.push(`run ${what}`); },
      stepFailed: (_run, step, code) => { told.push(`${step.nodeId} ${String(code)}`); },
      approval: () => undefined,
      reminded: () => undefined,
      decided: () => undefined,
    },
  });
  return {
    f, told, audited,
    get sentAt() { return times.map((time) => (time - times[0]!) / SECOND); },
    get triedAt() { return tries.map((time) => (time - tries[0]!) / SECOND); },
    async pass(ms) {
      for (let left = ms, half = 1; left > 0; left -= 30 * SECOND, half++) {
        f.clock.now += Math.min(left, 30 * SECOND);
        await f.settle();
        if (half % 2 > 0) continue;
        await f.sweep();
        await f.settle();
      }
    },
    places: () => f.db.getRepository(AutomationSlot).count({ where: { hostId: HOST } }),
  };
}

const PENDING = { exitCodes: [75], everySec: 60, limitMinutes: 240 };
const go = (pending: Json = {}, retry: Json = {}, config: Json = {}): Json => ({ id: "go", type: "host.exec", retry: { ...retry, pending: { ...PENDING, ...pending } }, config: { hostId: HOST, command: "go", ...config } });
/** `go`, then `next`; its failure leads to `mend`. */
const work = (step: Json = go(), extra: Json = {}): Json =>
  flow([step, { id: "next", type: "host.exec", config: { hostId: HOST, command: "next" } }, { id: "mend", type: "host.exec", config: { hostId: HOST, command: "mend" } }], [["start", "go"], ["go", "next"], ["go", "mend", "failure"]], extra);
const rowOf = async (f: EngineRun, runId: string): Promise<WorkflowStep> => (await f.steps(runId)).get("go")!;
const detail = (f: EngineRun, runId: string): Promise<RunDetail> => f.service.getRun(ORG, runId);
const viewOf = async (f: EngineRun, runId: string): Promise<StepView> => (await detail(f, runId)).steps.find((step) => step.nodeId === "go")!;
const paused = async (f: EngineRun, runId: string, pause: boolean): Promise<void> => {
  const { revision } = await f.run(runId);
  await (pause ? f.service.pauseRun(ORG, runId, OWNER, revision) : f.service.resumeRun(ORG, runId, OWNER, revision));
  await f.settle();
};
const at = (time: number): string => new Date(time).toISOString();

describe("a command that is not finished yet", () => {
  it("[TC-PDAUTO-490] runs again after the same time each, as the same attempt and with no failure on the step, until it is done", async () => {
    const h = await host(NOT_YET, NOT_YET, NOT_YET, DONE);
    const began = h.f.clock.now;
    const { id } = await h.f.start(work());
    for (let calls = 1; calls <= 3; calls++) {
      expect(await rowOf(h.f, id)).toMatchObject({ status: "queued", attempt: 0, code: null, message: null, finishedAt: null });
      expect((await viewOf(h.f, id)).pending).toEqual({ since: at(began), until: at(began + 240 * MINUTE), calls, lastAt: at(h.f.clock.now), nextAt: at(h.f.clock.now + MINUTE) });
      // Between two calls the command's place on the host is free.
      expect(await h.places()).toBe(0);
      await h.pass(MINUTE);
    }
    expect(h.sentAt).toEqual([0, 60, 120, 180]);
    expect((await h.f.run(id)).status).toBe("succeeded");
    const view = await viewOf(h.f, id);
    expect(view).toMatchObject({ status: "succeeded", attempt: 0, code: null, message: null, firstStartedAt: at(began), startedAt: at(began + 3 * MINUTE), output: { exitCode: 0, stdout: "built\n" }, pending: { calls: 3, nextAt: null } });
    expect(view.output).not.toHaveProperty("previousAttempts");
    expect(view.output).not.toHaveProperty("pending");
    expect(h.told).toEqual([]);
  });

  it("[TC-PDAUTO-490] leaves no place taken on its host when the server stopped between writing an answer and giving the place back", async () => {
    const h = await host(NOT_YET, DONE);
    // The answer is on the step, and what follows it in that process never happened.
    const giveBack = spyOn(h.f.slots, "releaseClaim").mockResolvedValueOnce([]);
    const { id } = await h.f.start(work());
    giveBack.mockRestore();
    expect((await rowOf(h.f, id)).status).toBe("queued");
    expect(await h.places()).toBe(0);
  });

  it("[TC-PDAUTO-490] the run's page gets what the last call printed while it waits, and a reader who may not see outputs gets the times only", async () => {
    const h = await host({ exitCode: 75, stdout: 'still building\npdmux-report: {"transcriptPath":"/home/somebody/talk.jsonl"}\n' });
    const { id } = await h.f.start(work(go({}, {}, { report: true })));
    const run = await detail(h.f, id);
    const of = (read: { steps: StepView[] }): StepView => read.steps.find((step) => step.nodeId === "go")!;
    expect(of(run)).toMatchObject({ status: "queued", started: true, waitingFor: null, output: { exitCode: 75, truncated: false, transcriptPath: "/home/somebody/talk.jsonl" } });
    expect(of(run).output?.stdout).toContain("still building");
    const key = of(runForReadKey(run));
    expect(key.output).toBeNull();
    expect(key.pending?.calls).toBe(1);
    // The number standing alone: the random ids in the step may hold these two digits.
    expect(JSON.stringify(key)).not.toMatch(/\b75\b/);
    const shared = of(runForSharedReader(run));
    expect(shared.output?.stdout).toContain("still building");
    expect(JSON.stringify(shared)).not.toContain("somebody");
  });

  it("[TC-PDAUTO-490] an hour of calls leaves what five did: one step, one object, no list of attempts", async () => {
    const h = await host({ exitCode: 75, stdout: "x".repeat(20_000), stderr: "😀".repeat(5_000) });
    const { id } = await h.f.start(work());
    await h.pass(4 * MINUTE);
    const few = await rowOf(h.f, id);
    await h.pass(56 * MINUTE);
    const many = await rowOf(h.f, id);
    expect(h.sentAt).toHaveLength(61);
    expect(many.output?.pending).toMatchObject({ calls: 61 });
    expect(many.output).not.toHaveProperty("previousAttempts");
    // The count of the calls, and of those the audit left out, have a digit more.
    expect(JSON.stringify(many.output).length - JSON.stringify(few.output).length).toBe(2);
    expect(JSON.stringify(many.output).length).toBeLessThan(8_000);
    expect(await h.f.db.getRepository(WorkflowStep).count({ where: { runId: id, nodeId: "go" } })).toBe(1);
  });

  it("[TC-PDAUTO-490] what every call reports to have cost is in the run's sum, while it waits and after", async () => {
    const costs = (exitCode: number, costUsd: number): Fate => ({ exitCode, stdout: `pdmux-report: {"costUsd":${costUsd}}\n` });
    const h = await host(costs(75, 0.25), costs(75, 0.5), costs(0, 1));
    const { id } = await h.f.start(work(go({}, {}, { report: true })));
    expect((await detail(h.f, id)).commandCostUsd).toBe(0.25);
    await h.pass(MINUTE);
    expect((await detail(h.f, id)).commandCostUsd).toBe(0.75);
    await h.pass(MINUTE);
    expect(await detail(h.f, id)).toMatchObject({ status: "succeeded", commandCostUsd: 1.75 });
    expect((await viewOf(h.f, id)).output?.costUsd).toBe(1);
  });

  it("[TC-PDAUTO-490] any other exit code is what it was: a failure, tried again only as often as the step's retry says", async () => {
    const broken: Fate = { exitCode: 1 };
    const once = await host(NOT_YET, broken);
    const first = await once.f.start(work());
    await once.pass(MINUTE);
    expect(await viewOf(once.f, first.id)).toMatchObject({ status: "failed", attempt: 0, code: "EXIT_NONZERO", output: { exitCode: 1 }, pending: { calls: 1, nextAt: null } });

    const again = await host(NOT_YET, broken, NOT_YET, DONE);
    const { id } = await again.f.start(work(go({}, { attempts: 1, delayMs: 30 * SECOND })));
    await again.pass(MINUTE);
    // It failed and waits for its retry: that is no wait for something to be finished.
    expect(await viewOf(again.f, id)).toMatchObject({ status: "queued", attempt: 1, code: "EXIT_NONZERO", pending: { calls: 1, nextAt: null } });
    await again.pass(30 * SECOND);
    expect(await viewOf(again.f, id)).toMatchObject({ status: "queued", attempt: 1, code: null, message: null, pending: { calls: 2 } });
    await again.pass(MINUTE);
    expect(again.sentAt).toEqual([0, 60, 90, 150]);
    expect(await viewOf(again.f, id)).toMatchObject({ status: "succeeded", output: { previousAttempts: [{ exitCode: 1, code: "EXIT_NONZERO" }] } });
  });

  it("[TC-PDAUTO-490] an answer gives the retries back, so commands that fail now and then do not add up", async () => {
    const broken: Fate = { exitCode: 1 };
    const h = await host(NOT_YET, broken, NOT_YET, broken, NOT_YET, broken, DONE);
    const { id } = await h.f.start(work(go({}, { attempts: 1, delayMs: 30 * SECOND })));
    await h.pass(6 * MINUTE);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(await rowOf(h.f, id)).toMatchObject({ status: "succeeded", attempt: 3 });
  });

  it("[TC-PDAUTO-490] a lost answer is a person's to settle, or asked again where the command may run twice; a later answer settles it", async () => {
    const careful = await host(NOT_YET, "silent");
    const stopped = await careful.f.start(work());
    await careful.pass(MINUTE);
    expect(await careful.f.run(stopped.id)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    expect(careful.sentAt).toEqual([0, 60]);

    const twice = (): Json => work(go({}, {}, { retryLost: true }));
    const goes = await host(NOT_YET, "silent", NOT_YET, DONE);
    const run = await goes.f.start(twice());
    await goes.pass(3 * MINUTE);
    expect(await viewOf(goes.f, run.id)).toMatchObject({ status: "succeeded", output: { lostAnswers: [{ attempt: 1, reason: "silent" }] }, pending: { calls: 2 } });

    // The answer after it says that nothing is open any more: a host that then stays away is a host that stays away.
    const shortly = (): Json => work(go({ limitMinutes: 3 }, {}, { retryLost: true }));
    const away = await host(NOT_YET, "silent", NOT_YET, "offline");
    const last = await away.f.start(shortly());
    await away.pass(5 * MINUTE);
    expect(await rowOf(away.f, last.id)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
    // Without such an answer nobody knows what the lost command did.
    const open = await host(NOT_YET, "silent", "offline");
    const asked = await open.f.start(shortly());
    await open.pass(2 * MINUTE);
    expect(await open.f.run(asked.id)).toMatchObject({ status: "running" });
    await open.pass(3 * MINUTE);
    expect(await open.f.run(asked.id)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
  });

  it("[TC-PDAUTO-490] a paused run asks nothing, and asks at its resume; a cancelled one never again", async () => {
    const h = await host(NOT_YET);
    const { id } = await h.f.start(work());
    await paused(h.f, id, true);
    await h.pass(5 * MINUTE);
    expect(h.sentAt).toEqual([0]);
    await paused(h.f, id, false);
    expect(h.sentAt).toEqual([0, 300]);
    await h.f.service.cancelRun(ORG, id, OWNER);
    await h.pass(3 * MINUTE);
    expect(h.sentAt).toEqual([0, 300]);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "cancelled", pending: { calls: 2, nextAt: null } });
  });

  it("[TC-PDAUTO-490] a server that starts again asks when it is due, also when the job for it was lost", async () => {
    const h = await host(NOT_YET, NOT_YET, DONE);
    const { id } = await h.f.start(work());
    h.f.restart();
    await h.pass(MINUTE);
    expect(h.sentAt).toEqual([0, 60]);
    const { wakes } = await rowOf(h.f, id);
    // Looked at from outside before it is due, as at a restart: it stays in line.
    await h.f.beside().step({ stepId: (await rowOf(h.f, id)).id });
    expect(await rowOf(h.f, id)).toMatchObject({ status: "queued", wakes });
    await h.pass(MINUTE);
    expect(h.sentAt).toEqual([0, 60, 120]);
    expect((await h.f.run(id)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-490] the run holds its workflow's place while it waits, and a clean-up may wait as well", async () => {
    const h = await host(NOT_YET, NOT_YET, DONE);
    const { workflowId, id } = await h.f.start(work(go(), { concurrency: { maxRuns: 1 } }));
    const second = await h.f.service.runManual(ORG, workflowId, OWNER, {});
    await h.f.settle();
    expect((await h.f.run(second.id)).status).toBe("queued");
    await h.pass(2 * MINUTE);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect((await h.f.run(second.id)).status).toBe("succeeded");

    const c = await host({ exitCode: 1 }, NOT_YET, DONE);
    const bad = { id: "bad", type: "host.exec", config: { hostId: HOST, command: "go" } };
    const failed = await c.f.start(flow([bad, { id: "clean", type: "cleanup.start" }, { ...go(), id: "wait" }], [["start", "bad"], ["clean", "wait"]]));
    expect(failed).toMatchObject({ status: "failed", cleanupStatus: "running" });
    await c.pass(MINUTE);
    expect((await c.f.run(failed.id)).cleanupStatus).toBe("succeeded");
  });

  it("[TC-PDAUTO-490] the answer is read before the outcomes: one that only looks at the first line does not take it", async () => {
    const h = await host(NOT_YET, DONE);
    const { id } = await h.f.start(flow([go({}, {}, { outcomes: [{ name: "any", when: { match: "^" } }] }), { id: "next", type: "host.exec", config: { hostId: HOST, command: "next" } }], [["start", "go"], ["go", "next", "any"]]));
    expect(await rowOf(h.f, id)).toMatchObject({ status: "queued", branch: null });
    await h.pass(MINUTE);
    expect(await rowOf(h.f, id)).toMatchObject({ status: "succeeded", branch: "any", output: { outcome: "any" } });
  });
});

describe("a host that is away while a command waits to be finished", () => {
  it("[TC-PDAUTO-547] does not end the wait: the command is sent again at the set time until the host is back, as the same attempt", async () => {
    const h = await host(NOT_YET, ...Array.from({ length: 60 }, (): Fate => "offline"), NOT_YET, DONE);
    const { id } = await h.f.start(work());
    const began = h.f.clock.now;
    await h.pass(30 * MINUTE);
    // The step says why its last call did not go out, and when the next does. The host has not answered, so no call is counted.
    const waits = await viewOf(h.f, id);
    expect(waits).toMatchObject({
      status: "queued", started: true, attempt: 0, code: "HOST_OFFLINE", message: "This host's agent is not connected",
      pending: { since: at(began), until: at(began + 240 * MINUTE), calls: 1, lastAt: at(began), nextAt: at(h.f.clock.now + MINUTE) },
    });
    h.f.restart();
    await h.pass(31 * MINUTE);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "queued", attempt: 0, code: null, message: null, pending: { calls: 2, nextAt: at(h.f.clock.now + MINUTE) } });
    await h.pass(MINUTE);
    expect(h.triedAt).toEqual(Array.from({ length: 63 }, (_, index) => index * 60));
    expect(h.sentAt).toEqual([0, 61 * 60, 62 * 60]);
    const row = await rowOf(h.f, id);
    expect(row).toMatchObject({ status: "succeeded", attempt: 0, code: null });
    expect(row.output).not.toHaveProperty("previousAttempts");
    expect(h.told).toEqual([]);
  });

  it("[TC-PDAUTO-547] is asked at the limit, then a few times more as any host is, and the step says that it was away", async () => {
    const h = await host(NOT_YET, "offline");
    const { id } = await h.f.start(work(go({ everySec: 120, limitMinutes: 3 })));
    await h.pass(3 * MINUTE);
    // The limit is over: what follows is an ordinary retry, not the wait.
    expect(await viewOf(h.f, id)).toMatchObject({ status: "queued", attempt: 1, code: "HOST_OFFLINE", pending: { calls: 1, nextAt: null } });
    await h.pass(5 * MINUTE);
    expect(h.triedAt.slice(0, 3)).toEqual([0, 120, 180]);
    expect(h.triedAt).toHaveLength(6);
    expect(await rowOf(h.f, id)).toMatchObject({ status: "failed", attempt: 3, code: "HOST_OFFLINE" });
    expect((await h.f.steps(id)).get("mend")?.status).toBe("succeeded");

    // One that is back by then says whether it is done.
    const back = await host(NOT_YET, "offline", "offline", DONE);
    const other = await back.f.start(work(go({ limitMinutes: 2 })));
    await back.pass(3 * MINUTE);
    expect(await rowOf(back.f, other.id)).toMatchObject({ status: "succeeded", output: { exitCode: 0 } });
  });

  it("[TC-PDAUTO-547] before the first answer is no wait: the command has its ordinary retries only", async () => {
    const h = await host("offline");
    const { id } = await h.f.start(work());
    await h.pass(5 * MINUTE);
    expect(h.triedAt).toHaveLength(4);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "failed", attempt: 3, code: "HOST_OFFLINE" });
    expect(await viewOf(h.f, id)).not.toHaveProperty("pending");
  });
});

describe("the audit of a command that waits", () => {
  it("[TC-PDAUTO-549] has the first and the last of the answers that are alike, with how many came between, also across a restart", async () => {
    const h = await host(...Array.from({ length: 60 }, () => NOT_YET), DONE);
    const { id } = await h.f.start(work());
    expect(h.audited).toEqual(["75"]);
    await h.pass(30 * MINUTE);
    h.f.restart();
    await h.pass(30 * MINUTE);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(h.audited).toEqual(["75", "75 +58 at 3540", "0"]);
    expect((await rowOf(h.f, id)).output?.pending).not.toHaveProperty("alike");
  });

  it("[TC-PDAUTO-549] has every answer that differs from the one before it, and says the same of a host that is away", async () => {
    const other: Fate = { exitCode: 76 };
    const h = await host(NOT_YET, NOT_YET, NOT_YET, other, NOT_YET, "offline", "offline", "offline", NOT_YET, { exitCode: 1 });
    await h.f.start(work(go({ exitCodes: [75, 76] })));
    await h.pass(10 * MINUTE);
    expect(h.audited).toEqual(["75", "75 +1 at 120", "76", "75", "HOST_OFFLINE", "HOST_OFFLINE +1 at 420", "75", "1"]);
  });

  it("[TC-PDAUTO-549] has the last one when the wait ends without another answer: at its limit, at a cancel, when the answer is lost", async () => {
    const late = await host(NOT_YET);
    await late.f.start(work(go({ limitMinutes: 3 })));
    await late.pass(5 * MINUTE);
    expect(late.audited).toEqual(["75", "75 +2 at 180"]);

    const cancelled = await host(NOT_YET);
    const { id } = await cancelled.f.start(work());
    await cancelled.pass(2 * MINUTE);
    await cancelled.f.service.cancelRun(ORG, id, OWNER);
    await cancelled.pass(2 * MINUTE);
    expect(cancelled.audited).toEqual(["75", "75 +1 at 120"]);

    const lost = await host(NOT_YET, NOT_YET, "silent");
    await lost.f.start(work());
    await lost.pass(2 * MINUTE);
    expect(lost.audited).toEqual(["75", "75 +0 at 60", "AGENT_SILENT"]);
  });

  it("[TC-PDAUTO-549] keeps its count on a step that has not looked at its first answer yet, which does not wait so far", () => {
    const pending = { alike: { last: { exitCode: 75 }, more: 0 } };
    expect(pendingView({ status: "running", code: null, wakeKind: null, wakeAt: null, output: { exitCode: 75, pending } })).toEqual({ output: { exitCode: 75 } });
  });

  it("[TC-PDAUTO-549] has every attempt of a command that does not wait", async () => {
    const h = await host("offline");
    await h.f.start(work());
    await h.pass(5 * MINUTE);
    expect(h.audited).toEqual(["HOST_OFFLINE", "HOST_OFFLINE", "HOST_OFFLINE", "HOST_OFFLINE"]);
  });
});

describe("a command that waits, beside everything else a step may meet", () => {
  it("[TC-PDAUTO-490] stands in line when its host has no free place as it is due, and keeps its wait", async () => {
    const h = await host(NOT_YET, DONE);
    const { id } = await h.f.start(work());
    for (let place = 0; place < HOST_EXEC_CAPACITY; place++) {
      await h.f.slots.claimOne([`host:${HOST}:exec#${place}`], { id: randomUUID(), organizationId: ORG, hostId: HOST, kind: "flow", holderId: "other", expiresAt: new Date(h.f.clock.now + 600 * MINUTE) });
    }
    await h.pass(2 * MINUTE);
    expect(h.triedAt).toEqual([0]);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "queued", started: true, attempt: 0, pending: { calls: 1, nextAt: null } });
    await h.f.slots.release("other");
    await h.pass(2 * MINUTE);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "succeeded", attempt: 0, pending: { calls: 1 } });
    expect(h.sentAt).toHaveLength(2);
  });

  it("[TC-PDAUTO-490] waits in each pass of a repeat group by itself", async () => {
    const h = await host(NOT_YET, DONE, NOT_YET, NOT_YET, DONE);
    const { id } = await h.f.start(flow([{ id: "loop", type: "repeat", config: { max: 2 } }, { ...go(), group: "loop" }], [["start", "loop"], ["go", "loop"]]));
    await h.pass(4 * MINUTE);
    expect(h.sentAt).toEqual([0, 60, 60, 120, 180]);
    expect((await h.f.run(id)).status).toBe("succeeded");
    const passes = (await detail(h.f, id)).steps.filter((step) => step.nodeId === "go").sort((a, b) => a.pass - b.pass);
    expect(passes.map((step) => [step.pass, step.status, step.pending?.calls])).toEqual([[1, "succeeded", 1], [2, "succeeded", 2]]);
  });

  it("[TC-PDAUTO-491] is asked once at its limit when two looks come at the same time, and fails once", async () => {
    const h = await host(NOT_YET);
    const { id } = await h.f.start(flow([go({ limitMinutes: 1 })], [["start", "go"]]));
    h.f.clock.now += MINUTE;
    const { id: stepId } = await rowOf(h.f, id);
    await Promise.all([h.f.engine.step({ stepId }), h.f.beside().step({ stepId })]);
    await h.f.settle();
    expect(h.sentAt).toEqual([0, 60]);
    expect(await viewOf(h.f, id)).toMatchObject({ status: "failed", code: "EXEC_PENDING_TIMEOUT", pending: { calls: 2 } });
    expect(h.told).toEqual(["go EXEC_PENDING_TIMEOUT", "run failed"]);
  });
});

describe("a command that is still not finished at its limit", () => {
  it("[TC-PDAUTO-491] says how long it waited also when its first answer came after the limit", async () => {
    let answer = (): void => undefined;
    const f: EngineRun = await engineRun({
      exec: {
        run: (_organizationId, _hostId, input) => new Promise((resolve) => {
          answer = () => resolve({ commandId: input.commandId ?? "", exitCode: 75, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult);
        }),
      },
    });
    f.held = true;
    const began = f.clock.now;
    const { id } = await f.start(flow([go({ limitMinutes: 1 }, {}, { execTimeoutMs: 5 * MINUTE })], [["start", "go"]]));
    f.clock.now += 2 * MINUTE;
    f.held = false;
    answer();
    await f.settle();
    expect(await viewOf(f, id)).toMatchObject({
      status: "failed", code: "EXEC_PENDING_TIMEOUT", output: { exitCode: 75 },
      pending: { since: at(began), until: at(began + MINUTE), calls: 1, lastAt: at(began + 2 * MINUTE), nextAt: null },
    });
  });

  it("[TC-PDAUTO-491] is asked one last time then, and fails with a code of its own on its failure edge", async () => {
    for (const [everySec, calls] of [[60, [0, 60, 120, 180]], [120, [0, 120, 180]]] as const) {
      const h = await host(NOT_YET);
      const { id } = await h.f.start(work(go({ everySec, limitMinutes: 3 }, { attempts: 5, delayMs: 1_000 })));
      await h.pass(10 * MINUTE);
      expect(h.sentAt).toEqual([...calls]);
      expect(await viewOf(h.f, id)).toMatchObject({
        status: "failed", attempt: 0, code: "EXEC_PENDING_TIMEOUT", message: "The command still said it is not finished (exit code 75) at its limit of 3 min",
        output: { exitCode: 75, stdout: "still building\n" }, pending: { calls: calls.length, nextAt: null },
      });
      expect((await h.f.steps(id)).get("mend")?.status).toBe("succeeded");
      expect((await h.f.steps(id)).has("next")).toBe(false);
      expect((await h.f.run(id)).status).toBe("succeeded");
      expect(h.told).toEqual([]);
    }
  });

  it("[TC-PDAUTO-491] fails the run when nothing takes it, and a person who tries it again starts a new wait", async () => {
    const h = await host(NOT_YET, NOT_YET, NOT_YET, NOT_YET, DONE);
    const { id } = await h.f.start(flow([go({ limitMinutes: 1 })], [["start", "go"]]));
    await h.pass(MINUTE);
    const failed = await h.f.run(id);
    expect(failed).toMatchObject({ status: "failed", code: "EXEC_PENDING_TIMEOUT" });
    expect(h.told).toEqual(["go EXEC_PENDING_TIMEOUT", "run failed"]);
    await h.pass(10 * MINUTE);
    await h.f.engine.retryStep(await h.f.run(id), await rowOf(h.f, id), failed.revision, OWNER);
    await h.f.settle();
    expect(await viewOf(h.f, id)).toMatchObject({ status: "queued", code: null, pending: { calls: 1, since: at(h.f.clock.now), until: at(h.f.clock.now + MINUTE) } });
  });

  it("[TC-PDAUTO-491] a pause longer than the limit does not end it unasked", async () => {
    const h = await host(NOT_YET, DONE);
    const { id } = await h.f.start(work(go({ limitMinutes: 5 })));
    await paused(h.f, id, true);
    await h.pass(20 * MINUTE);
    await paused(h.f, id, false);
    expect(h.sentAt).toEqual([0, 1_200]);
    expect((await rowOf(h.f, id)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-491] says which outcome it was when the command has outcomes: none of them", async () => {
    const h = await host(NOT_YET);
    const { id } = await h.f.start(work(go({ limitMinutes: 1 }, {}, { outcomes: [{ name: "stale", when: { exit: 2 } }] })));
    await h.pass(MINUTE);
    expect(await rowOf(h.f, id)).toMatchObject({ status: "failed", code: "EXEC_PENDING_TIMEOUT", output: { outcome: "failure", values: {} } });
  });
});
