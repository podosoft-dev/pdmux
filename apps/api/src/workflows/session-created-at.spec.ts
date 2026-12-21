import { afterEach, describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, twoPrompts, type HeldSession, type TmuxMade } from "./held-session.fixture";
import type { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/**
 * Which tmux session a run's input goes into, told by when tmux made it. For a few seconds after tmux restarted the server
 * still has the old list, and the numbers on it are new sessions' already: only the agent can tell, by the time it is sent.
 */

const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const pat = { id: "owner", name: "Owner", via: "web", by: "person" } as const;
const SECOND = "Now commit it";
const T1 = 1_797_000_000;
const T2 = T1 + 500;
/** The host's sessions, all made at T1, by an agent that says so and looks before it types. */
const known = (): { tmux: TmuxMade } => ({ tmux: { reported: T1, made: T1 } });

afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const times = (h: HeldSession): (number | undefined)[] => h.sent().map((frame) => frame.sessionCreatedAt);
const stepOf = async (h: HeldSession, runId: string, nodeId: string) => (await h.steps(runId)).get(nodeId);
async function codeOf(work: Promise<unknown>): Promise<string> {
  return work.then(() => "accepted", (error: unknown) => {
    if (error instanceof AppException) return error.code;
    throw error;
  });
}

/** A minute goes by, with the sweeps that look at what waits. */
async function later(h: HeldSession): Promise<void> {
  h.clock.now += 60_000;
  await h.sweep();
  await h.dispatches.sweep();
  await h.settleAll();
}

/** A run whose second prompt its host refused, so it ended failed and let its session go. `second`: what else that step is set to. */
async function failed(tmux?: TmuxMade, second: Json = {}, native = false): Promise<{ h: HeldSession; run: WorkflowRun }> {
  const h = await heldSession({}, { native, ...(tmux ? { tmux } : {}) });
  h.refuses.push(SECOND);
  const run = await h.start(flow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
      { id: "second", type: "agent.prompt", config: { text: SECOND }, ...second },
    ],
    [["start", "pick"], ["pick", "first"], ["first", "second"]], { name: "Fix" },
  ));
  // What the step tries again by itself first.
  for (let minute = 0; minute < 10 && (await h.run(run.id)).status !== "failed"; minute++) await later(h);
  h.refuses.length = 0;
  const ended = await h.run(run.id);
  expect(ended.status).toBe("failed");
  return { h, run: ended };
}
/** Each answers with the run that goes on. */
const ways: [string, (h: HeldSession, run: WorkflowRun) => Promise<string>][] = [
  ["a retry", async (h, run) => (await h.service.retryStep(ORG, run.id, (await stepOf(h, run.id, "second"))!.id, OWNER, run.revision, [])).run.id],
  ["a continue", async (h, run) => (await h.service.continueRun(ORG, run.id, OWNER, { nodeId: "second", confirm: true })).id],
];

const STEPS: { node: Json; frame: string; shells?: number }[] = [
  { node: { id: "next", type: "agent.start", config: { program: "claude" } }, frame: "start", shells: 1 },
  { node: { id: "next", type: "agent.prompt", config: { text: "Commit it" } }, frame: "send" },
  { node: { id: "next", type: "agent.task", config: { text: "Commit it" } }, frame: "send" },
  { node: { id: "next", type: "agent.stop", config: {} }, frame: "send" },
  { node: { id: "next", type: "agent.answer", config: { choice: 1 } }, frame: "keys" },
  { node: { id: "next", type: "session.screen", config: {} }, frame: "screen" },
];
const oneStep = (node: Json, shells?: number): Json =>
  flow([{ id: "pick", type: "session.pick", config: shells ? { want: "shell" } : { want: "idle", program: "claude" } }, node], [["start", "pick"], ["pick", "next"]]);

describe("[TC-PDAUTO-573] a run's input goes into the session it picked, or nowhere", () => {
  it.each(STEPS)("[TC-PDAUTO-573] $node.type sends the time with it, and what the agent refuses for it ends the step", async ({ node, frame, shells }) => {
    for (const restarted of ["no", "unseen", "stored"]) {
      const h = await heldSession({}, { ...known(), ...(shells ? { shells } : {}) });
      h.host.silent = true;
      // The host's report of the new one is stored as the request is made, and nothing has read it yet.
      if (restarted === "stored") h.meanwhile.submit = async () => { h.tmux.reported = h.tmux.made = T2; };
      const { id } = await h.start(oneStep(node, shells));
      // The server's list is still the old one when the request goes out.
      if (restarted === "unseen") h.tmux.made = T2;
      expect([restarted, h.sent().map((sent) => [sent.action, sent.sessionCreatedAt])]).toEqual([restarted, [[frame, T1]]]);
      h.host.silent = false;
      await h.answer();
      const step = await stepOf(h, id, "next");
      const same = restarted === "no";
      expect([restarted, h.typed().length, step?.code ?? null]).toEqual([restarted, same ? 1 : 0, same ? null : "SESSION_MAY_BE_ANOTHER"]);
      if (!same) expect([step?.status, (await h.run(id)).status]).toEqual(["failed", "failed"]);
    }
  });

  it.each(ways)("[TC-PDAUTO-573] %s in the seconds in which the server has the old list types nothing, once, and says what to do", async (_name, goOn) => {
    // A policy that would try it three times more.
    const { h, run } = await failed({ reported: T1, made: T1 }, { retry: { attempts: 3, delayMs: 1_000 } });
    const before = [h.sent().length, h.typed().length];
    h.tmux.made = T2;
    const runId = await goOn(h, run);
    await h.settleAll();
    for (let minute = 0; minute < 5; minute++) await later(h);
    expect([h.sent().length, h.typed().length]).toEqual([before[0]! + 1, before[1]!]);
    expect(h.sent().at(-1)?.sessionCreatedAt).toBe(T1);
    const step = await stepOf(h, runId, "second");
    expect([(await h.run(runId)).status, step?.status, step?.code]).toEqual(["failed", "failed", "SESSION_MAY_BE_ANOTHER"]);
    // The sentence a person gets whose retry is refused once the server knows.
    expect(step?.message).toContain("Nothing shows that w1 is still the session this run held");
    expect(step?.message).toContain("start a new run");
    const row = await h.dispatches.get(ORG, step!.dispatchId!);
    expect([row.status, row.code]).toEqual(["refused", "SESSION_MAY_BE_ANOTHER"]);
  });

  it("[TC-PDAUTO-573] it is the time of the session the pick took, not of the one that has the number when the step runs", async () => {
    const h = await heldSession({}, known());
    const run = await h.start(twoPrompts());
    h.clock.now += 1_000;
    await h.beat({ state: "busy", since: h.seconds() });
    // The host's report of the new one is stored, and the dispatch service has not seen it yet.
    h.tmux.reported = h.tmux.made = T2;
    h.clock.now += 2_000;
    await h.service.cancelRun(ORG, run.id, OWNER, undefined, true);
    for (let turn = 0; turn < 20 && !h.sent().some((frame) => frame.action === "interrupt"); turn++) await h.settleAll();
    await h.settleAll();
    await h.engine.interruptsSettled();
    expect(h.sent().map((frame) => [frame.action, frame.sessionCreatedAt])).toEqual([["send", T1], ["interrupt", T1]]);
    expect(h.typed()).toEqual([{ text: "Fix the test", into: T1 }]);
    expect((await h.run(run.id)).changes?.at(-1)).toMatchObject({ interrupts: [{ sessionKey: "$1", outcome: "SESSION_MAY_BE_ANOTHER" }] });
  });

  it("[TC-PDAUTO-573] a session that went away while the text went in may have some of it: never sent again by itself", async () => {
    const h = await heldSession({}, known());
    h.host.silent = true;
    const run = await h.start(oneStep({ id: "next", type: "agent.prompt", config: { text: "Commit it" }, retry: { attempts: 3, delayMs: 1_000 } }));
    await h.answer("SESSION_NOT_FOUND");
    for (let minute = 0; minute < 5; minute++) await later(h);
    const step = await stepOf(h, run.id, "next");
    expect([h.sent().length, step?.status, step?.code]).toEqual([1, "failed", "SESSION_NOT_FOUND"]);
    expect((await h.dispatches.get(ORG, step!.dispatchId!)).status).toBe("failed");
  });

  it("[TC-PDAUTO-573] a new session under the number ends the run's hold as soon as the host says so, without a report between the two", async () => {
    for (const [now, sent, status, leases] of [[T1, ["Fix the test", SECOND], "succeeded", 0], [T2, ["Fix the test"], "failed", 0]] as const) {
      const h = await heldSession({}, known());
      const run = await h.start(twoPrompts());
      h.clock.now += 1_000;
      await h.beat({ state: "busy", since: h.seconds() });
      expect(await h.dispatches.leasesOfRun(ORG, run.id)).toHaveLength(1);
      h.tmux.reported = h.tmux.made = now;
      h.clock.now += 2_000;
      await h.beat({ state: "idle", since: h.seconds() });
      await later(h);
      expect([now, h.prompts(), (await h.run(run.id)).status, (await h.dispatches.leasesOfRun(ORG, run.id)).length]).toEqual([now, [...sent], status, leases]);
    }
  });

  it("[TC-PDAUTO-573] an older agent is sent no time and works as before; one that learns it while the run goes on is sent it from then on", async () => {
    const older = await heldSession();
    const run = await older.start(twoPrompts());
    await older.turnEnds();
    expect([(await older.run(run.id)).status, times(older)]).toEqual(["succeeded", [undefined, undefined]]);

    const h = await heldSession();
    const updated = await h.start(twoPrompts());
    h.tmux.reported = h.tmux.made = T1;
    await h.turnEnds();
    expect([(await h.run(updated.id)).status, times(h)]).toEqual(["succeeded", [undefined, T1]]);
  });
});

describe("[TC-PDAUTO-592] a run takes back a session that is on by the default alone when tmux made it at the same time", () => {
  /** What was switched on for the session itself goes with a report that does not name it; the default holds then. */
  async function byDefault(h: HeldSession): Promise<void> {
    await h.dispatches.noteHeartbeat(HOST, []);
    expect(await h.dispatches.switches(ORG, HOST, SESSION)).toMatchObject({ enabled: true, enabledFrom: "organization" });
  }

  it.each(ways)("[TC-PDAUTO-592] %s takes the same one and types into it", async (_name, goOn) => {
    const { h, run } = await failed({ reported: T1, made: T1 });
    await byDefault(h);
    expect(await codeOf(goOn(h, run))).toBe("accepted");
    await h.settleAll();
    expect(h.typed().at(-1)).toEqual({ text: SECOND, into: T1 });
  });

  it.each(ways)("[TC-PDAUTO-592] %s takes no other one, also where a person switched that one on", async (_name, goOn) => {
    for (const chosen of [false, true]) {
      const { h, run } = await failed({ reported: T1, made: T1 });
      await byDefault(h);
      h.tmux.reported = h.tmux.made = T2;
      if (chosen) await h.dispatches.setEnabled(ORG, HOST, SESSION, true, pat);
      const before = h.sent().length;
      expect([chosen, await codeOf(goOn(h, run))]).toEqual([chosen, "SESSION_MAY_BE_ANOTHER"]);
      await h.settleAll();
      expect([chosen, h.sent().length]).toEqual([chosen, before]);
    }
  });

  it.each(ways)("[TC-PDAUTO-592] %s of a run from before the host said the time needs the session's own switch, and keeps the time then", async (_name, goOn) => {
    const { h, run } = await failed();
    await byDefault(h);
    h.tmux.reported = h.tmux.made = T1;
    expect(await codeOf(goOn(h, run))).toBe("SESSION_MAY_BE_ANOTHER");
    await h.dispatches.setEnabled(ORG, HOST, SESSION, true, pat);
    const runId = await goOn(h, await h.run(run.id));
    await h.settleAll();
    expect(h.typed().at(-1)).toEqual({ text: SECOND, into: T1 });
    // From here on the run means that one: the next time it is taken back the default is enough.
    expect((await stepOf(h, runId, "pick"))?.output).toMatchObject({ sessionKey: "$1", sessionCreatedAt: T1 });
  });
});

describe("[TC-PDAUTO-598] a run goes on in a native session only while its shell is the one the run had", () => {
  it.each(ways)("[TC-PDAUTO-598] %s after a restart of the machine types nothing, whether the server knows of it or not", async (_name, goOn) => {
    for (const known of [false, true]) {
      const { h, run } = await failed({ reported: T1, made: T1 }, {}, true);
      const before = [h.sent().length, h.typed().length];
      h.tmux.made = T2;
      if (known) h.tmux.reported = T2;
      const code = await codeOf(goOn(h, run));
      await h.settleAll();
      expect([known, code, h.sent().length - before[0]!, h.typed().length - before[1]!]).toEqual([known, known ? "SESSION_MAY_BE_ANOTHER" : "accepted", known ? 0 : 1, 0]);
    }
  });

  it.each(ways)("[TC-PDAUTO-598] %s goes on in the same one, also where nothing says when it was created", async (_name, goOn) => {
    for (const [held, now, sent] of [[T1, T1, T1], [null, null, undefined], [null, T1, T1], [T1, null, T1]] as const) {
      const { h, run } = await failed({ reported: held, made: held }, {}, true);
      h.tmux.reported = now;
      expect(await codeOf(goOn(h, run))).toBe("accepted");
      await h.settleAll();
      expect([held, now, h.typed().at(-1)?.text, h.sent().at(-1)?.sessionCreatedAt]).toEqual([held, now, SECOND, sent]);
    }
  });
});
