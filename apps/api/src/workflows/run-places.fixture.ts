import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { WORKFLOW_SCHEMA } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostView } from "../hosts/host-view";
import type { PdmuxNotice } from "../notifications/pdmux-notices";
import { WorkflowNotices } from "../notifications/workflow-notices";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * The real engine and service over a real database, with one host whose commands the test answers and no session:
 * for the specs about when a run starts, waits and ends. `workflow-engine.spec.ts` has the harness with sessions.
 */
export const ORG = "personal:owner";
export const HOST = "11111111-1111-4111-8111-111111111111";
export const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true, person: true };
const at = { x: 0, y: 0 };

type Json = Record<string, unknown>;

interface Job {
  name: string;
  payload: unknown;
  dueAt: number;
}

export interface EngineFixture {
  db: DataSource;
  engine: WorkflowEngine;
  service: WorkflowsService;
  clock: { now: number };
  jobs: Job[];
  execs: Array<{ command: string; resolve: (result: ExecResult) => void }>;
  audits: AuditEntry[];
  notices: PdmuxNotice[];
  /** The schedules the engine put in the queue, by workflow, and took out again. */
  schedules: Map<string, string>;
  run(id: string): Promise<WorkflowRun>;
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
  drain(): Promise<void>;
  /** Moves the clock on and runs what came due. */
  pass(ms: number): Promise<void>;
  /** Answers the newest command with that name. */
  answer(command: string, result?: Partial<ExecResult>): Promise<void>;
  /** Chooses `option` on the run's open approval. */
  choose(runId: string, option: string): Promise<void>;
  close(): Promise<void>;
}

let schema: Promise<{ root: string; file: string }> | null = null;

/** The SQLite schema, built once for the process and copied for each fixture. */
async function sqlite(): Promise<{ db: DataSource; root: string }> {
  schema ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-run-schema-"));
    const file = join(root, "schema.sqlite");
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: file, entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    await db.destroy();
    return { root, file };
  })();
  const root = await mkdtemp(join(tmpdir(), "pdmux-run-test-"));
  const database = join(root, "test.sqlite");
  await copyFile((await schema).file, database);
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database, entities: APP_ENTITIES, synchronize: false,
    prepareDatabase: (raw: { pragma: (source: string) => unknown }) => {
      raw.pragma("synchronous = OFF");
      raw.pragma("journal_mode = MEMORY");
    },
  });
  await db.initialize();
  return { db, root };
}

const open: EngineFixture[] = [];

/** Closes every fixture made since the last call; a spec file passes it to `afterEach`. */
export async function closeEngines(): Promise<void> {
  for (const fixture of open.splice(0)) await fixture.close();
}

/** Removes the schema copy; a spec file passes it to `afterAll`. */
export async function dropSchema(): Promise<void> {
  const made = schema;
  schema = null;
  if (made) await rm((await made).root, { recursive: true, force: true });
}

/** `given` is a database of the caller's own (a PostgreSQL one, migrated); without it a new SQLite file. */
export async function engineFixture(given?: DataSource, extra: Partial<EngineDependencies> = {}): Promise<EngineFixture> {
  const own = given ? null : await sqlite();
  const db = given ?? own!.db;
  const clock = { now: given ? Date.now() : Date.parse("2026-12-16T00:00:00Z") };
  const jobs: Job[] = [];
  const keys = new Set<string>();
  const execs: EngineFixture["execs"] = [];
  const audits: AuditEntry[] = [];
  const sent: PdmuxNotice[] = [];
  const schedules = new Map<string, string>();
  const repos = {
    workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep), notifyMemory: db.getRepository(WorkflowNotifyMemory),
  };
  const host = {
    id: HOST, label: "build-1", online: true, enabled: true, tags: [], agentVersion: "0.1.50", capabilities: ["files", "files-transfer-v1"],
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 }, sessions: [],
  } as unknown as HostView;
  const unused = (): never => {
    throw new Error("These specs use no session");
  };
  const engine = new WorkflowEngine({
    repos,
    slots: new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
    dispatch: { submit: unused, get: unused, waitFor: unused, lease: unused, renewLease: unused, releaseLease: unused, acknowledgeIntervention: unused, withdraw: unused } as unknown as EngineDependencies["dispatch"],
    hosts: {
      list: async () => [host],
      getView: async (_organizationId, id) => {
        if (id !== HOST) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return host;
      },
      getById: async (id) => (id === HOST ? { organizationId: ORG } : null),
      heartbeatReceivedAt: () => clock.now,
    },
    exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((resolve) => { execs.push({ command: input.command, resolve }); }) },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
    authority: { ceilingFor: async () => "admin" },
    queue: {
      // As the local provider does: a key is used once, ever.
      enqueue: async (name, payload, options) => {
        if (options?.deduplicationKey) {
          if (keys.has(options.deduplicationKey)) return;
          keys.add(options.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (options?.delayMs ?? 0) });
      },
      schedule: async (id, _name, _payload, repeat) => { schedules.set(id, repeat.cron); },
      unschedule: async (id) => { schedules.delete(id); },
    },
    patterns: { test: unused, exec: unused, matches: unused, close: async () => undefined, stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }) },
    flags: { workflows: async () => true, automation: async () => true },
    audit: (entry) => { audits.push(entry); },
    now: () => clock.now,
    ...extra,
  });
  const service = new WorkflowsService(repos, engine, () => clock.now);
  const notices = new WorkflowNotices({ emit: async (notice) => { sent.push(notice); } }, {
    workflows: repos.workflows, steps: repos.steps, authority: { ceilingFor: async () => "admin" },
    decide: (step, option, by) => engine.decide(step, option, by), userName: async () => "Owner", userLocale: async () => null, now: () => clock.now,
  });
  engine.setPorts({ notifier: notices, events: notices });
  const made: EngineFixture = {
    db, engine, service, clock, jobs, execs, audits, notices: sent, schedules,
    run: (id) => repos.runs.findOneOrFail({ where: { id } }),
    steps: async (runId) => new Map((await repos.steps.find({ where: { runId } })).map((step) => [step.nodeId, step])),
    async drain() {
      for (let ran = 0; ; ran++) {
        // A job that keeps queueing itself is a bug, not a slow test.
        if (ran > 3_000) throw new Error("The queue did not settle");
        const index = jobs.findIndex((job) => job.dueAt <= clock.now);
        const [job] = index < 0 ? [] : jobs.splice(index, 1);
        if (!job) return;
        if (job.name === FLOW_START_JOB) await engine.start(job.payload);
        else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
        else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload);
      }
    },
    async pass(ms) {
      clock.now += ms;
      await made.drain();
    },
    async answer(command, result = {}) {
      const index = execs.map((exec) => exec.command).lastIndexOf(command);
      const [pending] = index < 0 ? [] : execs.splice(index, 1);
      if (!pending) throw new Error(`No command ${command}`);
      const before = jobs.length;
      pending.resolve({ commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...result } as ExecResult);
      // The answer is recorded off the job; wait for its wake to be queued.
      for (let tries = 0; tries < 400 && jobs.length === before; tries++) await Bun.sleep(2);
      await made.drain();
    },
    async choose(runId, option) {
      const step = await repos.steps.findOneOrFail({ where: { runId, status: "waiting", wakeKind: "approval" } });
      await engine.decide(step, option, { id: OWNER.id, name: OWNER.name, person: true });
      await made.drain();
    },
    async close() {
      if (!own) return;
      await db.destroy();
      await rm(own.root, { recursive: true, force: true });
    },
  };
  open.push(made);
  return made;
}

/** A workflow that waits on its approval (`ok` goes on, `stop` fails nothing), then ends. */
export function holding(name: string, extra: Json = {}, trigger: Json = { type: "trigger.manual", config: {} }): Json {
  return {
    schema: WORKFLOW_SCHEMA, name, inputs: [],
    nodes: [{ id: "start", position: at, ...trigger }, { id: "ask", type: "approval", position: at, config: { title: name, options: [{ id: "ok", label: "OK" }] } }],
    edges: [{ id: "e0", from: "start", to: "ask", when: "success" }],
    ...extra,
  };
}

/** A workflow of one command, which fails the run when the command fails. */
export function running(name: string, command: string, extra: Json = {}, trigger: Json = { type: "trigger.manual", config: {} }): Json {
  return {
    schema: WORKFLOW_SCHEMA, name, inputs: [],
    nodes: [{ id: "start", position: at, ...trigger }, { id: "cmd", type: "host.exec", position: at, config: { hostId: HOST, command } }],
    edges: [{ id: "e0", from: "start", to: "cmd", when: "success" }],
    ...extra,
  };
}

/** The code a refusal carries, and what it named; `none` when nothing was refused. */
export async function refusalOf(promise: Promise<unknown>): Promise<{ code: string; details: Json; status: number }> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return { code: error.code, details: (error.details ?? {}) as Json, status: error.statusCode };
    throw error;
  }
  return { code: "none", details: {}, status: 0 };
}
