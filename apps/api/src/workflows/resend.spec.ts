import { afterAll, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { RESEND_SETTLE_MS } from "./resend";
import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";

/**
 * The prompt after a wait, refused because the CLI had begun to work again by itself. Reported from a
 * run of agent 0.1.49 and Claude Code 2.1.348 (2026-12-16): the turn ended at 11:52:16.66 with two
 * subagents at work, the wait ended `idle` at 11:52:17.3, the next step's prompt went out at 11:52:17.5
 * and was refused as busy, and the first subagent's result woke the CLI at 11:52:46.
 */

type Json = Record<string, unknown>;
type Activity = Partial<MuxActivity> & { state: string };

afterAll(closeDatabase);

const busy: Activity = { state: "busy" };
/** The turn ended with this left running; no count is an agent that does not report it, as 0.1.49. */
const idle = (agents?: number, more: Partial<MuxActivity> = {}): Activity => ({ state: "idle", ended: "stop", ...(agents === undefined ? {} : { background: { agents, others: 0 } }), ...more });

const TEN_MINUTES = 600_000;
const FIRST = { id: "say", type: "agent.prompt", config: { text: "Review the change with two subagents" } };
const WAIT = { id: "wait", type: "agent.wait", config: {}, timeoutMs: TEN_MINUTES };
const PROMPT_NEXT = { id: "next", type: "agent.prompt", config: { text: "Commit the fix" }, timeoutMs: TEN_MINUTES };
const TASK_NEXT = {
  id: "next", type: "agent.task", timeoutMs: TEN_MINUTES,
  config: { text: "Commit the fix. Write DONE on the first line of {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }], nudges: 1 },
};
const BUSY = "The session is busy; a prompt goes only to an AI CLI that is idle";

interface Flow {
  h: WaitHarness;
  runId: string;
  /** A step as `status branch`, or `status code` when it failed. */
  at: (nodeId?: string) => Promise<string>;
}

async function flow(nodes: Json[], extra: Array<[string, string, string]> = [], after: Json[] = []): Promise<Flow> {
  const h = await waitHarness();
  const runId = await h.start(waitFlow(nodes, extra, after));
  const at = async (nodeId = "next"): Promise<string> => {
    const step = await h.step(runId, nodeId);
    return [step?.status, step?.branch ?? step?.code].filter(Boolean).join(" ");
  };
  return { h, runId, at };
}

/** The first prompt ran, the wait ended on what an agent that does not count reports, and `next` is sent into a CLI that has gone on to `state`. */
async function refused(next: Json, state = "busy"): Promise<Flow> {
  const made = await flow([FIRST, WAIT, next]);
  await made.h.deliver();
  await made.h.beat(busy);
  await made.h.beat(idle());
  expect(await made.at("wait")).toBe("succeeded idle");
  made.h.turnsTo(state);
  await made.h.deliver();
  return made;
}

describe("[TC-PDAUTO-198] the reported run: the task after the wait goes out once both subagents have ended", () => {
  it("[TC-PDAUTO-198] with the steps as they were saved, nothing is sent while one works, and nothing is refused", async () => {
    const { h, runId, at } = await flow([FIRST, { ...WAIT, config: { session: "pick" } }, TASK_NEXT]);
    await h.deliver();
    await h.beat(busy);
    await h.beat(idle(2), 650);
    // A subagent calls a tool in the same second.
    h.turnsTo("busy");
    expect([await at("wait"), h.requests()]).toEqual(["waiting", ["done ok"]]);
    for (const left of [2, 1]) {
      await h.beat(busy, 29_000);
      await h.beat(idle(left), 60_000);
    }
    expect([await at("wait"), h.requests()]).toEqual(["waiting", ["done ok"]]);
    await h.beat(busy);
    await h.beat(idle(0));
    expect(await at("wait")).toBe("succeeded idle");
    await h.deliver();
    expect(h.requests()).toEqual(["done ok", "done ok"]);
    await h.beat(busy);
    h.files.set(`.cache/pdmux-tasks/${runId}/next-p0-a0.txt`, "DONE\n");
    await h.beat(idle(0));
    expect(await at()).toBe("succeeded done");
  });
});

describe("[TC-PDAUTO-199] a prompt refused because the CLI woke by itself goes out once more when it is idle again", () => {
  for (const [name, next, delivered] of [["agent.prompt", PROMPT_NEXT, "succeeded"], ["agent.task", TASK_NEXT, "waiting"]] as const) {
    it(`[TC-PDAUTO-199] ${name}: nothing was typed, the step waits, and the second prompt is the only one typed`, async () => {
      const { h, at } = await refused(next);
      expect([await at(), h.requests()]).toEqual(["waiting", ["done ok", "refused NOT_READY"]]);
      await h.beat(busy, 30_000);
      for (const state of ["waiting", "draft"]) await h.beat({ state });
      expect(h.requests()).toHaveLength(2);
      await h.beat(idle());
      expect(h.requests()).toEqual(["done ok", "refused NOT_READY", "sent"]);
      await h.deliver();
      expect(await at()).toBe(delivered);
      expect(h.typed).toHaveLength(2);
      expect(h.typed[1]).toStartWith("Commit the fix");
      await h.beat(busy);
      await h.beat(busy, 30_000);
      expect(h.requests()).toHaveLength(3);
    });

    it(`[TC-PDAUTO-199] ${name}: a second refusal fails the step`, async () => {
      const { h, runId, at } = await refused(next);
      await h.beat(idle(), 30_000);
      h.turnsTo("busy");
      await h.deliver();
      expect(await at()).toBe("failed NOT_READY");
      expect((await h.step(runId, "next"))?.message).toBe(BUSY);
      await h.beat(idle(), 30_000);
      expect([h.requests().length, h.typed.length]).toEqual([3, 1]);
    });

    it(`[TC-PDAUTO-199] ${name}: the step's own time limit ends the wait with NOT_READY`, async () => {
      const { h, runId, at } = await refused(next);
      await h.beat(busy, TEN_MINUTES - 60_000);
      expect(await at()).toBe("waiting");
      await h.pass(120_000);
      expect(await at()).toBe("failed NOT_READY");
      expect((await h.step(runId, "next"))?.message).toBe(BUSY);
      expect(h.requests()).toHaveLength(2);
    });

    it(`[TC-PDAUTO-199] ${name}: a server that restarts in between sends once`, async () => {
      const { h, at } = await refused(next);
      await h.restart();
      await h.pass(60_000);
      expect([await at(), h.requests().length]).toEqual(["waiting", 2]);
      await h.beat(idle());
      expect(h.requests()).toHaveLength(3);
      await h.restart();
      await h.beat(idle(), 30_000);
      expect(h.requests()).toHaveLength(3);
      h.turnsTo("busy");
      await h.deliver();
      await h.restart();
      await h.beat(idle(), 30_000);
      expect([await at(), h.requests().length]).toEqual(["failed NOT_READY", 3]);
    });
  }

  it("[TC-PDAUTO-199] an idle from before the refusal is not believed: only a report well after it", async () => {
    const { h } = await refused(PROMPT_NEXT);
    await h.beat(idle(), 1_000);
    await h.beat(idle(), RESEND_SETTLE_MS - 2_000);
    expect(h.requests()).toHaveLength(2);
    await h.beat(idle(), 2_000);
    expect(h.requests()).toHaveLength(3);
  });

  it("[TC-PDAUTO-199] the idle it waits for is one without subagents, unless the wait said none", async () => {
    for (const [config, after] of [[{}, 2], [{ waitBackground: "none" }, 3]] as const) {
      const { h } = await flow([FIRST, { ...WAIT, config }, PROMPT_NEXT]);
      await h.deliver();
      await h.beat(busy);
      await h.beat(idle(0));
      h.turnsTo("busy");
      await h.deliver();
      await h.beat(idle(1), 30_000);
      expect(h.requests()).toHaveLength(after);
      if (after === 3) continue;
      await h.beat(idle(0));
      expect(h.requests()).toHaveLength(3);
    }
  });

  it("[TC-PDAUTO-199] a task's reminder is sent once more too, after the turn the task itself waited for", async () => {
    const { h, runId, at } = await flow([TASK_NEXT]);
    await h.deliver();
    await h.beat(busy);
    await h.beat(idle());
    h.turnsTo("busy");
    await h.deliver();
    expect([await at(), h.requests()]).toEqual(["waiting", ["done ok", "refused NOT_READY"]]);
    await h.beat(idle(), 30_000);
    await h.deliver();
    expect(h.requests()).toEqual(["done ok", "refused NOT_READY", "done ok"]);
    expect((await h.step(runId, "next"))?.output).toMatchObject({ phase: "turn", nudges: 1 });
    expect((await h.step(runId, "next"))?.output).not.toHaveProperty("resend");
  });
});

describe("[TC-PDAUTO-200] every other refusal fails the step at once, as it did", () => {
  /** The step failed on the refusal, and no later idle sends anything. */
  async function over({ h, runId, at }: Flow, state: string): Promise<void> {
    expect(await at()).toBe("failed NOT_READY");
    expect((await h.step(runId, "next"))?.message).toBe(BUSY.replace("busy", state));
    const before = h.requests().length;
    await h.beat(idle(), 30_000);
    expect(h.requests()).toHaveLength(before);
  }

  for (const [name, next] of [["agent.prompt", PROMPT_NEXT], ["agent.task", TASK_NEXT]] as const) {
    it(`[TC-PDAUTO-200] ${name}: a session the run never waited for`, async () => {
      const made = await flow([next]);
      made.h.turnsTo("busy");
      await made.h.deliver();
      await over(made, "busy");
    });

    it(`[TC-PDAUTO-200] ${name}: a session the run sent a prompt to since it waited`, async () => {
      const made = await flow([FIRST, WAIT, { ...FIRST, id: "more" }, next]);
      await made.h.deliver();
      await made.h.beat(busy);
      await made.h.beat(idle());
      await made.h.deliver();
      expect(await made.at("more")).toBe("succeeded");
      made.h.turnsTo("busy");
      await made.h.deliver();
      await over(made, "busy");
    });

    it(`[TC-PDAUTO-200] ${name}: the run's wait ended on a question, not on the end of the turn`, async () => {
      const made = await flow([FIRST, WAIT], [["wait", "next", "waiting"]], [next]);
      await made.h.deliver();
      await made.h.beat(busy);
      await made.h.beat({ state: "waiting" });
      expect(await made.at("wait")).toBe("succeeded waiting");
      made.h.turnsTo("busy");
      await made.h.deliver();
      await over(made, "busy");
    });

    it(`[TC-PDAUTO-200] ${name}: another run waited, and this one took the step over`, async () => {
      const made = await flow([FIRST, WAIT, next]);
      await made.h.deliver();
      await made.h.beat(busy);
      await made.h.beat(idle());
      await made.h.carried(made.runId, "wait");
      made.h.turnsTo("busy");
      await made.h.deliver();
      await over(made, "busy");
    });

    it(`[TC-PDAUTO-200] ${name}: the run gave the session back and picked it again`, async () => {
      const on = (node: Json, session: string): Json => ({ ...node, config: { ...(node.config as Json), session } });
      const made = await flow([on(FIRST, "pick"), on(WAIT, "pick"), { id: "back", type: "lease.release", config: { session: "pick" } }, { id: "again", type: "session.pick", config: { want: "idle", program: "claude" } }, on(next, "again")]);
      await made.h.deliver();
      await made.h.beat(busy);
      await made.h.beat(idle());
      expect(await made.at("again")).toBe("succeeded");
      made.h.turnsTo("busy");
      await made.h.deliver();
      await over(made, "busy");
    });

    for (const state of ["waiting", "draft"]) {
      it(`[TC-PDAUTO-200] ${name}: the CLI shows ${state}`, async () => {
        await over(await refused(next, state), state);
      });
    }

    it(`[TC-PDAUTO-200] ${name}: text somebody left in the box meanwhile stops it, also when no report says who typed`, async () => {
      const { h, at } = await refused(next);
      // Typed at a tmux client of the host: the reports never carry `humanInputAt`, so the prompt is sent once more.
      await h.beat(idle(), 12_000);
      expect(h.requests()).toEqual(["done ok", "refused NOT_READY", "sent"]);
      h.turnsTo("draft");
      await h.deliver();
      expect([h.typed.length, await at()]).toEqual([1, "failed NOT_READY"]);
      await h.beat(idle(), 30_000);
      expect(h.requests()).toHaveLength(3);
    });

    it(`[TC-PDAUTO-200] ${name}: a person who typed has the session`, async () => {
      const { h, at } = await refused(next);
      await h.beat({ state: "busy", humanInputAt: Math.floor(h.clock.now / 1000) });
      expect(await at()).toBe("failed NOT_READY");
      await h.beat(idle(), 30_000);
      expect(h.requests()).toHaveLength(2);
    });
  }
});
