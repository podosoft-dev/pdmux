import { afterEach, describe, expect, it } from "bun:test";

import { sameSession } from "../automation/same-session";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import type { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/** What a run that goes on after it ended takes back: the session it had, and not one that has its number by now. */

const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const pat = { id: "owner", name: "Owner", via: "web", by: "person" } as const;
const SECOND = "Now commit it";

afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

/** A run whose second prompt its host refused, so it ended failed and let its session go. */
async function failed(): Promise<{ h: HeldSession; run: WorkflowRun; stepId: string }> {
  const h = await heldSession();
  h.refuses.push(SECOND);
  const run = await h.start(flow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
      { id: "second", type: "agent.prompt", config: { text: SECOND } },
    ],
    [["start", "pick"], ["pick", "first"], ["first", "second"]], { name: "Fix" },
  ));
  h.refuses.length = 0;
  expect(run.status).toBe("failed");
  return { h, run, stepId: (await h.steps(run.id)).get("second")!.id };
}

/** tmux ends with its sessions, and its next server numbers a session of a person's `$1`. */
async function tmuxRestarts(h: HeldSession): Promise<void> {
  h.clock.now += 60_000;
  await h.dispatches.noteHeartbeat(HOST, []);
  h.clock.now += 60_000;
  await h.beat({ state: "idle", since: h.seconds() });
}

async function answerOf(work: Promise<unknown>): Promise<{ code: string; message: string; details?: unknown }> {
  try {
    await work;
  } catch (error: unknown) {
    if (error instanceof AppException) return { code: error.code, message: error.message, details: error.details };
    throw error;
  }
  return { code: "accepted", message: "" };
}

describe("[TC-PDAUTO-539] a run does not take back a tmux session that may be another one by now", () => {
  const ways: [string, (h: HeldSession, run: WorkflowRun, stepId: string) => Promise<unknown>][] = [
    ["a retry", (h, run, stepId) => h.service.retryStep(ORG, run.id, stepId, OWNER, run.revision, [])],
    ["a continue", (h, run) => h.service.continueRun(ORG, run.id, OWNER, { nodeId: "second", confirm: true })],
  ];

  it.each(ways)("[TC-PDAUTO-539] %s after tmux restarted types nothing, holds nothing, and says what to do", async (_name, goOn) => {
    const { h, run, stepId } = await failed();
    const before = h.prompts().length;
    await tmuxRestarts(h);
    // Automated input goes into it by the default, so nothing else would have refused the run.
    expect(await h.dispatches.switches(ORG, HOST, SESSION)).toMatchObject({ enabled: true, enabledFrom: "organization" });
    const refused = await answerOf(goOn(h, run, stepId));
    await h.settleAll();
    expect(refused).toMatchObject({ code: "SESSION_MAY_BE_ANOTHER", details: { nodeId: "pick" } });
    expect(refused.message).toContain("switch automated input off and on again in its pane menu");
    expect(refused.message).toContain("start a new run");
    expect([h.prompts().length, (await h.run(run.id)).status]).toEqual([before, "failed"]);
    // Nobody holds it: the next one who asks gets it.
    expect((await h.dispatches.lease(ORG, HOST, SESSION, pat)).leaseId).toBeString();
  });

  it.each(ways)("[TC-PDAUTO-539] %s goes on in a session a person switched on, as before", async (_name, goOn) => {
    for (const restarted of [false, true]) {
      const { h, run, stepId } = await failed();
      if (restarted) {
        await tmuxRestarts(h);
        await h.dispatches.setEnabled(ORG, HOST, SESSION, true, pat);
      }
      expect([restarted, (await answerOf(goOn(h, run, stepId))).code]).toEqual([restarted, "accepted"]);
      await h.settleAll();
      expect([restarted, h.prompts().at(-1), h.prompts().filter((text) => text === SECOND).length]).toEqual([restarted, SECOND, 2]);
    }
  });

  it.each(ways)("[TC-PDAUTO-576] %s goes on in a session a key switched on by its name, as in one a person did", async (_name, goOn) => {
    const { h, run, stepId } = await failed();
    await tmuxRestarts(h);
    await h.dispatches.setEnabled(ORG, HOST, SESSION, true, { id: "owner", name: "ci", by: "key" });
    expect((await answerOf(goOn(h, run, stepId))).code).toBe("accepted");
    await h.settleAll();
    expect([h.prompts().at(-1), h.prompts().filter((text) => text === SECOND).length]).toEqual([SECOND, 2]);
  });

  it("[TC-PDAUTO-539] the same creation time is proof, another one is proof of the opposite, and one that is missing proves nothing", () => {
    const at = 1_797_600_000;
    const tmux = (held: number | null, now: number | null, enabledFrom: "session" | "organization" | undefined): boolean =>
      sameSession({ backend: "tmux", createdAt: held }, { createdAt: now, enabledFrom });
    expect([tmux(at, at, "organization"), tmux(at, at + 1, "session")]).toEqual([true, false]);
    for (const [held, now] of [[null, at], [at, null], [null, null]] as const) {
      expect([tmux(held, now, "organization"), tmux(held, now, undefined), tmux(held, now, "session")]).toEqual([false, false, true]);
    }
    // A native session's key is never used again.
    expect(sameSession({ backend: "native", createdAt: null }, { createdAt: null, enabledFrom: "organization" })).toBe(true);
  });
});
