import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import type { AgentTerminalAbility, MuxHumanInput } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { Host } from "../hosts/host.entity";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots } from "./automation-slots";
import { interventionAudit } from "./intervention";
import { submittedAt, type SubmittedRow } from "./own-prompt";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionAutomation } from "./session-automation.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import { SessionDispatchService, type DispatchCaller, type DispatchTarget } from "./session-dispatch.service";
import type { SwitchCaller } from "./session-switches";

const ORG = "personal:owner";
const HOST = "11111111-1111-4111-8111-111111111111";
const A: DispatchTarget = { backend: "tmux", sessionKey: "$7" };
/** The same tmux id, as every host has one. */
const OTHER_HOST = "22222222-2222-4222-8222-222222222222";
const B: DispatchTarget = { backend: "native", sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
/** A session beside `A` on the same server. */
const C: DispatchTarget = { backend: "tmux", sessionKey: "$8" };
const caller: DispatchCaller & SwitchCaller = { id: "user-1", name: "Owner", via: "web", by: "person" };
const MINUTE = 60_000;
/** What an agent says of a prompt it takes for a person's. */
const PROMPT: MuxHumanInput = { source: "prompt", origin: "typed" };

interface Harness {
  db: DataSource;
  root: string;
  service: SessionDispatchService;
  clock: { now: number };
  audit: AuditEntry[];
  /** Holds `target` for three hours. */
  hold(target?: DispatchTarget, host?: string): Promise<string>;
  /**
   * One request of pdmux's, from its start to the agent's answer 1.3 s later; returns the second
   * the CLI stamped its prompt in, as the hook reports it.
   */
  request(leaseId: string | null, options?: { target?: DispatchTarget; submit?: boolean; code?: string; keys?: boolean }): Promise<number>;
  /** One heartbeat that reports a person's input in the second `at`. */
  report(at: number, by?: MuxHumanInput | null, target?: DispatchTarget, host?: string): Promise<void>;
  /** Whether a person's input stopped the lease. */
  stopped(leaseId: string): Promise<boolean>;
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
  const root = await mkdtemp(join(tmpdir(), "pdmux-own-prompt-test-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  await db.getRepository(Host).insert([{ id: HOST, organizationId: ORG, label: "lab" }, { id: OTHER_HOST, organizationId: ORG, label: "lab-2" }]);
  const clock = { now: Date.parse("2026-12-16T00:00:00.400Z") };
  const service = new SessionDispatchService(
    { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
    new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now, () => undefined),
    { async get(_organizationId, id) { return { id, organizationId: ORG, enabled: true, agentVersion: "0.1.50" } as Host; } },
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS }) },
    { isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility, sendToHost: () => true },
    { async enqueue() { return undefined; } },
    async () => true,
    () => clock.now,
  );
  const audit: AuditEntry[] = [];
  service.onIntervened(({ slot, target, by }) => audit.push(interventionAudit({ ...target, leaseId: slot.holderId, ownerId: slot.ownerId, hostId: slot.hostId, by })));
  for (const target of [A, B, C]) await service.setEnabled(ORG, HOST, target, true, caller);
  await service.setEnabled(ORG, OTHER_HOST, A, true, caller);
  const h: Harness = {
    db, root, service, clock, audit,
    async hold(target = A, host = HOST) {
      return (await service.lease(ORG, host, target, caller, 180 * MINUTE)).leaseId;
    },
    async request(leaseId, { target = A, submit = true, code = "ok", keys = false } = {}) {
      const row = await service.submit({
        organizationId: ORG, hostId: HOST, target, caller, leaseId,
        ...(keys ? { action: "keys", request: { keys: ["1"], text: "go on", submit } } : { action: "send", request: { text: "go on", submit } }),
      });
      await service.run({ id: row.id });
      clock.now += 700;
      const stamped = Math.floor(clock.now / 1000);
      clock.now += 600;
      if (code !== "") await service.settle(HOST, { commandId: row.id, code, message: "", lines: [] });
      return stamped;
    },
    async report(at, by = PROMPT, target = A, host = HOST) {
      const activity = { state: "busy" as const, source: "hook" as const, humanInputAt: at, ...(by ? { humanInputBy: by } : {}) };
      // Every session the host has, as a heartbeat lists them: a tmux session left out loses its lease.
      await service.noteHeartbeat(host, [A, B, C].map((session) => ({
        name: session.sessionKey, attached: 1, windows: 1, backend: session.backend,
        ...(session.backend === "tmux" ? { tmuxId: session.sessionKey } : { sessionId: session.sessionKey }),
        ...(session === target ? { activity } : {}),
      })));
    },
    async stopped(leaseId) {
      const held = [...(await service.describe(ORG, [HOST, OTHER_HOST].map((id) => ({ id, sessions: [] })))).values()].find((session) => session.lease?.leaseId === leaseId);
      if (!held?.lease) throw new Error("The lease is gone");
      return held.lease.intervenedAt !== null;
    },
  };
  made.push(h);
  return h;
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

describe("[TC-PDAUTO-146] a prompt pdmux submitted that an older agent reports as a person's later", () => {
  it("[TC-PDAUTO-146] stops no lease and writes no audit row, and a person's prompt after it still does both", async () => {
    const h = await harness();
    const lease = await h.hold();
    const first = await h.request(lease);
    h.clock.now += 40 * MINUTE;
    await h.request(lease);
    // The agent keeps reporting the same input, beat after beat.
    for (let beat = 0; beat < 3; beat++) await h.report(first);
    expect(await h.stopped(lease)).toBe(false);
    expect(h.audit).toEqual([]);
    expect(await refusal(h.request(lease))).toBe("accepted");

    h.clock.now += 20_000;
    await h.report(Math.floor(h.clock.now / 1000));
    expect(await h.stopped(lease)).toBe(true);
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({ action: "session.lease.intervened", metadata: { leaseId: lease, source: "prompt" } });
    expect(await refusal(h.request(lease))).toBe("LEASE_INTERVENED");
  });

  it("[TC-PDAUTO-146] is known in a native session and as the text of an answer", async () => {
    const h = await harness();
    const lease = await h.hold(B);
    const answered = await h.request(lease, { target: B, keys: true });
    h.clock.now += 11 * MINUTE;
    await h.report(answered, PROMPT, B);
    expect(await h.stopped(lease)).toBe(false);
    h.clock.now += 20_000;
    await h.report(Math.floor(h.clock.now / 1000), PROMPT, B);
    expect(await h.stopped(lease)).toBe(true);
  });

  it("[TC-PDAUTO-146] is known only in its own session: the same second in another one, or on another host, is a person's", async () => {
    const h = await harness();
    const sentTo = await h.hold(A);
    const others = [[C, HOST], [A, OTHER_HOST]] as const;
    const leases = [await h.hold(C), await h.hold(A, OTHER_HOST)];
    const own = await h.request(sentTo);
    for (const [index, [target, host]] of others.entries()) {
      await h.report(own, PROMPT, target, host);
      expect([host, target.sessionKey, await h.stopped(leases[index] ?? "")]).toEqual([host, target.sessionKey, true]);
    }
    await h.report(own);
    expect(await h.stopped(sentTo)).toBe(false);
  });

  it("[TC-PDAUTO-146] counts from 2 s before the request to 2 s after its answer, the agent's own margin", () => {
    const at = Date.parse("2026-12-16T00:00:10Z");
    const second = at / 1000;
    const row: SubmittedRow = { textBytes: 5, request: { submit: true }, sentAt: new Date(at), finishedAt: new Date(at + 1_000) };
    expect([-4, -3, -2, 0, 1, 3, 4].map((offset) => submittedAt([row], second + offset))).toEqual([false, false, true, true, true, true, false]);
    // A request with no text pressed keys or read the screen, and one with no answer may have typed nothing.
    expect(submittedAt([{ ...row, textBytes: 0 }], second)).toBe(false);
    expect(submittedAt([{ ...row, finishedAt: null }], second)).toBe(false);
  });
});

describe("[TC-PDAUTO-147] a person's prompt around pdmux's own", () => {
  it("[TC-PDAUTO-147] stops the lease when it came between two requests and is reported after the second", async () => {
    const h = await harness();
    const lease = await h.hold();
    await h.request(lease);
    h.clock.now += 5 * MINUTE;
    const person = Math.floor(h.clock.now / 1000);
    h.clock.now += 4 * MINUTE;
    await h.request(lease);
    await h.report(person);
    expect(await h.stopped(lease)).toBe(true);
    expect(h.audit).toHaveLength(1);
  });

  it("[TC-PDAUTO-147] stops the lease when pdmux's request of that second put nothing in, or nobody knows", async () => {
    // The person's prompt is why the first was refused: the CLI was busy with it.
    for (const code of ["SESSION_BUSY", "SUBMIT_UNCONFIRMED", "AGENT_SILENT", ""]) {
      const h = await harness();
      const lease = await h.hold();
      await h.report(await h.request(lease, { code }));
      expect([code, await h.stopped(lease)]).toEqual([code, true]);
    }
  });
});

describe("[TC-PDAUTO-148] input in the second of pdmux's own prompt that is not reported as a prompt", () => {
  it("[TC-PDAUTO-148] stops the lease when it is typed keys, and when the agent names no source", async () => {
    for (const by of [{ source: "keys" }, null]) {
      const h = await harness();
      const lease = await h.hold();
      const own = await h.request(lease);
      h.clock.now += 40 * MINUTE;
      await h.request(lease);
      await h.report(own);
      expect(await h.stopped(lease)).toBe(false);
      await h.report(own, by);
      expect([by, await h.stopped(lease)]).toEqual([by, true]);
      expect(h.audit).toHaveLength(1);
    }
  });
});

describe("[TC-PDAUTO-149] text pdmux left in the input box without submitting it", () => {
  it("[TC-PDAUTO-149] is a person's prompt once a person presses Enter on it", async () => {
    const h = await harness();
    const lease = await h.hold();
    const left = await h.request(lease, { submit: false });
    await h.report(left + 1);
    expect(await h.stopped(lease)).toBe(true);

    // The same second of a request that did press Enter is pdmux's.
    const other = await harness();
    const held = await other.hold();
    const submitted = await other.request(held);
    await other.report(submitted + 1);
    expect(await other.stopped(held)).toBe(false);
  });
});

describe("[TC-PDAUTO-150] a session that changed hands after pdmux's prompt", () => {
  it("[TC-PDAUTO-150] still knows the prompt of the lease before, and of a request that held none", async () => {
    for (const before of ["a lease", "no lease"]) {
      const h = await harness();
      const first = before === "a lease" ? await h.hold() : null;
      const own = await h.request(first);
      if (first) await h.service.releaseLease(ORG, first);
      // Continued at once: the new lease starts in the very second the prompt went in, and typing
      // in that second counts against it.
      const lease = await h.hold();
      expect(Math.floor(h.clock.now / 1000)).toBe(own);
      await h.report(own);
      expect([before, await h.stopped(lease)]).toEqual([before, false]);

      h.clock.now += 20_000;
      await h.report(Math.floor(h.clock.now / 1000));
      expect([before, await h.stopped(lease)]).toEqual([before, true]);
    }
  });
});

describe("[TC-PDCOORD-341] a chat message as pdmux's own prompt", () => {
  it("[TC-PDCOORD-341] counts while it is with the agent where the CLI takes it by its own means, and like any typed text where it was typed", () => {
    const sentAt = new Date(1_797_000_000_000);
    const at = sentAt.getTime() / 1000 + 1;
    const row = (request: SubmittedRow["request"], finishedAt: Date | null = null): SubmittedRow => ({ textBytes: 5, request, sentAt, finishedAt });
    expect(submittedAt([row({ submit: true, inlet: true })], at)).toBe(true);
    expect(submittedAt([row({ submit: true, inlet: true, typed: true })], at)).toBe(false);
    expect(submittedAt([row({ submit: true, inlet: true, typed: true }, sentAt)], at)).toBe(true);
  });
});
