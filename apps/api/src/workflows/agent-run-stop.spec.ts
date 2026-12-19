import { describe, expect, it, spyOn } from "bun:test";

import { AGENT_RUN_STOP_WAIT_MS } from "./agent-run";
import { CUT_STREAM, NOTICED_AFTER_MS, runFlow, runHarnesses, RUN_CONVERSATION, STREAM } from "./agent-run.fixture";
import { engineFlow, HOST, OWNER } from "./engine.fixture";
import { WorkflowStep } from "./workflow.entity";

const made = runHarnesses();
const MINUTE = 60_000;
const by = { id: OWNER.id, name: OWNER.name };

describe("agent.run stops its job", () => {
  it("[TC-PDAUTO-383] a cancelled run's step ends once its job is gone, not before", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    await h.engine.cancel(await h.run(runId), by);
    expect((await h.run(runId)).status).toBe("cancelled");
    expect((await h.steps(runId)).get("work")?.status).toBe("waiting");
    await h.hear();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "cancelled", code: "RUN_ENDED" });
    expect(h.host.running).toBe(0);
  });

  it("[TC-PDAUTO-383] a stop that could not be confirmed is said so, and is sent again until the job is gone", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.stubborn = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.hear();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
    h.host.stubborn = false;
    await h.back();
    expect(h.host.running).toBe(0);
    expect((await h.steps(runId)).get("work")?.output?.goneAt).toBeString();
    const told = h.host.frames.length;
    await h.later(MINUTE);
    expect(h.host.frames).toHaveLength(told);
  });

  it("[TC-PDAUTO-383] a run cancelled while the host is away says so and stops the job when it is back", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.ability = "away";
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
    await h.back();
    expect(h.host.running).toBe(0);
  });

  it("[TC-PDAUTO-429] a cancel while its host is gone ends the step within 45 s, noticed or not, and the job is stopped as soon as the host is back", async () => {
    for (const goneFor of [0, 10_000, NOTICED_AFTER_MS, 5 * MINUTE]) {
      const h = await made();
      const { runId } = await h.start(runFlow());
      await h.hear();
      h.host.leave();
      h.clock.now += goneFor;
      const asked = h.delayed.length;
      await h.engine.cancel(await h.run(runId), by);
      await h.drain();
      const work = (await h.steps(runId)).get("work");
      if (goneFor < NOTICED_AFTER_MS) {
        // The stop was written to a connection that is dead: it waits for the answer, and looks by itself when that time is over.
        expect(work?.status, String(goneFor)).toBe("waiting");
        expect(h.delayed.slice(asked).map((job) => job.delayMs), String(goneFor)).toEqual([AGENT_RUN_STOP_WAIT_MS]);
        h.clock.now += AGENT_RUN_STOP_WAIT_MS;
        await h.engine.step({ stepId: work?.id });
        await h.drain();
      }
      expect((await h.steps(runId)).get("work"), String(goneFor)).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
      expect(h.host.running, String(goneFor)).toBe(1);
      await h.back();
      expect(h.host.running, String(goneFor)).toBe(0);
      expect((await h.steps(runId)).get("work")?.output?.goneAt, String(goneFor)).toBeString();
    }
  });

  it("[TC-PDAUTO-429] an end that comes while its stop is being given up is not lost", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.deaf = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    h.clock.now += AGENT_RUN_STOP_WAIT_MS;
    const steps = h.versions().manager.getRepository(WorkflowStep);
    const stepId = (await h.steps(runId)).get("work")?.id ?? "";
    const find = steps.findOne.bind(steps);
    // The host's word has read the step; before it writes, the step's own look ends it.
    const read = spyOn(steps, "findOne").mockImplementationOnce(async (options) => {
      const step = await find(options);
      await h.engine.step({ stepId });
      return step;
    });
    await h.engine.agentRuns.take(HOST, h.host.state(h.jobId(), { state: "exited", exitCode: 0, stdout: STREAM }));
    read.mockRestore();
    await h.hear();
    const step = (await h.steps(runId)).get("work");
    expect(step).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED", output: { conversationId: RUN_CONVERSATION, costUsd: expect.any(Number) } });
    expect(step?.output?.goneAt).toBeString();
  });

  it("[TC-PDAUTO-429] an end that comes just before its stop is given up is the end the step gets, at once", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.deaf = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    h.clock.now += AGENT_RUN_STOP_WAIT_MS;
    const steps = h.versions().manager.getRepository(WorkflowStep);
    const stepId = (await h.steps(runId)).get("work")?.id ?? "";
    const write = steps.update.bind(steps);
    // The step's own look has read the row, and is about to write that the stop was not confirmed.
    let told = false;
    const update = spyOn(steps, "update").mockImplementation(async (where, patch) => {
      if (!told && patch.status === "cancelled") {
        told = true;
        await h.engine.agentRuns.take(HOST, h.host.state(h.jobId(), { state: "exited", exitCode: 0, stdout: STREAM }));
      }
      return write(where, patch);
    });
    await h.engine.step({ stepId });
    update.mockRestore();
    expect(told).toBeTrue();
    // Read before anything else has looked at the step.
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "cancelled", code: "RUN_ENDED", output: { conversationId: RUN_CONVERSATION } });
    await h.hear();
  });

  it("[TC-PDAUTO-429] the same end a second time, read before the first one settled the step, writes nothing on it", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    const end = h.host.state(h.jobId(), { state: "exited", exitCode: 0, stdout: STREAM });
    const steps = h.versions().manager.getRepository(WorkflowStep);
    const find = steps.findOne.bind(steps);
    const read = spyOn(steps, "findOne").mockImplementationOnce(async (options) => {
      const step = await find(options);
      await h.engine.agentRuns.take(HOST, end);
      await h.drain();
      return step;
    });
    await h.engine.agentRuns.take(HOST, end);
    read.mockRestore();
    const step = (await h.steps(runId)).get("work");
    expect(step).toMatchObject({ status: "succeeded", output: { answer: "done" } });
    expect(step?.output).not.toHaveProperty("goneAt");
  });

  it("[TC-PDAUTO-383] a `running` that comes after the stop starts nothing over and is stopped", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(runFlow());
    h.host.deaf = false;
    await h.engine.cancel(await h.run(runId), by);
    await h.hear();
    expect((await h.steps(runId)).get("work")?.status).toBe("cancelled");
    const job = (await h.steps(runId)).get("work")?.dispatchId ?? "";
    h.host.jobs.set(job, h.host.state(job, { state: "running" }));
    h.host.outbox.push(h.host.state(job, { state: "running" }));
    await h.hear();
    expect(h.host.running).toBe(0);
    expect((await h.steps(runId)).get("work")?.status).toBe("cancelled");
  });

  it("[TC-PDAUTO-383] the host's own limit ends the job first; the server's, for a silent one, asks for a stop", async () => {
    const own = await made();
    const first = await own.start(runFlow());
    await own.hear();
    own.host.end(own.jobId(), { timedOut: true, exitCode: 143, stdout: CUT_STREAM });
    await own.hear();
    expect((await own.steps(first.runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_TIMEOUT" });
    const silent = await made();
    const second = await silent.start(runFlow());
    await silent.hear();
    await silent.later(60 * MINUTE + 30_000);
    expect(silent.host.frames.some((frame) => frame.type === "jobStop")).toBe(false);
    await silent.later(2 * MINUTE);
    expect((await silent.steps(second.runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_TIMEOUT" });
    expect(silent.host.running).toBe(0);
  });

  it("[TC-PDAUTO-383] removing the host stops its job first, and waits until it is gone", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    let left = false;
    const leaving = h.engine.agentRuns.leaving(HOST).then(() => { left = true; });
    await Bun.sleep(150);
    expect(h.host.frames.at(-1)).toEqual({ type: "jobStop", id: h.jobId() });
    expect(h.host.running).toBe(0);
    // The host has not answered yet, and it is not removed before.
    expect(left).toBe(false);
    await h.hear();
    await leaving;
    h.host.ability = "away";
    await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
    await h.drain();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_HOST_REMOVED" });
  });

  it("[TC-PDAUTO-383] a host that is removed while it is away leaves a step that says the stop was not confirmed", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.ability = "away";
    await h.engine.agentRuns.leaving(HOST);
    await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
    await h.drain();
    const step = (await h.steps(runId)).get("work");
    expect(step).toMatchObject({ status: "needs-attention", code: "JOB_STOP_UNCONFIRMED" });
    expect(step?.message).toContain("removed");
  });

  it("[TC-PDAUTO-490] the job it waited for is nothing another step can read, also when a person passes over a step whose stop nobody confirmed", async () => {
    const h = await made();
    const titles: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => void titles.push(notice.title) } });
    const { runId } = await h.start(engineFlow(
      [{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 } }, { id: "tell", type: "notify", config: { title: "Stopped: {{ nodes.work.output.job.id }}" } }],
      [["start", "work"], ["work", "tell"]],
    ));
    await h.hear();
    h.host.ability = "away";
    await h.engine.agentRuns.leaving(HOST);
    await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
    await h.drain();
    const work = (await h.steps(runId)).get("work")!;
    expect(work).toMatchObject({ code: "JOB_STOP_UNCONFIRMED", output: { job: { id: expect.any(String) } } });
    const run = await h.run(runId);
    await h.engine.skipStep(run, work, run.revision, by);
    await h.drain();
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("Stopped:");
    expect(titles[0]).not.toContain(h.jobId());
  });
});
