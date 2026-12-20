import type { AgentJobState } from "@pdmux/protocol";
import { describe, expect, it } from "bun:test";

import { refusing, RUN_CONVERSATION, runHarnesses, STREAM, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";
import { WorkflowStep } from "./workflow.entity";

/**
 * The end of a job on a host (`agent.run`, a detached `host.exec`) that reaches the server more than once, or as it stops: what it
 * says is written, counted and audited once, together with the job's place on the host, which goes back then.
 */
const made = runHarnesses();
const MINUTE = 60_000;
type Json = Record<string, unknown>;
const by = { id: OWNER.id, name: OWNER.name, person: true };
const suite = (config: Json = {}, over: Json = {}): Json => engineFlow([{ id: "work", type: "host.exec", config: { hostId: HOST, command: "suite", detached: true, timeLimitMinutes: 60, report: true, ...config }, ...over }], [["start", "work"]]);
const claude = (over: Json = {}): Json => engineFlow([{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Do it", timeLimitMinutes: 60 }, ...over }], [["start", "work"]]);
const reports = (said: Json): string => `b7 ready\npdmux-report: ${JSON.stringify(said)}\n`;
const TOTAL = { conversationId: RUN_CONVERSATION, totalCostUsd: 3 };
/** What Claude prints when it says what it cost and not in which conversation: that cost is the job's own. */
const NAMELESS = STREAM.replaceAll(RUN_CONVERSATION, "").replace(/"total_cost_usd":[\d.]+/, '"total_cost_usd":3');
const stepOf = async (h: RunHarness, runId: string) => (await h.steps(runId)).get("work")!;
/** The newest job ends; what its host says of that, not heard yet. */
const endOf = (h: RunHarness, fields: Partial<AgentJobState>): AgentJobState => {
  h.host.end(h.host.starts.at(-1)!.jobId, fields);
  return h.host.outbox.splice(0).at(-1)!;
};
/** The server hears the end and stops as it writes; the next one finds what there is, and hears the host. */
const stopsAt = async (h: RunHarness, write: Parameters<typeof refusing>[1], state: AgentJobState): Promise<void> => {
  const again = await refusing(h, write);
  await expect(h.engine.agentRuns.take(HOST, state)).rejects.toThrow("went away");
  await again();
  h.loseQueue();
  // ⚠ LONG ENOUGH FOR THE SWEEP TO LOOK AT THE STEP FIRST: it goes on from what there is, and the host is heard after that.
  await h.later(6 * MINUTE);
  await h.later(6 * MINUTE);
};
const endings = (h: RunHarness): Json[] => h.audits.filter((entry) => ["workflow.exec", "workflow.agent-run"].includes(entry.action)).map((entry) => entry.metadata as Json).filter((row) => "exitCode" in row);
/** Waits until `true`, or fails. */
const until = async (is: () => Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 500; tries++) {
    if (await is()) return;
    await Bun.sleep(2);
  }
  throw new Error("It did not come to that");
};
/** Puts a run's step into the hands of a loop that is slow with it; what that returns puts it back. A late cost waits 1 ms between two looks here. */
const busyStep = async (h: RunHarness) => {
  h.engine["deps"].lateCostWaitMs = 1;
  const steps = h.versions().manager.getRepository(WorkflowStep);
  return async (runId: string): Promise<() => Promise<void>> => {
    const { id, status } = await stepOf(h, runId);
    await steps.update({ id }, { status: "running", updatedAt: new Date(h.clock.now) });
    return async () => void (await steps.update({ id }, { status, updatedAt: new Date(h.clock.now) }));
  };
};
const WRITES = ["DELETE ON automation_slots", "UPDATE ON workflow_steps"] as const;

describe("a job's end as the server stops", () => {
  it("[TC-PDAUTO-567] a detached command that went well keeps its output, its outcome and its cost", async () => {
    for (const write of WRITES) {
      const h = await made();
      const outcomes = [{ name: "ready", when: { exit: 0, match: "ready$" }, set: { build: "{{ nodes.work.output.exitCode }}" } }];
      const { runId } = await h.start(suite({ outcomes }));
      await h.hear();
      await stopsAt(h, write, endOf(h, { stdout: reports(TOTAL) }));
      const step = await stepOf(h, runId);
      expect(step, write).toMatchObject({ status: "succeeded", output: { exitCode: 0, stdout: reports(TOTAL), outcome: "ready", values: { build: "0" }, costUsd: 3 } });
      expect(step.output, write).not.toHaveProperty("result");
      expect(step.output, write).not.toHaveProperty("earlierCostUsd");
      expect(endings(h), write).toHaveLength(1);
      expect(await h.service.getRun(ORG, runId), write).toMatchObject({ status: "succeeded" });
    }
  });

  it("[TC-PDAUTO-567] one that failed and is tried again costs what it cost, once", async () => {
    for (const write of WRITES) {
      const h = await made();
      const { runId } = await h.start(suite({}, { retry: { attempts: 1, delayMs: 5_000 } }));
      await h.hear();
      await stopsAt(h, write, endOf(h, { exitCode: 1, stdout: reports({ costUsd: 3 }) }));
      expect(h.host.starts, write).toHaveLength(2);
      const { output } = await stepOf(h, runId);
      expect(output, write).toMatchObject({ previousAttempts: [{ code: "EXIT_NONZERO", costUsd: 3 }] });
      expect(output, write).not.toHaveProperty("earlierCostUsd");
      expect(endings(h), write).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-567] an agent.run that ended costs what it cost, once", async () => {
    for (const write of WRITES) {
      const h = await made();
      const { runId } = await h.start(claude());
      await h.hear();
      await stopsAt(h, write, endOf(h, { stdout: NAMELESS }));
      const step = await stepOf(h, runId);
      expect(step, write).toMatchObject({ status: "succeeded", output: { costUsd: 3 } });
      expect(step.output, write).not.toHaveProperty("earlierCostUsd");
      expect(endings(h), write).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-567] what came after a person tried the step again is counted once too", async () => {
    for (const [flow, stdout] of [[suite(), reports({ costUsd: 3 })], [claude(), NAMELESS]] as const) {
      const h = await made();
      const { runId } = await h.start(flow);
      await h.hear();
      h.host.stubborn = true;
      await h.later(63 * MINUTE);
      expect((await stepOf(h, runId)).status).toBe("needs-attention");
      await h.engine.retryStep(await h.run(runId), await stepOf(h, runId), (await h.run(runId)).revision, by);
      await h.hear();
      h.host.stubborn = false;
      await stopsAt(h, "DELETE ON automation_slots", endOf(h, { stdout }));
      expect(h.host.starts).toHaveLength(2);
      expect((await stepOf(h, runId)).output).toMatchObject({ previousAttempts: [{ costUsd: 3 }] });
      expect((await stepOf(h, runId)).output).not.toHaveProperty("earlierCostUsd");
      expect(endings(h)).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-590] what came while the step was worked on for long is counted when that is over, once", async () => {
    for (const [flow, stdout] of [[suite(), reports({ costUsd: 3 })], [claude(), NAMELESS]] as const) {
      const h = await made();
      const busy = await busyStep(h);
      const { runId } = await h.start(flow);
      await h.hear();
      h.host.stubborn = true;
      await h.later(63 * MINUTE);
      await h.engine.retryStep(await h.run(runId), await stepOf(h, runId), (await h.run(runId)).revision, by);
      await h.hear();
      h.host.stubborn = false;
      const state = endOf(h, { stdout });
      const free = await busy(runId);
      await h.engine.agentRuns.take(HOST, state);
      // Nothing of it is written down yet, so its place is not given back, and says so.
      expect(endings(h)).toHaveLength(0);
      expect(await h.engine["deps"].slots.ofKind("job")).toHaveLength(1);
      await free();
      await h.later(MINUTE);
      expect((await stepOf(h, runId)).output).toMatchObject({ previousAttempts: [{ costUsd: 3 }] });
      expect((await stepOf(h, runId)).output).not.toHaveProperty("earlierCostUsd");
      expect(endings(h)).toHaveLength(1);
      expect(h.host.starts).toHaveLength(2);
    }
  });

  it("[TC-PDAUTO-590] so is the cost of an ordinary command, whose answer comes once", async () => {
    const h = await made();
    const busy = await busyStep(h);
    const { runId } = await h.start(engineFlow([{ id: "work", type: "host.exec", config: { hostId: HOST, command: "suite", execTimeoutMs: MINUTE, report: true } }], [["start", "work"]]));
    await h.later(10 * MINUTE);
    expect(await stepOf(h, runId)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    await h.engine.retryStep(await h.run(runId), await stepOf(h, runId), (await h.run(runId)).revision, by);
    await h.hear();
    expect(h.execs).toHaveLength(2);
    const free = await busy(runId);
    await Promise.race([h.answerExec(0, { stdout: reports({ costUsd: 3 }) }), until(async () => endings(h).length === 1)]);
    const cost = async (): Promise<unknown> => ((await stepOf(h, runId)).output?.previousAttempts as Json[])[0]?.costUsd;
    expect(await cost()).toBeUndefined();
    await free();
    await until(async () => (await cost()) === 3);
    expect(endings(h)).toHaveLength(1);
  });

  it("[TC-PDAUTO-567] a host that says it twice at once, by itself and because it was asked, is heard once", async () => {
    for (const [flow, stdout] of [[suite(), reports(TOTAL)], [claude(), STREAM]] as const) {
      const h = await made();
      const { runId } = await h.start(flow);
      await h.hear();
      const state = endOf(h, { stdout });
      await Promise.all([h.engine.agentRuns.take(HOST, state), h.engine.agentRuns.take(HOST, state)]);
      await h.hear();
      expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded" });
      expect(endings(h)).toHaveLength(1);
    }
  });
});

describe("a job's end whose wake is lost", () => {
  it("[TC-PDAUTO-566] is found by the next sweep, of an agent.run as of a detached command", async () => {
    for (const flow of [claude(), suite()]) {
      const h = await made();
      const { runId } = await h.start(flow);
      await h.hear();
      await h.engine.agentRuns.take(HOST, endOf(h, {}));
      h.loseQueue();
      expect((await stepOf(h, runId)).status).toBe("waiting");
      await h.later(MINUTE);
      expect((await h.run(runId)).status).toBe("succeeded");
    }
  });
});
