import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMetadataArgsStorage, type DataSource, type QueryRunner } from "typeorm";

import { agentDownstreamSchema, type AgentDownstream, type AgentTerminalAbility, type DispatchResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { Host } from "../hosts/host.entity";
import { AddLeaseRunTags1792870000000 } from "../migrations/1792870000000-AddLeaseRunTags";
import { AddDispatchKeys1792690000000 } from "../migrations/1792690000000-AddDispatchKeys";
import { AddDispatchBypassWarningAccepted1792760000000 } from "../migrations/1792760000000-AddDispatchBypassWarningAccepted";
import { AddDispatchFolderTrustAccepted1792765000000 } from "../migrations/1792765000000-AddDispatchFolderTrustAccepted";
import { AddDispatchFolderTrustDeclares1792910000000 } from "../migrations/1792910000000-AddDispatchFolderTrustDeclares";
import { AddDispatchFolderTrustFolder1792930000000 } from "../migrations/1792930000000-AddDispatchFolderTrustFolder";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots } from "./automation-slots";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionAutomation } from "./session-automation.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import { automationKey, DISPATCH_JOB, knownWhy, outcomeOf, SessionDispatchService, type DispatchCaller, type DispatchTarget } from "./session-dispatch.service";
import type { SwitchCaller } from "./session-switches";

const ORG = "personal:owner";
const HOST = "11111111-1111-4111-8111-111111111111";
const A: DispatchTarget = { backend: "native", sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const B: DispatchTarget = { backend: "tmux", sessionKey: "$7" };
const caller: DispatchCaller & SwitchCaller = { id: "user-1", name: "Owner", via: "web", by: "person" };

interface Harness {
  db: DataSource;
  service: SessionDispatchService;
  root: string;
  frames: AgentDownstream[];
  queued: Array<{ id: string; delayMs: number }>;
  clock: { now: number };
  state: { enabled: boolean; paused: boolean; connected: boolean; ability: AgentTerminalAbility; hostEnabled: boolean; agentVersion: string | null; openByDefault: boolean };
  outcomes: SessionDispatch[];
  /** Runs every job that is due now, as the worker would; delayed ones stay queued. */
  drain(): Promise<void>;
  /** Lets the delayed jobs come due, once. */
  elapse(): Promise<void>;
  answer(id: string, code: string, extra?: Partial<DispatchResult>): Promise<void>;
  row(id: string): Promise<SessionDispatch>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    await harness.db.destroy();
    await rm(harness.root, { recursive: true, force: true });
  }
});

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-dispatch-test-"));
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"),
    // Every entity: these hang off `Host`, which hangs off the rest.
    entities: APP_ENTITIES, synchronize: true,
  });
  await db.initialize();
  await db.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "lab" });
  const clock = { now: Date.parse("2026-12-09T00:00:00Z") };
  const state = { enabled: true, paused: false, connected: true, ability: { nativeSessions: true, screenProtocol: 1, dispatch: true } as AgentTerminalAbility, hostEnabled: true, agentVersion: "0.1.47" as string | null, openByDefault: true };
  const frames: AgentDownstream[] = [];
  const queued: Array<{ id: string; delayMs: number }> = [];
  const outcomes: SessionDispatch[] = [];
  let runs = 0;
  const service = new SessionDispatchService(
    { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
    new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
    {
      async get(organizationId, id) {
        if (organizationId !== ORG || id !== HOST) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return { id, organizationId, enabled: state.hostEnabled, agentVersion: state.agentVersion } as Host;
      },
    },
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: state.paused, automatedInputDefault: state.openByDefault, wakeOnNotesDefault: state.openByDefault }) },
    {
      isConnected: () => state.connected,
      isReady: () => state.connected,
      terminalAbility: () => state.ability,
      sendToHost: (_hostId, frame) => {
        if (!state.connected) return false;
        frames.push(frame);
        return true;
      },
    },
    {
      async enqueue(name, payload, options) {
        expect(name).toBe(DISPATCH_JOB);
        queued.push({ id: (payload as { id: string }).id, delayMs: options?.delayMs ?? 0 });
      },
    },
    async () => state.enabled,
    () => clock.now,
  );
  service.onOutcome((row) => outcomes.push(row));
  const made: Harness = {
    db, service, root, frames, queued, clock, state, outcomes,
    async drain() {
      for (let due = queued.findIndex((job) => job.delayMs === 0); due >= 0; due = queued.findIndex((job) => job.delayMs === 0)) {
        const [next] = queued.splice(due, 1);
        // A job that keeps re-queueing itself is a bug, not a slow test.
        if (++runs > 200) throw new Error(`The queue did not settle: ${next?.id}`);
        if (next) await service.run({ id: next.id });
      }
    },
    async elapse() {
      for (const job of queued) job.delayMs = 0;
      await made.drain();
    },
    async answer(id, code, extra = {}) {
      await service.settle(HOST, { commandId: id, code, message: "", lines: [], ...extra });
    },
    async row(id) {
      return db.getRepository(SessionDispatch).findOneOrFail({ where: { id } });
    },
  };
  harnesses.push(made);
  return made;
}

async function allowed(h: Harness, ...targets: DispatchTarget[]): Promise<void> {
  for (const target of targets) await h.service.setEnabled(ORG, HOST, target, true, caller);
}

function send(target: DispatchTarget, text = "hello", leaseId: string | null = null): Parameters<SessionDispatchService["submit"]>[0] {
  return { organizationId: ORG, hostId: HOST, target, action: "send", request: { text, submit: true }, caller, leaseId };
}

function start(target: DispatchTarget): Parameters<SessionDispatchService["submit"]>[0] {
  return { organizationId: ORG, hostId: HOST, target, action: "start", request: { program: "claude", permissionMode: "default" }, caller };
}

function screen(target: DispatchTarget): Parameters<SessionDispatchService["submit"]>[0] {
  return { organizationId: ORG, hostId: HOST, target, action: "screen", request: {}, caller: { ...caller, id: "reader" } };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "accepted";
}

function sentIds(h: Harness): string[] {
  return h.frames.map((frame) => (frame.type === "dispatch" ? frame.dispatch.commandId : ""));
}

describe("session dispatch gates", () => {
  it("[TC-PDFLOW-071] starts in plan mode with bypass on offer only on an agent that knows the mode", async () => {
    const h = await harness();
    await allowed(h, A);
    const planBypass = { ...start(A), request: { program: "claude", permissionMode: "planBypass" as const } };
    h.state.agentVersion = "0.1.47";
    expect(await refusal(h.service.submit(planBypass))).toBe("AGENT_TOO_OLD");
    expect(await h.db.getRepository(SessionDispatch).count()).toBe(0);
    h.state.agentVersion = "0.1.48";
    const row = await h.service.submit(planBypass);
    await h.drain();
    const frame = h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id);
    expect(agentDownstreamSchema.parse(frame)).toMatchObject({ type: "dispatch", dispatch: { action: "start", permissionMode: "planBypass" } });
  });

  it("[TC-PDFLOW-056] starts in plan mode only on an agent that understands it, and refuses an older one before recording anything", async () => {
    const h = await harness();
    await allowed(h, A);
    const plan = { ...start(A), request: { program: "claude", permissionMode: "plan" as const } };
    h.state.agentVersion = "0.1.46";
    expect(await refusal(h.service.submit(plan))).toBe("AGENT_TOO_OLD");
    h.state.agentVersion = null;
    expect(await refusal(h.service.submit(plan))).toBe("AGENT_TOO_OLD");
    expect(await h.db.getRepository(SessionDispatch).count()).toBe(0);
    // The other modes reach any agent that takes dispatches, as before.
    const plain = await h.service.submit(start(A));
    await h.drain();
    await h.answer(plain.id, "ok");
    h.state.agentVersion = "0.1.47";
    const row = await h.service.submit(plan);
    await h.drain();
    const frame = h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id);
    // The frame the agent gets is one the contract accepts.
    expect(agentDownstreamSchema.parse(frame)).toMatchObject({ type: "dispatch", dispatch: { action: "start", permissionMode: "plan" } });
  });

  it("[TC-PDAUTO-017] refuses unless the server, the fleet, the session and the host all allow it", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, A, false, caller);
    expect(await refusal(h.service.submit(send(A)))).toBe("SESSION_AUTOMATION_OFF");
    await allowed(h, A);
    h.state.enabled = false;
    expect(await refusal(h.service.submit(send(A)))).toBe("AUTOMATION_DISABLED");
    h.state.enabled = true;
    h.state.paused = true;
    expect(await refusal(h.service.submit(send(A)))).toBe("AUTOMATION_PAUSED");
    h.state.paused = false;
    h.state.ability = { nativeSessions: true, screenProtocol: 1, dispatch: false };
    expect(await refusal(h.service.submit(send(A)))).toBe("DISPATCH_DISABLED");
    h.state.ability = { nativeSessions: true, screenProtocol: 1, dispatch: true };
    h.state.hostEnabled = false;
    expect(await refusal(h.service.submit(send(A)))).toBe("HOST_DISABLED");
    h.state.hostEnabled = true;
    // Nothing was recorded for a refused request.
    expect(await h.db.getRepository(SessionDispatch).count()).toBe(0);
    expect(await refusal(h.service.submit({ ...send(A), organizationId: "personal:other" }))).toBe("HOST_NOT_FOUND");
    expect(await refusal(h.service.submit(send(A)))).toBe("accepted");
  });

  it("[TC-PDAUTO-015] refuses an agent that does not advertise dispatch, and one that is offline, at once", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.ability = { nativeSessions: true, screenProtocol: 1 };
    expect(await refusal(h.service.submit(send(A)))).toBe("HOST_DISPATCH_UNSUPPORTED");
    h.state.ability = { nativeSessions: true, screenProtocol: 1, dispatch: true };
    h.state.connected = false;
    expect(await refusal(h.service.submit(send(A)))).toBe("HOST_OFFLINE");
  });

  it("[TC-PDMCP-079] keys typed as a person pass every gate but the lease, which then sees a person", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, A, false, caller);
    expect(await refusal(h.service.assertTypable(ORG, HOST, A))).toBe("SESSION_AUTOMATION_OFF");
    await allowed(h, A);
    h.state.enabled = false;
    expect(await refusal(h.service.assertTypable(ORG, HOST, A))).toBe("AUTOMATION_DISABLED");
    h.state.enabled = true;
    h.state.ability = { nativeSessions: true, screenProtocol: 1, dispatch: false };
    expect(await refusal(h.service.assertTypable(ORG, HOST, A))).toBe("DISPATCH_DISABLED");
    h.state.ability = { nativeSessions: true, screenProtocol: 1, dispatch: true };
    expect(await refusal(h.service.assertTypable("personal:other", HOST, A))).toBe("HOST_NOT_FOUND");
    // Somebody else holds it: a dispatch waits its turn, a person's key does not.
    await h.service.lease(ORG, HOST, A, { id: "flow-owner", name: "Flow", via: "flow" });
    expect(await refusal(h.service.submit(send(A)))).toBe("SESSION_LEASED");
    expect(await refusal(h.service.assertTypable(ORG, HOST, A))).toBe("accepted");
  });

  it("turning a session off ends its lease", async () => {
    const h = await harness();
    await allowed(h, A);
    await h.service.lease(ORG, HOST, A, caller);
    await h.service.setEnabled(ORG, HOST, A, false, caller);
    await allowed(h, A);
    expect(await refusal(h.service.lease(ORG, HOST, A, caller))).toBe("accepted");
  });
});

describe("session dispatch queue", () => {
  it("[TC-PDFLOW-018] runs one session's dispatches one at a time, in the order they came", async () => {
    const h = await harness();
    await allowed(h, A, B);
    const first = await h.service.submit(send(A, "one"));
    h.clock.now += 1;
    const second = await h.service.submit(send(A, "two"));
    h.clock.now += 1;
    const other = await h.service.submit(send(B, "elsewhere"));
    await h.drain();
    // The other session is not held up by this one.
    expect(sentIds(h)).toEqual([first.id, other.id]);
    expect((await h.row(second.id)).status).toBe("queued");

    await h.answer(first.id, "ok");
    // The release woke the next waiter; nothing polled for it.
    expect(h.queued.map((job) => job.id)).toContain(second.id);
    await h.drain();
    expect(sentIds(h)).toEqual([first.id, other.id, second.id]);
  });

  it("[TC-PDFLOW-018] a newer request does not overtake an older one that is still waiting", async () => {
    const h = await harness();
    await allowed(h, A);
    const first = await h.service.submit(send(A, "one"));
    await h.drain();
    h.clock.now += 1;
    const second = await h.service.submit(send(A, "two"));
    h.clock.now += 1;
    const third = await h.service.submit(send(A, "three"));
    await h.answer(first.id, "ok");
    // The third's own job runs first and hands the turn to the second.
    h.queued.sort((x, y) => (x.id === third.id ? -1 : y.id === third.id ? 1 : 0));
    await h.drain();
    expect(sentIds(h)).toEqual([first.id, second.id]);
    expect((await h.row(third.id)).status).toBe("queued");
  });

  it("[TC-PDCOORD-226] an agent reconnect cancels a queued chat prompt before any input", async () => {
    const h = await harness();
    await allowed(h, A);
    const input = send(A);
    input.request.conversationGuard = { since: 123, id: "ended" };
    const row = await h.service.submit(input);
    await h.drain();
    expect(sentIds(h)).toEqual([]);
    expect((await h.row(row.id)).code).toBe("CONVERSATION_INACTIVE");
  });

  it("[TC-PDFLOW-019] a start takes the session and the host's start slot together, or neither", async () => {
    const h = await harness();
    await allowed(h, A, B);
    const startA = await h.service.submit(start(A));
    await h.drain();
    h.clock.now += 1;
    const startB = await h.service.submit(start(B));
    await h.drain();
    expect(sentIds(h)).toEqual([startA.id]);
    // B waits for the host's start slot without holding its own session.
    const held = await h.db.getRepository(AutomationSlot).find();
    expect(held.map((slot) => slot.holderId).sort()).toEqual([startA.id, startA.id]);
    expect(held.some((slot) => slot.resource.endsWith(`/tmux/${B.sessionKey}`))).toBe(false);
    // And a later send to B still waits its turn behind the start.
    h.clock.now += 1;
    const sendB = await h.service.submit(send(B, "meanwhile"));
    await h.drain();
    expect(sentIds(h)).toEqual([startA.id]);
    expect((await h.row(sendB.id)).status).toBe("queued");

    await h.answer(startA.id, "ok");
    await h.drain();
    expect(sentIds(h)).toEqual([startA.id, startB.id]);
    expect((await h.row(sendB.id)).status).toBe("queued");
  });

  it("[TC-PDFLOW-022] puts a dispatch the agent was too busy for back in line, after a back-off", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A));
    await h.drain();
    await h.answer(row.id, "AGENT_BUSY");
    const back = await h.row(row.id);
    expect(back.status).toBe("queued");
    expect(back.code).toBe("AGENT_BUSY");
    // Not run again at once: the wakeup carries a delay, and the slot is free.
    expect(h.queued).toEqual([{ id: row.id, delayMs: 2_000 }]);
    await h.drain();
    expect(sentIds(h)).toEqual([row.id]);
    await h.elapse();
    expect(sentIds(h)).toEqual([row.id, row.id]);
    expect((await h.row(row.id)).attempts).toBe(2);
  });

  it("[TC-PDAUTO-424] a job's place is no dispatch's: an old one is cleared without settling, and the holder's other places go without it", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A));
    await h.drain();
    expect((await h.row(row.id)).status).toBe("sent");
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now);
    const place = (kind: "job" | "flow", expiresAt: Date) => slots.claim([{ resource: `host:${row.hostId}:${kind}#0`, organizationId: row.organizationId, hostId: row.hostId, kind, holderId: row.id, expiresAt }]);
    // The same id on purpose: only `kind` says whose it is.
    expect(await place("job", new Date(h.clock.now - 1))).toBe(true);
    await h.service.sweep();
    expect(await slots.ofKind("job")).toEqual([]);
    expect((await h.row(row.id)).status).toBe("sent");
    const later = new Date(h.clock.now + 60_000);
    expect([await place("job", later), await place("flow", later)]).toEqual([true, true]);
    expect(await slots.release(row.id)).toContain(`host:${row.hostId}:flow#0`);
    expect((await slots.ofKind("job")).map((slot) => slot.holderId)).toEqual([row.id]);
  });

  it("[TC-PDFLOW-022] waits out a host that went away after the request, and gives up when the row expires", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A));
    h.state.connected = false;
    await h.drain();
    await h.elapse();
    // Each try leaves one delayed wakeup behind it, never a loop.
    expect(h.queued.length).toBe(1);
    expect(h.frames.length).toBe(0);
    expect((await h.row(row.id)).status).toBe("queued");
    h.clock.now += 11 * 60_000;
    await h.service.sweep();
    const expired = await h.row(row.id);
    expect(expired.status).toBe("expired");
    expect(expired.request?.text).toBeUndefined();
  });

  it("[TC-PDFLOW-020] the sweeper turns a dispatch whose answer never came into one a person decides", async () => {
    const h = await harness();
    await allowed(h, A);
    const lost = await h.service.submit(send(A, "maybe typed"));
    h.clock.now += 1;
    const next = await h.service.submit(send(A, "after"));
    await h.drain();
    // The process that sent it died: no timer, only the slot's expiry.
    h.clock.now += 60_000 + 5_000 + 30_000 + 1;
    await h.service.sweep();
    const attention = await h.row(lost.id);
    expect(attention.status).toBe("needs-attention");
    expect(attention.code).toBe("AGENT_SILENT");
    await h.drain();
    expect(sentIds(h)).toEqual([lost.id, next.id]);

    // A late answer after the verdict changes nothing.
    await h.answer(lost.id, "ok");
    expect((await h.row(lost.id)).status).toBe("needs-attention");
  });

  it("[TC-PDFLOW-020] the sweeper wakes a queued dispatch whose wakeup was lost", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A));
    h.queued.length = 0;
    h.clock.now += 46_000;
    await h.service.sweep();
    expect(h.queued.map((job) => job.id)).toEqual([row.id]);
  });

  it("[TC-PDFLOW-023] a caller that cannot wait gets the dispatch back before its outcome", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A));
    await h.drain();
    const waited = await h.service.waitFor(ORG, row.id, 10);
    expect(waited.status).toBe("sent");
    const settled = h.service.waitFor(ORG, row.id, 5_000);
    await h.answer(row.id, "ok");
    expect((await settled).status).toBe("done");
  });
});

describe("[TC-PDFLOW-061] a withdrawn request", () => {
  it("is never sent: an interrupt queued behind the session's dispatch in flight stays out after that one ends", async () => {
    const h = await harness();
    await allowed(h, B);
    const prompt = await h.service.submit(send(B, "work"));
    await h.drain();
    expect((await h.row(prompt.id)).status).toBe("sent");
    const interrupt = await h.service.submit({ organizationId: ORG, hostId: HOST, target: B, action: "interrupt", request: { submit: false, timeoutMs: 8_000 }, caller, leaseId: null });
    await h.drain();
    // Behind the prompt: queued, not sent, when its caller's bound runs out.
    expect((await h.service.waitFor(ORG, interrupt.id, 10)).status).toBe("queued");
    const withdrawn = await h.service.withdraw(ORG, interrupt.id, "TIMEOUT", "Not sent in time");
    expect(withdrawn).toMatchObject({ status: "expired", code: "TIMEOUT" });

    h.clock.now += 45_000;
    await h.answer(prompt.id, "ok");
    await h.elapse();
    expect(sentIds(h)).toEqual([prompt.id]);
    expect((await h.row(interrupt.id)).status).toBe("expired");
  });

  it("leaves a request already handed to the agent, or finished, as it is", async () => {
    const h = await harness();
    await allowed(h, B);
    const sent = await h.service.submit(send(B, "work"));
    await h.drain();
    expect(await h.service.withdraw(ORG, sent.id, "TIMEOUT", "late")).toMatchObject({ status: "sent", code: null });
    await h.answer(sent.id, "ok");
    expect(await h.service.withdraw(ORG, sent.id, "TIMEOUT", "late")).toMatchObject({ status: "done", code: "ok" });
    expect(await refusal(h.service.withdraw("other", sent.id, "TIMEOUT", "late"))).toBe("DISPATCH_NOT_FOUND");
  });
});

describe("session dispatch records", () => {
  it("[TC-PDAUTO-016] keeps the text only until an outcome, and never hands it to the audit trail", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit(send(A, "secret prompt"));
    expect((await h.row(row.id)).request?.text).toBe("secret prompt");
    expect(row.textBytes).toBe(13);
    await h.drain();
    const frame = h.frames[0];
    expect(frame?.type === "dispatch" ? frame.dispatch.text : null).toBe("secret prompt");
    await h.answer(row.id, "SUBMIT_UNCONFIRMED", { message: "Enter was not taken" });
    const done = await h.row(row.id);
    expect(done.status).toBe("needs-attention");
    expect(done.request).toEqual({ submit: true });
    expect(JSON.stringify(h.outcomes)).not.toContain("secret prompt");
    expect(h.outcomes.map((outcome) => outcome.code)).toEqual(["SUBMIT_UNCONFIRMED"]);
  });

  it("keeps a screen's rows and nothing typed", async () => {
    const h = await harness();
    await allowed(h, B);
    const row = await h.service.submit({ organizationId: ORG, hostId: HOST, target: B, action: "screen", request: {}, caller });
    await h.drain();
    const frame = h.frames[0];
    expect(frame?.type === "dispatch" ? [frame.dispatch.tmuxId, frame.dispatch.sessionId] : null).toEqual(["$7", undefined]);
    await h.answer(row.id, "ok", { lines: ["$ ls", "README.md"] });
    expect((await h.row(row.id)).lines).toEqual(["$ ls", "README.md"]);
  });

  it("maps each answer to what a person has to do about it", () => {
    expect(outcomeOf("send", "ok")).toBe("done");
    expect(outcomeOf("send", "NOT_READY")).toBe("refused");
    expect(outcomeOf("send", "SEND_INPUT_CHANGED")).toBe("refused");
    expect(outcomeOf("send", "PASTE_UNCONFIRMED")).toBe("needs-attention");
    expect(outcomeOf("start", "START_WAITING")).toBe("needs-attention");
    expect(outcomeOf("start", "START_FAILED")).toBe("failed");
    expect(outcomeOf("screen", "AGENT_SILENT")).toBe("failed");
    expect(outcomeOf("send", "AGENT_BUSY")).toBe("retry");
    // A code a newer agent adds is shown, not retried and not taken for success.
    expect(outcomeOf("send", "SOMETHING_NEW")).toBe("refused");
  });

  it("[TC-PDFLOW-057] sends the keys an answer presses, and a press that changed nothing is not safe to repeat", async () => {
    const h = await harness();
    await allowed(h, A);
    const keys = { organizationId: ORG, hostId: HOST, target: A, action: "keys" as const, request: { keys: ["down" as const, "enter" as const], text: "why", submit: true, timeoutMs: 20_000 }, caller };
    h.state.agentVersion = "0.1.46";
    expect(await refusal(h.service.submit(keys))).toBe("AGENT_TOO_OLD");
    h.state.agentVersion = "0.1.47";
    const row = await h.service.submit(keys);
    await h.drain();
    expect(agentDownstreamSchema.parse(h.frames[0])).toMatchObject({ type: "dispatch", dispatch: { action: "keys", keys: ["down", "enter"], text: "why", submit: true, timeoutMs: 20_000 } });
    await h.answer(row.id, "KEYS_NO_EFFECT");
    expect(await h.row(row.id)).toMatchObject({ status: "failed", code: "KEYS_NO_EFFECT", request: { keys: ["down", "enter"] } });
    // The text goes with the outcome, as a prompt's does.
    expect((await h.row(row.id)).request?.text).toBeUndefined();
    expect(outcomeOf("keys", "NOT_WAITING")).toBe("refused");
    expect(outcomeOf("interrupt", "INTERRUPT_NO_EFFECT")).toBe("failed");
  });

  it("[TC-PDFLOW-057] keys that answered before the text could be typed are a failure, not a success or a refusal", async () => {
    const h = await harness();
    await allowed(h, A);
    const row = await h.service.submit({ organizationId: ORG, hostId: HOST, target: A, action: "keys", request: { keys: ["enter"], text: "and more", submit: true }, caller });
    await h.drain();
    await h.answer(row.id, "KEYS_TEXT_UNWRITTEN", { message: "The keys answered the question before the text could be typed" });
    expect(await h.row(row.id)).toMatchObject({ status: "failed", code: "KEYS_TEXT_UNWRITTEN" });
    expect((await h.row(row.id)).request?.text).toBeUndefined();
  });
});

describe("[TC-PDFLOW-105] the consent to accept a CLI's bypass warning reaches the agent only from a workflow", () => {
  const consenting = (via: DispatchCaller["via"], permissionMode: "default" | "plan" | "bypass" | "planBypass", action: "start" | "send" = "start"): Parameters<SessionDispatchService["submit"]>[0] => ({
    ...start(A),
    action,
    request: { program: "claude", permissionMode, acceptBypassWarning: true, ...(action === "send" ? { text: "hi" } : {}) },
    caller: { ...caller, via },
  });
  const frameOf = (h: Harness, id: string) => {
    const frame = h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === id);
    return agentDownstreamSchema.parse(frame);
  };

  it("[TC-PDFLOW-105] keeps it for a workflow's start that asks before nothing, and drops it from every other request", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49"; // an agent that looks at the folder first (TC-PDFLOW-571)
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], boolean]> = [
      [consenting("flow", "bypass"), true],
      [consenting("flow", "planBypass"), true],
      [consenting("flow", "plan"), false],
      [consenting("flow", "default"), false],
      [consenting("web", "bypass"), false],
      [consenting("mcp", "planBypass"), false],
      [consenting("flow", "bypass", "send"), false],
    ];
    for (const [input, kept] of cases) {
      const row = await h.service.submit(input);
      expect([input.caller.via, input.request.permissionMode, input.action, row.request?.acceptBypassWarning]).toEqual([input.caller.via, input.request.permissionMode, input.action, kept ? true : undefined]);
      await h.drain();
      const frame = frameOf(h, row.id);
      expect(frame.type === "dispatch" && frame.dispatch.acceptBypassWarning).toBe(kept);
      await h.answer(row.id, "ok");
    }
  });

  it("[TC-PDFLOW-105] stores the agent's answer on a start, and an older agent's silence as false", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.48";
    const accepted = await h.service.submit(consenting("flow", "planBypass"));
    await h.drain();
    await h.answer(accepted.id, "START_WAITING", { message: "asks something else", bypassWarningAccepted: true });
    expect(await h.row(accepted.id)).toMatchObject({ status: "needs-attention", code: "START_WAITING", bypassWarningAccepted: true });

    // An agent from before the field answers without it: the warning stops the start, as it did.
    const older = await h.service.submit(consenting("flow", "bypass"));
    await h.drain();
    await h.answer(older.id, "START_WAITING", { message: "claude started and is asking something first" });
    expect(await h.row(older.id)).toMatchObject({ status: "needs-attention", code: "START_WAITING", bypassWarningAccepted: false });

    // Only a start can have accepted anything.
    const prompt = await h.service.submit(send(A));
    await h.drain();
    await h.answer(prompt.id, "ok", { bypassWarningAccepted: true });
    expect((await h.row(prompt.id)).bypassWarningAccepted).toBe(false);
  });
});

describe("[TC-PDFLOW-107] the dispatch bypass warning migration", () => {
  it("[TC-PDFLOW-107] adds a column that is false for every row, the entity's too, and takes it back", async () => {
    const up: string[] = [];
    const runner = (queries: string[]): QueryRunner => ({ query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) }) as unknown as QueryRunner;
    await new AddDispatchBypassWarningAccepted1792760000000().up(runner(up));
    expect(up).toEqual([`ALTER TABLE "session_dispatches" ADD COLUMN "bypassWarningAccepted" boolean NOT NULL DEFAULT false`]);
    // The desktop's SQLite schema comes from the entity: the same column and default.
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === SessionDispatch && entry.propertyName === "bypassWarningAccepted");
    expect(column?.options).toMatchObject({ type: "boolean", default: false });
    const down: string[] = [];
    await new AddDispatchBypassWarningAccepted1792760000000().down(runner(down));
    expect(down).toEqual([`ALTER TABLE "session_dispatches" DROP COLUMN "bypassWarningAccepted"`]);
  });
});

describe("an interrupt that leaves a question alone", () => {
  it("[TC-PDAUTO-251] tells the agent to leave a question alone only for an interrupt that asked for it", async () => {
    const h = await harness();
    await allowed(h, A);
    for (const [request, busyOnly] of [[{ submit: false, busyOnly: true }, true], [{ submit: false }, false]] as const) {
      const row = await h.service.submit({ ...start(A), action: "interrupt", request, caller: { ...caller, via: "flow" } });
      await h.drain();
      const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id));
      expect(frame.type === "dispatch" && frame.dispatch.busyOnly).toBe(busyOnly);
      await h.answer(row.id, "ok");
    }
  });
});

describe("[TC-PDAUTO-088] the ask to note the folder reaches the agent only from a workflow's start or prompt", () => {
  const noting = (via: DispatchCaller["via"], action: "start" | "send" | "keys"): Parameters<SessionDispatchService["submit"]>[0] => ({
    ...start(A),
    action,
    request: { program: "claude", permissionMode: "default", noteFolder: true, ...(action === "start" ? {} : { text: "hi" }), ...(action === "keys" ? { keys: ["enter"] } : {}) },
    caller: { ...caller, via },
  });

  it("[TC-PDAUTO-088] keeps it for a workflow's start or prompt, drops it from every other request, and the frame carries it", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49";
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], boolean]> = [
      [noting("flow", "start"), true],
      [noting("flow", "send"), true],
      [noting("flow", "keys"), false],
      [noting("web", "start"), false],
      [noting("mcp", "send"), false],
    ];
    for (const [input, kept] of cases) {
      const row = await h.service.submit(input);
      expect([input.caller.via, input.action, row.request?.noteFolder]).toEqual([input.caller.via, input.action, kept ? true : undefined]);
      await h.drain();
      const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id));
      expect(frame.type === "dispatch" && frame.dispatch.noteFolder).toBe(kept);
      await h.answer(row.id, "ok");
    }
    // A request that never asked: the frame says no, as an older server's said nothing.
    const plain = await h.service.submit({ ...noting("flow", "send"), request: { text: "hi" } });
    await h.drain();
    const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === plain.id));
    expect(frame.type === "dispatch" && frame.dispatch.noteFolder).toBe(false);
    expect(plain.request).not.toHaveProperty("noteFolder");
  });

  it("[TC-PDAUTO-088] finds the starts and prompts under a lease that asked, whatever became of them", async () => {
    const h = await harness();
    await allowed(h, A, B);
    h.state.agentVersion = "0.1.49";
    const flow: DispatchCaller = { ...caller, via: "flow" };
    const held = await h.service.lease(ORG, HOST, A, flow);
    const other = await h.service.lease(ORG, HOST, B, flow);
    const asked = await h.service.submit({ ...noting("flow", "send"), leaseId: held.leaseId });
    await h.drain();
    await h.answer(asked.id, "SUBMIT_UNCONFIRMED");
    h.clock.now += 1;
    const plain = await h.service.submit({ ...send(A, "again", held.leaseId), caller: flow });
    await h.drain();
    await h.answer(plain.id, "ok");
    const elsewhere = await h.service.submit({ ...noting("flow", "send"), target: B, leaseId: other.leaseId });
    await h.drain();
    expect((await h.row(asked.id)).status).toBe("needs-attention");
    expect((await h.service.notedUnder(ORG, HOST, held.leaseId)).map((row) => row.id)).toEqual([asked.id]);
    expect((await h.service.notedUnder(ORG, HOST, other.leaseId)).map((row) => row.id)).toEqual([elsewhere.id]);
    expect(await h.service.notedUnder("personal:other", HOST, held.leaseId)).toEqual([]);
  });
});

describe("[TC-PDFLOW-153] the consent to accept a CLI's folder-trust question reaches the agent only from a workflow", () => {
  const consenting = (via: DispatchCaller["via"], permissionMode: "default" | "plan" | "bypass" | "planBypass", action: "start" | "send" = "start"): Parameters<SessionDispatchService["submit"]>[0] => ({
    ...start(A),
    action,
    request: { program: "claude", permissionMode, cwd: "/work/a", acceptFolderTrust: true, ...(action === "send" ? { text: "hi" } : {}) },
    caller: { ...caller, via },
  });

  it("[TC-PDFLOW-153] keeps it for a workflow's start that asks before nothing, and drops it from every other request", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49"; // an agent that looks at the folder first (TC-PDFLOW-571)
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], boolean]> = [
      [consenting("flow", "bypass"), true],
      [consenting("flow", "planBypass"), true],
      [consenting("flow", "plan"), false],
      [consenting("flow", "default"), false],
      [consenting("web", "planBypass"), false],
      [consenting("mcp", "bypass"), false],
      [consenting("flow", "planBypass", "send"), false],
    ];
    for (const [input, kept] of cases) {
      const row = await h.service.submit(input);
      expect([input.caller.via, input.request.permissionMode, input.action, row.request?.acceptFolderTrust]).toEqual([input.caller.via, input.request.permissionMode, input.action, kept ? true : undefined]);
      // The warning's consent was not given, and does not appear.
      expect(row.request).not.toHaveProperty("acceptBypassWarning");
      await h.drain();
      const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id));
      expect(frame.type === "dispatch" && [frame.dispatch.acceptFolderTrust, frame.dispatch.acceptBypassWarning]).toEqual([kept, false]);
      await h.answer(row.id, "ok");
    }
  });

  it("[TC-PDFLOW-153] stores the agent's answer on a start, and an older agent's silence as false", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.48";
    const accepted = await h.service.submit(consenting("flow", "planBypass"));
    await h.drain();
    await h.answer(accepted.id, "ok", { folderTrustAccepted: true });
    expect(await h.row(accepted.id)).toMatchObject({ status: "done", folderTrustAccepted: true, bypassWarningAccepted: false });

    const older = await h.service.submit(consenting("flow", "bypass"));
    await h.drain();
    await h.answer(older.id, "START_WAITING", { message: "claude started and is asking something first" });
    expect(await h.row(older.id)).toMatchObject({ status: "needs-attention", folderTrustAccepted: false });

    const prompt = await h.service.submit(send(A));
    await h.drain();
    await h.answer(prompt.id, "ok", { folderTrustAccepted: true });
    expect((await h.row(prompt.id)).folderTrustAccepted).toBe(false);
  });
});

describe("[TC-PDFLOW-154] the dispatch folder-trust migration", () => {
  it("[TC-PDFLOW-154] adds a column that is false for every row, the entity's too, and takes it back", async () => {
    const up: string[] = [];
    const runner = (queries: string[]): QueryRunner => ({ query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) }) as unknown as QueryRunner;
    await new AddDispatchFolderTrustAccepted1792765000000().up(runner(up));
    expect(up).toEqual([`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustAccepted" boolean NOT NULL DEFAULT false`]);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === SessionDispatch && entry.propertyName === "folderTrustAccepted");
    expect(column?.options).toMatchObject({ type: "boolean", default: false });
    const down: string[] = [];
    await new AddDispatchFolderTrustAccepted1792765000000().down(runner(down));
    expect(down).toEqual([`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustAccepted"`]);
  });
});

describe("[TC-PDFLOW-411] why a start left its folder-trust question to a person is kept on its dispatch", () => {
  const consenting = (action: "start" | "send" = "start"): Parameters<SessionDispatchService["submit"]>[0] => ({
    ...start(A),
    action,
    request: { program: "claude", permissionMode: "bypass", cwd: "/work/a", acceptFolderTrust: true, ...(action === "send" ? { text: "hi" } : {}) },
    caller: { ...caller, via: "flow" },
  });

  it("[TC-PDFLOW-411] keeps the known words of a start's answer, in the contract's order, and nothing else", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49";
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], string, Partial<DispatchResult>, string[] | null]> = [
      [consenting(), "START_WAITING", { folderTrustDeclares: ["mcp", "hooks", "settings"] }, ["settings", "hooks", "mcp"]],
      [consenting(), "START_WAITING", { folderTrustDeclares: ["settings", "skills"] }, ["settings"]],
      [consenting(), "START_WAITING", { folderTrustDeclares: ["mcp"] }, ["mcp"]],
      [consenting(), "ok", { folderTrustAccepted: true, folderTrustDeclares: [] }, null],
      [consenting(), "START_WAITING", { folderTrustDeclares: ["skills"] }, null],
      // An agent before the field.
      [consenting(), "ok", { folderTrustAccepted: true }, null],
      [consenting("send"), "ok", { folderTrustDeclares: ["hooks"] }, null],
    ];
    for (const [request, code, extra, kept] of cases) {
      const row = await h.service.submit(request);
      await h.drain();
      await h.answer(row.id, code, extra);
      const stored: string[] | null = (await h.row(row.id)).folderTrustDeclares;
      expect([extra, stored]).toEqual([extra, kept]);
    }
  });

  it("[TC-PDFLOW-411] the migration adds a nullable column the entity has, and takes it back", async () => {
    const runner = (queries: string[]): QueryRunner => ({ query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) }) as unknown as QueryRunner;
    const up: string[] = [];
    await new AddDispatchFolderTrustDeclares1792910000000().up(runner(up));
    expect(up).toEqual([`ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustDeclares" jsonb`]);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === SessionDispatch && entry.propertyName === "folderTrustDeclares");
    expect(column?.options).toMatchObject({ type: "jsonb", nullable: true });
    const down: string[] = [];
    await new AddDispatchFolderTrustDeclares1792910000000().down(runner(down));
    expect(down).toEqual([`ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustDeclares"`]);
  });
});

describe("[TC-PDFLOW-533] the folder a start judged, why it waited, and what a judging start found are kept on its dispatch", () => {
  type Submitted = Parameters<SessionDispatchService["submit"]>[0];
  const consenting = (request: Partial<Submitted["request"]>, via: DispatchCaller["via"] = "flow", action: "start" | "send" = "start"): Submitted => ({
    ...start(A),
    action,
    request: { program: "claude", permissionMode: "bypass", cwd: "/work/a", ...request, ...(action === "send" ? { text: "hi" } : {}) },
    caller: { ...caller, via },
  });

  it("[TC-PDFLOW-590] knows the word for a folder another user can change, and keeps it", () => {
    expect(["home", "below", "shared", "unlooked", "network-share", "", undefined].map((word) => knownWhy(word))).toEqual(["home", "below", "shared", "unlooked", "other", "other", null]);
  });

  it("[TC-PDFLOW-533] keeps the folder as the agent sent it, a why it knows, other for one it does not, and nothing for another dispatch", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49";
    type Kept = { folder: string | null; why: SessionDispatch["folderTrustWhy"]; would: boolean };
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], string, Partial<DispatchResult>, Kept]> = [
      [consenting({ acceptFolderTrust: true }), "ok", { folderTrustAccepted: true, folderTrustFolder: "/home/u/work/a" }, { folder: "/home/u/work/a", why: null, would: false }],
      [consenting({ acceptFolderTrust: true }), "START_WAITING", { folderTrustFolder: "/home/u", folderTrustWhy: "home" }, { folder: "/home/u", why: "home", would: false }],
      [consenting({ acceptFolderTrust: true }), "START_WAITING", { folderTrustFolder: "/w", folderTrustWhy: "below", folderTrustDeclares: ["settings"] }, { folder: "/w", why: "below", would: false }],
      [consenting({ acceptFolderTrust: true }), "START_WAITING", { folderTrustFolder: "/w", folderTrustWhy: "unlooked" }, { folder: "/w", why: "unlooked", would: false }],
      // [TC-PDFLOW-590] Another user can change the folder.
      [consenting({ acceptFolderTrust: true }), "START_WAITING", { folderTrustFolder: "/srv/w", folderTrustWhy: "shared" }, { folder: "/srv/w", why: "shared", would: false }],
      // A word a newer agent adds: the wait is kept, the word is not.
      [consenting({ acceptFolderTrust: true }), "START_WAITING", { folderTrustFolder: "/w", folderTrustWhy: "network-share" }, { folder: "/w", why: "other", would: false }],
      [consenting({ judgeStartQuestions: true }), "START_WAITING", { bypassWarningWouldAccept: true }, { folder: null, why: null, would: true }],
      // An agent before the fields.
      [consenting({ acceptFolderTrust: true }), "ok", { folderTrustAccepted: true }, { folder: null, why: null, would: false }],
      [consenting({}, "flow", "send"), "ok", { folderTrustFolder: "/w", folderTrustWhy: "home", bypassWarningWouldAccept: true }, { folder: null, why: null, would: false }],
    ];
    for (const [request, code, extra, kept] of cases) {
      const row = await h.service.submit(request);
      await h.drain();
      await h.answer(row.id, code, extra);
      const stored = await h.row(row.id);
      expect([extra, { folder: stored.folderTrustFolder, why: stored.folderTrustWhy, would: stored.bypassWarningWouldAccept }]).toEqual([extra, kept]);
    }
  });

  it("[TC-PDFLOW-533] sends the judge in place of both consents, only for a workflow's start that asks before nothing, and never sends the held note", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.49";
    const cases: Array<[Parameters<SessionDispatchService["submit"]>[0], { judge: boolean; held: boolean }]> = [
      [consenting({ judgeStartQuestions: true, folderTrustHeld: true }), { judge: true, held: true }],
      [consenting({ judgeStartQuestions: true, acceptFolderTrust: true, acceptBypassWarning: true }), { judge: true, held: false }],
      [consenting({ judgeStartQuestions: true, folderTrustHeld: true }, "mcp"), { judge: false, held: false }],
      [consenting({ judgeStartQuestions: true, folderTrustHeld: true }, "web"), { judge: false, held: false }],
      [consenting({ judgeStartQuestions: true, permissionMode: "plan" }), { judge: false, held: false }],
    ];
    for (const [input, kept] of cases) {
      const row = await h.service.submit(input);
      expect([input.caller.via, row.request?.judgeStartQuestions === true, row.request?.folderTrustHeld === true]).toEqual([input.caller.via, kept.judge, kept.held]);
      await h.drain();
      const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id));
      if (frame.type !== "dispatch") throw new Error("not a dispatch");
      expect([frame.dispatch.judgeStartQuestions, frame.dispatch.acceptFolderTrust, frame.dispatch.acceptBypassWarning]).toEqual([kept.judge, false, false]);
      expect(frame.dispatch).not.toHaveProperty("folderTrustHeld");
      await h.answer(row.id, "ok");
    }
  });

  it("[TC-PDFLOW-533] the migration adds three columns the entity has, and takes them back", async () => {
    const runner = (queries: string[]): QueryRunner => ({ query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) }) as unknown as QueryRunner;
    const up: string[] = [];
    await new AddDispatchFolderTrustFolder1792930000000().up(runner(up));
    expect(up).toEqual([
      `ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustFolder" character varying(1024)`,
      `ALTER TABLE "session_dispatches" ADD COLUMN "folderTrustWhy" character varying(32)`,
      `ALTER TABLE "session_dispatches" ADD COLUMN "bypassWarningWouldAccept" boolean NOT NULL DEFAULT false`,
    ]);
    const column = (name: string): unknown => getMetadataArgsStorage().columns.find((entry) => entry.target === SessionDispatch && entry.propertyName === name)?.options;
    expect(column("folderTrustFolder")).toMatchObject({ type: "varchar", length: 1024, nullable: true });
    expect(column("folderTrustWhy")).toMatchObject({ type: "varchar", length: 32, nullable: true });
    expect(column("bypassWarningWouldAccept")).toMatchObject({ type: "boolean", default: false });
    const down: string[] = [];
    await new AddDispatchFolderTrustFolder1792930000000().down(runner(down));
    expect(down).toEqual([
      `ALTER TABLE "session_dispatches" DROP COLUMN "bypassWarningWouldAccept"`,
      `ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustWhy"`,
      `ALTER TABLE "session_dispatches" DROP COLUMN "folderTrustFolder"`,
    ]);
  });
});

describe("[TC-PDFLOW-571] a start's consents go only to an agent that looks at the folder first", () => {
  type Submitted = Parameters<SessionDispatchService["submit"]>[0];
  const consenting = (request: Partial<Submitted["request"]>): Submitted => ({
    ...start(A),
    action: "start",
    request: { program: "claude", permissionMode: "bypass", cwd: "/work/a", ...request },
    caller: { ...caller, via: "flow" },
  });
  const sent = async (h: Harness, version: string | null, request: Partial<Submitted["request"]>, before?: string | null) => {
    if (before !== undefined) h.state.agentVersion = before;
    else h.state.agentVersion = version;
    const row = await h.service.submit(consenting(request));
    h.state.agentVersion = version;
    await h.drain();
    const frame = agentDownstreamSchema.parse(h.frames.find((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id));
    if (frame.type !== "dispatch") throw new Error("not a dispatch");
    const stored = await h.row(row.id);
    await h.answer(row.id, "ok");
    return { frame: [frame.dispatch.acceptFolderTrust, frame.dispatch.acceptBypassWarning, frame.dispatch.judgeStartQuestions], withheld: stored.request?.startConsentWithheld === true };
  };

  it("[TC-PDFLOW-571] an older agent, or one whose version does not read, is sent no consent, and the row says so; a newer one is sent both", async () => {
    const h = await harness();
    await allowed(h, A);
    const both = { acceptFolderTrust: true, acceptBypassWarning: true };
    // Compared as numbers: 0.1.100 is newer than 0.1.49, though it sorts before it as text.
    for (const version of ["0.1.49", "0.1.49-dev.3+g1a2b3c4", "0.1.50", "0.1.100", "0.2.0", "1.0.0"]) {
      expect([version, await sent(h, version, both)]).toEqual([version, { frame: [true, true, false], withheld: false }]);
    }
    for (const version of ["0.1.48", "0.1.48-dev.9", "0.1.9", "0.0.99", null, "", "garbage", "v0.1.49", "0.1"]) {
      expect([version, await sent(h, version, both)]).toEqual([version, { frame: [false, false, false], withheld: true }]);
    }
    // The version when the start is sent decides, not the one when it was asked for.
    expect(await sent(h, "0.1.48", both, "0.1.49")).toEqual({ frame: [false, false, false], withheld: true });
    expect(await sent(h, "0.1.49", both, "0.1.48")).toEqual({ frame: [true, true, false], withheld: false });
    // A start with no consent is not marked, whatever the agent.
    expect(await sent(h, "0.1.48", {})).toEqual({ frame: [false, false, false], withheld: false });
    // A caller cannot set the note: it is gone from the row before the start is sent.
    expect(await sent(h, "0.1.49", { ...both, startConsentWithheld: true })).toEqual({ frame: [true, true, false], withheld: false });
    for (const request of [{ ...both, startConsentWithheld: true }, { startConsentWithheld: true }]) {
      const row = await h.service.submit(consenting(request));
      expect([request, row.request]).toEqual([request, expect.not.objectContaining({ startConsentWithheld: expect.anything() })]);
      await h.drain();
      await h.answer(row.id, "ok");
    }
  });

  it("[TC-PDFLOW-571] a start sent again after a retry is judged again, and its note follows", async () => {
    const h = await harness();
    await allowed(h, A);
    h.state.agentVersion = "0.1.48";
    const row = await h.service.submit(consenting({ acceptFolderTrust: true, acceptBypassWarning: true }));
    await h.drain();
    expect((await h.row(row.id)).request?.startConsentWithheld).toBe(true);
    await h.answer(row.id, "AGENT_BUSY");
    // The agent was updated before the start went out again.
    h.state.agentVersion = "0.1.49";
    await h.elapse();
    const frames = h.frames.filter((candidate) => candidate.type === "dispatch" && candidate.dispatch.commandId === row.id);
    expect(frames.map((frame) => frame.type === "dispatch" && [frame.dispatch.acceptFolderTrust, frame.dispatch.acceptBypassWarning])).toEqual([[false, false], [true, true]]);
    expect((await h.row(row.id)).request).not.toHaveProperty("startConsentWithheld");
  });

  it("[TC-PDFLOW-572] a dry run's start to an older agent is sent nothing to act on: no consent and no judge", async () => {
    const h = await harness();
    await allowed(h, A);
    expect(await sent(h, "0.1.48", { judgeStartQuestions: true })).toEqual({ frame: [false, false, false], withheld: true });
    expect(await sent(h, "0.1.49", { judgeStartQuestions: true })).toEqual({ frame: [false, false, true], withheld: false });
  });
});

describe("[TC-PDFLOW-057] the dispatch keys migration", () => {
  it("widens the action and lets the check take keys and interrupt, and takes them back", async () => {
    const up: string[] = [];
    const runner = (queries: string[]): QueryRunner => ({ query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) }) as unknown as QueryRunner;
    await new AddDispatchKeys1792690000000().up(runner(up));
    expect(up.join("\n")).toContain(`ALTER COLUMN "action" TYPE varchar(16)`);
    expect(up.join("\n")).toContain(`CHECK ("action" IN ('send', 'start', 'screen', 'keys', 'interrupt'))`);
    // The desktop's SQLite schema comes from the entity: the same width.
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === SessionDispatch && entry.propertyName === "action");
    expect(column?.options).toMatchObject({ type: "varchar", length: 16 });
    const down: string[] = [];
    await new AddDispatchKeys1792690000000().down(runner(down));
    expect(down[0]).toBe(`DELETE FROM "session_dispatches" WHERE "action" IN ('keys', 'interrupt')`);
    expect(down.at(-1)).toContain(`CHECK ("action" IN ('send', 'start', 'screen'))`);
  });
});

describe("[TC-PDAUTO-037] a tmux session's permission ends with the session", () => {
  const tmux = (name: string, tmuxId: string) => ({ name, tmuxId, attached: 0, windows: 1 });
  const native = { name: "notes", backend: "native" as const, sessionId: A.sessionKey, attached: 0, windows: 1 };

  it("a new tmux server's $0 does not inherit the old $0's permission or lease", async () => {
    const h = await harness();
    h.state.openByDefault = false;
    await allowed(h, B, A);
    const lease = await h.service.lease(ORG, HOST, B, caller);
    await h.service.noteHeartbeat(HOST, [tmux("alpha", B.sessionKey), native]);
    expect(await h.service.isEnabled(ORG, HOST, B)).toBe(true);

    // The server ended: the agent sends a beat without it before the new server's sessions.
    await h.service.noteHeartbeat(HOST, [native]);
    await h.service.noteHeartbeat(HOST, [tmux("bravo", B.sessionKey), native]);

    expect(await h.service.isEnabled(ORG, HOST, B)).toBe(false);
    expect(await refusal(h.service.submit(send(B, "hello", lease.leaseId)))).toBe("SESSION_AUTOMATION_OFF");
    expect(await h.db.getRepository(AutomationSlot).count({ where: { holderId: lease.leaseId } })).toBe(0);
    // A native session's UUID is never reused, so a beat that misses it changes nothing.
    expect(await h.service.isEnabled(ORG, HOST, A)).toBe(true);
    const card = (await h.service.describe(ORG, [{ id: HOST, sessions: [tmux("bravo", B.sessionKey)] }])).get(automationKey(HOST, "tmux", B.sessionKey));
    expect(card?.enabled).toBe(false);
    expect(card?.lease ?? null).toBeNull();
  });

  it("a session the host keeps reporting keeps its permission and lease", async () => {
    const h = await harness();
    await allowed(h, B);
    const lease = await h.service.lease(ORG, HOST, B, caller);
    for (let beat = 0; beat < 3; beat++) await h.service.noteHeartbeat(HOST, [tmux(beat === 2 ? "renamed" : "alpha", B.sessionKey)]);
    expect(await h.service.isEnabled(ORG, HOST, B)).toBe(true);
    expect(await refusal(h.service.submit(send(B, "hello", lease.leaseId)))).toBe("accepted");
  });

  it("another host's beat does not end this host's sessions", async () => {
    const h = await harness();
    await allowed(h, B);
    await h.service.noteHeartbeat("22222222-2222-4222-8222-222222222222", []);
    expect(await h.service.isEnabled(ORG, HOST, B)).toBe(true);
  });
});

describe("session leases", () => {
  it("[TC-PDAUTO-018] one holder at a time; others are refused while it stands", async () => {
    const h = await harness();
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller);
    expect(await refusal(h.service.lease(ORG, HOST, A, { ...caller, id: "other" }))).toBe("SESSION_LEASED");
    expect(await refusal(h.service.submit(send(A)))).toBe("SESSION_LEASED");
    expect(await refusal(h.service.submit(send(A, "mine", lease.leaseId)))).toBe("accepted");
    expect((await h.service.releaseLease(ORG, lease.leaseId)).released).toBe(true);
    expect(await refusal(h.service.submit(send(A)))).toBe("accepted");
  });

  it("[TC-PDAUTO-029] a lease holds the session's input, not its screen: another caller still reads it", async () => {
    // An approval that asks a person to answer the AI has to be decidable over MCP too, and the
    // one deciding it must see the question. The pane shows it to a person; a read is no input.
    const h = await harness();
    await allowed(h, A);
    await h.service.lease(ORG, HOST, A, caller);
    expect(await refusal(h.service.submit(send(A)))).toBe("SESSION_LEASED");
    const read = await h.service.submit(screen(A));
    await h.drain();
    expect(sentIds(h)).toEqual([read.id]);
    await h.answer(read.id, "ok", { lines: ["❯ Allow this command?"] });
    expect((await h.row(read.id)).lines).toEqual(["❯ Allow this command?"]);
  });

  it("[TC-PDAUTO-018] expires, and stops taking dispatches once a person typed into the session", async () => {
    const h = await harness();
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000);
    const typedAt = Math.floor(h.clock.now / 1000) + 5;
    // Typing before the lease was taken does not count.
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 0, windows: 0, activity: { state: "idle", source: "screen", humanInputAt: typedAt - 10 } }]);
    expect(await refusal(h.service.submit(send(A, "x", lease.leaseId)))).toBe("accepted");
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "idle", source: "screen", humanInputAt: typedAt } }]);
    expect(await refusal(h.service.submit(send(A, "y", lease.leaseId)))).toBe("LEASE_INTERVENED");
    const described = await h.service.describe(ORG, [{ id: HOST, sessions: [] }]);
    expect([...described.values()][0]?.lease?.intervenedAt).not.toBeNull();

    h.clock.now += 61_000;
    await h.service.sweep();
    expect(await refusal(h.service.lease(ORG, HOST, A, caller))).toBe("accepted");
  });

  it("[TC-PDAUTO-018] counts a key pressed in the same second the lease was taken", async () => {
    // Measured on a live host: the lease at …:01.683, the key at …:01.9, reported as …:01.
    const h = await harness();
    await allowed(h, A);
    h.clock.now += 683;
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000);
    const sameSecond = Math.floor(h.clock.now / 1000);
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "draft", source: "screen", humanInputAt: sameSecond } }]);
    expect(await refusal(h.service.submit(send(A, "y", lease.leaseId)))).toBe("LEASE_INTERVENED");
    const intervenedAt = [...(await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).values()][0]?.lease?.intervenedAt;
    // Never earlier than the lease itself.
    expect(intervenedAt && Date.parse(intervenedAt)).toBeGreaterThanOrEqual(h.clock.now);
  });

  it("[TC-PDAUTO-100] an answer to the CLI's own question stops no lease", async () => {
    const h = await harness();
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000);
    const answeredAt = Math.floor(h.clock.now / 1000) + 2;
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "busy", source: "hook", humanAnswerAt: answeredAt } }]);
    expect(await refusal(h.service.submit(send(A, "x", lease.leaseId)))).toBe("accepted");
    expect([...(await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).values()][0]?.lease?.intervenedAt).toBeNull();
    // Typing after it still does.
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "idle", source: "hook", humanAnswerAt: answeredAt, humanInputAt: answeredAt + 1 } }]);
    expect(await refusal(h.service.submit(send(A, "y", lease.leaseId)))).toBe("LEASE_INTERVENED");
  });

  it("[TC-PDAUTO-101] a person's answer through the card or the API, while a run holds the session, is refused as today", async () => {
    const h = await harness();
    await allowed(h, A);
    await h.service.lease(ORG, HOST, A, { id: "flow-owner", name: "Flow", via: "flow" }, 60_000);
    const answer = { ...send(A), action: "answer", request: { option: "1" } } as unknown as Parameters<SessionDispatchService["submit"]>[0];
    expect(await refusal(h.service.submit(answer))).toBe("SESSION_LEASED");
  });

  it("[TC-PDFLOW-060] takes dispatches again once its holder acknowledged the typing it saw, until a person types again", async () => {
    const h = await harness();
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000);
    const typed = (at: number) => h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "idle", source: "hook", humanInputAt: at } }]);
    const first = Math.floor(h.clock.now / 1000) + 2;
    const second = first + 3;
    await typed(first);
    await typed(second);
    expect(await refusal(h.service.submit(send(A, "x", lease.leaseId)))).toBe("LEASE_INTERVENED");

    // What the holder saw: the latest typing, `second`. Acknowledging less leaves it blocked.
    expect(await h.service.acknowledgeIntervention(ORG, lease.leaseId, new Date(first * 1000))).toEqual({ acknowledged: false, reason: "later", intervenedAt: new Date(second * 1000).toISOString(), intervenedBy: null });
    expect(await refusal(h.service.submit(send(A, "x", lease.leaseId)))).toBe("LEASE_INTERVENED");
    expect(await h.service.acknowledgeIntervention(ORG, lease.leaseId, new Date(second * 1000))).toEqual({ acknowledged: true });
    expect(await refusal(h.service.submit(send(A, "x", lease.leaseId)))).toBe("accepted");
    expect([...(await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).values()][0]?.lease?.intervenedAt).toBeNull();
    expect(await h.service.acknowledgeIntervention(ORG, lease.leaseId, new Date(second * 1000))).toEqual({ acknowledged: false, reason: "none" });
    // The heartbeats keep reporting the typing that was acknowledged: it does not block again.
    await typed(second);
    expect(await refusal(h.service.submit(send(A, "y", lease.leaseId)))).toBe("accepted");
    // A person types again: blocked again.
    await typed(second + 1);
    expect(await refusal(h.service.submit(send(A, "z", lease.leaseId)))).toBe("LEASE_INTERVENED");
    // Nothing to acknowledge on another organization's lease or one that is gone.
    expect(await h.service.acknowledgeIntervention("other", lease.leaseId, new Date((second + 1) * 1000))).toEqual({ acknowledged: false, reason: "gone" });
    await h.service.releaseLease(ORG, lease.leaseId);
    expect(await h.service.acknowledgeIntervention(ORG, lease.leaseId, new Date((second + 1) * 1000))).toEqual({ acknowledged: false, reason: "gone" });
  });
});

describe("[TC-PDFLOW-333] the session's card says which run holds it, and what tags the run set", () => {
  const RUN = "22222222-2222-4222-8222-222222222222";
  const OTHER_RUN = "33333333-3333-4333-8333-333333333333";
  const chips = new Map([[RUN, { label: "acme/app#7", subject: true }], [OTHER_RUN, { label: "Nightly build", subject: false }]]);
  const card = async (h: Harness, target: DispatchTarget) => (await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).get(automationKey(HOST, target.backend, target.sessionKey))?.lease;

  it("[TC-PDFLOW-333] a run's lease carries its chip text and its tags; a lease nobody's run holds carries none", async () => {
    const h = await harness();
    h.service.setRunChips(async (ids) => new Map(ids.flatMap((id) => (chips.has(id) ? [[id, chips.get(id)!] as const] : []))));
    await allowed(h, A);
    await allowed(h, B);
    const run = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    await h.service.lease(ORG, HOST, B, caller, 60_000);
    expect((await card(h, A))?.run).toEqual({ runId: RUN, label: "acme/app#7", subject: true, tags: [] });
    expect((await card(h, B))?.run).toBeUndefined();
    expect(await h.service.setRunTags(ORG, run.leaseId, RUN, ["plan", "pass 2"])).toBe(true);
    expect((await card(h, A))?.run?.tags).toEqual(["plan", "pass 2"]);
    // Another organization cannot tag it, and an empty list clears.
    expect(await h.service.setRunTags("other-org", run.leaseId, RUN, ["x"])).toBe(false);
    expect((await card(h, A))?.run?.tags).toEqual(["plan", "pass 2"]);
    expect(await h.service.setRunTags(ORG, run.leaseId, RUN, [])).toBe(true);
    expect((await card(h, A))?.run?.tags).toEqual([]);
  });

  it("[TC-PDFLOW-333] the workflow's name stands in for a run with no subject, and a run that is gone shows no chip", async () => {
    const h = await harness();
    h.service.setRunChips(async (ids) => new Map(ids.flatMap((id) => (id === OTHER_RUN ? [[id, chips.get(id)!] as const] : []))));
    await allowed(h, A);
    await allowed(h, B);
    await h.service.lease(ORG, HOST, A, caller, 60_000, OTHER_RUN);
    await h.service.lease(ORG, HOST, B, caller, 60_000, RUN);
    expect((await card(h, A))?.run).toMatchObject({ label: "Nightly build", subject: false });
    expect((await card(h, B))?.run).toBeUndefined();
  });

  it("[TC-PDFLOW-333] the chip and its tags are gone with the lease: released, expired", async () => {
    const h = await harness();
    h.service.setRunChips(async () => new Map([[RUN, chips.get(RUN)!]]));
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    await h.service.setRunTags(ORG, lease.leaseId, RUN, ["x"]);
    await h.service.releaseLease(ORG, lease.leaseId);
    expect((await card(h, A)) ?? null).toBeNull();
    expect(await h.db.getRepository(AutomationSlot).count()).toBe(0);
    // A new hold starts with none of the old one's tags.
    const again = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    expect((await card(h, A))?.run?.tags).toEqual([]);
    h.clock.now += 61_000;
    await h.service.sweep();
    expect((await card(h, A)) ?? null).toBeNull();
    expect(await h.service.setRunTags(ORG, again.leaseId, RUN, ["late"])).toBe(false);
  });

  it("[TC-PDFLOW-333] a person typing into the held session shows in the same card, for the screen to take the chip away", async () => {
    const h = await harness();
    h.service.setRunChips(async () => new Map([[RUN, chips.get(RUN)!]]));
    await allowed(h, A);
    await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    const typedAt = Math.floor(h.clock.now / 1000) + 5;
    await h.service.noteHeartbeat(HOST, [{ name: "a", backend: "native", sessionId: A.sessionKey, attached: 1, windows: 0, activity: { state: "idle", source: "screen", humanInputAt: typedAt } }]);
    const lease = await card(h, A);
    expect(lease?.intervenedAt).not.toBeNull();
    expect(lease?.run?.label).toBe("acme/app#7");
  });

  it("[TC-PDFLOW-333] the migration adds the two columns and takes them back", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddLeaseRunTags1792870000000().up(runner);
    expect(queries.join("\n")).toContain(`ADD COLUMN "runId" uuid`);
    expect(queries.join("\n")).toContain(`ADD COLUMN "runTags" jsonb`);
    // Additive only: nothing is dropped, rewritten or made required.
    expect(queries.join("\n")).not.toMatch(/DROP|NOT NULL|UPDATE/);
    queries.length = 0;
    await new AddLeaseRunTags1792870000000().down(runner);
    expect(queries.join("\n")).toMatch(/DROP COLUMN "runTags"[\s\S]*DROP COLUMN "runId"/);
  });
});

describe("[TC-PDFLOW-480] tags land only on the run's own live lease", () => {
  const RUN = "22222222-2222-4222-8222-222222222222";
  const OTHER = "33333333-3333-4333-8333-333333333333";

  it("[TC-PDFLOW-480] a lease another run holds, or one taken with no run, takes no tags and says so", async () => {
    const h = await harness();
    await allowed(h, A);
    await allowed(h, B);
    const mine = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    const code = await h.service.lease(ORG, HOST, B, caller, 60_000);
    expect(await h.service.setRunTags(ORG, mine.leaseId, OTHER, ["x"])).toBe(false);
    expect(await h.service.setRunTags(ORG, code.leaseId, RUN, ["x"])).toBe(false);
    const rows = await h.db.getRepository(AutomationSlot).find({ where: { kind: "lease" } });
    expect(rows.map((row) => row.runTags ?? null)).toEqual([null, null]);
    expect(await h.service.setRunTags(ORG, mine.leaseId, RUN, ["x"])).toBe(true);
  });

  it("[TC-PDFLOW-480] the update itself refuses a lease that ran out between the read and the write", async () => {
    const h = await harness();
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now);
    expect(await slots.setRunTags(lease.leaseId, RUN, ["x"])).toBe(true);
    h.clock.now += 61_000;
    expect(await slots.setRunTags(lease.leaseId, RUN, ["late"])).toBe(false);
    expect((await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: lease.leaseId })).runTags).toEqual(["x"]);
  });
});

describe("[TC-PDFLOW-484] the screens are told of a tag, and a chip that cannot be read costs the card nothing", () => {
  const RUN = "22222222-2222-4222-8222-222222222222";

  it("[TC-PDFLOW-484] setting tags tells the host's screens once, and a refused set tells nobody", async () => {
    const h = await harness();
    const told: string[] = [];
    h.service.onChange((hostId) => told.push(hostId));
    await allowed(h, A);
    const lease = await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    told.length = 0;
    expect(await h.service.setRunTags(ORG, lease.leaseId, RUN, ["x"])).toBe(true);
    expect(told).toEqual([HOST]);
    told.length = 0;
    expect(await h.service.setRunTags("other-org", lease.leaseId, RUN, ["y"])).toBe(false);
    expect(told).toEqual([]);
  });

  it("[TC-PDFLOW-484] a resolver that fails leaves the lease on the card without a run", async () => {
    const h = await harness();
    h.service.setRunChips(async () => { throw new Error("database down"); });
    await allowed(h, A);
    await h.service.lease(ORG, HOST, A, caller, 60_000, RUN);
    const lease = (await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).get(automationKey(HOST, A.backend, A.sessionKey))?.lease;
    expect(lease).toBeTruthy();
    expect(lease?.run).toBeUndefined();
  });
});
