import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";

afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

/** An `agent.task` is a send like a prompt is: what comes after it in the same session reads the CLI from that send on. */
const asked = (next: Json, edges: Array<[string, string, string?]>): Json => flow(
  [
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
    { id: "task", type: "agent.task", config: { text: "Fix the test" } },
    { id: "gate", type: "approval", config: { title: "Go on?", options: [{ id: "go", label: "Go" }] } },
    next,
    { id: "typed", type: "session.pick", config: { want: "shell" } },
  ],
  [["start", "pick"], ["pick", "task"], ["task", "gate"], ...edges],
);
/** The run after its task, held at the gate. */
async function afterTask(next: Json, edges: Array<[string, string, string?]>): Promise<{ h: HeldSession; runId: string; goOn: () => Promise<void> }> {
  const h = await heldSession();
  const { id: runId } = await h.start(asked(next, edges));
  await h.turnEnds();
  const steps = await h.steps(runId);
  expect([h.prompts(), steps.get("task")?.status, steps.get("gate")?.status]).toEqual([["Fix the test"], "succeeded", "waiting"]);
  return {
    h, runId,
    async goOn() {
      await h.service.decide(ORG, steps.get("gate")!.id, OWNER, "go");
      await h.settleAll();
    },
  };
}

describe("agent.wait after an agent.task in the same session", () => {
  const turn = { id: "turn", type: "agent.wait" };
  const edges: Array<[string, string, string?]> = [["gate", "turn", "go"], ["turn", "typed", "intervened"]];

  it("[TC-PDFLOW-060] [TC-PDAUTO-239] takes the intervened branch when a person typed since the task's prompt", async () => {
    const { h, runId, goOn } = await afterTask(turn, edges);
    h.clock.now += 5_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: { source: "keys" } });
    await goOn();
    await h.beat({});
    expect((await h.steps(runId)).get("turn")).toMatchObject({ status: "succeeded", branch: "intervened" });
  });

  it("[TC-PDFLOW-060] [TC-PDAUTO-239] ends as idle when nobody did, or only before that prompt", async () => {
    const { h, runId, goOn } = await afterTask(turn, edges);
    const sent = Date.parse(String((await h.steps(runId)).get("task")?.output?.sentAt));
    await h.beat({ humanInputAt: Math.floor(sent / 1000) - 30, humanInputBy: { source: "keys" } });
    await goOn();
    await h.beat({});
    expect((await h.steps(runId)).get("turn")).toMatchObject({ status: "succeeded", branch: "idle" });
  });
});
