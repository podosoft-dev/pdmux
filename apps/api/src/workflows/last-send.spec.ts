import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeDatabase, ORG as STOP_ORG, OWNER as STOP_OWNER, stopFlow, stopHarness, type StopHarness } from "./agent-stop.fixture";
import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { stepSend } from "./last-send";

/** What a step that typed into a session and then failed is to the steps after it in that session. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});
afterAll(closeDatabase);

describe("agent.stop after a step that failed once its prompt was out", () => {
  const actions = (h: StopHarness): string[] => h.submits.map((sent) => sent.action);
  /** `stopFlow` with one step before its stop, which is followed when it fails. */
  const after = (step: Json): Json => {
    const made = stopFlow({}, { before: [step] }) as { edges: Array<Json> };
    for (const edge of made.edges) if (edge.from === step.id) edge.when = "failure";
    return made;
  };

  it("[TC-PDAUTO-239] a task that ran out of time: the CLI it left working is not taken for the idle one of before", async () => {
    const h = await stopHarness();
    const runId = await h.start(after({ id: "task", type: "agent.task", config: { text: "Fix the test" }, timeoutMs: 60_000 }));
    await h.pass(1_000);
    h.cli.onExit = "stays";
    await h.agent();
    h.cli.state = "busy";
    // The host is silent meanwhile: what the server has is the idle from before the prompt.
    await h.pass(61_000);
    expect(await h.step(runId, "task")).toMatchObject({ status: "failed", code: "WAIT_TIMEOUT" });
    expect([(await h.step(runId)).status, actions(h)]).toEqual(["waiting", ["send"]]);
    await h.wakeOnOldReport();
    await h.report();
    expect([(await h.step(runId)).status, h.typed]).toEqual(["waiting", ["Fix the test"]]);
    h.cli.state = "idle";
    await h.report();
    expect(h.submits.at(-1)).toMatchObject({ action: "send", request: { text: "/exit" } });
  });

  it("[TC-PDAUTO-239] a prompt nobody could confirm, which a person passed over", async () => {
    const h = await stopHarness();
    h.answersSend = "SUBMIT_UNCONFIRMED";
    const runId = await h.start(stopFlow({}, { before: [{ id: "ask", type: "agent.prompt", config: { text: "Fix the test" } }] }));
    await h.pass(1_000);
    await h.agent();
    const ask = await h.step(runId, "ask");
    expect(ask).toMatchObject({ status: "needs-attention", code: "SUBMIT_UNCONFIRMED", output: null });
    h.cli.state = "busy";
    await h.service.skipStep(STOP_ORG, runId, ask.id, STOP_OWNER, (await h.run(runId)).revision);
    await h.drain();
    expect([(await h.step(runId, "ask")).status, (await h.step(runId)).status, actions(h)]).toEqual(["skipped", "waiting", ["send"]]);
    await h.report();
    expect([(await h.step(runId)).status, actions(h)]).toEqual(["waiting", ["send"]]);
  });

  it("[TC-PDAUTO-239] one the agent refused before its first byte sent nothing, and nothing newer is waited for", async () => {
    const h = await stopHarness();
    const runId = await h.start(after({ id: "ask", type: "agent.prompt", config: { text: "Fix the test" } }));
    await h.pass(1_000);
    h.cli.state = "busy";
    await h.agent();
    expect(await h.step(runId, "ask")).toMatchObject({ status: "failed", code: "NOT_READY" });
    expect([h.typed, actions(h)]).toEqual([[], ["send", "send"]]);
  });
});

describe("agent.wait after a step that failed once its prompt was out", () => {
  const pick = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
  const turn = { id: "turn", type: "agent.wait" };
  /** `step` in a session picked a second before, and a wait when it fails. */
  const failing = (step: Json): Json => flow(
    [pick, { id: "gap", type: "delay", config: { ms: 1_000 } }, step, turn, { id: "typed", type: "session.pick", config: { want: "shell" } }],
    [["start", "pick"], ["pick", "gap"], ["gap", String(step.id)], [String(step.id), "turn", "failure"], ["turn", "typed", "intervened"]],
  );
  async function begun(h: HeldSession, step: Json): Promise<string> {
    const { id } = await h.start(failing(step));
    h.clock.now += 1_000;
    await h.settleAll();
    return id;
  }
  const stepOf = async (h: HeldSession, runId: string, id: string) => (await h.steps(runId)).get(id);

  it("[TC-PDAUTO-239] the text never got in: the next report of the idle CLI ends the wait, and not an older one", async () => {
    const h = await heldSession();
    h.refuses.push("Fix the test");
    const id = await begun(h, { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } });
    expect(await stepOf(h, id, "ask")).toMatchObject({ status: "failed", code: "SEND_INPUT_CHANGED" });
    h.clock.now += 1_000;
    await h.engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
    await h.settleAll();
    expect((await stepOf(h, id, "turn"))?.status).toBe("waiting");
    await h.beat({});
    expect(await stepOf(h, id, "turn")).toMatchObject({ status: "succeeded", branch: "idle" });
  });

  it("[TC-PDAUTO-239] the text did get in: the wait is for the turn it began", async () => {
    const h = await heldSession();
    h.refuses.push("Fix the test");
    const id = await begun(h, { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } });
    h.clock.now += 1_000;
    await h.beat({ state: "busy", since: h.seconds() });
    expect((await stepOf(h, id, "turn"))?.status).toBe("waiting");
    h.clock.now += 1_000;
    await h.beat({ state: "idle", since: h.seconds() });
    expect(await stepOf(h, id, "turn")).toMatchObject({ status: "succeeded", branch: "idle" });
  });

  it("[TC-PDAUTO-239] the task's turn ended in a failure: the wait does not fail on the same ending again, and sees who typed", async () => {
    const task = { id: "task", type: "agent.task", config: { text: "Fix the test" } };
    for (const typed of [false, true]) {
      const h = await heldSession();
      const id = await begun(h, task);
      h.clock.now += 1_000;
      await h.beat({ state: "busy", since: h.seconds() });
      h.clock.now += 5_000;
      await h.beat({ state: "idle", since: h.seconds(), ended: "failure", ...(typed ? { humanInputAt: h.seconds() - 2, humanInputBy: { source: "keys" } } : {}) });
      expect(await stepOf(h, id, "task")).toMatchObject({ status: "failed", code: "AGENT_TURN_FAILED" });
      h.clock.now += 2_000;
      await h.beat({});
      expect(await stepOf(h, id, "turn")).toMatchObject({ status: "succeeded", branch: typed ? "intervened" : "idle" });
      expect((await h.service.getRun(ORG, id, OWNER)).steps.find((step) => step.nodeId === "task")?.status).toBe("failed");
    }
  });
});

describe("what a step sent", () => {
  const at = (seconds: number): Date => new Date(Date.UTC(2026, 11, 16, 0, 0, seconds));
  const step = (output: Json | null, more: Json = {}) => ({ nodeType: "agent.task", status: "failed" as const, output, finishedAt: at(9), ...more });
  const request = (seconds: number | null, sessionKey = "$1") => ({ hostId: "h", sessionKey, status: "failed" as const, sentAt: seconds === null ? null : at(seconds) });

  it("[TC-PDAUTO-239] is the later of what its output says and its last request, in this session only", () => {
    const said = { sentAt: at(2).toISOString(), sessionKey: "$1" };
    expect(stepSend(step(said), "$1", null)).toEqual({ sentAt: at(2).getTime(), doneAt: at(9).getTime(), failed: true });
    expect(stepSend(step(said), "$1", request(5))).toMatchObject({ sentAt: at(5).getTime(), failed: true });
    expect(stepSend(step(null), "$1", request(5))).toMatchObject({ sentAt: at(5).getTime() });
    for (const nothing of [stepSend(step(null), "$1", null), stepSend(step(null), "$1", request(null)), stepSend(step(null), "$1", request(5, "$2")), stepSend(step(said), "$2", null)]) expect(nothing).toBeNull();
    expect(stepSend(step(said, { status: "succeeded" }), "$1", null)).not.toHaveProperty("failed");
  });
});
