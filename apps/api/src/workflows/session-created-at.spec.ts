import { afterEach, describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, twoPrompts, type HeldSession, type TmuxMade } from "./held-session.fixture";
import { heldNow } from "./run-leases";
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

describe("[TC-PDAUTO-628] a step reads the state of the session its run holds, never of the one that has its number now", () => {
  const pick: Json = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
  const first: Json = { id: "first", type: "agent.prompt", config: { text: "Fix the test" } };
  const second: Json = { id: "second", type: "agent.prompt", config: { text: SECOND } };
  const line = (...nodes: Json[]): Json => flow(nodes, nodes.map(({ id }, at) => [at === 0 ? "start" : String(nodes[at - 1]?.id), String(id)] as [string, string]), { name: "Fix" });
  /** The host reports its session as made at `made`, and it says nothing of that where that is null. */
  const remade = (h: HeldSession, made: number | null): void => {
    h.tmux.reported = made;
    h.tmux.made = made ?? T1;
    h.clock.now += 60_000;
  };

  const turns: [string, Json[]][] = [["agent.wait", [pick, first, { id: "turn", type: "agent.wait" }, second]], ["agent.task", [pick, { id: "turn", type: "agent.task", config: { text: "Fix the test" } }, second]]];
  for (const native of [false, true]) {
    it.each(turns)(`[TC-PDAUTO-628] %s in a ${native ? "native" : "tmux"} session that was made anew meanwhile does not take the new one's idle CLI for its turn`, async (_name, nodes) => {
      for (const [made, turn, sent] of [[T1, "succeeded null", 2], [null, "succeeded null", 2], [T2, "failed SESSION_GONE", 1]] as const) {
        const h = await heldSession({}, { ...known(), native });
        const run = await h.start(line(...nodes));
        h.clock.now += 1_000;
        await h.beat({ state: "busy", since: h.seconds() });
        remade(h, made);
        await h.beat({ state: "idle", since: h.seconds() });
        await later(h);
        const step = await stepOf(h, run.id, "turn");
        expect([made, `${step?.status} ${step?.code}`, h.sent().length, (await h.run(run.id)).status]).toEqual([made, turn, sent, sent === 2 ? "succeeded" : "failed"]);
      }
    });
  }

  it("[TC-PDAUTO-628] agent.stop does not take the new one's shell for the end of its CLI", async () => {
    for (const [made, stop] of [[T1, "succeeded null"], [T2, "failed SESSION_GONE"]] as const) {
      const h = await heldSession({}, known());
      const run = await h.start(line(pick, first, { id: "stop", type: "agent.stop", config: {} }));
      remade(h, made);
      await h.beat({ state: "shell", since: h.seconds() });
      const step = await stepOf(h, run.id, "stop");
      expect([made, `${step?.status} ${step?.code}`]).toEqual([made, stop]);
    }
  });

  it("[TC-PDAUTO-628] a prompt that waits to go out again is not sent on the idle of the new one", async () => {
    for (const [made, status, sent] of [[T1, "succeeded null", 3], [T2, "failed SESSION_GONE", 2]] as const) {
      const h = await heldSession({}, known());
      const run = await h.start(line(pick, first, { id: "turn", type: "agent.wait" }, second));
      h.host.silent = true;
      await h.turnEnds();
      // Its CLI had begun to work again by itself, so the agent typed nothing.
      await h.dispatches.settle(HOST, { commandId: h.sent().at(-1)!.commandId, code: "NOT_READY", message: "busy", lines: [], activity: { state: "busy", source: "hook" } });
      await h.settleAll();
      expect([h.sent().length, (await stepOf(h, run.id, "second"))?.status]).toEqual([2, "waiting"]);
      h.host.silent = false;
      remade(h, made);
      await h.beat({ state: "idle", since: h.seconds() });
      await later(h);
      // Its first answer is the one given above, so the one that goes out again is answered here.
      if (h.sent().length > 2) await h.dispatches.settle(HOST, { commandId: h.sent().at(-1)!.commandId, code: "ok", message: "", lines: [] });
      await h.settleAll();
      const step = await stepOf(h, run.id, "second");
      expect([made, `${step?.status} ${step?.code}`, h.sent().length]).toEqual([made, status, sent]);
    }
  });

  it("[TC-PDAUTO-628] a start whose answer was lost is not taken for done by a CLI in the new one", async () => {
    for (const [made, answer, status] of [[T1, "continued", "succeeded"], [T2, "SESSION_NOT_READY", "needs-attention"]] as const) {
      const h = await heldSession({}, { ...known(), shells: 1 });
      h.host.silent = true;
      const run = await h.start(line({ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "launch", type: "agent.start", config: { program: "claude" } }));
      await h.answer("START_WAITING");
      expect((await h.run(run.id)).status).toBe("needs-attention");
      remade(h, made);
      await h.beat({ state: "idle", profile: "claude", since: h.seconds() });
      const launch = (await stepOf(h, run.id, "launch"))!;
      const said = await h.service.retryStep(ORG, run.id, launch.id, OWNER, (await h.run(run.id)).revision).then(({ outcome }) => outcome, (error: AppException) => error.code);
      expect([made, said, (await stepOf(h, run.id, "launch"))?.status]).toEqual([made, answer, status]);
    }
  });

  it.each(ways)("[TC-PDAUTO-628] %s does not ask about what a person typed into the new one", async (_name, goOn) => {
    for (const [made, typed, code] of [[T1, 1, "LEASE_INTERVENED"], [T2, 0, "SESSION_MAY_BE_ANOTHER"]] as const) {
      const { h, run } = await failed({ reported: T1, made: T1 });
      remade(h, made);
      await h.beat({ state: "idle", since: h.seconds(), humanInputAt: h.seconds() });
      expect([made, (await h.service.getRun(ORG, run.id)).typedSinceEnd.length, await codeOf(goOn(h, run))]).toEqual([made, typed, code]);
    }
  });

  it("[TC-PDAUTO-628] another time is another session, and one that is not known leaves it to the key", () => {
    const tmux = (createdAt?: number): MuxSession => ({ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, ...(createdAt ? { createdAt } : {}) });
    const native = (createdAt?: number): MuxSession => ({ name: "w1", backend: "native", sessionId: "a", attached: 0, windows: 1, ...(createdAt ? { createdAt } : {}) });
    const found = (session: MuxSession, sessionCreatedAt: number | null) =>
      heldNow({ sessions: [session] }, { ...(session.backend === "native" ? { backend: "native", sessionKey: "a" } : { backend: "tmux", sessionKey: "$1" }), sessionCreatedAt }) === session;
    for (const of of [tmux, native]) {
      expect([found(of(T1), T1), found(of(T2), T1), found(of(), T1), found(of(T1), null), found(of(), null)]).toEqual([true, false, true, true, true]);
    }
    expect(heldNow({}, { backend: "tmux", sessionKey: "$1", sessionCreatedAt: T1 })).toBeUndefined();
    expect(heldNow({ sessions: [native(T1)] }, { backend: "tmux", sessionKey: "a", sessionCreatedAt: T1 })).toBeUndefined();
  });
});

describe("[TC-PDAUTO-629] a lease on a session just made does not end by the report that first shows it", () => {
  it("[TC-PDAUTO-629] a run that this report woke picks it, holds it and goes on in it", async () => {
    const h = await heldSession({}, known());
    await h.beat({ state: "busy", since: h.seconds() });
    const run = await h.start(twoPrompts());
    expect((await stepOf(h, run.id, "pick"))?.status).toBe("waiting");
    h.tmux.reported = h.tmux.made = T2;
    await h.dispatches.setEnabled(ORG, HOST, SESSION, true, pat);
    h.clock.now += 1_000;
    // Its first prompt is still out when the leases are checked.
    h.host.silent = true;
    await h.beat({ state: "idle", since: h.seconds() });
    expect([h.sent().length, (await h.dispatches.leasesOfRun(ORG, run.id)).length]).toEqual([1, 1]);
    h.host.silent = false;
    await h.answer();
    await h.turnEnds();
    expect([(await h.run(run.id)).status, h.typed()]).toEqual(["succeeded", [{ text: "Fix the test", into: T2 }, { text: SECOND, into: T2 }]]);
  });

  it("[TC-PDAUTO-629] one on the session before ends by it, also where it does not say which session it is on", async () => {
    for (const [leased, left] of [[T2, 1], [T1, 0], [null, 0]] as const) {
      const h = await heldSession({}, known());
      await h.beat({ state: "idle" });
      h.tmux.reported = leased;
      await h.dispatches.lease(ORG, HOST, SESSION, { id: "owner", name: "Owner", via: "web" }, 60_000);
      h.tmux.reported = h.tmux.made = T2;
      await h.beat({ state: "idle" });
      expect([leased, await h.slots.forHosts([HOST], "lease")]).toEqual([leased, left === 0 ? [] : [expect.objectContaining({ sessionCreatedAt: T2 })]]);
    }
  });
});
