import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { HOST_EXEC_CAPACITY } from "./workflow-engine";

/**
 * The clean-up of a run that ends while the organization's automation is paused: its steps wait for the end of the pause
 * as every step does, and the clean-up's one time limit stands still meanwhile.
 */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const MINUTE = 60_000;

/** A run under way in its session; what it leaves is taken away by two commands after it. */
const tidied = (config: Json = {}): Json => flow(
  [
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
    { id: "say", type: "agent.prompt", config: { text: "Build it" } },
    { id: "tidy", type: "cleanup.start", config },
    { id: "stop", type: "host.exec", config: { hostId: HOST, command: "stop-it" } },
    { id: "remove", type: "host.exec", config: { hostId: HOST, command: "remove-it" } },
  ],
  [["start", "pick"], ["pick", "say"], ["tidy", "stop"], ["stop", "remove"]],
);

async function under(config?: Json): Promise<{ h: HeldSession; runId: string }> {
  const h = await heldSession();
  h.host.silent = true;
  const { id: runId } = await h.start(tidied(config));
  return { h, runId };
}
async function cancel(h: HeldSession, runId: string): Promise<void> {
  const run = await h.run(runId);
  await h.engine.cancel(run, OWNER, run.revision);
  await h.settleAll();
}
async function automation(h: HeldSession, on: boolean): Promise<void> {
  h.fleet.paused = !on;
  await (on ? h.engine.automationResumed(ORG) : h.engine.automationPaused(ORG));
  await h.settleAll();
}
/** Time goes by with the sweeps of every five minutes. */
async function later(h: HeldSession, minutes: number): Promise<void> {
  for (let passed = 0; passed < minutes; passed += 5) {
    h.clock.now += 5 * MINUTE;
    await h.sweep();
    await h.settleAll();
  }
}
const commands = (h: HeldSession): unknown[] => h.out.filter((one) => one.kind === "exec").map((one) => (one.what as Json).command);
const state = async (h: HeldSession, runId: string): Promise<unknown[]> => {
  const steps = await h.steps(runId);
  return [(await h.run(runId)).cleanupStatus, steps.get("stop")?.status, steps.get("stop")?.code ?? null];
};

describe("a clean-up while the organization's automation is paused", () => {
  it("[TC-PDAUTO-467] of a run cancelled in the pause waits for its end, whatever its limit, and runs once after it", async () => {
    const { h, runId } = await under();
    await automation(h, false);
    await cancel(h, runId);
    await later(h, 60);
    expect([await state(h, runId), commands(h)]).toEqual([["running", "queued", null], []]);
    await automation(h, true);
    expect([await state(h, runId), commands(h)]).toEqual([["succeeded", "succeeded", null], ["stop-it", "remove-it"]]);
    expect([(await h.run(runId)).status, (await h.steps(runId)).get("tidy")?.output]).toEqual(["cancelled", { status: "cancelled", code: "CANCELLED", message: expect.any(String), nodeId: null, giveBackReason: "never-held" }]);
  });

  it("[TC-PDAUTO-467] its steps look at once after the pause: a limit shorter than the sweeper's round is not over first", async () => {
    const { h, runId } = await under({ timeoutSec: 30 });
    await automation(h, false);
    await cancel(h, runId);
    h.clock.now += 45_000;
    await h.settleAll();
    await automation(h, true);
    expect([await state(h, runId), commands(h).length]).toEqual([["succeeded", "succeeded", null], 2]);
  });

  it("[TC-PDAUTO-467] one that had begun keeps what was left of its limit, through two pauses, and no more", async () => {
    const { h, runId } = await under();
    // Every place for a command on the host is taken, so the clean-up's first step waits in line.
    for (let place = 0; place < HOST_EXEC_CAPACITY; place++) {
      await h.slots.claim([{ resource: `host:${HOST}:exec#${place}`, organizationId: "other", hostId: HOST, kind: "flow", holderId: "other", expiresAt: new Date(h.clock.now + 24 * 60 * MINUTE) }]);
    }
    await cancel(h, runId);
    const begun = h.clock.now;
    expect((await h.run(runId)).cleanupDeadlineAt?.getTime()).toBe(begun + 5 * MINUTE);
    for (let pause = 0; pause < 2; pause++) {
      h.clock.now += MINUTE;
      await automation(h, false);
      await later(h, 30);
      await automation(h, true);
    }
    expect([(await h.run(runId)).cleanupDeadlineAt?.getTime(), await state(h, runId)]).toEqual([begun + 65 * MINUTE, ["running", "queued", null]]);
    h.clock.now = begun + 65 * MINUTE - 1_000;
    await h.sweep();
    await h.settleAll();
    expect((await h.run(runId)).cleanupStatus).toBe("running");
    h.clock.now += 1_000;
    await h.sweep();
    await h.settleAll();
    expect([await state(h, runId), commands(h)]).toEqual([["timed-out", "cancelled", "CLEANUP_TIMED_OUT"], []]);
  });

  it("[TC-PDAUTO-467] a command of it that was under way ends in the pause, past the limit, and the next one waits for its end", async () => {
    const sent: string[] = [];
    const answers: Array<() => void> = [];
    const h = await heldSession({
      exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((done) => {
        sent.push(input.command);
        answers.push(() => done({ commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as unknown as ExecResult));
      }) },
    });
    h.held = true;
    const answer = async (): Promise<void> => {
      answers.at(-1)!();
      for (let quiet = 0; quiet < 5; quiet++) {
        await Bun.sleep(2);
        await h.settleAll();
      }
    };
    h.host.silent = true;
    const { id: runId } = await h.start(tidied({ timeoutSec: 30 }));
    await cancel(h, runId);
    h.clock.now += 10_000;
    await automation(h, false);
    h.clock.now += 40_000;
    await answer();
    const steps = await h.steps(runId);
    expect([await state(h, runId), steps.get("remove")?.status, sent]).toEqual([["running", "succeeded", null], "queued", ["stop-it"]]);
    await automation(h, true);
    h.clock.now += 19_000;
    await answer();
    expect([(await h.run(runId)).cleanupStatus, sent]).toEqual(["succeeded", ["stop-it", "remove-it"]]);
  });
});
