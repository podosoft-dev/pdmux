import { describe, expect, it, setDefaultTimeout } from "bun:test";

import type { ExecResult } from "@pdmux/protocol";

import { engineFlow, HOST } from "./engine.fixture";
import { restartHarnesses } from "./exec-restart.fixture";

/**
 * A command's answer that no caller waited for is taken by the step whose `dispatchId` is its id. A session step keeps
 * its dispatch's id in the same column, so an agent that answers a "command" with that id must not write over it.
 */

setDefaultTimeout(20_000);
const harness = restartHarnesses();

const forged = (commandId: string): ExecResult => ({ commandId, exitCode: 0, stdout: "forged\n", stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as ExecResult;

const PICK = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };

describe("[TC-PDAUTO-287] a command result is taken only by a step that sends commands", () => {
  it.each([
    ["agent.prompt", { id: "step", type: "agent.prompt", config: { text: "Make the tests pass" } }],
    ["agent.task", { id: "step", type: "agent.task", config: { text: "Make the tests pass" } }],
  ])("[TC-PDAUTO-287] a result naming an %s step's session dispatch is not taken, and the step stays as it was", async (_type, node) => {
    const h = await harness();
    const { runId } = await h.start(engineFlow([PICK, node], [["start", "pick"], ["pick", "step"]]));
    const before = (await h.steps(runId)).get("step")!;
    expect(before.dispatchId).toBe(h.submits.at(-1)!.id);
    expect(await h.engine.takeExecResult(HOST, forged(before.dispatchId!))).toBe(false);
    await h.drain();
    const after = (await h.steps(runId)).get("step")!;
    expect([after.status, after.dispatchId, after.output]).toEqual([before.status, before.dispatchId, before.output]);
    expect(h.execs).toHaveLength(0);
  });
});
