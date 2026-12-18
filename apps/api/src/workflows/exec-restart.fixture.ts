import { afterAll, afterEach } from "bun:test";

import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns } from "./engine-run.fixture";
import { engineHarness, HOST, type EngineHarness } from "./engine.fixture";
import { dropSchema } from "./issue-flow.fixture";

/** What the specs of a command that ran across a server restart share. */
export const OTHER_HOST = "22222222-2222-4222-8222-222222222222";

const open: EngineHarness[] = [];
/** A harness that is closed after the test; call once in the spec file's body to register the clean-up. */
export function restartHarnesses(): () => Promise<EngineHarness> {
  afterEach(async () => {
    for (const one of open.splice(0)) await one.close();
    await cleanEngineRuns();
  });
  afterAll(dropSchema);
  return async () => {
    const made = await engineHarness();
    open.push(made);
    return made;
  };
}

export const commandIdOf = (h: EngineHarness, index: number): string => {
  const id = h.execs[index]?.commandId;
  if (!id) throw new Error(`Command ${index} was sent without the step's id`);
  return id;
};

/** The server started again while command `index` ran: its waiter is gone, and the agent's result comes in on its own. */
export async function afterRestart(h: EngineHarness, index: number, result: Partial<ExecResult>, hostId = HOST): Promise<boolean> {
  h.loseQueue();
  const taken = await h.engine.takeExecResult(hostId, { commandId: commandIdOf(h, index), exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...result } as ExecResult);
  await h.drain();
  return taken;
}
