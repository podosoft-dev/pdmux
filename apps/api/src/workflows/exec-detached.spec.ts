import type { ExecResult } from "@pdmux/protocol";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { refusing, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";
import { runForReadKey, runForSharedReader } from "./run-redaction";

// A dozen workflows run to their end in one test: more than Bun's 5 seconds on a busy machine.
setDefaultTimeout(20_000);

/** A `host.exec` that runs as a job of its host (`detached`): its end means what any command's end means, whatever restarts meanwhile. */
const made = runHarnesses();
const MINUTE = 60_000;
type Json = Record<string, unknown>;
const command = (id: string, config: Json = {}, over: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, ...config }, ...over });
const long = (config: Json = {}, over: Json = {}): Json => command("suite", { detached: true, timeLimitMinutes: 120, ...config }, over);
const flow = (node: Json = long(), extra: Json = {}): Json => engineFlow([node], [["start", "suite"]], extra);
/** What a command's answer and a job's end both say. */
type Answer = Pick<Partial<ExecResult>, "exitCode" | "stdout" | "stderr" | "truncated" | "timedOut">;
const stepOf = async (h: RunHarness, runId: string, nodeId = "suite") => (await h.steps(runId)).get(nodeId);
const jobOf = (h: RunHarness): string => h.host.starts.at(-1)!.jobId;
/** The newest job ends, with nothing printed unless said. */
const ends = async (h: RunHarness, fields: Answer = {}): Promise<void> => {
  h.host.end(jobOf(h), { stdout: "", ...fields });
  await h.hear();
};
/** What the audit has of a command that began to run detached, and of its end. */
const audited = (h: RunHarness): Json[] => h.audits.filter((entry) => entry.action === "workflow.exec").map((entry) => entry.metadata as Json);
const phases = (h: RunHarness): unknown[] => audited(h).map((row) => row.phase);

describe("a command that runs detached", () => {
  it("[TC-PDAUTO-520] is a job with its arguments, folder and limit, and waits past ten minutes for its end", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([long({ args: ["--run", "{{ run.id }}"], cwd: "app" })], [["start", "suite"]]));
    await h.hear();
    expect(h.execs).toEqual([]);
    expect(h.host.starts).toEqual([expect.objectContaining({ command: "suite", args: ["--run", runId], cwd: "app", stream: true, context: expect.objectContaining({ runId, nodeId: "suite" }) })]);
    expect(h.host.starts[0]).not.toHaveProperty("stdin");
    expect(h.host.starts[0]?.timeoutMs).toBeWithin(120 * MINUTE - 1_000, 120 * MINUTE + 1);
    expect(await h.engine.liveStepOf(HOST, jobOf(h))).toBe((await stepOf(h, runId))!.id);
    await h.later(110 * MINUTE);
    expect(await stepOf(h, runId)).toMatchObject({ status: "waiting", attempt: 0 });
    await ends(h, { stdout: "all passed\n" });
    const step = await stepOf(h, runId);
    expect(step).toMatchObject({ status: "succeeded", output: { command: "suite", argCount: 2, exitCode: 0, stdout: "all passed\n", truncated: false, timedOut: false } });
    expect(step?.output).not.toHaveProperty("job");
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(h.host.starts).toHaveLength(1);
    expect(phases(h)).toEqual(["started", "ended"]);
  });

  it("[TC-PDAUTO-570] is in the audit from its start on, without what its arguments say, once for each attempt and once for a wait", async () => {
    const h = await made();
    const { runId } = await h.start(flow(long({ args: ["--key", "s3cret"], cwd: "app" }, { retry: { attempts: 1, delayMs: 5_000, pending: { exitCodes: [75], everySec: 60, limitMinutes: 600 } } })));
    const start = { phase: "started", command: "suite", argCount: 2, runId, workflowId: (await h.run(runId)).workflowId, nodeId: "suite" };
    expect(h.audits.filter((entry) => entry.action === "workflow.exec")).toEqual([expect.objectContaining({ actorId: OWNER.id, targetType: "host", targetId: HOST, metadata: start })]);
    await h.hear();
    for (let calls = 0; calls < 3; calls++) {
      await ends(h, { exitCode: 75 });
      await h.later(2 * MINUTE);
    }
    expect(h.host.starts).toHaveLength(4);
    // "Not finished yet" three times: one start, and of the answers the first; the last of them comes with what ends the wait.
    expect(phases(h)).toEqual(["started", "ended"]);
    await ends(h, { exitCode: 1 });
    await h.later(5 * MINUTE);
    expect(phases(h)).toEqual(["started", "ended", "ended", "ended", "started"]);
    expect(JSON.stringify(h.audits)).not.toContain("s3cret");
  });

  it("[TC-PDAUTO-571] a place that comes free goes to the step that can use it, not to one that an earlier job of its workflow holds back", async () => {
    const other = (id: string): Json => engineFlow([command(id, { detached: true, timeLimitMinutes: 240 })], [["start", id]]);
    const by = { id: OWNER.id, name: OWNER.name, person: true };
    for (const waits of ["two, from their start", "one that stood in line before"]) {
      const h = await made();
      const { runId, workflowId } = await h.start(flow());
      await h.hear();
      const held = jobOf(h);
      await h.start(other("beside"));
      await h.hear();
      h.host.stubborn = true;
      const back: string[] = [];
      if (waits === "one that stood in line before") back.push(await h.again(workflowId));
      await h.engine.cancel(await h.run(runId), by);
      await h.hear();
      // ⚠ TWO: one after the other in line for the place, they would only ever wake each other.
      if (back.length === 0) back.push(await h.again(workflowId), await h.again(workflowId));
      const stay = async (): Promise<void> => { for (const one of back) expect(await stepOf(h, one), waits).toMatchObject({ status: "queued", dispatchId: null }); };
      await h.hear();
      await stay();
      await h.start(other("next"));
      await h.hear();
      expect(h.host.starts.map((start) => start.command), waits).toEqual(["suite", "beside"]);
      h.host.stubborn = false;
      h.host.end(h.host.starts[1]!.jobId);
      await h.hear();
      expect(h.host.starts.map((start) => start.command), waits).toEqual(["suite", "beside", "next"]);
      // And what is held back starts as soon as that job is gone, without a look of the sweep.
      h.host.end(h.host.starts[2]!.jobId);
      await h.hear();
      await stay();
      h.host.end(held);
      await h.hear();
      expect(h.host.starts.map((start) => start.command), waits).toEqual(["suite", "beside", "next", ...back.map(() => "suite")]);
    }
  });

  it("[TC-PDAUTO-520] ends as the same command ends that does not: its output, outcomes, report, retries and codes", async () => {
    const outcomes = [{ name: "flaky", when: { exit: 3, match: "^again" }, set: { id: "b{{ nodes.suite.output.exitCode }}" } }];
    const reported = 'one\npdmux-report: {"costUsd": 0.5, "model": "opus"}\n';
    const cases: Array<[string, Json, Answer]> = [
      ["a good end", {}, { stdout: "ok\n", stderr: "warned\n" }],
      ["a failure", {}, { exitCode: 2, stderr: "no\n", truncated: true }],
      ["an outcome", { outcomes }, { exitCode: 3, stdout: "again b7\nmore\n" }],
      ["a report", { report: true }, { stdout: reported }],
      ["its time limit", {}, { exitCode: -1, timedOut: true, stdout: "half\n" }],
    ];
    for (const [name, config, answer] of cases) {
      const ended: unknown[] = [];
      for (const detached of [false, true]) {
        const h = await made();
        const node = command("suite", { ...config, ...(detached ? { detached, timeLimitMinutes: 60 } : {}) });
        const { runId } = await h.start(engineFlow([node, command("after")], [["start", "suite"], ["suite", "after", config.outcomes ? "flaky" : "success"]]));
        await h.hear();
        if (detached) await ends(h, answer);
        else await h.answerExec(0, answer);
        const { status, code, message, branch, output } = (await stepOf(h, runId))!;
        expect(output, name).toHaveProperty("launchedAt");
        const { launchedAt: _when, ...said } = output!;
        ended.push({ status, code, message, branch, said, next: (await stepOf(h, runId, "after"))?.status, run: (await h.run(runId)).status });
      }
      expect(ended[1], name).toEqual(ended[0]);
    }
  });

  it("[TC-PDAUTO-520] is tried again after a failure and asked again while it is not finished, each time as a new job", async () => {
    const h = await made();
    const { runId } = await h.start(flow(long({ report: true }, { retry: { attempts: 1, delayMs: 5_000, pending: { exitCodes: [75], everySec: 60, limitMinutes: 600 } } })));
    await h.hear();
    await ends(h, { exitCode: 75 });
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued", attempt: 0, code: null });
    // Away while its turn comes: the wait goes on.
    h.host.ability = "away";
    await h.later(2 * MINUTE);
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued", attempt: 0 });
    h.host.ability = "jobs";
    await h.later(2 * MINUTE);
    expect(h.host.starts).toHaveLength(2);
    await ends(h, { exitCode: 1, stdout: 'pdmux-report: {"costUsd": 0.25}\n' });
    await h.later(5 * MINUTE);
    expect(h.host.starts).toHaveLength(3);
    await ends(h, { stdout: 'pdmux-report: {"costUsd": 0.5}\n' });
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", attempt: 1, output: { costUsd: 0.5, previousAttempts: [{ code: "EXIT_NONZERO", exitCode: 1, costUsd: 0.25 }] } });
    expect(new Set(h.host.starts.map((start) => start.jobId)).size).toBe(3);
  });

  it("[TC-PDAUTO-520] two at once on a host, the third waits in line, and a command that does not run detached has a place beside them", async () => {
    const h = await made();
    const ids = ["one", "two", "three"];
    const { runId } = await h.start(engineFlow([...ids.map((id) => command(id, { detached: true, timeLimitMinutes: 60 })), command("quick")], [...ids, "quick"].map((id) => ["start", id])));
    await h.hear();
    expect(h.host.starts).toHaveLength(2);
    expect(h.execs.map((exec) => exec.command)).toEqual(["quick"]);
    expect([...(await h.steps(runId)).values()].filter((step) => step.status === "queued")).toHaveLength(1);
    await h.answerExec(0);
    h.host.end(h.host.starts[0]!.jobId, { stdout: "" });
    await h.hear();
    expect(h.host.starts.map((start) => start.command).sort()).toEqual([...ids].sort());
  });
});

describe("a restart while a detached command runs", () => {
  it("[TC-PDAUTO-521] of this server or of the agent: it ran once and its end arrives, also one that was written to a dead connection", async () => {
    for (const found of ["return", "sweep"] as const) {
      const h = await made();
      const { runId } = await h.start(flow());
      await h.hear();
      h.loseQueue();
      await h.back();
      h.host.end(jobOf(h), { stdout: "done\n" }, false);
      if (found === "return") await h.back();
      else await h.later(MINUTE);
      expect(await stepOf(h, runId), found).toMatchObject({ status: "succeeded", attempt: 0, output: { stdout: "done\n" } });
      expect(h.host.starts, found).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-521] a start the host never had is sent again under the same id, and its end counts once, also said again when the host is asked", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(flow(long({ report: true })));
    const job = (await stepOf(h, runId))?.dispatchId;
    expect(h.host.starts).toEqual([]);
    h.loseQueue();
    await h.back();
    expect(h.host.starts.map((start) => start.jobId)).toEqual([job!]);
    h.host.end(job!, { stdout: 'pdmux-report: {"conversationId": "7c1f0000-2222-4222-8222-000000000002", "totalCostUsd": 1.5}\n' });
    // ⚠ BOTH ARE READ WHILE THE JOB HAS ITS PLACE: one after the other, the second would find the place gone and prove nothing.
    const [end] = h.host.outbox.splice(0);
    await Promise.all([h.engine.agentRuns.take(HOST, end!), h.engine.agentRuns.take(HOST, end!)]);
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", output: { costUsd: 1.5 } });
    expect(phases(h)).toEqual(["started", "ended"]);
  });

  it("[TC-PDAUTO-521] an answer that came as the server went away is there once the host is asked again, and none of it is half written", async () => {
    for (const write of ["UPDATE ON workflow_steps", "DELETE ON automation_slots"] as const) {
      const h = await made();
      const { runId } = await h.start(flow());
      await h.hear();
      h.host.end(jobOf(h), { stdout: "done\n" });
      const again = await refusing(h, write);
      await expect(h.engine.agentRuns.take(HOST, h.host.outbox.splice(0)[0]!), write).rejects.toThrow("went away");
      await again();
      h.loseQueue();
      expect(await stepOf(h, runId), write).toMatchObject({ status: "waiting", output: { job: { id: jobOf(h) } } });
      await h.later(MINUTE);
      expect(await stepOf(h, runId), write).toMatchObject({ status: "succeeded", output: { stdout: "done\n" } });
    }
  });

  it("[TC-PDAUTO-521] a host that restarted cannot say how it ended: a person looks, or it runs again where that is allowed", async () => {
    for (const retryLost of [false, true]) {
      const h = await made();
      const { runId } = await h.start(flow(long({ retryLost })));
      await h.hear();
      h.host.jobs.set(jobOf(h), h.host.state(jobOf(h), { state: "lost", stdout: "half\n" }));
      await h.back();
      if (!retryLost) {
        expect(await stepOf(h, runId)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED", message: expect.stringContaining("restarted"), output: { stdout: "half\n" } });
        expect(h.host.starts).toHaveLength(1);
        continue;
      }
      await h.later(5 * MINUTE);
      expect(h.host.starts).toHaveLength(2);
      await ends(h);
      expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", attempt: 1, output: { lostAnswers: [{ attempt: 1 }] } });
    }
  });

  it("[TC-PDAUTO-521] a pause gives up a start the host never had, and the command starts once after it", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(flow());
    h.fleet.paused = true;
    await h.back();
    expect(h.host.starts).toEqual([]);
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued", dispatchId: null });
    h.fleet.paused = false;
    await h.engine.automationResumed(ORG);
    await h.later(MINUTE);
    expect(h.host.starts).toHaveLength(1);
    await ends(h);
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("a detached command that is stopped", () => {
  const by = { id: OWNER.id, name: OWNER.name, person: true };

  it("[TC-PDAUTO-522] by a cancel: the step, the clean-up and the next run wait until it is gone, and what it printed stays", async () => {
    const h = await made();
    const { runId, workflowId } = await h.start(engineFlow([long(), { id: "clean", type: "cleanup.start", config: {} }, command("tidy")], [["start", "suite"], ["clean", "tidy"]], { concurrency: { maxRuns: 1 } }));
    await h.hear();
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    expect((await h.run(runId)).status).toBe("cancelled");
    expect(await stepOf(h, runId)).toMatchObject({ status: "waiting" });
    const next = await h.again(workflowId);
    await h.drain();
    expect([h.execs.length, h.host.starts.length]).toEqual([0, 1]);
    await h.hear();
    expect(h.host.frames.filter((frame) => frame.type === "jobStop")).toHaveLength(1);
    expect(await stepOf(h, runId)).toMatchObject({ status: "cancelled", code: "RUN_ENDED", output: { exitCode: 143, stdout: expect.stringContaining("init") } });
    expect(h.execs.map((exec) => exec.command)).toEqual(["tidy"]);
    expect(h.host.running).toBe(0);
    await h.answerExec(0);
    await h.hear();
    expect(await stepOf(h, next)).toMatchObject({ status: "waiting" });
    expect(h.host.starts).toHaveLength(2);
  });

  it("[TC-PDAUTO-522] by a cancel of a run without a clean-up: the next run has its place once the command is gone", async () => {
    const h = await made();
    const { runId, workflowId } = await h.start(flow(long(), { concurrency: { maxRuns: 1 } }));
    await h.hear();
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    const next = await h.again(workflowId);
    await h.drain();
    expect((await h.run(next)).status).toBe("queued");
    await h.hear();
    expect((await h.run(next)).status).toBe("running");
    expect(h.host.starts).toHaveLength(2);
  });

  it("[TC-PDAUTO-522] by its limit, also when its host said nothing of it: the step failed for its time, and may be tried again", async () => {
    const h = await made();
    const { runId } = await h.start(flow());
    await h.hear();
    await h.later(123 * MINUTE);
    expect(h.host.running).toBe(0);
    expect(await stepOf(h, runId)).toMatchObject({ status: "failed", code: "EXEC_TIMEOUT", output: { timedOut: true } });
  });

  it("[TC-PDAUTO-522] a stop that could not be confirmed is said so, and nothing starts beside it until it is gone", async () => {
    const h = await made();
    const { runId } = await h.start(flow());
    await h.hear();
    h.host.stubborn = true;
    await h.later(123 * MINUTE);
    expect(await stepOf(h, runId)).toMatchObject({ status: "needs-attention", code: "EXEC_STOP_UNCONFIRMED", message: expect.stringContaining("the command stopped") });
    await h.engine.retryStep(await h.run(runId), (await stepOf(h, runId))!, (await h.run(runId)).revision, by);
    await h.hear();
    expect(h.host.starts).toHaveLength(1);
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued" });
    h.host.stubborn = false;
    await h.later(MINUTE);
    expect(h.host.starts).toHaveLength(2);
    await ends(h, { stdout: "second\n" });
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", output: { stdout: "second\n" } });
  });

  it("[TC-PDAUTO-522] when its host is removed", async () => {
    const h = await made();
    const { runId } = await h.start(flow());
    await h.hear();
    h.host.deaf = true;
    await h.engine.agentRuns.removed(HOST);
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ status: "needs-attention", code: "EXEC_STOP_UNCONFIRMED", message: expect.stringContaining("host was removed") });
  });
});

describe("[TC-PDAUTO-643] why a detached command stands in line", () => {
  const by = { id: OWNER.id, name: OWNER.name, person: true };

  it("[TC-PDAUTO-643] it says that the host's places are taken, and no more once it runs", async () => {
    const h = await made();
    await h.start(flow());
    const second = await h.start(flow());
    const { runId } = await h.start(flow());
    await h.hear();
    expect(await stepOf(h, second.runId)).toMatchObject({ status: "waiting" });
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued", wakeKind: "slot", dispatchId: null, output: { heldFor: "full" } });
    // Looked at again while nothing changed: no open page is told to read the run anew.
    const { updatedAt: _before, ...was } = (await stepOf(h, runId))!;
    const told = h.fleet.told;
    await h.engine.step({ stepId: was.id });
    await h.hear();
    const { updatedAt: _after, ...still } = (await stepOf(h, runId))!;
    expect([still.output, still.status, h.fleet.told]).toEqual([was.output, "queued", told]);

    await ends(h);
    expect(await stepOf(h, runId)).toMatchObject({ status: "waiting" });
    expect((await stepOf(h, runId))?.output).not.toHaveProperty("heldFor");
    await ends(h, { stdout: "done\n" });
    const step = await stepOf(h, runId);
    expect([step?.status, step?.output?.stdout, step?.output?.heldFor]).toEqual(["succeeded", "done\n", undefined]);
  });

  it("[TC-PDAUTO-643] it says that an earlier job of its workflow may still run there, then that the places are taken", async () => {
    const h = await made();
    const { runId, workflowId } = await h.start(flow());
    await h.hear();
    const held = jobOf(h);
    h.host.stubborn = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.hear();
    const next = await h.again(workflowId);
    await h.hear();
    expect(await stepOf(h, next)).toMatchObject({ status: "queued", wakeKind: "slot", output: { heldFor: "earlier" } });
    // The other place is taken meanwhile, and the one the earlier job leaves by a command that stood in line for it.
    h.host.stubborn = false;
    for (const id of ["beside", "ahead"]) await h.start(engineFlow([command(id, { detached: true, timeLimitMinutes: 240 })], [["start", id]]));
    await h.hear();
    expect(await stepOf(h, next)).toMatchObject({ output: { heldFor: "earlier" } });
    h.host.end(held);
    await h.hear();
    expect(h.host.starts.map((start) => start.command)).toEqual(["suite", "beside", "ahead"]);
    expect(await stepOf(h, next)).toMatchObject({ status: "queued", output: { heldFor: "full" } });
  });

  it("[TC-PDAUTO-643] it stands beside what the attempts before cost", async () => {
    const h = await made();
    const { runId } = await h.start(flow(long({ report: true }, { retry: { attempts: 1, delayMs: 5_000 } })));
    await h.hear();
    await ends(h, { exitCode: 1, stdout: 'pdmux-report: {"costUsd": 0.5}\n' });
    for (const id of ["beside", "ahead"]) await h.start(engineFlow([command(id, { detached: true, timeLimitMinutes: 240 })], [["start", id]]));
    await h.later(MINUTE);
    const step = await stepOf(h, runId);
    expect(step).toMatchObject({ status: "queued", attempt: 1, output: { heldFor: "full" } });
    expect(JSON.stringify(step?.output?.previousAttempts)).toContain("0.5");
  });

  it("[TC-PDAUTO-643] who reads the run through a team share gets the word and not the host, and a read key neither", async () => {
    const h = await made();
    await h.start(flow());
    await h.start(flow());
    const { runId } = await h.start(flow());
    await h.hear();
    const run = await h.service.getRun(ORG, runId, OWNER);
    const suite = (of: typeof run) => of.steps.find((step) => step.nodeId === "suite")!;
    expect(suite(run)).toMatchObject({ hostId: HOST, waitingFor: "slot", output: { heldFor: "full" } });
    expect([suite(runForSharedReader(run)).output, suite(runForSharedReader(run)).hostId]).toEqual([{ heldFor: "full" }, null]);
    expect(suite(runForReadKey(run)).output).toBeNull();
  });
});

describe("where a command cannot run detached", () => {
  it("[TC-PDAUTO-523] a Windows host and an agent without the ability are refused, and nothing is started", async () => {
    for (const [os, code, says] of [["windows", "EXEC_DETACHED_UNSUPPORTED", "Linux or macOS"], ["linux", "AGENT_TOO_OLD", "Update the agent"]] as const) {
      const h = await made(() => ({ os }));
      h.host.ability = "none";
      const { runId } = await h.start(flow());
      expect(await stepOf(h, runId), os).toMatchObject({ status: "failed", code, message: expect.stringContaining(says) });
      expect([h.host.frames, h.execs], os).toEqual([[], []]);
    }
  });

  it("[TC-PDAUTO-523] what the host itself refuses is said, and a full host is asked again", async () => {
    for (const [refuse, status, code] of [["COMMAND_NOT_FOUND", "failed", "COMMAND_NOT_FOUND"], ["JOBS_UNSUPPORTED", "failed", "EXEC_DETACHED_UNSUPPORTED"], ["JOB_LIMIT", "queued", "JOB_LIMIT"]] as const) {
      const h = await made();
      h.host.refuse = refuse;
      const { runId } = await h.start(flow());
      await h.hear();
      expect(await stepOf(h, runId), refuse).toMatchObject({ status, code });
      h.host.refuse = null;
      await h.later(5 * MINUTE);
      expect(h.host.starts, refuse).toHaveLength(refuse === "JOB_LIMIT" ? 1 : 0);
    }
  });

  it("[TC-PDAUTO-569] one whose folder is not there follows the step's own retry, as it does when it does not run detached", async () => {
    for (const attempts of [0, 1]) {
      const h = await made();
      h.host.refuse = "JOB_START_FAILED";
      const { runId } = await h.start(flow(long({}, attempts > 0 ? { retry: { attempts, delayMs: 5_000 } } : {})));
      await h.hear();
      expect(await stepOf(h, runId)).toMatchObject({ status: attempts > 0 ? "queued" : "failed", attempt: attempts, code: "JOB_START_FAILED" });
      h.host.refuse = null;
      await h.later(5 * MINUTE);
      expect(h.host.starts).toHaveLength(attempts);
      if (attempts === 0) continue;
      await ends(h);
      expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", attempt: 1 });
    }
  });

  it("[TC-PDAUTO-523] a host that is away is asked again as with any command", async () => {
    const h = await made();
    h.host.ability = "away";
    const { runId } = await h.start(flow());
    expect(await stepOf(h, runId)).toMatchObject({ status: "queued", code: "HOST_OFFLINE" });
    h.host.ability = "jobs";
    await h.later(5 * MINUTE);
    expect(h.host.starts).toHaveLength(1);
  });
});
