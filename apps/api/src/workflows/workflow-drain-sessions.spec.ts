import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { hostAiFacts } from "../hosts/host-ai-facts";
import { DrainSwitch } from "./drain-switch";
import { cleanEngineRuns, flow, HOST, ORG } from "./engine-run.fixture";
import { heldSession, SESSION, stopHeldSessions, type HeldSession, type TmuxMade } from "./held-session.fixture";
import { FLOW_START_JOB } from "./workflow-engine";
import { WorkflowStep, type WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/** A continued run takes its sessions when it is made. While the server drains it cannot start, so it holds none of them. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: false, person: true };
const pat = { id: "owner", name: "Owner", via: "web", by: "person" } as const;
const SECOND = "Now commit it";

interface Drained extends HeldSession {
  /** Turns the drain as the page does, without what the queue then does. */
  turn(on: boolean): Promise<void>;
  switch: DrainSwitch;
  leaseCount(runId: string): Promise<number>;
}

/** The server's drain over a real session, or over `shells` plain ones. */
async function drained(options: { shells?: number; tmux?: TmuxMade } = {}): Promise<Drained> {
  let drain: DrainSwitch | null = null;
  const made = await heldSession({ drain: { read: () => drain!.read() } }, options);
  await made.db.query(`CREATE TABLE "app_setting" ("key" text NOT NULL PRIMARY KEY, "value" text NOT NULL, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  drain = new DrainSwitch(made.db.manager, () => made.clock.now);
  const h: Drained = Object.assign(made, {
    switch: drain,
    async turn(on: boolean) {
      await drain!.turn(on, "Dana");
      await made.engine.drainTurned(on);
    },
    leaseCount: async (runId: string) => (await made.dispatches.leasesOfRun(ORG, runId)).length,
  });
  return h;
}

/** A run whose second prompt its host refused: it ended failed and let the session go. */
async function failed(tmux?: TmuxMade): Promise<{ h: Drained; run: WorkflowRun }> {
  const h = await drained({ tmux });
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
  return { h, run };
}

/** A run that took a session in each of two passes, and whose command after the group failed. */
async function failedPasses(): Promise<{ h: Drained; run: WorkflowRun }> {
  const h = await drained({ shells: 2 });
  h.answers.set("check", { exitCode: 1 });
  const run = await h.start(flow(
    [
      { id: "loop", type: "repeat", config: { max: 2 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, group: "loop" },
      { id: "check", type: "host.exec", config: { command: "check" } },
      { id: "tail", type: "delay", config: { ms: 60_000 } },
    ],
    [["start", "loop"], ["pick", "loop"], ["loop", "check", "exhausted"], ["check", "tail"]], { name: "Passes" },
  ));
  h.answers.delete("check");
  expect([run.status, await h.leaseCount(run.id)]).toEqual(["failed", 0]);
  return { h, run };
}

const goOn = (h: Drained, run: Pick<WorkflowRun, "id">): Promise<Pick<WorkflowRun, "id">> => h.service.continueRun(ORG, run.id, OWNER, { nodeId: "second", confirm: true });
const prompted = (h: Drained): number => h.prompts().filter((text) => text === SECOND).length;

describe("[TC-PDAUTO-577] a continued run holds no session while the server drains", () => {
  it("[TC-PDAUTO-577] a run under way takes the session, and the continued one has it when it starts", async () => {
    const { h, run } = await failed();
    const under = await h.start(flow(
      [
        { id: "ask", type: "approval", config: { title: "Go on?", options: [{ id: "ok", label: "OK" }] } },
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      ],
      [["start", "ask"], ["ask", "pick"]], { name: "Under way" },
    ));
    await h.turn(true);
    const next = await goOn(h, run);
    await h.settleAll();
    expect([(await h.run(next.id)).status, await h.leaseCount(next.id)]).toEqual(["queued", 0]);

    await h.engine.decide((await h.steps(under.id)).get("ask")!, "ok", { id: OWNER.id, name: OWNER.name, person: true });
    await h.settleAll();
    expect((await h.run(under.id)).status).toBe("succeeded");

    const before = prompted(h);
    await h.turn(false);
    await h.settleAll();
    expect([(await h.run(next.id)).status, prompted(h)]).toEqual(["succeeded", before + 1]);
    // It let the session go at its end, like any other run.
    expect(await h.leaseCount(next.id)).toBe(0);
  });

  it("[TC-PDAUTO-577] also one that waited already when the drain was turned on, and one made in that moment", async () => {
    for (const sweeps of [false, true]) {
      const { h, run } = await failed();
      h.lost.job = FLOW_START_JOB;
      const next = await goOn(h, run);
      expect([sweeps, await h.leaseCount(next.id)]).toEqual([sweeps, 1]);
      if (sweeps) {
        await h.switch.turn(true, "Dana");
        await h.sweep();
      } else await h.turn(true);
      expect([sweeps, (await h.run(next.id)).status, await h.leaseCount(next.id)]).toEqual([sweeps, "queued", 0]);
      expect((await h.dispatches.lease(ORG, HOST, SESSION, pat)).leaseId).toBeString();
    }
  });

  it("[TC-PDAUTO-577] when the session is not its to take any more, it ends with what a continue is refused with, and types nothing", async () => {
    const meanwhile: [string, (h: Drained) => Promise<unknown>][] = [
      ["SESSION_TAKEN", (h) => h.dispatches.lease(ORG, HOST, SESSION, pat)],
      ["LEASE_INTERVENED", (h) => h.beat({ humanInputAt: h.seconds() })],
      ["SESSION_MAY_BE_ANOTHER", (h) => h.dispatches.noteHeartbeat(HOST, [])],
    ];
    for (const [code, happens] of meanwhile) {
      const { h, run } = await failed();
      await h.turn(true);
      const next = await goOn(h, run);
      await h.settleAll();
      h.clock.now += 60_000;
      await happens(h);
      const before = h.prompts().length;
      await h.turn(false);
      await h.settleAll();
      expect(await h.run(next.id)).toMatchObject({ status: "failed", code });
      expect([code, h.prompts().length, await h.leaseCount(next.id)]).toEqual([code, before, 0]);
    }
  });

  it("[TC-PDAUTO-616] it takes the slot of its AI CLI's account back too, and ends when another run drives that account by then", async () => {
    for (const [other, status, code] of [["account:claude/work", "failed", "SESSION_TAKEN"], ["account:codex/work", "succeeded", null]] as const) {
      hostAiFacts.noteLabels(HOST, { claude: "Work" });
      const { h, run } = await failed();
      hostAiFacts.forget(HOST);
      await h.turn(true);
      const next = await goOn(h, run);
      await h.settleAll();
      expect(await h.slots.claim([{ resource: other, organizationId: ORG, hostId: HOST, kind: "flow", holderId: randomUUID(), expiresAt: new Date(h.clock.now + 3_600_000) }])).toBe(true);
      await h.turn(false);
      await h.settleAll();
      expect([other, (await h.run(next.id)).status, (await h.run(next.id)).code, await h.leaseCount(next.id)]).toEqual([other, status, code, 0]);
    }
  });

  it("[TC-PDAUTO-592] when its session is on by the default alone by then, it starts in the one tmux made at the same time and in no other", async () => {
    const made = 1_797_000_000;
    for (const [now, status, code] of [[made, "succeeded", null], [made + 500, "failed", "SESSION_MAY_BE_ANOTHER"]] as const) {
      const { h, run } = await failed({ reported: made, made });
      await h.turn(true);
      const next = await goOn(h, run);
      await h.settleAll();
      await h.dispatches.noteHeartbeat(HOST, []);
      h.tmux.reported = h.tmux.made = now;
      const before = h.typed().length;
      await h.turn(false);
      await h.settleAll();
      expect(await h.run(next.id)).toMatchObject({ status, code });
      expect([now, h.typed().length - before, await h.leaseCount(next.id)]).toEqual([now, code === null ? 1 : 0, 0]);
    }
  });

  it("[TC-PDAUTO-577] the run that could not start can be continued once the session is free", async () => {
    const { h, run } = await failed();
    await h.turn(true);
    const next = await goOn(h, run);
    const { leaseId } = await h.dispatches.lease(ORG, HOST, SESSION, pat);
    await h.turn(false);
    await h.settleAll();
    expect(await h.run(next.id)).toMatchObject({ status: "failed", code: "SESSION_TAKEN" });
    await h.dispatches.releaseLease(ORG, leaseId);
    const before = prompted(h);
    const again = await goOn(h, next);
    await h.settleAll();
    expect([(await h.run(again.id)).status, prompted(h)]).toEqual(["succeeded", before + 1]);
  });

  it("[TC-PDAUTO-577] two starts of it at once take the session once, and one after a start that stopped half way takes it over", async () => {
    for (const halfway of [false, true]) {
      const { h, run } = await failed();
      await h.turn(true);
      const next = await goOn(h, run);
      h.lost.job = FLOW_START_JOB;
      await h.turn(false);
      const before = prompted(h);
      if (halfway) await h.dispatches.lease(ORG, HOST, SESSION, { ...pat, via: "flow" }, 60_000, next.id);
      await Promise.all(halfway ? [h.engine.start({ runId: next.id })] : [h.engine.start({ runId: next.id }), h.beside().start({ runId: next.id })]);
      h.lost.job = null;
      await h.settleAll();
      const { status, code } = await h.run(next.id);
      expect([halfway, status, code, prompted(h)]).toEqual([halfway, "succeeded", null, before + 1]);
    }
  });

  it("[TC-PDAUTO-577] of a repeat group it lets go of every pass's session, and has each of them again when it starts", async () => {
    for (const gone of [null, "$1", "$2"]) {
      const { h, run } = await failedPasses();
      await h.turn(true);
      const next = await h.service.continueRun(ORG, run.id, OWNER, { nodeId: "check", confirm: true });
      await h.settleAll();
      expect([gone, (await h.run(next.id)).status, await h.leaseCount(next.id)]).toEqual([gone, "queued", 0]);
      if (gone) await h.dispatches.lease(ORG, HOST, { backend: "tmux", sessionKey: gone }, pat);
      await h.turn(false);
      await h.settleAll();
      if (gone) {
        // Whichever pass took it: the run ends, and keeps none of the others.
        expect(await h.run(next.id)).toMatchObject({ status: "failed", code: "SESSION_TAKEN" });
        expect([gone, await h.leaseCount(next.id)]).toEqual([gone, 0]);
        continue;
      }
      expect((await h.run(next.id)).status).toBe("running");
      const held = (await h.dispatches.leasesOfRun(ORG, next.id)).map(({ leaseId, sessionKey }) => [sessionKey, leaseId]);
      const picks = await h.db.getRepository(WorkflowStep).find({ where: { runId: next.id, nodeId: "pick" }, order: { pass: "ASC" } });
      expect(picks.map(({ pass, output }) => [pass, output?.sessionKey])).toEqual([[1, "$1"], [2, "$2"]]);
      expect(held.sort()).toEqual(picks.map(({ output }) => [String(output?.sessionKey), String(output?.leaseId)]));
      h.clock.now += 60_000;
      await h.settleAll();
      expect([(await h.run(next.id)).status, await h.leaseCount(next.id)]).toEqual(["succeeded", 0]);
    }
  });
});
