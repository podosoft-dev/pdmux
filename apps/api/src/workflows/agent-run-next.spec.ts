import { describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import { runFlow, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";

const made = runHarnesses();
const MINUTE = 60_000;
const by = { id: OWNER.id, name: OWNER.name };
const cancel = async (h: RunHarness, runId: string): Promise<void> => { await h.engine.cancel(await h.run(runId), by); };
const refusal = async (asked: Promise<unknown>): Promise<string> => asked.then(() => "accepted", (error: unknown) => (error instanceof AppException ? error.code : String(error)));

// Through the service: REST and MCP both ask it.
describe("what follows a run whose Claude is still being stopped", () => {
  it("[TC-PDAUTO-422] continuing it is refused until its job is gone, and accepted then", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    await cancel(h, runId);
    const go = async () => h.service.continueRun(ORG, runId, OWNER, { nodeId: "work", confirm: true });
    expect(await refusal(go())).toBe("AGENT_RUN_STOPPING");
    expect(await refusal(h.service.continuePreview(ORG, runId, OWNER, "work"))).toBe("AGENT_RUN_STOPPING");
    await h.hear();
    expect(h.host.running).toBe(0);
    expect(await refusal(go())).toBe("accepted");
  });

  it("[TC-PDAUTO-422] it is accepted too once the stop is given up as not confirmed, though its Claude waits for the old one to be gone", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    h.host.deaf = true;
    await cancel(h, runId);
    await h.drain();
    expect(await refusal(h.service.continuePreview(ORG, runId, OWNER, "work"))).toBe("AGENT_RUN_STOPPING");
    await h.later(2 * MINUTE);
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
    expect(await refusal(h.service.continuePreview(ORG, runId, OWNER, "work"))).toBe("accepted");
  });

  it("[TC-PDAUTO-422] trying or skipping the step that failed beside it is refused with the same code", async () => {
    const h = await made();
    const flow = engineFlow(
      [{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 } }, { id: "check", type: "host.exec", config: { hostId: HOST, command: "false" } }],
      [["start", "work"], ["start", "check"]],
    );
    const { runId } = await h.start(flow);
    await h.hear();
    await h.answerExec(0, { exitCode: 1 });
    const run = await h.run(runId);
    expect(run.status).toBe("failed");
    const failed = (await h.steps(runId)).get("check");
    if (!failed) throw new Error("No step");
    expect(await refusal(h.service.retryStep(ORG, runId, failed.id, OWNER, run.revision))).toBe("AGENT_RUN_STOPPING");
    expect(await refusal(h.service.skipStep(ORG, runId, failed.id, OWNER, run.revision))).toBe("AGENT_RUN_STOPPING");
    await h.hear();
    expect(await refusal(h.service.retryStep(ORG, runId, failed.id, OWNER, (await h.run(runId)).revision))).toBe("RUN_NOT_RESUMABLE");
  });

  for (const [what, extra] of [["its lock group", { concurrency: { group: "folder", mode: "exclusive" } }], ["the workflow's one place", { concurrency: { maxRuns: 1 } }]] as const) {
    it(`[TC-PDAUTO-428] the next run waits for ${what} until the job is gone, or its stop is given up`, async () => {
      for (const ends of ["gone", "given up"] as const) {
        const h = await made();
        const first = await h.start(runFlow({}, {}, extra));
        await h.hear();
        const second = await h.again(first.workflowId);
        expect((await h.run(second)).status).toBe("queued");
        h.host.deaf = ends === "given up";
        await cancel(h, first.runId);
        await h.drain();
        expect((await h.run(second)).status, ends).toBe("queued");
        if (ends === "gone") await h.hear();
        else await h.later(80_000);
        // ⚠ BY THE WAKE OF THE STEP THAT ENDED, not by the minute's sweep of old runs.
        expect((await h.run(second)).status, ends).toBe("running");
        // [TC-PDAUTO-430] The run goes on; a second Claude does not start beside one that may still work.
        expect(h.host.starts, ends).toHaveLength(ends === "gone" ? 2 : 1);
      }
    });
  }
});
