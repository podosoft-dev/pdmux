import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, ORG } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const PERSON: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };

async function refusal(work: Promise<unknown>): Promise<AppException> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("Nothing was refused");
}

describe("[TC-PDAUTO-233] a prompt pdmux sent itself is not a person's typing when a run is continued", () => {
  const FAILS = flow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
      { id: "second", type: "agent.prompt", config: { text: "Now commit it" } },
    ],
    [["start", "pick"], ["pick", "first"], ["first", "second"]],
    { name: "Fix" },
  );

  async function failedRun(): Promise<{ h: HeldSession; runId: string; ended: number }> {
    const h = await heldSession();
    h.refuses.push("Now commit it");
    const { id: runId, status } = await h.start(FAILS);
    expect(status).toBe("failed");
    h.refuses.length = 0;
    return { h, runId, ended: Math.floor((await h.run(runId)).finishedAt!.getTime() / 1000) };
  }

  it("[TC-PDAUTO-233] goes on when the typing the host reports is a prompt pdmux submitted, and is refused for keys in the same second", async () => {
    const { h, runId, ended } = await failedRun();
    h.clock.now += 60_000;
    await h.beat({ state: "idle", humanInputAt: ended, humanInputBy: { source: "keys" } as never });
    expect(await refusal(h.service.continueRun(ORG, runId, PERSON, { nodeId: "second", confirm: true }))).toMatchObject({ code: "LEASE_INTERVENED" });
    await h.beat({ humanInputAt: ended, humanInputBy: { source: "prompt" } as never });
    const view = await h.service.continueRun(ORG, runId, PERSON, { nodeId: "second", confirm: true });
    expect(view.trigger).toBe("continue");
  });
});
