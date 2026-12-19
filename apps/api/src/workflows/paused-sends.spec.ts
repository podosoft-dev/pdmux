import { afterAll, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";

/** A step that waits and has sent nothing types nothing into its session while its run, or the organization's automation, is paused. */

type Json = Record<string, unknown>;

afterAll(closeDatabase);

const MINUTE = 60_000;
const busy: Partial<MuxActivity> & { state: string } = { state: "busy" };
const idle: Partial<MuxActivity> & { state: string } = { state: "idle", ended: "stop" };
const FIRST = { id: "say", type: "agent.prompt", config: { text: "Review the change" } };
const WAIT = { id: "wait", type: "agent.wait", config: {}, timeoutMs: 10 * MINUTE };
const PROMPT = { id: "next", type: "agent.prompt", config: { text: "Commit the fix" }, timeoutMs: 10 * MINUTE };
const TASK = {
  id: "next", type: "agent.task", timeoutMs: 10 * MINUTE,
  config: { text: "Commit the fix. Write DONE into {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }], nudges: 1 },
};
const START = { id: "next", type: "agent.start", config: { program: "claude" } };

const made = async (nodes: Json[]): Promise<{ h: WaitHarness; runId: string }> => {
  const h = await waitHarness();
  return { h, runId: await h.start(waitFlow(nodes)) };
};
const at = async (h: WaitHarness, runId: string, nodeId = "next"): Promise<string> => {
  const step = await h.step(runId, nodeId);
  return [step?.status, step?.code].filter(Boolean).join(" ");
};

/** `next` was refused because the CLI woke by itself, so it waits to go out once more. */
async function refused(next: Json): Promise<{ h: WaitHarness; runId: string }> {
  const { h, runId } = await made([FIRST, WAIT, next]);
  await h.deliver();
  await h.beat(busy);
  await h.beat(idle);
  h.turnsTo("busy");
  await h.deliver();
  expect([await at(h, runId), h.requests()]).toEqual(["waiting", ["done ok", "refused NOT_READY"]]);
  return { h, runId };
}

async function pauseBy(what: "run" | "organization", h: WaitHarness, runId: string): Promise<void> {
  if (what === "run") await h.pause(runId);
  else h.fleet.paused = true;
}
async function goOn(what: "run" | "organization", h: WaitHarness, runId: string): Promise<void> {
  h.fleet.paused = false;
  if (what === "run") await h.resume(runId);
}

describe("a paused run types nothing into a session", () => {
  for (const what of ["run", "organization"] as const) {
    for (const next of [PROMPT, TASK]) {
      it(`[TC-PDAUTO-445] ${next.type}: what waits to be sent again stays here while the ${what} is paused, and goes out once after it`, async () => {
        const { h, runId } = await refused(next);
        await pauseBy(what, h, runId);
        for (let beat = 0; beat < 3; beat++) await h.beat(idle, 30_000);
        expect([await at(h, runId), h.requests().length]).toEqual(["waiting", 2]);
        await h.restart();
        await h.beat(idle, 30_000);
        expect(h.requests()).toHaveLength(2);
        await goOn(what, h, runId);
        await h.beat(idle, 30_000);
        expect(h.requests()).toEqual(["done ok", "refused NOT_READY", "sent"]);
        await h.deliver();
        expect(h.typed.at(-1)).toStartWith("Commit the fix");
        expect((await h.step(runId, "next"))?.output).not.toHaveProperty("pausedSince");
      });
    }

    it(`[TC-PDAUTO-445] agent.start: a host that has time again starts no CLI while the ${what} is paused`, async () => {
      const h = await waitHarness();
      h.load.cpuPct = 99;
      const runId = await h.start(waitFlow([START]));
      expect((await h.step(runId, "next"))?.output).toEqual({ heldFor: "cpu" });
      await pauseBy(what, h, runId);
      h.load.cpuPct = 5;
      for (let look = 0; look < 3; look++) await h.pass(30_000);
      await h.restart();
      expect([await at(h, runId), h.requests()]).toEqual(["waiting", []]);
      await goOn(what, h, runId);
      await h.pass(2 * MINUTE);
      await h.restart();
      expect(h.requests()).toEqual(["sent"]);
    });
  }

  it("[TC-PDAUTO-445] a task's reminder is not sent when its turn ends in the pause", async () => {
    const { h, runId } = await made([TASK]);
    await h.deliver();
    await h.beat(busy);
    await h.pause(runId);
    await h.beat(idle);
    await h.beat(idle, 30_000);
    expect([await at(h, runId), h.requests()]).toEqual(["waiting", ["done ok"]]);
    await h.resume(runId);
    expect(h.requests()).toEqual(["done ok", "sent"]);
    await h.deliver();
    expect((await h.step(runId, "next"))?.output).toMatchObject({ phase: "turn", nudges: 1 });
  });

  it("[TC-PDAUTO-445] a request that had left before the pause is still heard, and nothing follows it", async () => {
    const { h, runId } = await made([FIRST, { ...PROMPT, id: "next" }]);
    await h.pause(runId);
    await h.deliver();
    await h.beat(idle, 30_000);
    expect([await at(h, runId, "say"), h.requests()]).toEqual(["succeeded", ["done ok"]]);
    await h.resume(runId);
    expect(h.requests()).toEqual(["done ok", "sent"]);
  });
});

describe("the time of a pause is not taken from the wait", () => {
  it("[TC-PDAUTO-445] a prompt that waits to go out again keeps what was left of its time, and no more", async () => {
    const { h, runId } = await refused(PROMPT);
    await h.beat(busy, 4 * MINUTE);
    await h.pause(runId);
    await h.pass(5 * 60 * MINUTE);
    await h.restart();
    expect(await at(h, runId)).toBe("waiting");
    await h.resume(runId);
    await h.beat(busy, 5 * MINUTE);
    expect(await at(h, runId)).toBe("waiting");
    await h.beat(busy, 2 * MINUTE);
    expect(await at(h, runId)).toBe("failed NOT_READY");
  });

  it("[TC-PDAUTO-445] a start held back by a busy host keeps what was left of its quarter of an hour, through two pauses", async () => {
    const h = await waitHarness();
    h.load.cpuPct = 99;
    const runId = await h.start(waitFlow([START]));
    for (let pause = 0; pause < 2; pause++) {
      await h.pass(5 * MINUTE);
      await h.pause(runId);
      await h.pass(60 * MINUTE);
      await h.resume(runId);
    }
    await h.pass(4 * MINUTE);
    expect(await at(h, runId)).toBe("waiting");
    await h.pass(2 * MINUTE);
    expect(await at(h, runId)).toBe("failed HOST_BUSY");
    expect(h.requests()).toEqual([]);
  });
});
