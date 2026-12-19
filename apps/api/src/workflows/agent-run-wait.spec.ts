import { describe, expect, it } from "bun:test";

import { CUT_STREAM, runFlow, runHarnesses, RUN_CONVERSATION, STREAM } from "./agent-run.fixture";
import { HOST } from "./engine.fixture";
import { withoutTranscripts } from "./exec-attempts";

const made = runHarnesses();
const MINUTE = 60_000;

describe("agent.run waits for one job", () => {
  it("[TC-PDAUTO-382] the job's id is on the step before anything is sent, and one attempt is one job over a restart", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    const step = (await h.steps(runId)).get("work");
    expect(h.host.starts).toHaveLength(1);
    expect(step?.dispatchId).toBe(h.jobId());
    expect(h.host.starts[0]).toMatchObject({ command: "claude", stdin: "Fix it: s3cret" });
    expect(h.host.starts[0]?.timeoutMs).toBeWithin(60 * MINUTE - 1_000, 60 * MINUTE + 1);
    expect(JSON.stringify([h.host.starts[0]?.args, h.audits, step?.output])).not.toContain("s3cret");
    h.loseQueue();
    await h.back();
    await h.later(50 * MINUTE);
    expect((await h.steps(runId)).get("work")?.status).toBe("waiting");
    h.host.end(h.jobId());
    await h.hear();
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "succeeded", attempt: 0, output: { answer: "done", conversationId: RUN_CONVERSATION } });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-382] an end that was written to a dying connection is found by asking, on the host's return and by the sweep", async () => {
    for (const found of ["return", "sweep"] as const) {
      const h = await made();
      const { runId } = await h.start(runFlow());
      await h.hear();
      h.host.end(h.jobId(), {}, false);
      if (found === "return") await h.back();
      else await h.later(MINUTE);
      expect((await h.steps(runId)).get("work")?.status, found).toBe("succeeded");
    }
  });

  it("[TC-PDAUTO-382] a start the host never had is sent again under the same id, with the time that is left", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(runFlow());
    expect(h.host.starts).toHaveLength(0);
    h.clock.now += 20 * MINUTE;
    await h.back();
    expect(h.host.starts).toHaveLength(1);
    expect(h.jobId()).toBe((await h.steps(runId)).get("work")?.dispatchId ?? "");
    expect(h.host.starts[0]?.timeoutMs).toBeWithin(40 * MINUTE - 1_000, 40 * MINUTE + 1);
  });

  it("[TC-PDAUTO-382] the same end twice ends one step once, and a host that is away does not fail it before its time", async () => {
    const h = await made();
    h.host.ability = "away";
    const { runId } = await h.start(runFlow());
    await h.later(30 * MINUTE);
    expect((await h.steps(runId)).get("work")?.status).toBe("waiting");
    await h.back();
    h.host.end(h.jobId(), {}, false);
    const end = h.host.jobs.get(h.jobId());
    if (!end) throw new Error("The job has no end");
    // ⚠ AT ONCE: one after the other, the second finds the job's place gone and says nothing about what both would write.
    await Promise.all([h.engine.agentRuns.take(HOST, end), h.engine.agentRuns.take(HOST, end)]);
    await h.hear();
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(h.audits.filter((entry) => entry.action === "workflow.agent-run" && entry.metadata?.phase === "ended")).toHaveLength(1);
  });

  it("[TC-PDAUTO-382] another host's word about a job is not taken", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    await h.engine.agentRuns.take("22222222-2222-4222-8222-222222222222", h.host.state(h.jobId(), { state: "exited", exitCode: 0, stdout: STREAM }));
    await h.drain();
    expect((await h.steps(runId)).get("work")?.status).toBe("waiting");
  });

  it("[TC-PDAUTO-384] a job that is lost, or that its host forgot, needs a person and is not tried again", async () => {
    for (const state of ["lost", "unknown"] as const) {
      const h = await made();
      const { runId } = await h.start(runFlow({}, { retry: { attempts: 3, delayMs: 1_000 } }));
      await h.hear();
      // A lost job comes with what it had printed; one that its host forgot comes with nothing.
      h.host.jobs.set(h.jobId(), h.host.state(h.jobId(), { state, ...(state === "lost" ? { stdout: CUT_STREAM, message: "The job's supervisor is gone" } : {}) }));
      await h.later(MINUTE);
      const step = (await h.steps(runId)).get("work");
      expect(step, state).toMatchObject({ status: "needs-attention", code: "AGENT_RUN_LOST", attempt: 0 });
      // [TC-PDAUTO-432] Where a person goes on from, which is what its sentence sends them to the host for.
      const kept = state === "lost" ? { conversationId: RUN_CONVERSATION, transcriptPath: expect.stringContaining(`/${RUN_CONVERSATION}.jsonl`) } : {};
      expect(step?.output, state).toMatchObject(kept);
      if (state === "unknown") expect(step?.output).not.toHaveProperty("conversationId");
      expect(JSON.stringify(withoutTranscripts({ ...step?.output }))).not.toContain(".claude");
    }
  });

  it("[TC-PDAUTO-387] a host that takes no jobs is sent nothing and the step says what to do", async () => {
    const old = await made();
    old.host.ability = "none";
    const first = await old.start(runFlow());
    expect((await old.steps(first.runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect((await old.steps(first.runId)).get("work")?.message).toContain("Update the agent");
    const windows = await made(() => ({ os: "windows" }));
    windows.host.ability = "none";
    const second = await windows.start(runFlow());
    expect((await windows.steps(second.runId)).get("work")).toMatchObject({ status: "failed", code: "JOBS_UNSUPPORTED" });
    expect([...old.host.frames, ...windows.host.frames]).toEqual([]);
  });

  it("[TC-PDAUTO-385] a run that asks before nothing starts only from a version a fleet administrator allowed", async () => {
    const h = await made();
    const allowed = await h.start(runFlow({ permissionMode: "bypass" }, {}, { allowBypass: true }));
    expect((await h.steps(allowed.runId)).get("work")?.status).toBe("waiting");
    const run = await h.run(allowed.runId);
    h.host.end(h.jobId());
    await h.hear();
    const versions = h.versions();
    await versions.update({ id: run.versionId }, { allowBypassSetById: null });
    const again = await h.again(run.workflowId);
    expect((await h.steps(again)).get("work")).toMatchObject({ status: "failed", code: "BYPASS_NOT_ALLOWED" });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-386] a dry run starts nothing and says what would run, without the prompt", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow(), { dryRun: true });
    const step = (await h.steps(runId)).get("work");
    expect(step).toMatchObject({ status: "succeeded", output: { sent: false, wouldSend: { kind: "agent-run", host: "build-1", timeLimitMinutes: 60, promptLength: 14 } } });
    expect(JSON.stringify(step?.output)).not.toContain("s3cret");
    expect(h.host.frames).toEqual([]);
  });

  it("[TC-PDAUTO-386] two jobs at once on a host, the third waits, and none holds a command's place", async () => {
    const h = await made();
    const runs = [await h.start(runFlow()), await h.start(runFlow()), await h.start(runFlow())];
    await h.hear();
    expect(h.host.running).toBe(2);
    expect((await h.steps(runs[2]?.runId ?? "")).get("work")).toMatchObject({ status: "queued", wakeKey: `host:${HOST}:job` });
    h.host.end(h.jobId());
    await h.hear();
    expect(h.host.starts).toHaveLength(3);
  });
});
