import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import type { AgentDownstream, AgentTerminalAbility, MuxAsk } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { viewClock } from "../hosts/host-clock";
import type { HostView } from "../hosts/host-view";
import { Host } from "../hosts/host.entity";
import { personAnswerOutput } from "../workflows/person-answer";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots } from "./automation-slots";
import { askIdOf } from "./person-answer-pass";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionAutomation } from "./session-automation.entity";
import { SessionDispatch } from "./session-dispatch.entity";
import { SessionDispatchService, type DispatchCaller, type DispatchSubmit, type DispatchTarget } from "./session-dispatch.service";
import type { SwitchCaller } from "./session-switches";

const ORG = "personal:owner";
const HOST = "11111111-1111-4111-8111-111111111111";
const A: DispatchTarget = { backend: "native", sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
const person: DispatchCaller & SwitchCaller = { id: "user-1", name: "Owner", via: "web", by: "person" };
const run: DispatchCaller = { id: "run-1", name: "A workflow", via: "flow" };
// `id` is the same-question stream's contract field (absent from this branch's schema), hence the assertion.
const PERMISSION: MuxAsk = { kind: "permission", tool: "Bash", text: "Run `ls` in the work folder? 📁", questions: [], id: "ask-1" } as MuxAsk;
const OTHER: MuxAsk = { kind: "permission", tool: "Bash", text: "Run `rm -rf build`? 📁", questions: [], id: "ask-2" } as MuxAsk;

interface Harness {
  db: DataSource;
  root: string;
  service: SessionDispatchService;
  frames: AgentDownstream[];
  queued: string[];
  clock: { now: number };
  state: { ask: MuxAsk | null };
  drain(): Promise<void>;
  row(id: string): Promise<SessionDispatch>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    h.service.stop();
    await h.db.destroy();
    await rm(h.root, { recursive: true, force: true });
  }
});

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-answer-pass-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  await db.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "lab" });
  const clock = { now: Date.parse("2026-12-15T00:00:00Z") };
  const state: { ask: MuxAsk | null } = { ask: PERMISSION };
  const frames: AgentDownstream[] = [];
  const queued: string[] = [];
  const service = new SessionDispatchService(
    { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
    new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
    {
      async get(_organizationId, id) {
        return { id, organizationId: ORG, enabled: true, agentVersion: "0.1.47" } as Host;
      },
      // What the last heartbeat said the session's CLI asks.
      async getView() {
        const session = { backend: "native", sessionId: A.sessionKey, activity: { state: "waiting", ...(state.ask ? { ask: state.ask } : {}) } };
        return { sessions: [session] } as unknown as Pick<HostView, "sessions">;
      },
    },
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
    {
      isConnected: () => true,
      isReady: () => true,
      terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility,
      sendToHost: (_hostId, frame) => {
        frames.push(frame);
        return true;
      },
    },
    { async enqueue(_name, payload) { queued.push((payload as { id: string }).id); } },
    async () => true,
    () => clock.now,
  );
  const made: Harness = {
    db, root, service, frames, queued, clock, state,
    async drain() {
      while (queued.length > 0) {
        const id = queued.shift();
        if (id) await service.run({ id });
      }
    },
    async row(id) {
      return db.getRepository(SessionDispatch).findOneOrFail({ where: { id } });
    },
  };
  harnesses.push(made);
  await service.setEnabled(ORG, HOST, A, true, person);
  return made;
}

function keys(caller: DispatchCaller, extra: { personAnswer?: boolean; askId?: string } = {}): DispatchSubmit {
  const { personAnswer, askId } = extra;
  return {
    organizationId: ORG, hostId: HOST, target: A, action: "keys", caller,
    request: { keys: ["enter"], text: "", submit: false, ...(askId ? { askId } : {}) },
    ...(personAnswer === undefined ? {} : { personAnswer }),
  };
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

describe("[TC-PDAUTO-102] a person's answer to the question shown passes a run's lease; a key does not", () => {
  it("lets a signed-in person's keys for the shown question through; the lease is not stopped and the step keeps the time", async () => {
    const h = await harness();
    const lease = await h.service.lease(ORG, HOST, A, run);
    const since = h.clock.now;
    const answer = await h.service.submit(keys(person, { personAnswer: true, askId: askIdOf(PERMISSION)! }));
    await h.drain();
    expect(h.frames.some((frame) => frame.type === "dispatch" && frame.dispatch.commandId === answer.id && frame.dispatch.action === "keys")).toBe(true);
    h.clock.now += 1_500;
    await h.service.settle(HOST, { commandId: answer.id, code: "ok", message: "", lines: [] });
    expect((await h.row(answer.id)).status).toBe("done");
    // The run goes on: its own next request under the lease is not refused as intervened.
    expect(await refusal(h.service.submit({ organizationId: ORG, hostId: HOST, target: A, action: "keys", caller: run, leaseId: lease.leaseId, request: { keys: ["enter"], text: "", submit: false } }))).toBe("accepted");
    const served = await h.service.personAnsweredSince(ORG, HOST, A, since);
    expect(served).not.toBeNull();
    expect(personAnswerOutput(undefined, since, viewClock({}), served)).toEqual({ humanAnswerAt: new Date(served ?? 0).toISOString() });
    // An answer from before the step began is not this step's.
    expect(await h.service.personAnsweredSince(ORG, HOST, A, h.clock.now + 60_000)).toBeNull();
  });

  it("refuses SESSION_LEASED to a key, an MCP caller, another question, no digest, and no question on the server", async () => {
    const h = await harness();
    await h.service.lease(ORG, HOST, A, run);
    const digest = askIdOf(PERMISSION)!;
    // A key (the request came in with an API key: no `personAnswer`) and an MCP caller.
    expect(await refusal(h.service.submit(keys(person, { askId: digest })))).toBe("SESSION_LEASED");
    expect(await refusal(h.service.submit(keys({ ...person, via: "mcp" }, { personAnswer: true, askId: digest })))).toBe("SESSION_LEASED");
    // A person, but not the question the server last saw, or none named.
    expect(await refusal(h.service.submit(keys(person, { personAnswer: true, askId: askIdOf(OTHER)! })))).toBe("SESSION_LEASED");
    expect(await refusal(h.service.submit(keys(person, { personAnswer: true })))).toBe("SESSION_LEASED");
    h.state.ask = null;
    expect(await refusal(h.service.submit(keys(person, { personAnswer: true, askId: digest })))).toBe("SESSION_LEASED");
    expect(h.frames).toEqual([]);
  });

  it("checks the question again when the answer goes out", async () => {
    const h = await harness();
    await h.service.lease(ORG, HOST, A, run);
    const answer = await h.service.submit(keys(person, { personAnswer: true, askId: askIdOf(PERMISSION)! }));
    h.state.ask = OTHER;
    await h.drain();
    const row = await h.row(answer.id);
    expect([row.status, row.code]).toEqual(["refused", "SESSION_LEASED"]);
    expect(h.frames).toEqual([]);
  });
});

describe("[TC-PDAUTO-102] the question a person answers is named to the agent, and only an answer counts as one", () => {
  it("sends the question's id with the keys, so the agent presses nothing when another is open", async () => {
    const h = await harness();
    await h.service.lease(ORG, HOST, A, run);
    const answer = await h.service.submit(keys(person, { personAnswer: true, askId: askIdOf(PERMISSION)! }));
    await h.drain();
    const frame = h.frames.find((sent) => sent.type === "dispatch" && sent.dispatch.commandId === answer.id);
    expect(frame?.type === "dispatch" ? frame.dispatch.askId : undefined).toBe(askIdOf(PERMISSION));
  });

  it("does not count keys a person sent without naming a question as an answer", async () => {
    const h = await harness();
    const since = h.clock.now;
    const answer = await h.service.submit(keys(person, { personAnswer: true, askId: askIdOf(PERMISSION)! }));
    await h.drain();
    h.clock.now += 500;
    await h.service.settle(HOST, { commandId: answer.id, code: "ok", message: "", lines: [] });
    const answeredAt = h.clock.now;
    // Later keys through the same request that name no question: typing, though they are newer.
    h.clock.now += 2_000;
    const typed = await h.service.submit(keys(person, { personAnswer: true }));
    await h.drain();
    h.clock.now += 500;
    await h.service.settle(HOST, { commandId: typed.id, code: "ok", message: "", lines: [] });
    expect((await h.row(typed.id)).status).toBe("done");
    expect(await h.service.personAnsweredSince(ORG, HOST, A, since)).toBe(answeredAt);
    expect(await h.service.personAnsweredSince(ORG, HOST, A, answeredAt + 1)).toBeNull();
  });
});
