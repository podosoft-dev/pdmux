import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { WorkflowStep } from "./workflow.entity";

/** A command whose answer is lost: tried again when its author said it may run twice (`retryLost`), a person's to settle otherwise. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** What the host makes of one command. `never`: nothing comes until `answer` says so, as when the server started again meanwhile. */
type Fate = "silent" | "offline" | "never" | Partial<ExecResult>;
const SILENT: Partial<ExecResult> = { exitCode: -1, timedOut: true, code: "AGENT_SILENT", message: "The agent did not answer before the deadline" };
const OK: Fate = { exitCode: 0 };

interface Lost {
  f: EngineRun;
  /** When each command left for the host, in seconds after the first. A command that found no agent did not leave. */
  sentAt: number[];
  pass(ms: number): Promise<void>;
  /** Answers the `index`th command that got no answer. */
  answer(index: number, result?: Partial<ExecResult>): Promise<void>;
  places(): Promise<string[]>;
}

/** The host treats the commands it is sent as `fates` says, in order, and the last of them from then on. */
async function host(...fates: Fate[]): Promise<Lost> {
  const times: number[] = [];
  const open: Array<(result: ExecResult) => void> = [];
  let count = 0;
  const f: EngineRun = await engineRun({
    exec: {
      run: async (_organizationId, _hostId, input) => {
        const fate = fates[Math.min(count++, fates.length - 1)]!;
        if (fate === "offline") throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
        times.push(f.clock.now);
        const full = (result: Partial<ExecResult>): ExecResult =>
          ({ commandId: input.commandId ?? "", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...result }) as ExecResult;
        if (fate === "never") return new Promise<ExecResult>((done) => { open.push((result) => done(full(result))); });
        return full(fate === "silent" ? SILENT : fate);
      },
    },
  });
  f.held = fates.includes("never");
  /** With an answer held back `settle` waits for none, and the others are recorded a moment after they are sent. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < (f.held ? 4 : 1); quiet++) {
      if (f.held) await Bun.sleep(2);
      await f.settle();
    }
  };
  return {
    f,
    get sentAt() { return times.map((time) => (time - times[0]!) / SECOND); },
    async pass(ms) {
      f.clock.now += ms;
      await settle();
      await f.sweep();
      await settle();
    },
    async answer(index, result = {}) {
      open[index]!(result as ExecResult);
      await settle();
    },
    places: async () => (await f.db.getRepository(AutomationSlot).find({ where: { hostId: HOST } })).map((slot) => slot.resource),
  };
}

const command = (config: Json = {}, node: Json = {}): Json => ({ id: "job", type: "host.exec", config: { hostId: HOST, command: "job", retryLost: true, ...config }, ...node });
const job = (config: Json = {}, node: Json = {}): Json => flow([command(config, node)], [["start", "job"]]);
const twice = { retry: { attempts: 2, delayMs: 10 * SECOND } };
const stepOf = async (h: Lost, runId: string, id = "job"): Promise<WorkflowStep> => (await h.f.steps(runId)).get(id)!;
const lostOf = (step: WorkflowStep): Array<{ attempt: number; at: string; reason: string }> | undefined => step.output?.lostAnswers as never;
const ASKED = { status: "needs-attention", code: "EXEC_UNCONFIRMED" };

describe("a command that may run again", () => {
  it("[TC-PDAUTO-404] is sent again after its retry's delay, and the run ends and lets the next one start", async () => {
    const h = await host("silent", OK);
    const first = await h.f.start({ ...job({}, twice), concurrency: { maxRuns: 1 } });
    const { id: nextId } = await h.f.service.runManual(ORG, first.workflowId, OWNER, {});
    await h.f.settle();
    expect([first.status, (await h.f.run(nextId)).status]).toEqual(["running", "queued"]);
    expect(await stepOf(h, first.id)).toMatchObject({ status: "queued", attempt: 1, code: "EXEC_UNCONFIRMED" });
    await h.pass(9 * SECOND);
    expect(h.sentAt).toEqual([0]);
    await h.pass(SECOND);
    expect(h.sentAt).toEqual([0, 10, 10]);
    expect([(await h.f.run(first.id)).status, (await h.f.run(nextId)).status]).toEqual(["succeeded", "succeeded"]);
  });

  it("[TC-PDAUTO-405] is sent again when the server restarted and no result came before the deadline", async () => {
    const h = await host("never", OK);
    const { id } = await h.f.start(job({ execTimeoutMs: 30 * SECOND }, twice));
    h.f.restart();
    await h.pass(89 * SECOND);
    expect(await stepOf(h, id)).toMatchObject({ status: "waiting", attempt: 0 });
    await h.pass(SECOND);
    expect(await stepOf(h, id)).toMatchObject({ status: "queued", attempt: 1 });
    expect(await h.places()).toEqual([]);
    await h.pass(10 * SECOND);
    expect(h.sentAt).toEqual([0, 100]);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(lostOf(await stepOf(h, id))).toMatchObject([{ attempt: 1, reason: "no-result" }]);
  });

  it("[TC-PDAUTO-408] without a retry of its own tries three times more, from five seconds, each wait twice the last", async () => {
    const h = await host("silent");
    const { id } = await h.f.start(job());
    for (let seconds = 0; seconds < 60; seconds += 5) await h.pass(5 * SECOND);
    expect(h.sentAt).toEqual([0, 5, 15, 35]);
    expect(await h.f.run(id)).toMatchObject(ASKED);
  });

  it("[TC-PDAUTO-413] runs again in a clean-up too, which fails with the lost answer when no attempt is left", async () => {
    for (const [fates, status, code] of [[["silent", OK], "succeeded", null], [["silent"], "failed", "EXEC_UNCONFIRMED"]] as Array<[Fate[], string, string | null]>) {
      const h = await host({ exitCode: 1 }, ...fates);
      const raw = job({ retryLost: false });
      (raw.nodes as Json[]).push({ id: "clean", type: "cleanup.start", config: {}, position: { x: 0, y: 0 } }, { ...command({}, twice), id: "undo", position: { x: 0, y: 0 } });
      (raw.edges as Json[]).push({ id: "u", from: "clean", to: "undo", when: "success" });
      const { id } = await h.f.start(raw);
      for (let tries = 0; tries < 4; tries++) await h.pass(10 * SECOND);
      expect(await stepOf(h, id, "undo")).toMatchObject({ status, code, attempt: status === "failed" ? 2 : 1 });
      expect(await h.f.run(id)).toMatchObject({ status: "failed", cleanupStatus: status });
    }
  });
});

describe("a command nobody said may run again", () => {
  it.each([[{ retryLost: undefined }], [{ retryLost: undefined, readOnly: true }], [{ retryLost: false, readOnly: true }]])("[TC-PDAUTO-406] is sent once and waits for a person: %j", async (config) => {
    for (const fate of ["silent", "never"] as const) {
      const h = await host(fate);
      const { id } = await h.f.start(job(config, twice));
      for (let tries = 0; tries < 3; tries++) await h.pass(5 * MINUTE);
      expect(h.sentAt).toEqual([0]);
      const step = await stepOf(h, id);
      expect(step).toMatchObject({ ...ASKED, attempt: 0 });
      expect(lostOf(step)).toBeUndefined();
      expect(await h.f.run(id)).toMatchObject(ASKED);
    }
  });

  it("[TC-PDAUTO-406] a judge whose answer is lost waits for a person, whatever its retry says", async () => {
    const h = await host("silent");
    const judge = { id: "job", type: "agent.judge", ...twice, config: { hostId: HOST, prompt: "Is it ready?", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } };
    const { id } = await h.f.start(flow([judge], [["start", "job"]]));
    await h.pass(10 * MINUTE);
    expect(h.sentAt).toEqual([0]);
    expect(await stepOf(h, id)).toMatchObject({ ...ASKED, attempt: 0 });
  });
});

describe("when the attempts are used up", () => {
  it.each([[2, [0, 10, 30]], [0, [0]]])("[TC-PDAUTO-407] after %i retries a person is asked: no failure branch and no onError", async (attempts, sentAt) => {
    const h = await host("silent");
    const after = (id: string): Json => ({ id, type: "delay", config: { ms: 1_000 } });
    const node = { retry: { attempts, delayMs: 10 * SECOND }, onError: "continue" };
    const { id } = await h.f.start(flow([command({}, node), after("good"), after("bad")], [["start", "job"], ["job", "good"], ["job", "bad", "failure"]]));
    for (let tries = 0; tries < 12; tries++) await h.pass(10 * SECOND);
    expect(h.sentAt).toEqual(sentAt);
    expect(await stepOf(h, id)).toMatchObject({ ...ASKED, attempt: attempts });
    expect(await h.f.run(id)).toMatchObject(ASKED);
    expect([...(await h.f.steps(id)).keys()].sort()).toEqual(["job", "start"]);
  });

  it("[TC-PDAUTO-409] a host that comes back in time is sent the command", async () => {
    const h = await host("silent", "offline", OK);
    const { id } = await h.f.start(job({}, twice));
    await h.pass(10 * SECOND);
    expect(await stepOf(h, id)).toMatchObject({ status: "queued", attempt: 2, code: "HOST_OFFLINE" });
    await h.pass(20 * SECOND);
    expect(h.sentAt).toEqual([0, 30]);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(lostOf(await stepOf(h, id))).toMatchObject([{ attempt: 1, reason: "silent" }]);
  });

  it("[TC-PDAUTO-409] a host that stays away leaves the lost answer to a person, and one that lost nothing fails as before", async () => {
    const lost = await host("silent", "offline");
    const { id } = await lost.f.start(job({}, twice));
    for (let tries = 0; tries < 6; tries++) await lost.pass(10 * SECOND);
    const step = await stepOf(lost, id);
    expect(step).toMatchObject({ ...ASKED, attempt: 2 });
    expect(step.message).toContain("This host's agent is not connected");
    expect(lostOf(step)).toMatchObject([{ attempt: 1 }]);
    expect(await lost.f.run(id)).toMatchObject(ASKED);

    const away = await host("offline");
    const other = await away.f.start(job({}, twice));
    for (let tries = 0; tries < 6; tries++) await away.pass(10 * SECOND);
    expect(await stepOf(away, other.id)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
    expect((await away.f.run(other.id)).status).toBe("failed");
  });
});

describe("an answer after a lost one", () => {
  it.each([
    [{ exitCode: 3 }, "EXIT_NONZERO"],
    [{ exitCode: -1, timedOut: true }, "EXEC_TIMEOUT"],
  ] as Array<[Partial<ExecResult>, string]>)("[TC-PDAUTO-410] is what it says: %j fails with %s, after the retries the node asks for", async (answer, code) => {
    // The default retries are for a lost answer only: a definite one is not tried again unless the node asks.
    for (const [node, tries] of [[{}, 2], [twice, 3]] as const) {
      const h = await host("silent", answer);
      const { id } = await h.f.start(job({}, node));
      for (let seconds = 0; seconds < 60; seconds += 5) await h.pass(5 * SECOND);
      expect(h.sentAt).toHaveLength(tries);
      expect(await stepOf(h, id)).toMatchObject({ status: "failed", code });
      expect((await h.f.run(id)).status).toBe("failed");
    }
  });

  it("[TC-PDAUTO-410] chooses the outcome, which a lost one does not", async () => {
    const h = await host("silent", { exitCode: 7 });
    const outcomes = [{ name: "gone", when: { exit: 7 } }];
    const { id } = await h.f.start(flow([command({ outcomes }, twice), { id: "next", type: "delay", config: { ms: 1_000 } }], [["start", "job"], ["job", "next", "gone"]]));
    expect(await stepOf(h, id)).toMatchObject({ status: "queued", branch: null });
    await h.pass(10 * SECOND);
    const step = await stepOf(h, id);
    expect(step).toMatchObject({ status: "succeeded", branch: "gone", output: { outcome: "gone", exitCode: 7 } });
    expect(lostOf(step)).toMatchObject([{ attempt: 1 }]);
    await h.pass(SECOND);
    expect((await h.f.run(id)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-412] a late answer of the attempt given up changes neither the next one nor the place it holds", async () => {
    const h = await host("never");
    const { id } = await h.f.start(job({ execTimeoutMs: 30 * SECOND }, twice));
    const given = (await stepOf(h, id)).dispatchId!;
    await h.pass(90 * SECOND);
    await h.pass(10 * SECOND);
    const before = await stepOf(h, id);
    expect(before).toMatchObject({ status: "waiting", attempt: 1 });
    expect(await h.places()).toHaveLength(1);
    // By the caller that still waits, and as the agent sends it to a server that started again.
    await h.answer(0, { stdout: "late" });
    expect(await h.f.engine.takeExecResult(HOST, { commandId: given, exitCode: 0, stdout: "late", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult)).toBe(false);
    const after = await stepOf(h, id);
    expect([after.status, after.dispatchId, after.output]).toEqual([before.status, before.dispatchId, before.output]);
    expect(await h.places()).toHaveLength(1);
    await h.answer(1, { stdout: "mine" });
    expect(await stepOf(h, id)).toMatchObject({ status: "succeeded", output: { stdout: "mine" } });
    expect(await h.places()).toEqual([]);
  });
});

describe("which attempts lost their answer", () => {
  it("[TC-PDAUTO-411] is on the step while the next one runs, when it succeeds, when a person is asked and after that person's retry", async () => {
    const h = await host("silent", "never", "silent", "never");
    const { id } = await h.f.start(job({}, twice));
    // With an answer held back the fixture waits for none: the first one's is recorded a moment later.
    await h.pass(0);
    const at = [new Date(h.f.clock.now).toISOString()];
    await h.pass(10 * SECOND);
    expect(await stepOf(h, id)).toMatchObject({ status: "waiting", attempt: 1, output: { lostAnswers: [{ attempt: 1, at: at[0], reason: "silent" }] } });
    await h.pass(10 * MINUTE);
    at.push(new Date(h.f.clock.now).toISOString());
    await h.pass(20 * SECOND);
    at.push(new Date(h.f.clock.now).toISOString());
    const all = [{ attempt: 1, at: at[0]!, reason: "silent" }, { attempt: 2, at: at[1]!, reason: "no-result" }, { attempt: 3, at: at[2]!, reason: "silent" }];
    const asked = await stepOf(h, id);
    expect(asked).toMatchObject(ASKED);
    expect(lostOf(asked)).toEqual(all);
    await h.f.service.retryStep(ORG, id, asked.id, OWNER, (await h.f.run(id)).revision);
    await h.pass(0);
    expect(lostOf(await stepOf(h, id))).toEqual(all);
    await h.answer(1, { stdout: "done" });
    const ended = await stepOf(h, id);
    expect(ended).toMatchObject({ status: "succeeded", output: { stdout: "done" } });
    expect(lostOf(ended)).toEqual(all);
  });

  it("[TC-PDAUTO-411] keeps the ten newest", async () => {
    const h = await host("silent");
    const { id } = await h.f.start(job({}, { retry: { attempts: 10, delayMs: SECOND } }));
    for (let minute = 0; minute < 40; minute++) await h.pass(MINUTE);
    expect(h.sentAt).toHaveLength(11);
    expect(lostOf(await stepOf(h, id))?.map((lost) => lost.attempt)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("[TC-PDAUTO-411] is not said of a command that lost none", async () => {
    const h = await host({ exitCode: 1 }, OK);
    const { id } = await h.f.start(job({}, twice));
    expect(lostOf(await stepOf(h, id))).toBeUndefined();
    await h.pass(10 * SECOND);
    const ended = await stepOf(h, id);
    expect(ended.output).toMatchObject({ command: "job", argCount: 0, exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false });
    expect(lostOf(ended)).toBeUndefined();
  });

  it("[TC-PDAUTO-418] stands beside the attempts a command keeps, when it succeeds and when a person is asked", async () => {
    for (const last of [OK, "silent"] as const) {
      const h = await host("silent", { exitCode: 75, stdout: "not yet" }, last);
      const began = new Date(h.f.clock.now).toISOString();
      const { id } = await h.f.start(job({}, twice));
      await h.pass(0);
      await h.pass(10 * SECOND);
      await h.pass(20 * SECOND);
      const ended = await stepOf(h, id);
      expect(ended).toMatchObject(last === OK ? { status: "succeeded", output: { exitCode: 0 } } : ASKED);
      expect(lostOf(ended)?.map((lost) => lost.attempt)).toEqual(last === OK ? [1] : [1, 3]);
      const earlier = ended.output?.previousAttempts as Json[];
      expect(earlier).toMatchObject([{ startedAt: began, code: "EXEC_UNCONFIRMED" }, { code: "EXIT_NONZERO", exitCode: 75, stdout: "not yet" }]);
      // Nothing is known of a lost one: -1 would read like a command that failed.
      expect(earlier[0]).not.toHaveProperty("exitCode");
      expect(ended.output).toMatchObject({ firstStartedAt: began });
    }
  });
});
