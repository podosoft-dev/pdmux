import { describe, expect, it } from "bun:test";

import { runFlow, runHarnesses, RUN_CONVERSATION, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST } from "./engine.fixture";
import { withoutTranscripts } from "./exec-attempts";
import { liveStepView } from "./live-step";
import { failureForReadKey } from "./run-redaction";

const made = runHarnesses();
const MINUTE = 60_000;
const work = async (h: RunHarness, runId: string) => (await h.steps(runId)).get("work");
/** How often the open pages were told while `what` happened. */
const told = async (h: RunHarness, what: () => Promise<unknown>): Promise<number> => { const before = h.fleet.told; await what(); return h.fleet.told - before; };

/** A run that waits for a person through another branch while Claude works. */
async function besideAPerson(h: RunHarness): Promise<string> {
  const { runId } = await h.start(engineFlow(
    [{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 } }, { id: "check", type: "host.exec", config: { hostId: HOST, command: "make" } }],
    [["start", "work"], ["start", "check"]],
  ));
  await h.hear();
  await h.answerExec(0, { exitCode: -1, code: "AGENT_SILENT", message: "No answer", sent: true } as never);
  expect((await h.run(runId)).status).toBe("needs-attention");
  return runId;
}

describe("an open page hears what an agent.run does", () => {
  it("[TC-PDAUTO-426] it is told when the step stops waiting for its host, when the job started and when it ended, and not in between", async () => {
    const h = await made();
    h.host.ability = "away";
    const { runId } = await h.start(runFlow());
    expect(await told(h, () => h.later(6 * MINUTE))).toBe(0);
    h.host.ability = "jobs";
    // The step leaves its wait: told before the host has said anything.
    expect(await told(h, async () => { await h.engine.agentRuns.ready(HOST); await h.drain(); })).toBe(1);
    expect((await work(h, runId))?.output).toMatchObject({ job: { command: "claude" } });
    expect(await told(h, h.hear)).toBe(1);
    expect((await work(h, runId))?.output).toMatchObject({ job: { seen: true } });
    // The host is asked every minute, and says the same.
    expect(await told(h, async () => { for (let i = 0; i < 6; i++) await h.later(MINUTE); })).toBe(0);
  });

  it("[TC-PDAUTO-426] it is told when a step stops waiting for its host to stand in line", async () => {
    const h = await made();
    for (let i = 0; i < 2; i++) await h.start(runFlow());
    await h.hear();
    h.host.ability = "away";
    await h.start(runFlow());
    h.host.ability = "jobs";
    expect(await told(h, async () => { await h.engine.agentRuns.ready(HOST); await h.drain(); })).toBe(1);
    expect(await told(h, () => h.later(MINUTE))).toBe(0);
  });

  it("[TC-PDAUTO-426] the end of a job is told once in a run that waits for a person, though its step is settled later", async () => {
    const h = await made();
    const runId = await besideAPerson(h);
    h.host.end(h.jobId(), {}, false);
    const end = h.host.jobs.get(h.jobId());
    if (!end) throw new Error("The job has no end");
    // At once, as when a connection and the minute's question both bring it.
    expect(await told(h, () => Promise.all([h.engine.agentRuns.take(HOST, end), h.engine.agentRuns.take(HOST, end)]))).toBe(1);
    expect(await work(h, runId)).toMatchObject({ status: "waiting", output: { job: { end: { state: "exited" } } } });
  });

  it("[TC-PDAUTO-426] who may not see Claude's output is told that, also before there is any", () => {
    const step = { nodeType: "agent.run", status: "waiting", dispatchId: "d", hostId: "h" } as never;
    const registry = { isConnected: () => true, commandAbility: () => null } as never;
    const text = { version: "v", stdout: [{ text: "x", missing: false }], stderr: [] };
    for (const read of [{ asked: true, text }, { asked: true, text: null }]) {
      const view = (withheld: boolean) => liveStepView(step, { live: { read: () => read } as never, registry }, { withheld, since: "v" });
      expect(view(true)).toEqual({ state: "withheld", connected: true, version: null });
      expect(view(false).state).toBe("live");
    }
  });
});

describe("what does not reach every reader", () => {
  it("[TC-PDAUTO-427] a job's end that its step has not taken yet does not say where the conversation is", async () => {
    const h = await made();
    const runId = await besideAPerson(h);
    h.host.end(h.jobId());
    await h.hear();
    const output = (await work(h, runId))?.output ?? {};
    expect(JSON.stringify(output)).toContain(".claude/projects");
    const kept = withoutTranscripts(output);
    expect(JSON.stringify(kept)).not.toContain(".claude");
    expect(kept).toMatchObject({ job: { id: h.jobId(), end: { state: "exited", said: { answer: "done", conversationId: RUN_CONVERSATION } } } });
  });

  it("[TC-PDAUTO-427] a refusal in the host's words, whatever its code, is left out for a read-tier key", async () => {
    for (const code of ["COMMAND_NOT_FOUND", "JOB_START_FAILED", "SOMETHING_NEW"]) {
      const h = await made();
      h.host.refuse = code;
      const { runId } = await h.start(runFlow());
      await h.hear();
      const step = await work(h, runId);
      expect(step, code).toMatchObject({ status: "failed", code });
      expect(step?.message, code).toContain("refused");
      for (const row of [step, await h.run(runId)]) expect(failureForReadKey({ code: row?.code ?? null, message: row?.message ?? null }), code).toEqual({ code, message: null });
    }
  });
});

describe("an agent.run that did not come to its end", () => {
  it("[TC-PDAUTO-384] a host that takes no more jobs is asked again by itself; the step then says so", async () => {
    const h = await made();
    h.host.refuse = "JOB_LIMIT";
    const { runId } = await h.start(runFlow());
    await h.hear();
    expect(await work(h, runId)).toMatchObject({ status: "queued", attempt: 1, code: "JOB_LIMIT" });
    for (let i = 0; i < 8; i++) await h.later(11 * MINUTE);
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "JOB_LIMIT" });
  });

  it("[TC-PDAUTO-384] a job the host never had by the time limit says that nothing started", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(runFlow());
    await h.later(60 * MINUTE + 30_000);
    h.clock.now += 2 * MINUTE;
    h.host.deaf = false;
    await h.engine.sweep();
    await h.hear();
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "AGENT_RUN_NOT_STARTED" });
    expect(h.host.starts).toEqual([]);
  });

  it("[TC-PDAUTO-384] Claude stopped by something on the host is said to be that, and not tried again", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow({}, { retry: { attempts: 3, delayMs: 1_000 } }));
    await h.hear();
    h.host.port.stop(HOST, h.jobId());
    await h.hear();
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "AGENT_RUN_STOPPED", attempt: 0 });
  });

  it("[TC-PDAUTO-383] an end that comes while its stop is given up is kept, with its answer", async () => {
    for (const how of ["time limit", "cancel"] as const) {
      const h = await made();
      const { runId } = await h.start(runFlow());
      await h.hear();
      h.host.deaf = true;
      if (how === "cancel") await h.service.cancelRun("personal:owner", runId, { id: "owner", name: "Owner", canManage: true });
      else { await h.later(61 * MINUTE + 1_000); }
      await h.drain();
      h.clock.now += 50_000;
      h.host.end(h.jobId(), {}, false);
      const end = h.host.jobs.get(h.jobId());
      if (!end) throw new Error("The job has no end");
      // The host's word lands after the step was read and before it is written.
      const steps = h.engine["deps"].repos.steps;
      const real = steps.update.bind(steps);
      let landed = false;
      steps.update = (async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
        if (!landed && (patch.code === "JOB_STOP_UNCONFIRMED")) { landed = true; h.clock.now += 5; await h.engine.agentRuns.take(HOST, end); }
        return real(where, patch);
      }) as typeof steps.update;
      await h.engine.sweep();
      await h.later(2 * MINUTE);
      steps.update = real;
      expect(landed, how).toBe(true);
      expect(await work(h, runId), how).toMatchObject({ status: how === "cancel" ? "cancelled" : "succeeded", output: { answer: "done" } });
    }
  });
});

describe("a step that runs as a job of its host is announced as any other", () => {
  const run = (id: string, config: Record<string, unknown> = {}) => ({ id, type: "agent.run", config: { prompt: "Fix it", timeLimitMinutes: 60, ...config } });
  const suite = { id: "suite", type: "host.exec", config: { hostId: HOST, command: "suite", detached: true, timeLimitMinutes: 60 } };
  const mend = { id: "mend", type: "delay", config: { ms: 1_000 } };
  const exits = async (h: RunHarness, exitCode: number): Promise<void> => {
    h.host.end(h.host.starts.at(-1)!.jobId, { exitCode });
    await h.hear();
  };

  it("[TC-PDAUTO-520] the run as it starts, and a failure of a detached command or of a resumed conversation once, unless an edge takes it", async () => {
    const before = { suite: [], work: [run("plan", { hostId: HOST, cwd: "app" })] };
    for (const last of [suite, run("work", { resume: "plan" })]) {
      const steps = [...before[last.id as keyof typeof before], last];
      const line = steps.map((step, index): [string, string] => [steps[index - 1]?.id ?? "start", step.id]);
      for (const taken of [false, true]) {
        const h = await made();
        const heard: string[] = [];
        h.engine.setPorts({ events: { run: (_run, status) => void heard.push(status), stepFailed: (_run, step) => void heard.push(step.nodeId), approval: () => undefined, reminded: () => undefined, decided: () => undefined } });
        await h.start(engineFlow(taken ? [...steps, mend] : steps, taken ? [...line, [last.id, "mend", "failure"]] : line));
        expect(heard).toEqual(["running"]);
        await h.hear();
        if (last.id === "work") await exits(h, 0);
        await exits(h, 1);
        await h.later(2 * MINUTE);
        expect(heard, `${last.id}, ${taken}`).toEqual(taken ? ["running", "succeeded"] : ["running", last.id, "failed"]);
      }
    }
  });
});
