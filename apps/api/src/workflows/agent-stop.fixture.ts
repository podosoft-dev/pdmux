import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DataSource } from "typeorm";

import { exitTextOf, WORKFLOW_SCHEMA, type AiProgramSpec } from "@pdmux/core";
import { compareVersionStrings, muxActivitySchema } from "@pdmux/protocol";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { outcomeOf } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { clockBehind } from "../hosts/host-clock";
import type { HostView } from "../hosts/host-view";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * One host with one session, for `agent.stop` through the real engine. What the session is doing
 * (`cli.state`) and what the server last heard of it are two things here, as they are in life: the
 * server hears only through `report()`. The agent's side refuses what the real one refuses
 * (`agent/internal/agent/dispatch.go`, `send` and `interrupt`): text goes only into an idle CLI, the
 * stop key only to one that works, or asks when the request did not say `busyOnly`, and an answer
 * carries what the agent saw at its end.
 */

type Json = Record<string, unknown>;

export const ORG = "personal:owner";
export const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
const HOST = "11111111-1111-4111-8111-111111111111";

/** A session's CLI, as a person in front of it would see it. */
export interface FakeCli {
  state: string;
  profile?: string | undefined;
  program?: string | undefined;
  /**
   * What the CLI does with its exit command, and with the stop key: `refuses-question`, a question
   * opened as the key went in and the key refused it (an agent that read it from the CLI's hook says so
   * when told `busyOnly`); `returns-prompt`, the CLI put the prompt back in its input box (Claude Code
   * before its first output).
   */
  onExit: "ends" | "ends-at-once" | "asks" | "stays";
  onInterrupt: "stops" | "ignores" | "refuses-question" | "returns-prompt";
  /** The tool a refused question was about, as the CLI's hook named it. */
  refusedTool?: string | undefined;
  /** When a person last typed in the session (seconds), as the host reports it. */
  humanInputAt?: number | undefined;
  /**
   * What `returns-prompt` leaves in the input box; the last text sent when unset. An agent from 0.1.52 on
   * compares it with the last text it typed there and says whether they are the same (`draftIsLastSent`).
   */
  box?: string | undefined;
  /** The agent says `draftIsLastSent` whatever its version: a field the server must not trust before 0.1.52. */
  saysBoxAnyVersion?: boolean | undefined;
  /** When the screen last wrote (seconds), where the session engine reports it; tmux reports none. */
  lastOutputAt?: number | undefined;
}

export interface StopHarness {
  cli: FakeCli;
  clock: { now: number };
  /** The host's clock, in whole seconds, as it writes times. */
  hostSec(): number;
  service: WorkflowsService;
  /** Text typed into the CLI, the stop keys it got, and the requests the server made. */
  typed: string[];
  presses: number;
  submits: Array<{ id: string; action: string; request: Json }>;
  /** What the agent says of a text it typed; `ok` unless a test says otherwise. */
  answersSend: string;
  /** Runs once, the next time a step looks at the host: what somebody else does while that step works. */
  meanwhile: (() => Promise<void>) | null;
  /**
   * The agent answers the request it holds as a step takes that request back at its time limit: the
   * answer comes between the step's two reads of the request, after the time limit. Nothing is woken.
   */
  answersAtTakeBack: boolean;
  flags: { automation: boolean };
  /** The organization's automation switch. */
  fleet: { paused: boolean };
  /** Pauses it and tells the engine, as saving the setting does. */
  pauseAll(): Promise<void>;
  resumeAll(): Promise<void>;
  options: HarnessOptions;
  /** Runs every job that is due. */
  drain(): Promise<void>;
  /** The host reports the session as it is now, `ms` later. */
  report(ms?: number): Promise<void>;
  /** Wakes the steps that watch the host with the report the server already had. */
  wakeOnOldReport(): Promise<void>;
  /** The agent takes the oldest request it was sent and answers it. */
  agent(): Promise<void>;
  /** What became of a request, as the server keeps it (`outcomeOf`). */
  dispatchStatus(id: string): string | null;
  pass(ms: number): Promise<void>;
  /** Another process takes over on the same database, beginning with its sweep: nothing is kept in memory. */
  restart(): Promise<void>;
  start(definition: Json, options?: { dryRun?: boolean }): Promise<string>;
  step(runId: string, nodeId?: string): Promise<WorkflowStep>;
  patchStep(id: string, patch: Json): Promise<void>;
  run(runId: string): Promise<WorkflowRun>;
}

export interface HarnessOptions {
  agentVersion?: string;
  /** The scope's own program definitions. */
  specs?: AiProgramSpec[];
  /** Every request stays behind another one in the queue. */
  queued?: boolean;
  /** A person typed in the session: its lease takes nothing more. */
  intervened?: boolean;
  /** An ended run's lease is not given back yet: its steps are closed first, and then each lease is let go. */
  leaseStays?: boolean;
  /** How far the host's clock is behind the server's; every time the host reports is by it. */
  hostBehindMs?: number;
}

let shared: { db: DataSource; root: string } | null = null;

/** One database for the file, emptied for each harness: making its tables takes most of a test's time. */
async function emptyDatabase(): Promise<DataSource> {
  if (!shared) {
    const root = await mkdtemp(join(tmpdir(), "pdmux-agent-stop-"));
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    shared = { db, root };
  }
  for (const entity of [WorkflowStep, WorkflowRun, WorkflowVersion, Workflow, AutomationSlot]) await shared.db.getRepository(entity).createQueryBuilder().delete().execute();
  return shared.db;
}

export async function closeDatabase(): Promise<void> {
  await shared?.db.destroy();
  if (shared) await rm(shared.root, { recursive: true, force: true });
  shared = null;
}

export async function stopHarness(options: HarnessOptions = {}): Promise<StopHarness> {
  const db = await emptyDatabase();
  const clock = { now: Date.parse("2026-12-16T00:00:00Z") };
  const cli: FakeCli = { state: "idle", profile: "claude", onExit: "ends", onInterrupt: "stops" };
  const hostSec = (): number => Math.floor((clock.now - (options.hostBehindMs ?? 0)) / 1000);
  const jobs: Array<{ name: string; payload: unknown; dueAt: number }> = [];
  const keys = new Set<string>();
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const rows = new Map<string, SessionDispatch>();
  const leases = new Set<string>();
  // As the agent's observer: `since` moves only when the state or the program does.
  let entered = { state: "", profile: "", at: 0 };
  const activity = (): Json => {
    const running = cli.state !== "shell" && cli.state !== "program";
    if (entered.state !== cli.state || entered.profile !== (cli.profile ?? "")) entered = { state: cli.state, profile: cli.profile ?? "", at: hostSec() };
    return {
      state: cli.state,
      source: "process",
      since: entered.at,
      ...(running && cli.profile ? { profile: cli.profile } : {}),
      ...(cli.program ? { program: cli.program } : {}),
      ...(cli.humanInputAt !== undefined ? { humanInputAt: cli.humanInputAt } : {}),
      ...(cli.lastOutputAt !== undefined ? { lastOutputAt: cli.lastOutputAt } : {}),
    };
  };
  const hear = () => ({ activity: activity(), at: clock.now, behind: clockBehind(hostSec(), clock.now) });
  let heard = hear();

  const dispatch = {
    async submit(input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; caller: { via: string }; leaseId?: string | null }): Promise<SessionDispatch> {
      if (!input.leaseId || !leases.has(input.leaseId)) throw new AppException("LEASE_LOST", "The lease is not held", 409);
      if (options.intervened) throw new AppException("LEASE_INTERVENED", "A person typed in this session", 409);
      const id = input.id ?? randomUUID();
      made.submits.push({ id, action: input.action, request: input.request });
      const row = {
        id, via: input.caller.via, status: options.queued ? "queued" : "sent", action: input.action, request: input.request, hostId: input.hostId, backend: input.target.backend, sessionKey: input.target.sessionKey,
        leaseId: input.leaseId, textBytes: 0, createdAt: new Date(clock.now), sentAt: options.queued ? null : new Date(clock.now), lines: null, activity: null, code: null, message: null,
      } as unknown as SessionDispatch;
      rows.set(id, row);
      return row;
    },
    async get(_organizationId: string, id: string): Promise<SessionDispatch> {
      const row = rows.get(id);
      if (!row) throw new AppException("DISPATCH_NOT_FOUND", "Not found", 404);
      return row;
    },
    // As the service does it: only a request no agent was handed is taken back.
    async withdraw(organizationId: string, id: string, code: string, message: string): Promise<SessionDispatch> {
      const row = await dispatch.get(organizationId, id);
      if (made.answersAtTakeBack && row.status === "sent") {
        made.answersAtTakeBack = false;
        await answer(row, false);
      }
      return row.status === "queued" ? Object.assign(row, { status: "expired", code, message }) : row;
    },
    waitFor: (organizationId: string, id: string) => dispatch.get(organizationId, id),
    notedUnder: async () => [],
    async lease(_organizationId: string, _hostId: string, _target: unknown, _caller: unknown, ttlMs: number): Promise<{ leaseId: string; expiresAt: string }> {
      const leaseId = randomUUID();
      leases.add(leaseId);
      return { leaseId, expiresAt: new Date(clock.now + ttlMs).toISOString() };
    },
    renewLease: async () => undefined,
    setRunTags: async () => false,
    acknowledgeIntervention: async () => ({ acknowledged: false as const, reason: "none" as const }),
    async releaseLease(_organizationId: string, leaseId: string): Promise<{ released: boolean }> {
      if (options.leaseStays) return { released: false };
      await slots.release(leaseId);
      return { released: leases.delete(leaseId) };
    },
  };

  const view = (): HostView => ({
    id: HOST, label: "build-1", online: true, enabled: true, tags: [], agentVersion: options.agentVersion ?? "0.1.50", capabilities: ["files", "exec"],
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 }, clockBehindMs: heard.behind,
    sessions: [{
      name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: muxActivitySchema.parse(heard.activity),
      automation: { enabled: true, enabledFrom: "session", lease: leases.size > 0 ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null, pending: null },
    }],
  }) as unknown as HostView;

  const repos = {
    workflows: db.getRepository(Workflow),
    versions: db.getRepository(WorkflowVersion),
    runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep),
    notifyMemory: db.getRepository(WorkflowNotifyMemory),
  };
  const deps: EngineDependencies = {
    repos,
    slots,
    dispatch: dispatch as unknown as EngineDependencies["dispatch"],
    hosts: {
      list: async (organizationId) => (organizationId === ORG ? [view()] : []),
      getView: async () => {
        const act = made.meanwhile;
        made.meanwhile = null;
        await act?.();
        return view();
      },
      getById: async (id) => (id === HOST ? { organizationId: ORG } : null),
      heartbeatReceivedAt: () => heard.at,
    },
    exec: { run: async () => { throw new Error("no command is run here"); } },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: made.fleet.paused }) },
    authority: { ceilingFor: async () => "admin" },
    queue: {
      enqueue: async (name, payload, opts) => {
        if (opts?.deduplicationKey) {
          if (keys.has(opts.deduplicationKey)) return;
          keys.add(opts.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (opts?.delayMs ?? 0) });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    patterns: {} as EngineDependencies["patterns"],
    flags: { workflows: async () => true, automation: async () => made.flags.automation },
    audit: () => undefined,
    // As `workflow.module.ts` joins it to the scope's definitions.
    exitTextOf: async (organizationId, programId) => exitTextOf(organizationId === ORG ? (options.specs ?? []) : [], programId),
    now: () => clock.now,
  };
  let engine = new WorkflowEngine(deps);

  const made: StopHarness = {
    cli, clock, hostSec, options,
    service: new WorkflowsService(repos, engine, () => clock.now),
    typed: [],
    presses: 0,
    submits: [],
    answersSend: "ok",
    meanwhile: null,
    answersAtTakeBack: false,
    flags: { automation: true },
    fleet: { paused: false },
    async drain() {
      for (let ran = 0; ; ran++) {
        const index = jobs.findIndex((job) => job.dueAt <= clock.now);
        if (index < 0) return;
        if (ran > 2_000) throw new Error("The queue did not settle");
        const [job] = jobs.splice(index, 1);
        if (job?.name === FLOW_START_JOB) await engine.start(job.payload);
        else if (job?.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
        else if (job?.name === FLOW_STEP_JOB) await engine.step(job.payload);
      }
    },
    async report(ms = 2_000) {
      clock.now += ms;
      heard = hear();
      await made.wakeOnOldReport();
    },
    async wakeOnOldReport() {
      await engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
      await made.drain();
    },
    dispatchStatus: (id) => rows.get(id)?.status ?? null,
    async agent() {
      const row = [...rows.values()].find((candidate) => candidate.status === "sent");
      if (!row) throw new Error("The agent was sent nothing");
      clock.now += 500;
      await answer(row, true);
    },
    async pauseAll() {
      made.fleet.paused = true;
      await engine.automationPaused(ORG);
      await made.drain();
    },
    async resumeAll() {
      made.fleet.paused = false;
      await engine.automationResumed(ORG);
      await made.drain();
    },
    async pass(ms) {
      clock.now += ms;
      await made.drain();
    },
    async restart() {
      engine = new WorkflowEngine(deps);
      made.service = new WorkflowsService(repos, engine, () => clock.now);
      await engine.sweep();
      await made.drain();
    },
    async start(definition, opts = {}) {
      const workflow = await made.service.create(ORG, OWNER, definition);
      const run = await made.service.runManual(ORG, workflow.id, OWNER, {}, opts);
      await made.drain();
      return run.id;
    },
    async step(runId, nodeId = "stop") {
      return repos.steps.findOneOrFail({ where: { runId, nodeId } });
    },
    async patchStep(id, patch) {
      await repos.steps.update({ id }, patch);
    },
    run: (runId) => repos.runs.findOneOrFail({ where: { id: runId } }),
  };
  /** The agent answers a request it was sent, as `dispatch.go` does; `wake` tells the engine at once. */
  async function answer(row: SessionDispatch, wake: boolean): Promise<void> {
    const end = async (code: string, message = "", seen: Json = {}): Promise<void> => {
      // Through the contract, as the server takes an agent's answer: a field it does not know is dropped.
      Object.assign(row, { status: outcomeOf(row.action as "send", code), code, message: message || null, activity: muxActivitySchema.parse({ ...activity(), ...seen }) });
      if (!wake) return;
      await engine.noteDispatch(row);
      await made.drain();
    };
    if (row.action === "start") {
      if (cli.state !== "shell") return end("NOT_SHELL");
      Object.assign(cli, { state: "idle", profile: "claude" });
      return end("ok");
    }
    if (row.action === "keys") {
      // An answer to the CLI's question: the turn goes on, and nothing is typed in the input box.
      if (cli.state !== "waiting") return end("NOT_WAITING", "The CLI asks nothing");
      cli.state = "busy";
      return end("ok");
    }
    if (row.action === "interrupt") {
      if (cli.state === "shell" || cli.state === "program") return end("NOT_AI_CLI");
      if (cli.state === "waiting" && row.request?.busyOnly === true) return end("NOT_READY", "The CLI asks something; no key was pressed");
      if (cli.state === "busy" || cli.state === "waiting") {
        made.presses += 1;
        if (cli.onInterrupt === "ignores") return end("INTERRUPT_NO_EFFECT", "The CLI did not stop in time");
        cli.state = cli.onInterrupt === "returns-prompt" ? "draft" : "idle";
        if (cli.onInterrupt === "refuses-question" && row.request?.busyOnly === true) {
          // The agent's words (`dispatch.go` refusedAsk), the tool last in parentheses.
          return end("QUESTION_REFUSED", `The stop key refused a question that opened as it was pressed${cli.refusedTool ? ` (${cli.refusedTool})` : ""}`);
        }
        const sent = made.typed.at(-1);
        if (cli.state === "draft" && sent !== undefined && (cli.saysBoxAnyVersion === true || (compareVersionStrings(options.agentVersion ?? "0.1.50", "0.1.52-0") ?? -1) >= 0)) {
          // The agent's comparison (`dispatch.go` sentInBox): exactly the last text it typed, or not.
          return end("ok", "", { draftIsLastSent: (cli.box ?? sent) === sent });
        }
      }
      return end("ok");
    }
    if (cli.state !== "idle") return end("NOT_READY", `The session is ${cli.state}; a prompt goes only to an AI CLI that is idle`);
    made.typed.push(String(row.request?.text));
    if (cli.onExit === "ends-at-once") cli.state = "shell";
    await end(made.answersSend);
    if (cli.onExit === "ends") cli.state = "shell";
    if (cli.onExit === "asks") cli.state = "waiting";
  }

  return made;
}

/**
 * Picks the session, waits a second (so a test can change what the session does after the pick), then
 * runs `nodes` one after another. A failed step is followed nowhere.
 */
export function stopFlow(config: Json = {}, options: { want?: "idle" | "shell"; before?: Json[]; stop?: Json } = {}): Json {
  const at = { x: 0, y: 0 };
  const nodes: Json[] = [
    { id: "start", type: "trigger.manual", config: {} },
    { id: "pick", type: "session.pick", config: { want: options.want ?? "idle" } },
    { id: "gap", type: "delay", config: { ms: 1_000 } },
    ...(options.before ?? []),
    { id: "stop", type: "agent.stop", config, ...(options.stop ?? {}) },
  ];
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: nodes.map((node) => ({ position: at, ...node })),
    edges: nodes.slice(1).map((node, index) => ({ id: `e${index}`, from: nodes[index]?.id, to: node.id, when: "success" })),
  };
}
