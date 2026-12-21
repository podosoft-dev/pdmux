import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMetadataArgsStorage, type DataSource, type QueryRunner } from "typeorm";

import type { AgentTerminalAbility, MuxActivity, MuxSession } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { Host } from "../hosts/host.entity";
import { AddLeaseIntervenedBy1792795000000 } from "../migrations/1792795000000-AddLeaseIntervenedBy";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots } from "./automation-slots";
import { interventionAudit, interventionBasis, interventionMessage } from "./intervention";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionAutomation } from "./session-automation.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import { SessionDispatchService, type DispatchCaller, type DispatchTarget, type LeaseIntervention } from "./session-dispatch.service";
import type { SwitchCaller } from "./session-switches";

const ORG = "personal:owner";
const HOST = "11111111-1111-4111-8111-111111111111";
const NATIVE: DispatchTarget = { backend: "native", sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const TMUX: DispatchTarget = { backend: "tmux", sessionKey: "$7" };
const caller: DispatchCaller & SwitchCaller = { id: "user-1", name: "Owner", via: "web", by: "person" };

interface Harness {
  db: DataSource;
  root: string;
  service: SessionDispatchService;
  clock: { now: number };
  stops: LeaseIntervention[];
}

const made: Harness[] = [];
afterEach(async () => {
  for (const h of made.splice(0)) {
    h.service.stop();
    await h.db.destroy();
    await rm(h.root, { recursive: true, force: true });
  }
});

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-intervention-test-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  await db.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "lab" });
  const clock = { now: Date.parse("2026-12-14T00:00:00Z") };
  const service = new SessionDispatchService(
    { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
    new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
    { async get(_organizationId, id) { return { id, organizationId: ORG, enabled: true, agentVersion: "0.1.49" } as Host; } },
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS }) },
    { isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility, sendToHost: () => true },
    { async enqueue() { return undefined; } },
    async () => true,
    () => clock.now,
  );
  const stops: LeaseIntervention[] = [];
  service.onIntervened((event) => stops.push(event));
  const h = { db, root, service, clock, stops };
  made.push(h);
  return h;
}

function session(target: DispatchTarget, activity: MuxActivity): MuxSession {
  return target.backend === "tmux"
    ? { name: "work", backend: "tmux", tmuxId: target.sessionKey, attached: 1, windows: 1, activity }
    : { name: "work", backend: "native", sessionId: target.sessionKey, attached: 1, windows: 0, activity };
}

async function refused(promise: Promise<unknown>): Promise<AppException | null> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  return null;
}

async function leaseOf(h: Harness) {
  return [...(await h.service.describe(ORG, [{ id: HOST, sessions: [] }])).values()][0]?.lease ?? null;
}

describe("[TC-PDAUTO-080] a lease a person stopped keeps what the person's input was", () => {
  it("[TC-PDAUTO-080] records the source, the tag and the origin, and follows the latest typing", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, NATIVE, true, caller);
    const lease = await h.service.lease(ORG, HOST, NATIVE, caller, 60_000);
    expect(lease.intervenedBy).toBeNull();
    const now = Math.floor(h.clock.now / 1000);
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "hook", humanInputAt: now + 2, humanInputBy: { source: "prompt", tag: "relay-next", origin: "typed" } })]);
    expect((await leaseOf(h))?.intervenedBy).toEqual({ source: "prompt", tag: "relay-next", origin: "typed" });
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "screen", humanInputAt: now + 5, humanInputBy: { source: "keys" } })]);
    expect((await leaseOf(h))?.intervenedBy).toEqual({ source: "keys" });
    // The same in the host view a pane reads.
    const views = await h.service.decorate(ORG, [{ id: HOST, sessions: [session(NATIVE, { state: "idle", source: "screen" })] } as never]);
    expect(views[0]?.sessions[0]?.automation?.lease?.intervenedBy).toEqual({ source: "keys" });
  });

  it("[TC-PDAUTO-080] keeps nothing an older agent did not say, and nothing that is not a plain word", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, NATIVE, true, caller);
    await h.service.lease(ORG, HOST, NATIVE, caller, 60_000);
    const now = Math.floor(h.clock.now / 1000);
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "hook", humanInputAt: now + 2 })]);
    expect((await leaseOf(h))?.intervenedBy).toBeNull();
    expect(interventionBasis({ source: "prompt", tag: "<b>", origin: "Typed By Hand" })).toEqual({ source: "prompt" });
    expect(interventionBasis({ source: "Keys!" })).toBeNull();
  });
});

describe("[TC-PDAUTO-081] the refusal says what the person did", () => {
  it("[TC-PDAUTO-081] words keys, a prompt and its tag, and an older agent as before, with the basis in its details", async () => {
    expect(interventionMessage({ source: "keys" })).toBe("A person typed into this session through a pdmux terminal; release the lease to continue");
    expect(interventionMessage({ source: "prompt", tag: "relay-next", origin: "typed" })).toBe("A person submitted a prompt starting with <relay-next> in this session's CLI; release the lease to continue");
    expect(interventionMessage({ source: "prompt" })).toBe("A person submitted a prompt in this session's CLI; release the lease to continue");
    expect(interventionMessage({ source: "voice" })).toBe("A person's input (voice) reached this session; release the lease to continue");
    expect(interventionMessage(null)).toBe("A person typed into this session; release the lease to continue");

    const h = await harness();
    await h.service.setEnabled(ORG, HOST, NATIVE, true, caller);
    const lease = await h.service.lease(ORG, HOST, NATIVE, caller, 60_000);
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "screen", humanInputAt: Math.floor(h.clock.now / 1000) + 1, humanInputBy: { source: "keys" } })]);
    const refusal = await refused(h.service.submit({ organizationId: ORG, hostId: HOST, target: NATIVE, action: "send", request: { text: "go", submit: true }, caller, leaseId: lease.leaseId }));
    expect(refusal?.code).toBe("LEASE_INTERVENED");
    expect(refusal?.message).toBe(interventionMessage({ source: "keys" }));
    expect(refusal?.details).toEqual({ intervenedBy: { source: "keys" } });
  });
});

describe("[TC-PDMCP-145] a dispatch the stop refused says what the person did", () => {
  it("[TC-PDMCP-145] a dispatch queued before the person typed is refused with the sentence", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, NATIVE, true, caller);
    const lease = await h.service.lease(ORG, HOST, NATIVE, caller, 60_000);
    const queued = await h.service.submit({ organizationId: ORG, hostId: HOST, target: NATIVE, action: "send", request: { text: "go", submit: true }, caller, leaseId: lease.leaseId });
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "hook", humanInputAt: Math.floor(h.clock.now / 1000) + 1, humanInputBy: { source: "prompt", tag: "relay-next" } })]);
    await h.service.run({ id: queued.id });
    expect(await h.service.get(ORG, queued.id)).toMatchObject({
      status: "refused",
      code: "LEASE_INTERVENED",
      message: "A person submitted a prompt starting with <relay-next> in this session's CLI; release the lease to continue",
    });
  });
});

describe("[TC-PDAUTO-082] a lease a person stopped is audited once, by source and tag", () => {
  it("[TC-PDAUTO-082] tells its listener once per stop, not per heartbeat while the person types", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, NATIVE, true, caller);
    const lease = await h.service.lease(ORG, HOST, NATIVE, caller, 60_000);
    const now = Math.floor(h.clock.now / 1000);
    for (const at of [now + 1, now + 2, now + 3]) {
      await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "screen", humanInputAt: at, humanInputBy: { source: "keys" } })]);
    }
    expect(h.stops.map((stop) => [stop.slot.holderId, stop.by])).toEqual([[lease.leaseId, { source: "keys" }]]);
    // Acknowledged, then a person types again: a second stop.
    expect((await h.service.acknowledgeIntervention(ORG, lease.leaseId, new Date((now + 3) * 1000))).acknowledged).toBe(true);
    expect((await leaseOf(h))?.intervenedBy).toBeNull();
    // Not kept past its use: the row itself forgets it.
    expect((await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: lease.leaseId })).intervenedBy).toBeNull();
    await h.service.noteHeartbeat(HOST, [session(NATIVE, { state: "busy", source: "hook", humanInputAt: now + 9, humanInputBy: { source: "prompt", tag: "relay-next", origin: "typed" } })]);
    expect(h.stops).toHaveLength(2);
  });

  it("[TC-PDAUTO-082] the row carries the source and the tag only", () => {
    const entry = interventionAudit({ leaseId: "l1", ownerId: "user-1", hostId: HOST, backend: "native", sessionKey: NATIVE.sessionKey, by: { source: "prompt", tag: "relay-next", origin: "typed" } });
    expect(entry).toEqual({
      action: "session.lease.intervened",
      actorId: "user-1",
      targetType: "host",
      targetId: HOST,
      metadata: { leaseId: "l1", backend: "native", sessionKey: NATIVE.sessionKey, source: "prompt", tag: "relay-next" },
    });
    expect(interventionAudit({ leaseId: "l1", ownerId: null, hostId: HOST, backend: "tmux", sessionKey: "$7", by: null }).metadata).toEqual({ leaseId: "l1", backend: "tmux", sessionKey: "$7", source: null, tag: null });
  });
});

describe("[TC-PDAUTO-083] the basis column", () => {
  it("[TC-PDAUTO-083] is added nullable and without a default, ahead of the code, and dropped on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddLeaseIntervenedBy1792795000000().up(runner);
    expect(queries).toEqual([`ALTER TABLE "automation_slots" ADD COLUMN "intervenedBy" jsonb`]);
    await new AddLeaseIntervenedBy1792795000000().down(runner);
    expect(queries.at(-1)).toBe(`ALTER TABLE "automation_slots" DROP COLUMN "intervenedBy"`);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === AutomationSlot && entry.propertyName === "intervenedBy");
    expect(column?.options).toMatchObject({ type: "jsonb", nullable: true });
    expect(column?.options).not.toHaveProperty("default");
  });
});

describe("[TC-PDFLOW-320] a tmux session's typed key stops its lease, as a native session's does", () => {
  it("[TC-PDFLOW-320] stops the lease by keys and refuses the run's next dispatch", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, TMUX, true, caller);
    const lease = await h.service.lease(ORG, HOST, TMUX, caller, 60_000);
    await h.service.noteHeartbeat(HOST, [session(TMUX, { state: "busy", source: "screen", humanInputAt: Math.floor(h.clock.now / 1000) + 1, humanInputBy: { source: "keys" } })]);
    const refusal = await refused(h.service.submit({ organizationId: ORG, hostId: HOST, target: TMUX, action: "send", request: { text: "go", submit: true }, caller, leaseId: lease.leaseId }));
    expect(refusal?.code).toBe("LEASE_INTERVENED");
    expect((await leaseOf(h))?.intervenedBy).toEqual({ source: "keys" });
  });

  it("[TC-PDFLOW-322] a tmux session nobody typed into keeps its lease taking dispatches", async () => {
    const h = await harness();
    await h.service.setEnabled(ORG, HOST, TMUX, true, caller);
    const lease = await h.service.lease(ORG, HOST, TMUX, caller, 60_000);
    // A viewer that only looked, scrolled or resized: the agent reports no input time.
    await h.service.noteHeartbeat(HOST, [session(TMUX, { state: "busy", source: "screen" })]);
    expect(await refused(h.service.submit({ organizationId: ORG, hostId: HOST, target: TMUX, action: "send", request: { text: "go", submit: true }, caller, leaseId: lease.leaseId }))).toBeNull();
    expect((await leaseOf(h))?.intervenedAt).toBeNull();
  });
});
