import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MuxActivity } from "@pdmux/protocol";

import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";

/**
 * What a run asked to send before it was paused and the agent does not have yet: a start or a text that waits in the
 * dispatch queue for a busy or a disconnected host. It does not go out in the pause, and goes out once after it.
 */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});
afterAll(closeDatabase);

const MINUTE = 60_000;
type What = "run" | "organization";
const BOTH = ["run", "organization"] as const;

async function pause(what: What, h: HeldSession, runId: string): Promise<void> {
  if (what === "run") {
    const run = await h.run(runId);
    await h.engine.pause(run, run.revision, OWNER);
  } else {
    h.fleet.paused = true;
    await h.engine.automationPaused(ORG);
  }
}
async function resume(what: What, h: HeldSession, runId: string): Promise<void> {
  if (what === "run") {
    const run = await h.run(runId);
    await h.engine.resume(run, run.revision, OWNER);
  } else {
    h.fleet.paused = false;
    await h.engine.automationResumed(ORG);
  }
  await h.settleAll();
}
/** Time goes by, with a sweep of both services every `step` minutes; the host reports nothing new. */
async function later(h: HeldSession, minutes: number, step = 1): Promise<void> {
  for (let passed = 0; passed < minutes; passed += step) {
    h.clock.now += step * MINUTE;
    await h.sweep();
    await h.dispatches.sweep();
    await h.settleAll();
  }
}
const sent = (h: HeldSession): string[] => h.sent().map((frame) => `${frame.action}${frame.text ? ` ${frame.text}` : ""}`);
const at = async (h: HeldSession, runId: string, nodeId = "next"): Promise<unknown[]> => {
  const step = (await h.steps(runId)).get(nodeId);
  return [step?.status, step?.code ?? null, step?.attempt];
};

const START = { id: "next", type: "agent.start", config: { program: "claude" } };
/** Each step that asks for something in a session, and what the agent is sent for it. */
const SENDERS: Array<{ node: Json; frame: string; ends: string; shells?: number }> = [
  { node: START, frame: "start", ends: "succeeded", shells: 1 },
  { node: { id: "next", type: "agent.prompt", config: { text: "Commit it" } }, frame: "send Commit it", ends: "succeeded" },
  { node: { id: "next", type: "agent.task", config: { text: "Commit it" }, timeoutMs: 20 * MINUTE }, frame: "send Commit it", ends: "waiting" },
  { node: { id: "next", type: "agent.stop", config: {}, timeoutMs: 20 * MINUTE }, frame: "send /exit", ends: "waiting" },
  { node: { id: "next", type: "agent.answer", config: { choice: 1 } }, frame: "keys", ends: "succeeded" },
  { node: { id: "next", type: "session.screen", config: {} }, frame: "screen", ends: "succeeded" },
];
const one = (node: Json, shells?: number, extra: { after?: Json[]; edges?: Array<[string, string]> } = {}): Json =>
  flow([{ id: "pick", type: "session.pick", config: shells ? { want: "shell" } : { want: "idle", program: "claude" } }, node, ...(extra.after ?? [])], [["start", "pick"], ["pick", String(node.id)], ...(extra.edges ?? [])]);

/** The one request of the run waits in the queue to be tried again: the host had no time for it. */
async function heldBack(node: Json, shells?: number): Promise<{ h: HeldSession; runId: string }> {
  const h = await heldSession({}, shells ? { shells } : {});
  h.host.silent = true;
  const { id: runId } = await h.start(one(node, shells));
  expect(sent(h)).toHaveLength(1);
  await h.answer("AGENT_BUSY");
  return { h, runId };
}

describe("a request that waits in the queue when its run is paused", () => {
  for (const what of BOTH) {
    for (const { node, frame, ends, shells } of SENDERS) {
      it(`[TC-PDAUTO-460] ${String(node.type)}: a retry of a busy host stays here while the ${what} is paused for an hour, and goes out once after it`, async () => {
        const { h, runId } = await heldBack(node, shells);
        await pause(what, h, runId);
        await h.settleAll();
        await later(h, 60, 6);
        expect([sent(h), await at(h, runId)]).toEqual([[frame], ["waiting", null, 0]]);
        if (String(node.type) === "agent.stop") await h.beat({ state: "idle" });
        await resume(what, h, runId);
        expect(sent(h)).toEqual([frame, frame]);
        await h.answer();
        expect(await at(h, runId)).toEqual([ends, null, 0]);
        expect((await h.steps(runId)).get("next")?.output ?? {}).not.toHaveProperty("pausedSince");
        await later(h, 2);
        expect(sent(h)).toHaveLength(2);
      });
    }

    it(`[TC-PDAUTO-460] the second start of a host does not go out when the first one ends while its ${what} is paused, and does after it`, async () => {
      const h = await heldSession({}, { shells: 2 });
      h.host.silent = true;
      const first = await h.start(one(START, 2));
      const second = await h.start(one(START, 2));
      expect(sent(h)).toEqual(["start"]);
      await pause(what, h, second.id);
      await h.answer();
      expect(await at(h, first.id)).toEqual(["succeeded", null, 0]);
      await later(h, 15, 3);
      expect([sent(h), await at(h, second.id)]).toEqual([["start"], ["waiting", null, 0]]);
      await resume(what, h, second.id);
      await h.answer();
      expect([sent(h), await at(h, second.id)]).toEqual([["start", "start"], ["succeeded", null, 0]]);
    });

    it(`[TC-PDAUTO-460] a text for a host that went away is not typed when it comes back while the ${what} is paused`, async () => {
      const { h, runId } = await heldBack(SENDERS[1]!.node);
      h.host.online = false;
      await later(h, 1);
      await pause(what, h, runId);
      await later(h, 15, 3);
      h.host.online = true;
      await later(h, 2);
      expect([sent(h), await at(h, runId)]).toEqual([["send Commit it"], ["waiting", null, 0]]);
      await resume(what, h, runId);
      await h.answer();
      expect([sent(h), await at(h, runId)]).toEqual([["send Commit it", "send Commit it"], ["succeeded", null, 0]]);
    });

    it(`[TC-PDAUTO-460] a pause of the ${what} that comes while the step sends stops what it just queued`, async () => {
      const h = await heldSession();
      let runId = "";
      h.meanwhile.submit = async () => {
        runId = (await h.db.query(`SELECT "id" FROM "workflow_runs"`))[0].id;
        await pause(what, h, runId);
      };
      await h.start(one(SENDERS[1]!.node));
      await later(h, 15, 3);
      expect([sent(h), await at(h, runId)]).toEqual([[], ["waiting", null, 0]]);
      await resume(what, h, runId);
      expect([sent(h), await at(h, runId)]).toEqual([["send Commit it"], ["succeeded", null, 0]]);
    });

    it(`[TC-PDAUTO-460] a pause of the ${what} that comes as the request is taken from the queue stops it too`, async () => {
      const { h, runId } = await heldBack(SENDERS[1]!.node);
      h.meanwhile.taken = () => pause(what, h, runId);
      await later(h, 3);
      expect([h.meanwhile.taken === null, sent(h), await at(h, runId)]).toEqual([true, ["send Commit it"], ["waiting", null, 0]]);
      await resume(what, h, runId);
      await h.answer();
      expect([sent(h).length, await at(h, runId)]).toEqual([2, ["succeeded", null, 0]]);
    });

    it(`[TC-PDAUTO-460] a pause of the ${what} that comes while the step looks at its request is no failed try`, async () => {
      const { h, runId } = await heldBack(SENDERS[1]!.node);
      // The step learns late that its request ended, and reads so itself first.
      h.meanwhile.told = () => Bun.sleep(50);
      h.meanwhile.read = () => pause(what, h, runId);
      await h.engine.step({ stepId: (await h.steps(runId)).get("next")!.id });
      expect([h.meanwhile.read === null, await at(h, runId)]).toEqual([true, ["waiting", null, 0]]);
      await Bun.sleep(80);
      await h.settleAll();
      await resume(what, h, runId);
      await h.answer();
      expect([sent(h).length, await at(h, runId)]).toEqual([2, ["succeeded", null, 0]]);
    });

    it(`[TC-PDAUTO-460] a pause of the ${what} that is over at once sends it once`, async () => {
      const { h, runId } = await heldBack(START, 1);
      await pause(what, h, runId);
      await resume(what, h, runId);
      await h.answer();
      await later(h, 2);
      expect([sent(h), await at(h, runId)]).toEqual([["start", "start"], ["succeeded", null, 0]]);
    });
  }

  it("[TC-PDAUTO-460] what the agent has is not called back; refused as busy in the pause, it waits for its end, and the next start of the host goes at once", async () => {
    const h = await heldSession({}, { shells: 2 });
    h.host.silent = true;
    const first = await h.start(one(START, 2));
    const second = await h.start(one(START, 2));
    await pause("run", h, first.id);
    await h.settleAll();
    await h.answer("AGENT_BUSY");
    h.clock.now += 3_000;
    await h.settleAll();
    expect(h.sent()).toHaveLength(2);
    await h.answer();
    expect([await at(h, second.id), await at(h, first.id)]).toEqual([["succeeded", null, 0], ["waiting", null, 0]]);
    await resume("run", h, first.id);
    await h.answer();
    expect([h.sent().length, await at(h, first.id)]).toEqual([3, ["succeeded", null, 0]]);
  });

  it("[TC-PDAUTO-460] a start keeps what was left of its time for a host that is busy again after the pause", async () => {
    const { h, runId } = await heldBack(START, 1);
    const started = (await h.steps(runId)).get("next")!.startedAt!.getTime();
    h.clock.now += 1_000;
    await pause("run", h, runId);
    await h.settleAll();
    await later(h, 60, 6);
    h.host.cpuPct = 99;
    await resume("run", h, runId);
    const step = (await h.steps(runId)).get("next");
    expect([step?.status, step?.output?.heldFor, step?.deadlineAt?.getTime()]).toEqual(["waiting", "cpu", started + 75 * MINUTE]);
    h.host.cpuPct = 5;
    await later(h, 2);
    expect(sent(h)).toEqual(["start", "start"]);
  });

  it("[TC-PDAUTO-460] a cancel in the pause ends it, and nothing goes out later", async () => {
    const { h, runId } = await heldBack(SENDERS[1]!.node);
    await pause("run", h, runId);
    await h.settleAll();
    await later(h, 1);
    const run = await h.run(runId);
    await h.engine.cancel(run, OWNER, run.revision);
    await later(h, 15, 3);
    expect([(await h.run(runId)).status, await at(h, runId), sent(h).filter((frame) => frame !== "interrupt")]).toEqual(["cancelled", ["cancelled", "RUN_ENDED", 0], ["send Commit it"]]);
  });

  it("[TC-PDAUTO-460] a person's start that waited behind it goes out in the pause", async () => {
    const h = await heldSession({}, { shells: 3 });
    h.host.silent = true;
    await h.start(one(START, 3));
    const second = await h.start(one(START, 3));
    const { id } = await h.dispatches.submit({
      organizationId: ORG, hostId: HOST, target: { backend: "tmux", sessionKey: "$3" }, action: "start", request: { program: "claude" },
      caller: { id: "owner", name: "Owner", via: "web" },
    });
    await h.settleAll();
    await pause("run", h, second.id);
    await h.settleAll();
    await h.answer();
    expect(h.sent().map((frame) => frame.commandId).slice(1)).toEqual([id]);
  });

  it("[TC-PDAUTO-460] the server asks the runs before it sends what a run queued", async () => {
    expect(await readFile(join(__dirname, "workflow.module.ts"), "utf8")).toContain("sessionDispatch.setRunLook((row) => engine.pauseHold(row))");
  });
});

describe("an AI's answer that waits in the queue when its run is paused", () => {
  const asks = (id: string): Partial<MuxActivity> & { state: string } => ({ state: "waiting", ask: { kind: "permission", tool: "Bash", text: "npm test", questions: [], id } });
  const WAIT = { id: "next", type: "agent.wait", config: { questions: { by: "ai" } }, timeoutMs: 30 * MINUTE };

  async function answered(what: What): Promise<{ h: WaitHarness; runId: string }> {
    const h = await waitHarness({ judge: true });
    const runId = await h.start(waitFlow([{ id: "say", type: "agent.prompt", config: { text: "Run the tests" } }, WAIT]));
    await h.deliver();
    await h.beat({ state: "busy" });
    await h.beat(asks("occ-1"));
    h.queue.held = true;
    await h.judged({ decision: "allow-once", reason: "The task runs the tests" });
    expect(h.requests()).toEqual(["done ok", "queued"]);
    await (what === "run" ? h.pause(runId) : h.pauseAll());
    h.queue.held = false;
    return { h, runId };
  }

  for (const what of BOTH) {
    const paused = what === "run" ? "expired RUN_PAUSED" : "expired AUTOMATION_PAUSED";

    it(`[TC-PDAUTO-460] it is pressed once after the pause of the ${what}, with no second judge`, async () => {
      const { h, runId } = await answered(what);
      for (let beat = 0; beat < 3; beat++) await h.beat(asks("occ-1"), 30_000);
      await h.restart();
      expect([h.requests(), h.pressed]).toEqual([["done ok", paused], []]);
      await (what === "run" ? h.resume(runId) : h.resumeAll());
      await h.beat(asks("occ-1"));
      expect(h.requests()).toEqual(["done ok", paused, "sent"]);
      await h.deliver();
      await h.beat({ state: "busy" });
      await h.beat({ state: "idle", ended: "stop" });
      const step = await h.step(runId, "next");
      expect([step?.status, step?.branch, step?.attempt, h.judges.started, h.pressed]).toEqual(["succeeded", "idle", 0, 1, [{ act: "allow" }]]);
    });

    it(`[TC-PDAUTO-460] it is not pressed after a person answered in the pause of the ${what}, and the wait hears the turn end in it`, async () => {
      const { h, runId } = await answered(what);
      await h.beat(asks("occ-1"), 30_000);
      await h.beat({ state: "busy", humanAnswerAt: Math.floor(h.clock.now / 1000) + 1 });
      await h.beat({ state: "idle", ended: "stop" });
      expect((await h.step(runId, "next"))?.status).toBe("succeeded");
      await (what === "run" ? h.resume(runId) : h.resumeAll());
      expect([h.requests(), h.pressed]).toEqual([["done ok", paused], []]);
    });
  }
});
