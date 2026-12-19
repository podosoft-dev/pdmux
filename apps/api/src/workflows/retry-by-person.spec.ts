import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { WorkflowStep } from "./workflow.entity";

/** A person's "try again" gives a step its automatic retries back, and the attempts keep their numbers. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const SECOND = 1_000;
type Fate = "offline" | "silent" | Partial<ExecResult>;
const NOT_YET: Fate = { exitCode: 75 };
const BAD: Fate = { exitCode: 1 };
const DONE: Fate = { exitCode: 0 };
const go = (extra: Json = {}, config: Json = {}): Json => ({ id: "go", type: "host.exec", config: { hostId: HOST, command: "go", ...config }, ...extra });
const PENDING = { pending: { exitCodes: [75], everySec: 30, limitMinutes: 60 } };

interface Host {
  f: EngineRun;
  /** When each attempt was made, in seconds after the first, sent or not. */
  times: number[];
  /** Adds what the host does with the next calls; the last of all goes on from then on. */
  comes(...fates: Fate[]): void;
  pass(seconds: number): Promise<void>;
  step(runId: string): Promise<WorkflowStep>;
  retry(runId: string): Promise<void>;
}

async function host(...fates: Fate[]): Promise<Host> {
  const left = [...fates];
  const times: number[] = [];
  let first: number | null = null;
  const f: EngineRun = await engineRun({
    exec: {
      run: async (_organizationId, _hostId, input) => {
        first ??= f.clock.now;
        times.push((f.clock.now - first) / SECOND);
        const fate = left.length > 1 ? left.shift()! : left[0]!;
        if (fate === "offline") throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
        const said = fate === "silent" ? { exitCode: -1, timedOut: true, code: "AGENT_SILENT", message: "The agent did not answer" } : fate;
        return { commandId: input.commandId ?? "", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...said } as ExecResult;
      },
    },
  });
  const h: Host = {
    f, times,
    comes: (...more) => { left.splice(0, left.length, ...more); },
    async pass(seconds) {
      for (let one = 0; one < seconds; one += 5) {
        f.clock.now += 5 * SECOND;
        await f.settle();
      }
    },
    step: async (runId) => (await f.steps(runId)).get("go")!,
    async retry(runId) {
      await f.service.retryStep(ORG, runId, (await h.step(runId)).id, OWNER, (await f.run(runId)).revision);
      await f.settle();
    },
  };
  return h;
}

describe("a step a person tries again", () => {
  it("[TC-PDAUTO-499] gets its automatic retries again, from the first wait, as attempts that go on counting", async () => {
    const h = await host("offline");
    const { id } = await h.f.start(flow([go()], [["start", "go"]]));
    await h.pass(60);
    expect(h.times).toEqual([0, 5, 15, 35]);
    expect(await h.step(id)).toMatchObject({ status: "failed", attempt: 3, code: "HOST_OFFLINE" });
    for (const [round, attempt] of [[1, 7], [2, 11]] as const) {
      const before = h.times.length;
      await h.retry(id);
      await h.pass(60);
      const since = h.times.slice(before);
      expect(since.map((time) => time - since[0]!)).toEqual([0, 5, 15, 35]);
      expect(await h.step(id)).toMatchObject({ status: "failed", attempt, code: "HOST_OFFLINE" });
      expect((await h.f.run(id)).changes?.map((change) => change.attempt)).toEqual([4, 8].slice(0, round));
    }
    await h.retry(id);
    h.comes(DONE);
    await h.pass(5);
    expect((await h.f.run(id)).status).toBe("succeeded");
    expect(await h.step(id)).toMatchObject({ status: "succeeded", attempt: 13 });
  });

  it("[TC-PDAUTO-499] as many as the node's own retry says, and every attempt stays in the list", async () => {
    const h = await host(BAD);
    const { id } = await h.f.start(flow([go({ retry: { attempts: 2, delayMs: 5_000 } })], [["start", "go"]]));
    await h.pass(30);
    expect(await h.step(id)).toMatchObject({ status: "failed", attempt: 2 });
    await h.retry(id);
    await h.pass(30);
    const step = await h.step(id);
    expect(step).toMatchObject({ status: "failed", attempt: 5 });
    expect(step.output?.previousAttempts).toHaveLength(5);
  });

  it("[TC-PDAUTO-499] in its own pass of a repeat group only", async () => {
    const h = await host("offline");
    const loop = { id: "loop", type: "repeat", config: { max: 2 } };
    const { id } = await h.f.start(flow([loop, go({ group: "loop" })], [["start", "loop"], ["go", "loop"]]));
    await h.pass(60);
    await h.retry(id);
    h.comes(DONE, "offline");
    await h.pass(90);
    const steps = (await h.f.steps(id)).get("go")!;
    expect((await h.f.run(id)).changes).toMatchObject([{ action: "retry", nodeId: "go", attempt: 4, pass: 1 }]);
    // The second pass has its own three retries, not the first one's and three more.
    expect(steps).toMatchObject({ pass: 2, status: "failed", attempt: 3 });
  });

  it("[TC-PDAUTO-499] after a wait for a command that was not finished, with its lost answers behind it", async () => {
    const h = await host(NOT_YET, "silent", NOT_YET, "silent", NOT_YET, "silent", NOT_YET, BAD);
    const { id } = await h.f.start(flow([go({ retry: PENDING }, { retryLost: true })], [["start", "go"]]));
    await h.pass(150);
    expect(await h.step(id)).toMatchObject({ status: "failed", attempt: 3, code: "EXIT_NONZERO" });
    h.comes("offline");
    const before = h.times.length;
    await h.retry(id);
    await h.pass(60);
    expect(h.times.length - before).toBe(4);
    // The host stays away, and that is all: what the lost calls did was known before the person tried it again.
    expect(await h.step(id)).toMatchObject({ status: "failed", attempt: 7, code: "HOST_OFFLINE" });
    expect((await h.f.run(id)).status).toBe("failed");
  });

  it("[TC-PDAUTO-499] a lost answer a person was asked about is settled by their retry, and one that is lost after it is not", async () => {
    const h = await host("silent");
    const { id } = await h.f.start(flow([go({ retry: { attempts: 1, delayMs: 5_000 } }, { retryLost: true })], [["start", "go"]]));
    await h.pass(30);
    expect(await h.f.run(id)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    h.comes("silent", "offline");
    await h.retry(id);
    await h.pass(30);
    expect(await h.f.run(id)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    h.comes("offline");
    await h.retry(id);
    await h.pass(30);
    expect(await h.f.run(id)).toMatchObject({ status: "failed" });
    expect(await h.step(id)).toMatchObject({ status: "failed", code: "HOST_OFFLINE", output: { lostAnswers: [{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }] } });
  });
});
