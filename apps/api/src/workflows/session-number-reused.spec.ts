import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, flow, HOST, ORG, type Json } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { WorkflowStep, type WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/**
 * tmux started again during a run, and a new session has the number of the one the run had. What the run did in the old one is
 * nothing it did in the new one, in a later pass of a repeat group and where the host first said the time during the run.
 */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const PERSON = { id: "owner", name: "Owner", via: "web", by: "person" } as const;
const T1 = 1_797_000_000;
const T2 = T1 + 500;
const MINUTE = 60_000;

const inside = { group: "loop" };
const loop: Json = { id: "loop", type: "repeat", config: { max: 2 } };
const picked: Json = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
const prompt = (id: string, text: string): Json => ({ id, type: "agent.prompt", config: { text, session: "pick" } });
const turn: Json = { id: "turn", type: "agent.wait", config: { session: "pick" } };
const free: Json = { id: "free", type: "lease.release", config: { session: "pick" } };
const minutes = (id: string, count: number): Json => ({ id, type: "delay", config: { ms: count * MINUTE } });

const rows = (h: HeldSession, runId: string, nodeId: string): Promise<WorkflowStep[]> => h.db.getRepository(WorkflowStep).find({ where: { runId, nodeId }, order: { pass: "ASC" } });
const said = (step: WorkflowStep | undefined): string => `${step?.pass} ${step?.status} ${step?.branch ?? step?.code}`;

/** The host says from now on that its session was made at `createdAt`. */
function madeAt(h: HeldSession, createdAt: number | null): void {
  h.tmux.reported = createdAt;
  h.tmux.made = createdAt ?? h.tmux.made;
}

/** A report of the session made at `createdAt`, which somebody then switches on for runs. */
async function remade(h: HeldSession, createdAt: number | null, activity: Parameters<HeldSession["beat"]>[0]): Promise<void> {
  madeAt(h, createdAt);
  await h.beat(activity);
  await h.dispatches.setEnabled(ORG, HOST, SESSION, true, PERSON);
}

/** `ms` go by, and what was due then is done. */
async function pass(h: HeldSession, ms: number): Promise<void> {
  h.clock.now += ms;
  await h.sweep();
  await h.dispatches.sweep();
  await h.settleAll();
}

describe("[TC-PDAUTO-638] a pass counts nothing of an earlier pass in another session with the same number", () => {
  /** A group whose first pass asks and waits, and whose second only waits; each lets its session go. */
  const waits = (extra: Array<[string, string, string?]> = []): Json => flow(
    [loop, { ...picked, ...inside }, { id: "once", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" }, ...inside }, { ...prompt("ask", "Fix the test"), ...inside }, { ...turn, ...inside }, { ...free, ...inside }, { ...minutes("rest", 5), ...inside }],
    [["start", "loop"], ["pick", "once"], ["once", "ask", "true"], ["once", "turn", "false"], ["ask", "turn"], ["turn", "free"], ...extra, ["free", "rest"], ["rest", "loop"]],
    { name: "Fix" },
  );

  it("[TC-PDAUTO-638] a turn somebody else's CLI broke off before the pick is not this run's", async () => {
    for (const [now, second] of [[T1, "2 failed AGENT_TURN_INTERRUPTED"], [null, "2 failed AGENT_TURN_INTERRUPTED"], [T2, "2 succeeded idle"]] as const) {
      const h = await heldSession({}, { tmux: { reported: T1, made: T1 } });
      const run = await h.start(waits());
      await h.turnEnds();
      expect((await rows(h, run.id, "turn")).map(said)).toEqual(["1 succeeded idle"]);
      h.clock.now += MINUTE;
      await remade(h, now, { state: "idle", since: h.seconds(), ended: "interrupt" });
      await pass(h, 5 * MINUTE);
      expect([now, said((await rows(h, run.id, "turn"))[1])]).toEqual([now, second]);
    }
  });

  it("[TC-PDAUTO-638] what a person typed into the new one before the pick does not take the branch for typing", async () => {
    for (const [now, second] of [[T1, "2 succeeded intervened"], [T2, "2 succeeded idle"]] as const) {
      const h = await heldSession({}, { tmux: { reported: T1, made: T1 } });
      const run = await h.start(waits([["turn", "free", "intervened"]]));
      await h.turnEnds();
      h.clock.now += MINUTE;
      await remade(h, now, { state: "idle", since: h.seconds(), humanInputAt: h.seconds() });
      await pass(h, 5 * MINUTE);
      expect([now, said((await rows(h, run.id, "turn"))[1])]).toEqual([now, second]);
    }
  });

  it("[TC-PDAUTO-638] a prompt the new one is too busy for is refused, not kept to be typed after the work of somebody else", async () => {
    for (const [now, second, sent] of [[T1, "2 succeeded null", 3], [T2, "2 failed NOT_READY", 2]] as const) {
      const h = await heldSession({}, { tmux: { reported: T1, made: T1 } });
      const run = await h.start(flow(
        [loop, { ...picked, ...inside }, { ...prompt("ask", "Fix the test"), ...inside }, { ...turn, ...inside }, { ...free, ...inside }, { ...minutes("rest", 5), ...inside }],
        [["start", "loop"], ["pick", "ask"], ["ask", "turn"], ["turn", "free"], ["free", "rest"], ["rest", "loop"]], { name: "Fix" },
      ));
      await h.turnEnds();
      h.clock.now += MINUTE;
      await remade(h, now, { state: "idle", since: h.seconds() });
      h.host.silent = true;
      await pass(h, 5 * MINUTE);
      expect([now, h.sent().length]).toEqual([now, 2]);
      await h.dispatches.settle(HOST, { commandId: h.sent().at(-1)!.commandId, code: "NOT_READY", message: "busy", lines: [], activity: { state: "busy", source: "hook" } });
      await h.settleAll();
      h.clock.now += 1_000;
      await h.beat({ state: "busy", since: h.seconds() });
      h.clock.now += MINUTE;
      await h.beat({ state: "idle", since: h.seconds() });
      // Its second answer is the one given above, so the one that goes out again is answered here.
      if (h.sent().length > 2) await h.dispatches.settle(HOST, { commandId: h.sent().at(-1)!.commandId, code: "ok", message: "", lines: [] });
      await h.settleAll();
      expect([now, said((await rows(h, run.id, "ask"))[1]), h.sent().length]).toEqual([now, second, sent]);
    }
  });
});

describe("[TC-PDAUTO-638] a host that says the time first during the run says it for the session the run holds", () => {
  const first = prompt("first", "Fix the test"), second = prompt("second", "Now commit it");
  const line = (...nodes: Json[]): Json => flow(nodes, nodes.map(({ id }, at) => [at === 0 ? "start" : String(nodes[at - 1]?.id), String(id)] as [string, string]), { name: "Fix" });

  it("[TC-PDAUTO-638] a wait does not take the idle CLI of the next session for its turn", async () => {
    for (const [now, waited, sent] of [[T1, "0 succeeded idle", 2], [T2, "0 failed SESSION_GONE", 1]] as const) {
      const h = await heldSession();
      const run = await h.start(line(picked, first, turn, second));
      h.clock.now += 1_000;
      await h.beat({ state: "busy", since: h.seconds() });
      madeAt(h, T1);
      await h.beat({});
      madeAt(h, now);
      h.clock.now += MINUTE;
      await h.beat({ state: "idle", since: h.seconds() });
      await pass(h, MINUTE);
      expect([now, said((await rows(h, run.id, "turn"))[0]), h.sent().length]).toEqual([now, waited, sent]);
    }
  });

  it("[TC-PDAUTO-638] nor when the run looked at nothing meanwhile and the new session ended its hold", async () => {
    for (const [now, waited, sent] of [[T1, "0 succeeded idle", 2], [T2, "0 failed SESSION_GONE", 1]] as const) {
      const h = await heldSession();
      const run = await h.start(line(picked, first, minutes("rest", 10), turn, second));
      for (const createdAt of [T1, now]) {
        h.clock.now += MINUTE;
        madeAt(h, createdAt);
        await h.beat({ state: "idle", since: h.seconds() });
      }
      await pass(h, 10 * MINUTE);
      expect([now, said((await rows(h, run.id, "turn"))[0]), h.sent().length]).toEqual([now, waited, sent]);
    }
  });

  it("[TC-PDAUTO-638] the server tells its runs, as the fixture here does", async () => {
    expect(await readFile(join(__dirname, "workflow.module.ts"), "utf8")).toContain("sessionDispatch.onLeaseTime((told) => engine.noteLeaseTime(told))");
  });

  const ways: [string, (h: HeldSession, run: WorkflowRun) => Promise<unknown>][] = [
    ["a retry", async (h, run) => h.service.retryStep(ORG, run.id, (await rows(h, run.id, "second"))[0]!.id, OWNER, run.revision, [])],
    ["a continue", (h, run) => h.service.continueRun(ORG, run.id, OWNER, { nodeId: "second", confirm: true })],
  ];
  it.each(ways)("[TC-PDAUTO-638] %s does not type into the next session, also where a person switched that one on", async (_name, goOn) => {
    for (const [now, code, typed] of [[T1, "accepted", 1], [T2, "SESSION_MAY_BE_ANOTHER", 0]] as const) {
      const h = await heldSession();
      h.refuses.push("Now commit it");
      const run = await h.start(line(picked, first, minutes("rest", 10), second));
      h.clock.now += MINUTE;
      madeAt(h, T1);
      await h.beat({});
      for (let minute = 0; minute < 30 && (await h.run(run.id)).status !== "failed"; minute++) await pass(h, MINUTE);
      const ended = await h.run(run.id);
      expect(ended.status).toBe("failed");
      h.refuses.length = 0;
      h.clock.now += MINUTE;
      await remade(h, now, { state: "idle", since: h.seconds() });
      const before = h.typed().length;
      const answer = await goOn(h, ended).then(() => "accepted", (error: unknown) => {
        if (error instanceof AppException) return error.code;
        throw error;
      });
      await h.settleAll();
      expect([now, answer, h.typed().length - before]).toEqual([now, code, typed]);
    }
  });
});
