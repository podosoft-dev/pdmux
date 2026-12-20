import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import { hostClock } from "../hosts/host-clock";
import { ask, asked, harness as deskHarness } from "./ask-desk.fixture";
import { closeDatabase as closeStops, stopFlow, stopHarness, type StopHarness } from "./agent-stop.fixture";
import { personAnswerOutput } from "./person-answer";
import { closeDatabase, waitFlow, waitHarness, type WaitHarness } from "./wait-background.fixture";

/**
 * What a step reads from its session is by the host's clock (`since`, `humanInputAt`, `humanAnswerAt`), and what it sent is
 * by the server's. Each pair here is one thing that happened on either side of the other, on hosts whose clocks are off.
 */
setDefaultTimeout(20_000);
afterAll(async () => {
  await closeDatabase();
  await closeStops();
});

type Json = Record<string, unknown>;
const CLOCKS: [string, number][] = [["right", 0], ["3 minutes behind", 180_000], ["3 minutes ahead", -180_000]];
const TEN_MINUTES = 600_000;
const FIRST = { id: "say", type: "agent.prompt", config: { text: "Review the change" } };
const WAIT = { id: "wait", type: "agent.wait", config: {}, timeoutMs: TEN_MINUTES };
const NEXT = { id: "next", type: "agent.prompt", config: { text: "Commit the fix" }, timeoutMs: TEN_MINUTES };
const TASK = {
  id: "task", type: "agent.task", timeoutMs: TEN_MINUTES,
  config: { text: "Fix it. Write DONE on the first line of {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }], nudges: 1 },
};

/** A run whose first step's text went in just now, 10 s after it took the session. */
async function sent(hostBehindMs: number, nodes: Json[], extra: Array<[string, string, string]> = [], after: Json[] = []): Promise<{ h: WaitHarness; runId: string; at: (nodeId: string) => Promise<string> }> {
  const h = await waitHarness({ hostBehindMs });
  const runId = await h.start(waitFlow(nodes, extra, after));
  await h.deliver();
  const at = async (nodeId: string): Promise<string> => {
    const step = await h.step(runId, nodeId);
    return [step?.status, step?.branch ?? step?.code].filter(Boolean).join(" ");
  };
  return { h, runId, at };
}

describe("[TC-PDAUTO-556] a turn ends when the CLI is done with it, whatever the host's clock says", () => {
  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: an idle from before the prompt is not its end; a short turn nobody saw working is", async (_name, behind) => {
    const { h, at } = await sent(behind, [FIRST, WAIT]);
    await h.beat({ state: "idle", since: h.hostSec(60_000) });
    expect(await at("wait")).toBe("waiting");
    await h.beat({ state: "idle" });
    expect(await at("wait")).toBe("succeeded idle");
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: how a turn ended before the run looked is not told as this run's", async (_name, behind) => {
    const h = await waitHarness({ hostBehindMs: behind });
    await h.beat({ state: "idle", ended: "interrupt", since: h.hostSec(60_000) });
    const runId = await h.start(waitFlow([WAIT]));
    expect(await h.step(runId, "wait")).toMatchObject({ status: "succeeded", branch: "idle" });
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a person typed since the prompt or before it", async (_name, behind) => {
    for (const [ago, branch] of [[1_000, "intervened"], [60_000, "idle"]] as const) {
      const { h, at } = await sent(behind, [FIRST, WAIT], [["wait", "typed", "intervened"]], [{ id: "typed", type: "delay", config: { ms: 1_000 } }]);
      await h.beat({ state: "busy" });
      await h.beat({ state: "idle", humanInputAt: h.hostSec(ago) });
      expect(await at("wait")).toBe(`succeeded ${branch}`);
    }
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a person's answer during the turn is kept by the server's clock, an older one is not", async (_name, behind) => {
    for (const ago of [1_000, 60_000]) {
      const { h, runId } = await sent(behind, [FIRST, WAIT]);
      await h.beat({ state: "busy" });
      const answered = h.clock.now - ago;
      await h.beat({ state: "idle", humanAnswerAt: h.hostSec(ago) });
      const kept = (await h.step(runId, "wait"))?.output?.humanAnswerAt;
      if (ago === 60_000) expect(kept).toBeUndefined();
      else expect(Math.abs(Date.parse(String(kept)) - answered)).toBeLessThan(1_000);
    }
  });

  it("[TC-PDAUTO-556] of two answers the later is kept, on a host that is behind as well", () => {
    const now = Date.parse("2026-12-19T00:00:00Z");
    const clock = hostClock((now - 180_000) / 1000, now);
    const activity = { state: "idle", source: "hook", humanAnswerAt: (now - 180_000 - 5_000) / 1000 } as MuxActivity;
    expect(personAnswerOutput(activity, now - 60_000, clock, now - 30_000)).toEqual({ humanAnswerAt: new Date(now - 5_000).toISOString() });
    expect(personAnswerOutput(activity, now - 60_000, clock, now - 1_000)).toEqual({ humanAnswerAt: new Date(now - 1_000).toISOString() });
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a held question is recorded as answered when the person answered it", async (_name, behind) => {
    const h = deskHarness({ clockBehindMs: behind });
    h.queue(asked);
    await h.go();
    h.verdict({ kind: "person" });
    await h.go();
    h.later(40_000);
    const typed = h.now() - 10_000;
    h.look({ state: "working", ask: undefined, humanAnswerAt: Math.floor((typed - behind) / 1000) } as never);
    h.queue({ kind: "wait", wakeKind: "session" });
    await h.go();
    expect(h.desk().held).toBeNull();
    const [entry] = h.decisions();
    expect(entry?.by).toBe("person");
    expect(Math.abs(Date.parse(String(entry?.at)) - typed)).toBeLessThan(1_000);
    expect(ask.id).toBe("occ-1");
  });
});

describe("[TC-PDAUTO-556] what is sent after a turn stays back for a person who typed, whatever the host's clock says", () => {
  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a refused prompt goes out once more, and not over a person who typed since", async (_name, behind) => {
    for (const typed of [false, true]) {
      const { h, at } = await sent(behind, [FIRST, WAIT, NEXT]);
      await h.beat({ state: "busy" });
      // Typed a minute before the turn ended, or after it.
      await h.beat({ state: "idle" });
      const earlier = h.hostSec(60_000);
      expect(await at("wait")).toBe("succeeded idle");
      h.turnsTo("busy");
      await h.deliver();
      await h.beat({ state: "busy", humanInputAt: earlier });
      expect(await at("next")).toBe("waiting");
      await h.beat({ state: "idle", humanInputAt: typed ? h.hostSec(1_000) : earlier }, 30_000);
      expect(await at("next")).toBe(typed ? "failed NOT_READY" : "waiting");
      expect(h.requests()).toEqual(["done ok", "refused NOT_READY", ...(typed ? [] : ["sent"])]);
    }
  });

  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: a task reminds the CLI of its result, and not while a person types", async (_name, behind) => {
    for (const [ago, requests] of [[60_000, ["done ok", "sent"]], [1_000, ["done ok"]]] as const) {
      const { h } = await sent(behind, [TASK]);
      await h.beat({ state: "busy" });
      await h.beat({ state: "idle", humanInputAt: h.hostSec(ago) });
      expect(h.requests()).toEqual([...requests]);
    }
  });
});

describe("[TC-PDAUTO-556] a stop tells the run's own prompt from a person's text, whatever the host's clock says", () => {
  const PROMPT = { id: "ask", type: "agent.prompt", config: { session: "pick", text: "Review the change" } };

  /** A stop whose key the CLI answered by putting the run's prompt back in its input box. */
  async function returned(agentVersion: string, hostBehindMs: number): Promise<{ h: StopHarness; runId: string }> {
    const h = await stopHarness({ agentVersion, hostBehindMs });
    Object.assign(h.cli, { onExit: "stays", onInterrupt: "returns-prompt" });
    const runId = await h.start(stopFlow({ interrupt: true }, { before: [PROMPT] }));
    await h.pass(1_000);
    await h.agent();
    h.cli.state = "busy";
    await h.report(1_000);
    await h.agent();
    return { h, runId };
  }

  // 0.1.50 has only the time to go by; 0.1.52 compared the text as well.
  for (const agentVersion of ["0.1.50", "0.1.52"]) {
    it.each(CLOCKS)(`[TC-PDAUTO-556] agent ${agentVersion}, a host whose clock is %s: typed before the prompt, or after the stop key`, async (_name, behind) => {
      const before = await returned(agentVersion, behind);
      before.h.cli.humanInputAt = before.h.hostSec() - 60;
      await before.h.report(2_000);
      expect(await before.h.step(before.runId, "stop")).toMatchObject({ status: "failed", code: "STOP_PROMPT_RETURNED" });

      const after = await returned(agentVersion, behind);
      await after.h.pass(2_000);
      after.h.cli.humanInputAt = after.h.hostSec();
      await after.h.report(500);
      expect(await after.h.step(after.runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT" });
    });
  }
});
