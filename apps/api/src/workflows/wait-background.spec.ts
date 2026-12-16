import { afterAll, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { SessionNotices } from "../notifications/session-notices";
import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";

/**
 * `waitBackground`: an AI CLI that went back to its prompt with subagents at work has not finished
 * its turn. The host's side of the same rule, and what the count is, is
 * `agent/internal/activity/background_test.go`.
 */

type Json = Record<string, unknown>;
type Activity = Partial<MuxActivity> & { state: string };

afterAll(closeDatabase);

const busy: Activity = { state: "busy" };
/** The CLI's turn ended with this left running; no count is a host that does not say. */
const idle = (agents?: number, others = 0, more: Partial<MuxActivity> = {}): Activity => ({ state: "idle", ended: "stop", ...(agents === undefined ? {} : { background: { agents, others } }), ...more });

const TEN_MINUTES = 600_000;
const PROMPT = { id: "say", type: "agent.prompt", config: { text: "Review the change with subagents" } };
const waitNode = (config: Json = {}): Json => ({ id: "wait", type: "agent.wait", config, timeoutMs: TEN_MINUTES });
const taskNode = (config: Json = {}): Json => ({
  id: "task", type: "agent.task", timeoutMs: TEN_MINUTES,
  config: { text: "Review the change with subagents. Write DONE on the first line of {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }], nudges: 1, ...config },
});
const rest = (id: string): Json => ({ id, type: "delay", config: { ms: 1_000 } });

/** A run whose prompt was delivered and whose CLI has begun its turn; `node` waits for it. */
async function working(node: Json, extra: Array<[string, string, string]> = [], after: Json[] = []): Promise<{ h: WaitHarness; runId: string; now: () => Promise<string> }> {
  const h = await waitHarness();
  const runId = await h.start(waitFlow(node.type === "agent.task" ? [node] : [PROMPT, node], extra, after));
  await h.deliver();
  await h.beat(busy);
  /** The step as `status branch`, or `status code` when it failed. */
  const now = async (): Promise<string> => {
    const step = await h.step(runId, String(node.id));
    return [step?.status, step?.branch ?? step?.code].filter(Boolean).join(" ");
  };
  return { h, runId, now };
}

describe("[TC-PDAUTO-191] an agent.wait goes on past the idle that left subagents running", () => {
  it("[TC-PDAUTO-191] waits at one left, through the turn its result starts, and ends idle at none", async () => {
    const { h, runId, now } = await working(waitNode({ waitBackground: "agents" }));
    expect(await now()).toBe("waiting");
    await h.beat(idle(1));
    expect(await now()).toBe("waiting");
    expect((await h.step(runId, "wait"))?.output).toMatchObject({ background: { agents: 1, others: 0 } });
    // The subagent's own tool calls make the session busy and idle again; nothing has ended by that.
    await h.beat(busy);
    expect((await h.step(runId, "wait"))?.output).not.toHaveProperty("background");
    await h.beat(idle(1));
    await h.beat(busy);
    expect(await now()).toBe("waiting");
    await h.beat(idle(0));
    expect(await now()).toBe("succeeded idle");
    expect((await h.step(runId, "wait"))?.output).toMatchObject({ state: "idle", ended: "stop", background: { agents: 0, others: 0 } });
  });

  it("[TC-PDAUTO-191] ends once the host corrects the count, with no turn in between", async () => {
    const { h, now } = await working(waitNode({ waitBackground: "agents" }));
    await h.beat(idle(1));
    const since = Math.floor(h.clock.now / 1000);
    await h.beat(idle(1, 0, { since }), 30_000);
    expect(await now()).toBe("waiting");
    await h.beat(idle(0, 0, { since }), 30_000);
    expect(await now()).toBe("succeeded idle");
  });

  it("[TC-PDAUTO-191] remembers nothing: another server process judges the next report the same way", async () => {
    const { h, now } = await working(waitNode({ waitBackground: "agents" }));
    await h.beat(idle(2));
    await h.restart();
    await h.beat(idle(1));
    expect(await now()).toBe("waiting");
    await h.beat(idle(0));
    expect(await now()).toBe("succeeded idle");
  });

  it("[TC-PDAUTO-191] the count goes once nothing is held, also where no work was ever seen", async () => {
    const h = await waitHarness();
    const runId = await h.start(waitFlow([PROMPT, waitNode()]));
    await h.deliver();
    await h.beat(idle(1));
    expect((await h.step(runId, "wait"))?.output).toMatchObject({ background: { agents: 1, others: 0 } });
    await h.beat({ state: "draft" });
    const step = await h.step(runId, "wait");
    expect(step?.status).toBe("waiting");
    expect(step?.output ?? {}).not.toHaveProperty("background");
  });

  it("[TC-PDAUTO-191] an open run page is told when the wait for background work begins and ends", async () => {
    const { h } = await working(waitNode({ waitBackground: "agents" }));
    const counts: number[] = [];
    for (const activity of [busy, idle(1), idle(1), busy, busy]) {
      const before = h.told.count;
      await h.beat(activity);
      counts.push(h.told.count - before);
    }
    expect(counts).toEqual([0, 1, 0, 1, 0]);
  });
});

describe("[TC-PDAUTO-192] an agent.task reads its file and reminds only after the last subagent", () => {
  it("[TC-PDAUTO-192] nothing is read or sent while one is left, and the file written after it is the outcome", async () => {
    const { h, runId, now } = await working(taskNode({ waitBackground: "agents" }));
    await h.beat(idle(1));
    await h.beat(idle(1), 60_000);
    expect(await now()).toBe("waiting");
    expect([h.requests().length, h.reads.length]).toEqual([1, 0]);
    expect((await h.step(runId, "task"))?.output).toMatchObject({ phase: "turn", nudges: 0, background: { agents: 1, others: 0 } });
    await h.beat(busy);
    expect((await h.step(runId, "task"))?.output).not.toHaveProperty("background");
    h.files.set(`.cache/pdmux-tasks/${runId}/task-p0-a0.txt`, "DONE reviewed\n");
    await h.beat(idle(0));
    expect(await now()).toBe("succeeded done");
    expect((await h.step(runId, "task"))?.output).toMatchObject({ outcome: "done", nudges: 0, background: { agents: 0, others: 0 } });
    expect([h.requests().length, h.reads.length]).toEqual([1, 1]);
  });

  it("[TC-PDAUTO-192] with nothing left and no file, the reminder goes out as it always did", async () => {
    const { h, now } = await working(taskNode({ waitBackground: "agents" }));
    await h.beat(idle(1));
    await h.beat(busy);
    await h.beat(idle(0));
    expect(h.requests().length).toBe(2);
    expect(await now()).toBe("waiting");
  });
});

describe("[TC-PDAUTO-193] agents does not wait for a command, all does", () => {
  for (const [waitBackground, after] of [["agents", "succeeded idle"], ["all", "waiting"]] as const) {
    it(`[TC-PDAUTO-193] ${waitBackground}: a command alone is left`, async () => {
      const { h, now } = await working(waitNode({ waitBackground }));
      await h.beat(idle(0, 1));
      expect(await now()).toBe(after);
      await h.beat(idle(0, 0));
      expect(await now()).toBe("succeeded idle");
    });
  }
});

describe("[TC-PDAUTO-194] work that never ends runs into the step's time limit, and the failure counts it", () => {
  for (const [name, node, left] of [
    ["agent.wait", waitNode({ waitBackground: "agents" }), 1],
    ["agent.wait, all", waitNode({ waitBackground: "all" }), 3],
    ["agent.task", taskNode({ waitBackground: "agents" }), 1],
  ] as const) {
    it(`[TC-PDAUTO-194] ${name}`, async () => {
      const { h, runId, now } = await working(node);
      await h.beat(idle(1, 2));
      await h.beat(idle(1, 2), TEN_MINUTES - 60_000);
      expect(await now()).toBe("waiting");
      await h.beat(idle(1, 2), 120_000);
      expect(await now()).toBe("failed WAIT_TIMEOUT");
      const step = await h.step(runId, String(node.id));
      expect(step?.message).toBe(`The session did not settle in time (last idle, ${left} background task(s) still running)`);
      expect(step?.output).toMatchObject({ background: { agents: 1, others: 2 } });
      expect(h.requests().length).toBe(1);
    });
  }

  it("[TC-PDAUTO-194] a limit that runs out while the CLI works says what it said before", async () => {
    const { h, runId } = await working(waitNode({ waitBackground: "agents" }));
    await h.beat(idle(1));
    await h.beat(busy, TEN_MINUTES + 60_000);
    expect((await h.step(runId, "wait"))?.message).toBe("The session did not settle in time (last busy)");
  });
});

describe("[TC-PDAUTO-195] left out means agents; none, and a host that does not say, end as before", () => {
  it("[TC-PDAUTO-195] a step saved without the setting waits for subagents and not for commands", async () => {
    const wait = await working(waitNode());
    await wait.h.beat(idle(1, 1));
    expect(await wait.now()).toBe("waiting");
    await wait.h.beat(idle(0, 1));
    expect(await wait.now()).toBe("succeeded idle");
    const task = await working(taskNode());
    await task.h.beat(idle(1));
    expect([task.h.requests().length, task.h.reads.length]).toEqual([1, 0]);
    await task.h.beat(idle(0));
    expect(task.h.requests().length).toBe(2);
  });

  it("[TC-PDAUTO-195] none, and a host that does not say, end at the first idle", async () => {
    for (const [config, activity] of [[{ waitBackground: "none" }, idle(3, 3)], [{}, idle()], [{ waitBackground: "agents" }, idle()], [{ waitBackground: "all" }, idle()]] as const) {
      const { h, runId, now } = await working(waitNode(config));
      await h.beat(activity);
      expect(await now()).toBe("succeeded idle");
      expect((await h.step(runId, "wait"))?.output?.background).toEqual(activity.background ?? null);
    }
  });

  it("[TC-PDAUTO-195] none on a task reads and reminds at the first idle", async () => {
    const { h } = await working(taskNode({ waitBackground: "none" }));
    await h.beat(idle(1));
    expect(h.requests().length).toBe(2);
  });

  const left = { agents: 1, others: 1 };
  for (const [name, activity, ends] of [
    ["a question", { state: "waiting", ask: { kind: "permission", text: "git push", questions: [] } }, "succeeded waiting"],
    ["an interrupted turn", { state: "idle", ended: "interrupt", background: left }, "succeeded interrupted"],
    ["a failed turn", { state: "idle", ended: "failure", background: left }, "succeeded interrupted"],
  ] as Array<[string, Activity, string]>) {
    it(`[TC-PDAUTO-195] ${name} leaves by its branch at once`, async () => {
      const { h, now } = await working(waitNode({ waitBackground: "all" }), [["wait", "asked", "waiting"], ["wait", "stopped", "interrupted"]], [rest("asked"), rest("stopped")]);
      await h.beat(activity);
      expect(await now()).toBe(ends);
    });
  }

  it("[TC-PDAUTO-195] a person's typing leaves by `intervened` where that is drawn, and holds nothing open", async () => {
    const typed = (h: WaitHarness): Activity => idle(1, 0, { humanInputAt: Math.floor(h.clock.now / 1000) + 2 });
    const drawn = await working(waitNode({ waitBackground: "agents" }), [["wait", "person", "intervened"]], [rest("person")]);
    await drawn.h.beat(typed(drawn.h));
    expect(await drawn.now()).toBe("succeeded intervened");
    // Without the branch the run does not look at typing, so the wait goes on for the subagent.
    const plain = await working(waitNode({ waitBackground: "agents" }));
    await plain.h.beat(typed(plain.h));
    expect(await plain.now()).toBe("waiting");
  });

  it("[TC-PDAUTO-195] a CLI that left for the shell has exited, whatever it had left running", async () => {
    const { h, now } = await working(waitNode({ waitBackground: "agents" }));
    await h.beat(idle(1));
    await h.beat({ state: "shell", source: "process" });
    expect(await now()).toBe("failed AGENT_EXITED");
  });
});

describe("[TC-PDAUTO-196] an idle session whose subagents still work is not free", () => {
  it("[TC-PDAUTO-196] session.pick passes it over until they have ended; a command left running does not matter", async () => {
    const h = await waitHarness();
    await h.beat(idle(1, 0));
    const runId = await h.start(waitFlow([rest("next")]));
    expect((await h.step(runId, "pick"))?.status).toBe("waiting");
    await h.beat(idle(0, 2));
    expect((await h.step(runId, "pick"))?.status).toBe("succeeded");
  });

  it("[TC-PDAUTO-196] a host that does not say is picked as before", async () => {
    const h = await waitHarness();
    await h.beat(idle());
    const runId = await h.start(waitFlow([rest("next")]));
    expect((await h.step(runId, "pick"))?.status).toBe("succeeded");
  });
});

describe("[TC-PDAUTO-197] the notice that a session finished waits for its subagents", () => {
  /** The beats of one session, `seconds` apart; what was sent after each. */
  async function notices(beats: Array<[Activity, number]>): Promise<number[]> {
    let now = Date.parse("2026-12-16T00:00:00Z");
    const events: string[] = [];
    const detector = new SessionNotices({ emit: async (notice) => void events.push(notice.event) }, { usagePct: 0, now: () => now });
    const counts: number[] = [];
    let state = "";
    let since = 0;
    for (const [activity, seconds] of [[idle(), 0], ...beats] as Array<[Activity, number]>) {
      now += seconds * 1_000;
      if (activity.state !== state) [state, since] = [activity.state, Math.floor(now / 1000)];
      await detector.noteHeartbeat({ id: "h1", label: "build-1", organizationId: "org" }, [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { source: "hook", profile: "claude", since, ...activity } }], []);
      counts.push(events.filter((event) => event === "session.finished").length);
    }
    return counts.slice(1);
  }

  it("[TC-PDAUTO-197] says nothing while one is left and one thing when all have ended", async () => {
    // The last turn, which only takes up the result, is shorter than the ten seconds a notice asks for.
    expect(await notices([[busy, 1], [idle(1), 30], [busy, 5], [idle(1), 40], [busy, 5], [idle(0), 3], [idle(0), 60]])).toEqual([0, 0, 0, 0, 0, 1, 1]);
  });

  it("[TC-PDAUTO-197] a question a subagent asks, and a person typing meanwhile, do not lose it", async () => {
    const waiting: Activity = { state: "waiting" };
    expect(await notices([[busy, 1], [idle(1), 30], [waiting, 5], [busy, 5], [{ state: "draft" }, 5], [busy, 5], [idle(0), 3]])).toEqual([0, 0, 0, 0, 0, 0, 1]);
  });

  it("[TC-PDAUTO-197] goes out with the corrected count, when nothing woke the CLI", async () => {
    expect(await notices([[busy, 1], [idle(1), 30], [idle(0), 60]])).toEqual([0, 0, 1]);
  });

  it("[TC-PDAUTO-197] a command left running, and a host that does not say, change nothing", async () => {
    expect(await notices([[busy, 1], [idle(0, 1), 30]])).toEqual([0, 1]);
    expect(await notices([[busy, 1], [idle(), 30]])).toEqual([0, 1]);
    expect(await notices([[busy, 1], [idle(), 3]])).toEqual([0, 0]);
  });
});
