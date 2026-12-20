import type { ExecResult } from "@pdmux/protocol";
import { describe, expect, it, spyOn } from "bun:test";

import { runHarnesses, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";

/**
 * A command whose answer comes when its step is over, or as that is closed: cancelled with its run, or given up because nobody could say
 * that it stopped. What it gave is where any command's is, so the run page, a template and a clean-up find it.
 */
const made = runHarnesses();
const MINUTE = 60_000;
type Json = Record<string, unknown>;
const by = { id: OWNER.id, name: OWNER.name, person: true };
const command = (id: string, config: Json = {}, over: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, ...config }, ...over });
const LATE = 'late\npdmux-report: {"costUsd": 0.5}\n';
const DETACHED = { detached: true, timeLimitMinutes: 120 };
/** `suite`, and a clean-up that reads what it printed and how it ended. */
const cleaned = (config: Json): Json =>
  engineFlow([command("suite", config), { id: "clean", type: "cleanup.start", config: {} }, command("tidy", { args: ["{{ nodes.suite.output.exitCode }}", "{{ nodes.suite.output.stdout }}"] })], [["start", "suite"], ["clean", "tidy"]]);
const stepOf = async (h: RunHarness, runId: string, nodeId = "suite") => (await h.steps(runId)).get(nodeId)!;
const cancel = async (h: RunHarness, runId: string): Promise<void> => void (await h.engine.cancel(await h.run(runId), by));
const audited = (h: RunHarness): Json[] => h.audits.filter((entry) => entry.action === "workflow.exec").map((entry) => entry.metadata as Json);
/** The answer of the `index`th ordinary command, which nothing in the queue waits for. */
const late = async (h: RunHarness, index: number, answer: Partial<ExecResult>): Promise<void> => {
  await h.answerExec(index, answer);
  await h.hear();
};

describe("the output of a command that is over when its step is", () => {
  it("[TC-PDAUTO-586] a detached one that was cancelled: on the step as any output is, and its clean-up reads it", async () => {
    const h = await made();
    h.host.printed = "suite 1 of 9\nsuite 2 of 9\n";
    const { runId } = await h.start(cleaned({ ...DETACHED, report: true }));
    await h.hear();
    await cancel(h, runId);
    await h.hear();
    const step = await stepOf(h, runId);
    expect(step).toMatchObject({ status: "cancelled", code: "RUN_ENDED", output: { command: "suite", argCount: 0, exitCode: 143, stdout: h.host.printed, stderr: "", truncated: false, timedOut: false } });
    // It was seen to be gone before the step was closed, so there is nothing to say of that.
    for (const key of ["result", "job", "goneAt"]) expect(step.output, key).not.toHaveProperty(key);
    expect(h.execs.map(({ command: name, args }) => [name, args])).toEqual([["tidy", ["143", h.host.printed]]]);
  });

  it("[TC-PDAUTO-586] a detached one whose stop was not confirmed: when it ends later, with the time that was seen", async () => {
    for (const way of ["cancelled", "its time limit"] as const) {
      const h = await made();
      const { runId } = await h.start(engineFlow([command("suite", { ...DETACHED, report: true })], [["start", "suite"]]));
      await h.hear();
      h.host.stubborn = true;
      if (way === "cancelled") await cancel(h, runId);
      await h.hear();
      await h.later(way === "cancelled" ? MINUTE : 123 * MINUTE);
      const status = way === "cancelled" ? "cancelled" : "needs-attention";
      const before = await stepOf(h, runId);
      expect(before, way).toMatchObject({ status, code: "EXEC_STOP_UNCONFIRMED" });
      for (const key of ["exitCode", "stdout", "goneAt"]) expect(before.output, `${way} ${key}`).not.toHaveProperty(key);
      const told = h.fleet.told;
      h.host.stubborn = false;
      h.host.end(h.host.starts[0]!.jobId, { exitCode: 3, stdout: LATE });
      // The host says it again when it is asked once more.
      h.host.outbox.push(...h.host.outbox);
      await h.hear();
      const step = await stepOf(h, runId);
      expect(step, way).toMatchObject({ status, code: "EXEC_STOP_UNCONFIRMED", message: before.message, output: { exitCode: 3, stdout: LATE, costUsd: 0.5 } });
      for (const key of ["result", "job"]) expect(step.output, `${way} ${key}`).not.toHaveProperty(key);
      expect(Date.parse(String(step.output?.goneAt)), way).toBeGreaterThan(before.updatedAt.getTime());
      expect(h.fleet.told, way).toBeGreaterThan(told);
      expect(audited(h).map((row) => row.phase), way).toEqual(["started", "ended"]);
      expect((await h.service.getRun(ORG, runId)).commandCostUsd, way).toBe(0.5);
    }
  });

  it("[TC-PDAUTO-586] an ordinary one that was cancelled, or given up, and went on: when its answer comes", async () => {
    for (const way of ["cancelled", "given up"] as const) {
      const h = await made();
      const { runId } = await h.start(engineFlow([command("suite", { execTimeoutMs: MINUTE })], [["start", "suite"]]));
      await h.hear();
      if (way === "cancelled") await cancel(h, runId);
      await h.later(10 * MINUTE);
      const [status, code] = way === "cancelled" ? ["cancelled", "RUN_ENDED"] : ["needs-attention", "EXEC_UNCONFIRMED"];
      expect(await stepOf(h, runId), way).toMatchObject({ status, code });
      const told = h.fleet.told;
      const { answerExec } = h;
      // Nothing is queued by it: the step is over.
      await Promise.race([answerExec(0, { exitCode: 2, stdout: "late\n", stderr: "why\n" }), Bun.sleep(100)]);
      const step = await stepOf(h, runId);
      expect(step, way).toMatchObject({ status, code, output: { command: "suite", exitCode: 2, stdout: "late\n", stderr: "why\n" } });
      expect(step.output, way).not.toHaveProperty("result");
      expect(h.fleet.told, way).toBeGreaterThan(told);
    }
  });

  it("[TC-PDAUTO-586] an answer that comes as the step is being closed is what it leaves", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([command("suite")], [["start", "suite"]]));
    await h.hear();
    const { dispatchId } = await stepOf(h, runId);
    const result = { commandId: dispatchId!, exitCode: 4, stdout: "just in time\n", stderr: "", truncated: false, timedOut: false, code: null, message: "" };
    const { steps } = h.engine["deps"].repos;
    const update = steps.update.bind(steps);
    let came = false;
    const spied = spyOn(steps, "update").mockImplementation(async (where, patch) => {
      if (!came && (patch as Json).status === "cancelled") {
        came = true;
        expect(await h.engine.takeExecResult(HOST, result)).toBe(true);
      }
      return update(where, patch);
    });
    await cancel(h, runId);
    spied.mockRestore();
    const step = await stepOf(h, runId);
    expect([came, step.status, step.code]).toEqual([true, "cancelled", "RUN_ENDED"]);
    expect(step.output).toMatchObject({ exitCode: 4, stdout: "just in time\n" });
    expect(step.output).not.toHaveProperty("result");
  });

  it("[TC-PDAUTO-586] an answer that comes between the look and the end of the run is kept, and once", async () => {
    const h = await made();
    const { runId } = await h.start(cleaned({ report: true }));
    await h.hear();
    // The answer is on the row, and the server stops before the step looks at it.
    const { id, dispatchId } = await stepOf(h, runId);
    const result = { commandId: dispatchId!, exitCode: 0, stdout: 'done\npdmux-report: {"conversationId": "7c1f0000-2222-4222-8222-000000000002", "totalCostUsd": 1.5}\n', stderr: "", truncated: false, timedOut: false, code: null, message: "" };
    expect(await h.engine.takeExecResult(HOST, result)).toBe(true);
    h.loseQueue();
    expect((await stepOf(h, runId)).output).toHaveProperty("result");
    await cancel(h, runId);
    await h.hear();
    const closed = await stepOf(h, runId);
    expect(closed).toMatchObject({ status: "cancelled", code: "RUN_ENDED", output: { exitCode: 0, stdout: result.stdout, costUsd: 1.5 } });
    expect(closed.output).not.toHaveProperty("result");
    expect(h.execs.at(-1)?.args).toEqual(["0", result.stdout]);
    // Its first sender hears it too: the same answer, whose total has been counted.
    await late(h, 0, result);
    expect((await stepOf(h, runId)).output).toEqual(closed.output);
    expect(id).toBe(closed.id);
  });
});

describe("the audit of a wait that ends without an answer", () => {
  const waiting = (): Json => engineFlow([command("suite", DETACHED, { retry: { attempts: 0, pending: { exitCodes: [75], everySec: 60, limitMinutes: 600 } } })], [["start", "suite"]]);
  /** Three calls said "not finished yet", and a fourth is running. */
  const called = async (h: RunHarness): Promise<string> => {
    const { runId } = await h.start(waiting());
    await h.hear();
    for (let calls = 0; calls < 3; calls++) {
      h.host.end(h.host.starts.at(-1)!.jobId, { exitCode: 75, stdout: "" });
      await h.hear();
      await h.later(2 * MINUTE);
    }
    expect(h.host.starts).toHaveLength(4);
    expect(audited(h).map((row) => row.phase)).toEqual(["started", "ended"]);
    return runId;
  };

  it("[TC-PDAUTO-585] has the last of its calls when the run is cancelled and the host is removed", async () => {
    const h = await made();
    const runId = await called(h);
    await cancel(h, runId);
    h.host.deaf = true;
    await h.engine.agentRuns.removed(HOST);
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ status: "cancelled", code: "EXEC_STOP_UNCONFIRMED" });
    expect(audited(h).slice(2)).toEqual([expect.objectContaining({ phase: "ended", exitCode: 75, alikeBetween: 1, at: expect.any(String) })]);
  });

  it("[TC-PDAUTO-585] has it once when the command is seen to be gone, at once or later", async () => {
    for (const stubborn of [false, true]) {
      const h = await made();
      const runId = await called(h);
      h.host.stubborn = stubborn;
      await cancel(h, runId);
      await h.hear();
      await h.later(MINUTE);
      h.host.stubborn = false;
      await h.later(MINUTE);
      expect((await stepOf(h, runId)).status).toBe("cancelled");
      expect(audited(h).slice(2).map((row) => [row.exitCode, row.alikeBetween]), String(stubborn)).toEqual([[75, 1], [143, undefined]]);
    }
  });
});

describe("an answer that comes as its command is given up", () => {
  const ask = { execTimeoutMs: MINUTE };
  const after = command("after", { args: ["{{ nodes.tidy.output.exitCode }}", "{{ nodes.tidy.output.stdout }}"] });
  /** Where the command runs whose answer is late: nobody could say what became of it, and what that comes to is another thing in each. */
  const places: Array<[string, Json]> = [
    ["a clean-up, which would fail", engineFlow([command("suite"), { id: "clean", type: "cleanup.start", config: { timeoutSec: 1_800 } }, command("tidy", ask), after], [["start", "suite"], ["clean", "tidy"], ["tidy", "after"]])],
    ["a run, which would wait for a person", engineFlow([command("tidy", ask), after], [["start", "tidy"], ["tidy", "after"]])],
    ["a step that would send it again", engineFlow([command("tidy", { ...ask, retryLost: true }), after], [["start", "tidy"], ["tidy", "after"]])],
  ];

  const moments = ["while the step looks", "before what it came to is written"] as const;
  it.each(places.flatMap(([name, raw]) => moments.map((moment) => [name, moment, raw] as const)))("[TC-PDAUTO-600] is what the step ends with, in %s, %s", async (_name, moment, raw) => {
    const h = await made();
    const { runId } = await h.start(raw);
    await h.hear();
    if (h.execs[0]?.command === "suite") await late(h, 0, { exitCode: 1 });
    const { id, dispatchId, status } = await stepOf(h, runId, "tidy");
    expect([status, h.execs.at(-1)?.command]).toEqual(["waiting", "tidy"]);
    const sent = h.execs.length;
    const { steps } = h.engine["deps"].repos;
    const update = steps.update.bind(steps);
    let came = false;
    const comes = async (): Promise<void> => {
      came = true;
      expect(await h.engine.takeExecResult(HOST, { commandId: dispatchId!, exitCode: 0, stdout: "just in time\n", stderr: "", truncated: false, timedOut: false, code: null, message: "" })).toBe(true);
    };
    const spied = spyOn(steps, "update").mockImplementation(async (where, patch) => {
      const to = (where as Json).id === id && !came ? String((patch as Json).status) : "";
      if (moment !== "while the step looks" && ["failed", "needs-attention", "queued"].includes(to)) await comes();
      const moved = await update(where, patch);
      if (moment === "while the step looks" && to === "running") await comes();
      return moved;
    });
    await h.later(10 * MINUTE);
    spied.mockRestore();
    expect(came).toBe(true);
    const step = await stepOf(h, runId, "tidy");
    expect(step).toMatchObject({ status: "succeeded", code: null, attempt: 0, output: { exitCode: 0, stdout: "just in time\n" } });
    expect(step.output).not.toHaveProperty("result");
    // What comes after it goes on from that, and the command ran once.
    expect(h.execs.slice(sent).map(({ command: next, args }) => [next, args])).toEqual([["after", ["0", "just in time\n"]]]);
  });
});
