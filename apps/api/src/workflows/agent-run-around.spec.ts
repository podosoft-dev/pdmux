import { describe, expect, it } from "bun:test";

import { runFlow, runHarnesses } from "./agent-run.fixture";
import { engineFlow, HOST, OWNER } from "./engine.fixture";

const made = runHarnesses();
const by = { id: OWNER.id, name: OWNER.name };
const work = { id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 } };
const command = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });

describe("agent.run among other steps", () => {
  it("[TC-PDAUTO-383] the clean-up of a cancelled run starts when the job is gone", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([work, { id: "clean", type: "cleanup.start", config: {} }, command("remove")], [["start", "work"], ["clean", "remove"]]));
    await h.hear();
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    expect(h.execs).toHaveLength(0);
    await h.hear();
    expect((await h.steps(runId)).get("work")?.status).toBe("cancelled");
    expect(h.execs.map((exec) => exec.command)).toEqual(["remove"]);
  });

  it("[TC-PDAUTO-383] a run that failed beside it is not opened again: its job was cut short", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([work, command("bad")], [["start", "work"], ["start", "bad"]]));
    await h.hear();
    h.host.stubborn = true;
    await h.answerExec(0, { exitCode: 1 });
    const retry = async (): Promise<string> => {
      const run = await h.run(runId);
      const bad = (await h.steps(runId)).get("bad");
      if (!bad) throw new Error("No step");
      return h.engine.retryStep(run, bad, run.revision, by).then(() => "opened", (error: { code?: string }) => error.code ?? "none");
    };
    expect((await h.run(runId)).status).toBe("failed");
    expect(await retry()).toBe("AGENT_RUN_STOPPING");
    await h.hear();
    expect((await h.steps(runId)).get("work")?.code).toBe("JOB_STOP_UNCONFIRMED");
    expect(await retry()).toBe("RUN_NOT_RESUMABLE");
  });

  it("[TC-PDAUTO-386] each pass of a repeat group is a job of its own", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, { ...work, group: "loop" }, command("check", { group: "loop" })],
      [["start", "loop"], ["work", "check"], ["check", "loop", "failure"]],
    ));
    for (const pass of [0, 1]) {
      await h.hear();
      const job = h.host.starts[pass]?.jobId;
      if (!job) throw new Error(`Pass ${pass + 1} started no job`);
      h.host.end(job);
      await h.hear();
      await h.answerExec(pass, { exitCode: 1 });
    }
    expect(new Set(h.host.starts.map((start) => start.jobId)).size).toBe(2);
    expect((await h.steps(runId)).get("loop")?.status).not.toBe("waiting");
  });

  it("[TC-PDAUTO-386] a host outside the workflow's scope gets nothing", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow({}, {}, { hostScope: { tags: ["build"] } }));
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code: "HOST_OUT_OF_SCOPE" });
    expect(h.host.frames).toEqual([]);
  });
});
