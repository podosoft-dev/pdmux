import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { agentDownstreamSchema, type ExecContext, type ExecResult } from "@pdmux/protocol";

import { AgentExecService } from "../agents/agent-exec.service";
import { AgentJobsService } from "../agents/agent-jobs.service";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { HostsService } from "../hosts/hosts.service";
import { FakeHost } from "./agent-run.fixture";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { closeDatabase, waitFlow, waitHarness } from "./wait-background.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** Which attempt a command is sent for and why, read from the frames that leave for the host: the engine and both senders are the real ones. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);
afterAll(closeDatabase);

const MINUTE = 60_000;
const by = { id: OWNER.id, name: OWNER.name };
const NOT_YET = 75;

interface Wire {
  f: EngineRun;
  host: FakeHost;
  /** What each command that reached the host was told, as `<step> <attempt> <cause>`. */
  readonly told: string[];
  contexts: Array<ExecContext | undefined>;
  jobIds: string[];
  /** No agent is connected, or one is again. */
  away(is: boolean): Promise<void>;
  /** The newest command ends. */
  ends(exitCode: number, stdout?: string): Promise<void>;
  /** The host turns the next commands away: it runs as many as it takes. */
  full: boolean;
  /** How the newest command ended is never known. */
  loses(): Promise<void>;
  /** Ten minutes, the longest wait before a retry. */
  later(ms?: number): Promise<void>;
  /** The server process ends, and another starts. */
  restart(): void;
  start(raw: Json): Promise<string>;
  step(runId: string, nodeId?: string): Promise<WorkflowStep>;
  again(runId: string, nodeId?: string): Promise<void>;
  goOnFrom(runId: string, nodeId: string): Promise<string>;
  pause(runId: string): Promise<void>;
  resume(runId: string): Promise<void>;
}

async function wire(): Promise<Wire> {
  const host = new FakeHost();
  const contexts: Wire["contexts"] = [];
  const jobIds: string[] = [];
  let newest: { id: string; job: boolean } = { id: "", job: false };
  const answer = (fields: Partial<ExecResult>): ExecResult => ({ commandId: newest.id, exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...fields }) as ExecResult;
  const registry = {
    isReady: () => host.ability !== "away",
    isWelcomed: () => host.ability !== "away",
    commandAbility: () => ({ jobs: true, execOutput: true }),
    sendToHost: (_hostId: string, raw: unknown) => {
      if (host.ability === "away") return false;
      const frame = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(raw)));
      if (frame.type === "exec") {
        newest = { id: frame.exec.commandId, job: false };
        contexts.push(frame.exec.context);
        if (h.full) queueMicrotask(() => commands.settle(answer({ exitCode: -1, code: "EXEC_BUSY", message: "busy" }), HOST));
      } else if (frame.type === "jobStart") {
        host.refuse = h.full ? "JOB_LIMIT" : null;
        if (!host.deaf) {
          newest = { id: frame.job.jobId, job: true };
          contexts.push(frame.job.context);
          jobIds.push(frame.job.jobId);
        }
        host.port.start(HOST, frame.job);
      } else if (frame.type === "jobStop") host.port.stop(HOST, frame.jobId);
      else if (frame.type === "jobCheck") host.port.check(HOST, frame.jobIds);
      return true;
    },
  } as unknown as AgentRegistryService;
  const hosts = { get: async () => ({ id: HOST, enabled: true, capabilities: ["exec"] }) } as unknown as HostsService;
  let commands = new AgentExecService(registry, hosts);
  const jobs = new AgentJobsService(registry);
  const f = await engineRun({ exec: { run: (...args) => commands.run(...args) }, jobs });
  f.held = true;
  jobs.onState((hostId, job) => f.engine.agentRuns.take(hostId, job));
  /** An answer is recorded a moment after it came, and what the host says is heard in turn. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 4; quiet++) {
      await Bun.sleep(1);
      for (const state of host.outbox.splice(0)) await jobs.take(HOST, state);
      await f.settle();
    }
  };
  const step = async (runId: string, nodeId = "job"): Promise<WorkflowStep> =>
    f.db.getRepository(WorkflowStep).findOneOrFail({ where: { runId, nodeId }, order: { pass: "DESC" } });
  const h: Wire = {
    f, host, contexts, jobIds, full: false, step,
    get told() { return contexts.map((one) => `${one?.nodeId} ${one?.attempt} ${one?.cause}`); },
    async away(is) {
      host.ability = is ? "away" : "jobs";
      if (!is) await f.engine.agentRuns.ready(HOST);
      await settle();
    },
    async ends(exitCode, stdout = "") {
      if (newest.job) host.end(newest.id, { exitCode, stdout });
      else commands.settle(answer({ exitCode, stdout }), HOST);
      await settle();
    },
    async loses() {
      if (newest.job) host.end(newest.id, { state: "lost", exitCode: null, stdout: "" });
      else f.clock.now += 20 * MINUTE;
      await f.sweep();
      await settle();
    },
    async later(ms = 10 * MINUTE) {
      f.clock.now += ms;
      await settle();
      await f.sweep();
      await settle();
    },
    restart() {
      commands = new AgentExecService(registry, hosts);
      f.restart();
    },
    async start(raw) {
      const { id } = await f.start(raw);
      await settle();
      return id;
    },
    async again(runId, nodeId = "job") {
      await f.service.retryStep(ORG, runId, (await step(runId, nodeId)).id, OWNER, (await f.run(runId)).revision);
      await settle();
    },
    async goOnFrom(runId, nodeId) {
      const { id } = await f.service.continueRun(ORG, runId, OWNER, { nodeId });
      await settle();
      return id;
    },
    async pause(runId) {
      const run = await f.run(runId);
      await f.engine.pause(run, run.revision, by);
      await settle();
    },
    async resume(runId) {
      const run = await f.run(runId);
      await f.engine.resume(run, run.revision, by);
      await settle();
    },
  };
  return h;
}

/** The same for a command that its connection waits for, and for one that runs as a job of its host. */
for (const detached of [false, true]) {
  const command = (id = "job", config: Json = {}, node: Json = {}): Json =>
    ({ id, type: "host.exec", config: { hostId: HOST, command: id, ...(detached ? { detached, timeLimitMinutes: 240 } : {}), ...config }, retry: { attempts: 5, delayMs: 1_000 }, ...node });
  const alone = (config: Json = {}, node: Json = {}): Json => flow([command("job", config, node)], [["start", "job"]]);
  const waiting = { retry: { attempts: 5, delayMs: 1_000, pending: { exitCodes: [NOT_YET], everySec: 60, limitMinutes: 600 } } };

  describe(`why a ${detached ? "detached " : ""}command is sent`, () => {
    it("[TC-PDAUTO-597] first, and retry after each end that its step tries again", async () => {
      const h = await wire();
      const id = await h.start(alone());
      await h.ends(1);
      await h.later();
      await h.ends(2);
      await h.later();
      await h.ends(0);
      expect(h.told).toEqual(["job 1 first", "job 2 retry", "job 3 retry"]);
      // As the run's screen counts them.
      expect((await h.step(id)).attempt).toBe(2);
      expect((await h.f.run(id)).status).toBe("succeeded");
    });

    it("[TC-PDAUTO-597] not-sent while nothing has run at all, whatever the host had no room or no agent for", async () => {
      const h = await wire();
      await h.away(true);
      await h.start(alone());
      await h.later();
      expect(h.told).toEqual([]);
      h.full = true;
      await h.away(false);
      await h.later();
      h.full = false;
      await h.later();
      expect(h.told).toEqual(["job 3 not-sent", "job 4 not-sent"]);
    });

    it("[TC-PDAUTO-597] an attempt that never got there hands its own cause on: no command was told it", async () => {
      const h = await wire();
      const id = await h.start(alone());
      await h.ends(1);
      await h.away(true);
      await h.later();
      await h.away(false);
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 3 retry"]);
      for (let left = 0; left < 4; left++) {
        await h.ends(1);
        await h.later();
      }
      expect((await h.f.run(id)).status).toBe("failed");
      const before = h.told.length;
      await h.away(true);
      await h.again(id);
      await h.away(false);
      await h.later();
      expect(h.told.slice(before)).toEqual(["job 8 manual"]);
    });

    it("[TC-PDAUTO-597] lost after an answer that never came, and until a command or a person has settled that", async () => {
      const h = await wire();
      await h.start(alone({ retryLost: true }, waiting));
      await h.loses();
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 2 lost"]);
      // This one failed, perhaps before it had looked what the first did.
      await h.ends(1);
      await h.away(true);
      await h.later();
      await h.away(false);
      await h.later();
      await h.ends(NOT_YET);
      await h.later();
      await h.ends(1);
      await h.later();
      expect(h.told.slice(2)).toEqual(["job 4 lost", "job 4 pending", "job 5 retry"]);
    });

    it("[TC-PDAUTO-597] pending for each call of a wait, with the number it had, also past a call that was not sent", async () => {
      const h = await wire();
      await h.start(alone({}, waiting));
      await h.ends(NOT_YET);
      await h.later();
      await h.ends(NOT_YET);
      await h.away(true);
      await h.later();
      await h.away(false);
      await h.later();
      await h.ends(1);
      await h.later();
      await h.ends(NOT_YET);
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 1 pending", "job 1 pending", "job 2 retry", "job 2 pending"]);
    });

    it("[TC-PDAUTO-597] pending too when the wait was over before its host was back: what the command began is there", async () => {
      const h = await wire();
      await h.start(alone({}, waiting));
      await h.ends(NOT_YET);
      await h.away(true);
      await h.later(601 * MINUTE);
      await h.away(false);
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 2 pending"]);
    });

    it("[TC-PDAUTO-597] manual when a person ran it again, after a failure as after a lost answer, and retry after that", async () => {
      const h = await wire();
      const id = await h.start(alone({}, { retry: { attempts: 1, delayMs: 1_000 } }));
      await h.loses();
      expect((await h.f.run(id)).status).toBe("needs-attention");
      await h.again(id);
      await h.ends(1);
      await h.later();
      await h.ends(1);
      expect((await h.f.run(id)).status).toBe("failed");
      await h.again(id);
      expect(h.told).toEqual(["job 1 first", "job 2 manual", "job 3 retry", "job 4 manual"]);
    });

    it("[TC-PDAUTO-597] the same after a restart of the server, which kept none of it", async () => {
      const h = await wire();
      await h.start(alone({ retryLost: true }, waiting));
      await h.ends(1);
      h.restart();
      await h.later();
      await h.ends(NOT_YET);
      h.restart();
      await h.later();
      h.restart();
      await h.loses();
      h.restart();
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 2 retry", "job 2 pending", "job 3 lost"]);
    });

    it("[TC-PDAUTO-597] lost when the row does not say how the attempt before ended", async () => {
      const h = await wire();
      const id = await h.start(alone());
      await h.ends(1);
      await h.f.db.getRepository(WorkflowStep).update({ id: (await h.step(id)).id }, { output: {} });
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 2 lost"]);
    });

    it("[TC-PDAUTO-597] each pass of a repeat group counts for itself", async () => {
      const h = await wire();
      const check = { id: "check", type: "condition", group: "tries", config: { left: "{{ nodes.job.output.stdout }}", op: "eq", right: "more" } };
      await h.start(flow([{ id: "tries", type: "repeat", config: { max: 3 } }, command("job", {}, { group: "tries" }), check], [["start", "tries"], ["job", "check"], ["check", "tries", "true"]]));
      await h.ends(1);
      await h.later();
      await h.ends(0, "more");
      await h.ends(1);
      await h.later();
      expect(h.told).toEqual(["job 1 first", "job 2 retry", "job 1 first", "job 2 retry"]);
    });

    it("[TC-PDAUTO-597] in a run that continues others, manual for a step that had begun in any of them, first for one that had not", async () => {
      const h = await wire();
      const once = { retry: undefined };
      const raw = flow([command("a", {}, once), command("b", {}, once), command("c", {}, once), command("d", {}, once)], [["start", "a"], ["a", "b"], ["b", "c"], ["c", "d"]]);
      const one = await h.start(raw);
      await h.ends(0);
      await h.ends(0);
      await h.ends(1);
      // The second run ends before it comes to `c`, which the first had begun.
      const two = await h.goOnFrom(one, "b");
      await h.ends(1);
      await h.goOnFrom(two, "b");
      for (let left = 0; left < 3; left++) await h.ends(0);
      expect(h.told).toEqual(["a 1 first", "b 1 first", "c 1 first", "b 1 manual", "b 1 manual", "c 1 manual", "d 1 first"]);
    });

    it("[TC-PDAUTO-597] in a run that continues another, a pass is manual when that one came as far, and first when not", async () => {
      const h = await wire();
      const check = { id: "check", type: "condition", group: "tries", config: { left: "{{ nodes.job.output.stdout }}", op: "eq", right: "more" } };
      const one = await h.start(flow([{ id: "tries", type: "repeat", config: { max: 3 } }, command("job", {}, { group: "tries", retry: undefined }), check], [["start", "tries"], ["job", "check"], ["check", "tries", "true"]]));
      await h.ends(0, "more");
      await h.ends(1);
      await h.goOnFrom(one, "tries");
      const before = h.told.length;
      await h.ends(0, "more");
      await h.ends(0, "more");
      await h.ends(0, "enough");
      expect([h.told[before - 1], ...h.told.slice(before)]).toEqual(["job 1 manual", "job 1 manual", "job 1 first"]);
    });

    it("[TC-PDAUTO-597] in a run that continues one that ended while a step waited, manual if that had run, first if it had not begun", async () => {
      for (const had of [true, false]) {
        const h = await wire();
        const id = await h.start(alone());
        await h.ends(1);
        // In line for its next attempt, which has not begun.
        expect(await h.step(id)).toMatchObject({ status: "queued", attempt: 1, startedAt: null });
        await h.f.engine.cancel(await h.f.run(id), by);
        if (!had) await h.f.db.getRepository(WorkflowStep).update({ runId: id, nodeId: "job" }, { attempt: 0 });
        await h.goOnFrom(id, "job");
        expect(h.told).toEqual(["job 1 first", had ? "job 1 manual" : "job 1 first"]);
      }
    });

    it("[TC-PDAUTO-597] in a run that continues one that is not kept any more, never first; and manual when it was not sent at once", async () => {
      const h = await wire();
      const raw = flow([command("a"), command("b", {}, { retry: undefined }), command("c")], [["start", "a"], ["a", "b"], ["b", "c"]]);
      const one = await h.start(raw);
      await h.ends(0);
      await h.ends(1);
      await h.goOnFrom(one, "b");
      await h.f.db.getRepository(WorkflowRun).delete({ id: one });
      await h.away(true);
      await h.ends(0);
      await h.away(false);
      await h.later();
      expect(h.told).toEqual(["a 1 first", "b 1 first", "b 1 manual", "c 2 manual"]);
    });
  });
}

describe("a job that its host never had", () => {
  const command = flow([{ id: "job", type: "host.exec", config: { hostId: HOST, command: "job", detached: true, timeLimitMinutes: 240 }, retry: { attempts: 5, delayMs: 1_000 } }], [["start", "job"]]);
  const claude = flow([{ id: "job", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 240 }, retry: { attempts: 5, delayMs: 1_000 } }], [["start", "job"]]);

  for (const [name, raw] of [["a command", command], ["agent.run", claude]] as const) {
    it(`[TC-PDAUTO-597] is sent again as not-sent with the same id and number: ${name}`, async () => {
      const h = await wire();
      h.host.deaf = true;
      const id = await h.start(raw);
      const { dispatchId } = await h.step(id);
      h.restart();
      h.host.deaf = false;
      await h.away(false);
      expect([h.told, h.jobIds]).toEqual([["job 1 not-sent"], [String(dispatchId)]]);
      await h.ends(1);
      h.host.deaf = true;
      await h.later();
      h.host.deaf = false;
      await h.away(false);
      // The second attempt was to be told that the first failed, and still is.
      expect(h.told).toEqual(["job 1 not-sent", "job 2 retry"]);
    });

    it(`[TC-PDAUTO-597] is let go of in a pause, and the one made after it is not the first either: ${name}`, async () => {
      const h = await wire();
      h.host.deaf = true;
      const id = await h.start(raw);
      const { dispatchId } = await h.step(id);
      await h.pause(id);
      h.host.deaf = false;
      await h.away(false);
      expect(h.told).toEqual([]);
      await h.resume(id);
      await h.later();
      expect(h.told).toEqual(["job 1 not-sent"]);
      expect(h.jobIds).not.toEqual([String(dispatchId)]);
      expect((await h.step(id)).output).not.toHaveProperty("unsent");
    });
  }
});

describe("why a CLI is started", () => {
  it("[TC-PDAUTO-597] agent.run says first, retry and manual", async () => {
    const h = await wire();
    const id = await h.start(flow([{ id: "job", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 240 }, retry: { attempts: 1, delayMs: 1_000 } }], [["start", "job"]]));
    await h.ends(1);
    await h.later();
    await h.loses();
    expect((await h.f.run(id)).status).toBe("needs-attention");
    await h.again(id);
    expect(h.told).toEqual(["job 1 first", "job 2 retry", "job 3 manual"]);
  });

  it("[TC-PDAUTO-597] agent.judge says the same, and each of its questions what its attempt is", async () => {
    const h = await wire();
    const said = (choice: string): string => JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason: "so" }, result: JSON.stringify({ choice, reason: "so" }) });
    const choices = [{ id: "yes", description: "It is" }, { id: "no", description: "It is not" }];
    await h.start(flow([{ id: "job", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices, votes: 3, undecided: "no" }, retry: { attempts: 2, delayMs: 1_000 } }], [["start", "job"]]));
    await h.ends(1);
    await h.later();
    await h.ends(0, said("yes"));
    await h.ends(0, said("no"));
    expect(h.told).toEqual(["job 1 first", "job 2 retry", "job 2 retry", "job 2 retry"]);
  });

  it("[TC-PDAUTO-597] a judge that answers the questions of a step's CLI is no attempt of that step, and is told none", async () => {
    const h = await waitHarness({ judge: true });
    const task = { id: "next", type: "agent.task", config: { text: "Run the tests", questions: { by: "ai" } }, timeoutMs: 30 * MINUTE };
    const runId = await h.start(waitFlow([task]));
    await h.deliver();
    await h.beat({ state: "busy" });
    await h.beat({ state: "waiting", ask: { kind: "permission", tool: "Bash", text: "npm test", questions: [], id: "occ-1" } });
    expect(h.judges.contexts).toEqual([{ runId, workflowId: expect.any(String), nodeId: "next" }]);
  });
});

describe("[TC-PDAUTO-627] why a step is tried again that sends more than one command in an attempt", () => {
  const choices = [{ id: "yes", description: "It is" }, { id: "no", description: "It is not" }];
  const said = (choice: string): string => JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason: "so" }, result: JSON.stringify({ choice, reason: "so" }) });
  const judge = (votes = 3): Json =>
    flow([{ id: "job", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices, votes, undecided: "no" }, retry: { attempts: 8, delayMs: 1_000 } }], [["start", "job"]]);
  /** The newest command ends while no agent is connected any more, so that nothing more of the attempt gets there. */
  const lastWords = async (h: Wire, exitCode: number, stdout = ""): Promise<void> => {
    h.host.ability = "away";
    await h.ends(exitCode, stdout);
  };
  const back = async (h: Wire): Promise<void> => {
    await h.away(false);
    await h.later();
  };

  it("[TC-PDAUTO-627] retry once one of its questions was answered, for as long as its host is away after that", async () => {
    const h = await wire();
    const id = await h.start(judge());
    await lastWords(h, 0, said("yes"));
    await h.later();
    expect(await h.step(id)).toMatchObject({ status: "queued", code: "HOST_OFFLINE", output: { votes: [{ choice: "yes" }] } });
    await back(h);
    expect(h.told).toEqual(["job 1 first", "job 3 retry"]);
    await lastWords(h, 0, said("no"));
    await back(h);
    expect(h.told.slice(2)).toEqual(["job 4 retry"]);
    await h.ends(0, said("yes"));
    expect(await h.step(id)).toMatchObject({ status: "succeeded", branch: "yes" });
  });

  it("[TC-PDAUTO-627] not-sent while none was, and retry after the first of them", async () => {
    const h = await wire();
    await h.away(true);
    await h.start(judge());
    await back(h);
    expect(h.told).toEqual(["job 2 not-sent"]);
    await lastWords(h, 0, said("yes"));
    await back(h);
    expect(h.told).toEqual(["job 2 not-sent", "job 3 retry"]);
  });

  it("[TC-PDAUTO-627] an answer that could not be used is one too", async () => {
    const h = await wire();
    const id = await h.start(judge());
    await h.ends(0, said("yes"));
    await lastWords(h, 0, said("another"));
    expect(await h.step(id)).toMatchObject({ status: "queued", code: "JUDGE_NO_ANSWER" });
    await h.later();
    await back(h);
    expect(h.told).toEqual(["job 1 first", "job 1 first", "job 3 retry"]);
  });

  it("[TC-PDAUTO-627] lost when an answer never came, until a person has settled that", async () => {
    const h = await wire();
    const id = await h.start(judge());
    await h.ends(0, said("yes"));
    await h.ends(1);
    // As a step has it that goes on by itself after an answer that was lost.
    const { id: stepId, output } = await h.step(id);
    const earlier = output?.previousAttempts as Json[];
    expect(earlier.map(({ code }) => code)).toEqual(["JUDGE_FAILED"]);
    await h.f.db.getRepository(WorkflowStep).update({ id: stepId }, { output: { ...output, previousAttempts: [{ ...earlier[0], code: "EXEC_UNCONFIRMED" }] } as never });
    await h.later();
    // What the one after it did says nothing of it.
    await h.ends(1);
    await h.later();
    await lastWords(h, 0, said("yes"));
    await back(h);
    expect(h.told).toEqual(["job 1 first", "job 1 first", "job 2 lost", "job 3 lost", "job 4 lost"]);
    await h.loses();
    expect((await h.f.run(id)).status).toBe("needs-attention");
    await h.again(id);
    await h.ends(1);
    await h.later();
    expect(h.told.slice(5)).toEqual(["job 5 manual", "job 6 retry"]);
  });
});
