import { afterAll, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { closeDatabase as closeStops, ORG, OWNER, stopFlow, stopHarness, type StopHarness } from "./agent-stop.fixture";
import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";
import { HOST_EXEC_CAPACITY } from "./workflow-engine";

/**
 * A step under way in a paused run, or while the organization's automation is paused: it goes on hearing its session and
 * answers no question, presses no key and takes no session; after the pause it does, with the time it had left.
 */

type Json = Record<string, unknown>;

afterAll(async () => {
  await closeDatabase();
  await closeStops();
});

const MINUTE = 60_000;
const busy: Partial<MuxActivity> & { state: string } = { state: "busy" };
const idle: Partial<MuxActivity> & { state: string } = { state: "idle", ended: "stop" };
const asks = (id: string): Partial<MuxActivity> & { state: string } => ({ state: "waiting", ask: { kind: "permission", tool: "Bash", text: "npm test", questions: [], id } });
const CHOOSES: Partial<MuxActivity> & { state: string } = { state: "waiting", ask: { kind: "question", text: "Which database?", questions: [{ text: "Which database?", options: [{ label: "PostgreSQL" }, { label: "SQLite" }] }], id: "occ-2" } };
const ALLOW = { decision: "allow-once", reason: "The task runs the tests" };

const SAY = { id: "say", type: "agent.prompt", config: { text: "Run the tests" } };
const WAIT = { id: "next", type: "agent.wait", config: { questions: { by: "ai" } }, timeoutMs: 30 * MINUTE };
const TASK = { id: "next", type: "agent.task", config: { text: "Run the tests", questions: { by: "ai" } }, timeoutMs: 30 * MINUTE };

type What = "run" | "organization";
const BOTH = ["run", "organization"] as const;

async function pauseBy(what: What, h: WaitHarness, runId: string): Promise<void> {
  if (what === "run") await h.pause(runId);
  else await h.pauseAll();
}
async function goOn(what: What, h: WaitHarness, runId: string): Promise<void> {
  if (what === "run") await h.resume(runId);
  else await h.resumeAll();
}
const at = async (h: WaitHarness, runId: string, nodeId = "next"): Promise<string> => {
  const step = await h.step(runId, nodeId);
  return [step?.status, step?.code ?? step?.branch].filter(Boolean).join(" ");
};
const decided = async (h: WaitHarness, runId: string): Promise<unknown[]> => {
  const output = (await h.step(runId, "next"))?.output as { decisions?: Json[]; desk?: { decisions: Json[] } } | null;
  return (output?.decisions ?? output?.desk?.decisions ?? []).map((entry) => [entry.by, entry.why ?? entry.answer]);
};

/** The CLI works on what the run sent it. */
async function working(node: Json, after: Json[] = [], extra: Array<[string, string, string]> = []): Promise<{ h: WaitHarness; runId: string }> {
  const h = await waitHarness({ judge: true });
  const runId = await h.start(waitFlow(node === TASK ? [TASK] : [SAY, node], extra, after));
  await h.deliver();
  await h.beat(busy);
  return { h, runId };
}

describe("a question of the CLI while the run is paused", () => {
  for (const what of BOTH) {
    for (const node of [WAIT, TASK]) {
      it(`[TC-PDAUTO-457] ${node.type}: one that comes in a pause of the ${what} is judged and answered after it, once`, async () => {
        const { h, runId } = await working(node);
        await pauseBy(what, h, runId);
        for (let beat = 0; beat < 3; beat++) await h.beat(asks("occ-1"), 30_000);
        await h.restart();
        expect([await at(h, runId), h.judges.started, h.pressed]).toEqual(["waiting", 0, []]);
        await goOn(what, h, runId);
        await h.beat(asks("occ-1"));
        expect(h.judges.started).toBe(1);
        await h.judged(ALLOW);
        await h.deliver();
        expect(h.pressed).toEqual([{ act: "allow" }]);
        await h.beat(busy);
        await h.beat(idle);
        expect([await at(h, runId), await decided(h, runId)]).toEqual(["succeeded idle", [["ai", "allow once"]]]);
        expect((await h.step(runId, "next"))?.output).not.toHaveProperty("pausedSince");
      });
    }

    it(`[TC-PDAUTO-457] an answer the judge gives in a pause of the ${what} is kept, and goes in after it with no second judge`, async () => {
      const { h, runId } = await working(WAIT);
      await h.beat(asks("occ-1"));
      expect(h.judges.started).toBe(1);
      await pauseBy(what, h, runId);
      await h.judged(ALLOW);
      for (let beat = 0; beat < 3; beat++) await h.beat(asks("occ-1"), 30_000);
      await h.restart();
      expect([await at(h, runId), h.requests()]).toEqual(["waiting", ["done ok"]]);
      await goOn(what, h, runId);
      await h.beat(asks("occ-1"));
      expect(h.requests()).toEqual(["done ok", "sent"]);
      await h.deliver();
      await h.beat(busy);
      await h.beat(idle);
      expect([await at(h, runId), h.judges.started, h.pressed.length]).toEqual(["succeeded idle", 1, 1]);
      expect(await decided(h, runId)).toEqual([["ai", "allow once"]]);
    });

    it(`[TC-PDAUTO-457] one a person answers in a pause of the ${what} is not answered again, and the wait hears the turn end in the pause`, async () => {
      const { h, runId } = await working(WAIT);
      await h.beat(asks("occ-1"));
      await pauseBy(what, h, runId);
      await h.judged(ALLOW);
      await h.beat(asks("occ-1"), 30_000);
      await h.beat({ ...busy, humanAnswerAt: Math.floor(h.clock.now / 1000) + 1 });
      await h.beat(idle);
      expect([await at(h, runId), await decided(h, runId)]).toEqual(["succeeded idle", [["person", "moved"]]]);
      await goOn(what, h, runId);
      expect([h.requests(), h.pressed]).toEqual([["done ok"], []]);
    });
  }

  it("[TC-PDAUTO-457] the next question is judged anew when a person answered the one whose answer was kept", async () => {
    const { h, runId } = await working(WAIT);
    await h.beat(asks("occ-1"));
    await h.pause(runId);
    await h.judged(ALLOW);
    await h.beat(busy);
    await h.beat(asks("occ-2"));
    await h.resume(runId);
    expect([h.judges.started, h.requests()]).toEqual([2, ["done ok"]]);
    await h.judged({ decision: "refuse", text: "Not now", reason: "It was already run" });
    await h.deliver();
    expect(h.pressed).toHaveLength(1);
    expect(h.pressed[0]).toMatchObject({ act: "refuse" });
  });

  it("[TC-PDAUTO-457] one that waited for a place to run its judge asks none in the pause, and hears its session meanwhile", async () => {
    for (const [ask, answered] of [[asks("occ-1"), false], [asks("occ-1"), true], [CHOOSES, false]] as const) {
      const { h, runId } = await working(WAIT);
      const places = Array.from({ length: HOST_EXEC_CAPACITY }, (_, index) => `host:11111111-1111-4111-8111-111111111111:exec#${index}`);
      const other = { organizationId: "other", hostId: "11111111-1111-4111-8111-111111111111", kind: "flow" as const, holderId: "other", expiresAt: new Date(h.clock.now + 24 * 60 * MINUTE) };
      for (const resource of places) await h.slots.claim([{ resource, ...other }]);
      await h.beat(ask);
      expect([await at(h, runId), h.judges.started]).toEqual(["queued", 0]);
      await h.pause(runId);
      await h.slots.release("other");
      await h.pass(3 * 60 * MINUTE);
      await h.restart();
      expect([await at(h, runId), h.judges.started]).toEqual(["waiting", 0]);
      if (answered) {
        await h.beat(idle);
        expect(await at(h, runId)).toBe("succeeded idle");
        continue;
      }
      await h.beat(ask);
      await h.resume(runId);
      expect([await at(h, runId), h.judges.started]).toEqual(["waiting", 1]);
      // Taken up once before the pause and once after it, the question counts as one towards both of the desk's limits.
      const { desk } = (await h.step(runId, "next"))?.output as { desk: { judged: number; seen: Record<string, number> } };
      expect([desk.judged, ...Object.values(desk.seen)]).toEqual(ask === CHOOSES ? [1, 1] : [1]);
      if (ask === CHOOSES) continue;
      await h.judged(ALLOW);
      await h.deliver();
      expect(h.pressed).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-457] a refusal pdmux words itself waits for the end of the pause too", async () => {
    const { h, runId } = await working(WAIT);
    await h.beat(asks("occ-1"));
    await h.judged(ALLOW);
    await h.pause(runId);
    await h.refuse("ANSWER_PARTIAL", "The dialog shows only the end of the command");
    await h.beat(asks("occ-1"), 30_000);
    expect(h.requests()).toEqual(["done ok", "refused ANSWER_PARTIAL"]);
    await h.resume(runId);
    await h.deliver();
    expect(h.pressed).toHaveLength(1);
    expect(h.pressed[0]).toMatchObject({ act: "refuse" });
    expect([h.judges.started, await decided(h, runId)]).toEqual([1, [["pdmux", expect.any(String)]]]);
  });

  it("[TC-PDAUTO-457] the time it stood is not taken from the step, nor the time it did not stand given to it", async () => {
    const { h, runId } = await working(WAIT);
    await h.beat(busy, 10 * MINUTE);
    await h.pause(runId);
    await h.beat(asks("occ-1"));
    for (let hour = 0; hour < 5; hour++) await h.beat(asks("occ-1"), 60 * MINUTE);
    await h.restart();
    // A person answers, and the CLI goes on in the pause: from here the step's time runs again.
    await h.beat(busy);
    expect(await at(h, runId)).toBe("waiting");
    await h.beat(busy, 15 * MINUTE);
    expect(await at(h, runId)).toBe("waiting");
    await h.resume(runId);
    await h.beat(busy, 6 * MINUTE);
    expect(await at(h, runId)).toBe("failed WAIT_TIMEOUT");
  });
});

describe("a step in line for its judge's place", () => {
  for (const what of BOTH) {
    it(`[TC-PDAUTO-457] keeps the time it had left from the moment of the pause of the ${what}`, async () => {
      const { h, runId } = await working(WAIT);
      const other = { organizationId: "other", hostId: "11111111-1111-4111-8111-111111111111", kind: "flow" as const, holderId: "other", expiresAt: new Date(h.clock.now + 24 * 60 * MINUTE) };
      for (let place = 0; place < HOST_EXEC_CAPACITY; place++) await h.slots.claim([{ resource: `host:${other.hostId}:exec#${place}`, ...other }]);
      await h.beat(asks("occ-1"));
      const limit = (await h.step(runId, "next"))?.deadlineAt?.getTime() ?? 0;
      expect([await at(h, runId), limit > 0]).toEqual(["queued", true]);
      await pauseBy(what, h, runId);
      await h.pass(30_000);
      await goOn(what, h, runId);
      expect((await h.step(runId, "next"))?.deadlineAt?.getTime()).toBe(limit + 30_000);
    });
  }
});

describe("a cancel of a paused run", () => {
  it("[TC-PDAUTO-457] its clean-up is not held, also when a step stood at a question", async () => {
    const { h, runId } = await working(WAIT, [{ id: "tidy", type: "cleanup.start", config: {} }, { id: "check", type: "condition", config: { left: "a", op: "eq", right: "a" } }], [["tidy", "check", "success"]]);
    await h.pause(runId);
    await h.beat(asks("occ-1"), 30_000);
    expect(await h.cancel(runId)).toMatchObject({ status: "cancelled", cleanupStatus: "succeeded" });
    expect([await at(h, runId), await at(h, runId, "check"), h.judges.started]).toEqual(["cancelled RUN_ENDED", "succeeded true", 0]);
  });
});

describe("a pick while the run is paused", () => {
  for (const what of BOTH) {
    it(`[TC-PDAUTO-457] a session that comes free in a pause of the ${what} is left alone, and taken after it`, async () => {
      const h = await waitHarness();
      await h.beat(busy);
      const runId = await h.start(waitFlow([SAY]));
      expect(await at(h, runId, "pick")).toBe("waiting");
      await pauseBy(what, h, runId);
      for (let beat = 0; beat < 3; beat++) await h.beat(idle, 30_000);
      await h.restart();
      expect([await at(h, runId, "pick"), h.leases.size]).toEqual(["waiting", 0]);
      await goOn(what, h, runId);
      await h.beat(idle);
      expect([await at(h, runId, "pick"), h.leases.size]).toEqual(["succeeded", 1]);
    });
  }

  for (const what of BOTH) {
    it(`[TC-PDAUTO-457] a pick keeps the time it had left when the ${what} was paused`, async () => {
      const h = await waitHarness();
      await h.beat(busy);
      const flow = waitFlow([SAY]) as { nodes: Json[] };
      const runId = await h.start({ ...flow, nodes: flow.nodes.map((node) => (node.id === "pick" ? { ...node, timeoutMs: 10 * MINUTE } : node)) });
      await h.beat(busy, 4 * MINUTE);
      await pauseBy(what, h, runId);
      await h.beat(busy, 60 * MINUTE);
      await h.restart();
      await goOn(what, h, runId);
      await h.beat(busy, 5 * MINUTE);
      expect(await at(h, runId, "pick")).toBe("waiting");
      await h.beat(busy, 2 * MINUTE);
      expect(await at(h, runId, "pick")).toBe("failed NO_SESSION");
    });
  }
});

describe("a stop while the run is paused", () => {
  async function pause(what: What, h: StopHarness, runId: string): Promise<void> {
    if (what === "organization") await h.pauseAll();
    else await h.service.pauseRun(ORG, runId, OWNER, (await h.run(runId)).revision);
    await h.drain();
  }
  async function resume(what: What, h: StopHarness, runId: string): Promise<void> {
    if (what === "run") await h.service.resumeRun(ORG, runId, OWNER, (await h.run(runId)).revision);
    else await h.resumeAll();
    await h.drain();
  }
  /** The CLI works when the stop begins. */
  async function stopping(config: Json): Promise<{ h: StopHarness; runId: string }> {
    const h = await stopHarness();
    const runId = await h.start(stopFlow(config));
    h.cli.state = "busy";
    await h.report(1_000);
    return { h, runId };
  }

  for (const what of BOTH) {
    it(`[TC-PDAUTO-457] the exit command is not typed when the CLI comes to rest in a pause of the ${what}, and is after it`, async () => {
      const { h, runId } = await stopping({});
      await pause(what, h, runId);
      await h.report(5_000);
      h.cli.state = "idle";
      for (let look = 0; look < 3; look++) await h.report(5 * MINUTE);
      await h.restart();
      expect([(await h.step(runId)).status, h.submits]).toEqual(["waiting", []]);
      await resume(what, h, runId);
      await h.report();
      expect(h.submits.map((sent) => sent.action)).toEqual(["send"]);
      await h.agent();
      await h.report();
      expect([(await h.step(runId)).status, h.typed]).toEqual(["succeeded", ["/exit"]]);
    });

    it(`[TC-PDAUTO-457] a stop key that went in before a pause of the ${what} is heard, and the exit command waits for its end`, async () => {
      const { h, runId } = await stopping({ interrupt: true });
      expect(h.submits.map((sent) => sent.action)).toEqual(["interrupt"]);
      await pause(what, h, runId);
      await h.agent();
      for (let look = 0; look < 3; look++) await h.report(5 * MINUTE);
      await h.restart();
      expect([(await h.step(runId)).status, h.presses, h.typed]).toEqual(["waiting", 1, []]);
      await resume(what, h, runId);
      await h.report();
      await h.agent();
      await h.report();
      const step = await h.step(runId);
      expect([step.status, h.presses, h.typed]).toEqual(["succeeded", 1, ["/exit"]]);
      expect(step.output).toMatchObject({ interrupted: true, alreadyStopped: false });
      expect(step.output).not.toHaveProperty("pausedSince");
    });
  }

  for (const what of BOTH) {
    it(`[TC-PDAUTO-457] a stop keeps the time it had left from the moment of the pause of the ${what}, with no report of the session in it`, async () => {
      const { h, runId } = await stopping({});
      const limit = (await h.step(runId)).deadlineAt?.getTime() ?? 0;
      await pause(what, h, runId);
      await h.pass(10 * MINUTE);
      await resume(what, h, runId);
      expect((await h.step(runId)).deadlineAt?.getTime()).toBe(limit + 10 * MINUTE);
    });
  }

  it("[TC-PDAUTO-457] automation paused while the stop looks at its session holds the key it was about to send", async () => {
    const { h, runId } = await stopping({});
    h.meanwhile = async () => { h.fleet.paused = true; };
    h.cli.state = "idle";
    await h.report();
    expect([h.fleet.paused, (await h.step(runId)).status, h.submits]).toEqual([true, "waiting", []]);
    await resume("organization", h, runId);
    await h.report(5 * MINUTE);
    expect(h.submits.map((sent) => sent.action)).toEqual(["send"]);
  });

  it("[TC-PDAUTO-457] a stop whose exit command went in before the pause ends in it", async () => {
    const { h, runId } = await stopping({});
    h.cli.state = "idle";
    h.cli.onExit = "ends";
    await h.report();
    expect(h.submits.map((sent) => sent.action)).toEqual(["send"]);
    await pause("run", h, runId);
    await h.agent();
    await h.report();
    expect([(await h.step(runId)).status, (await h.run(runId)).status]).toEqual(["succeeded", "paused"]);
  });

  it("[TC-PDAUTO-457] nothing is typed after the pause into a CLI a person ended in it", async () => {
    const { h, runId } = await stopping({});
    await pause("run", h, runId);
    h.cli.state = "shell";
    await h.report(5 * MINUTE);
    await resume("run", h, runId);
    await h.report();
    const step = await h.step(runId);
    expect([step.status, step.output, h.submits]).toEqual(["succeeded", expect.objectContaining({ alreadyStopped: true }), []]);
  });
});
