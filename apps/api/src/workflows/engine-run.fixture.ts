import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { prepareMatch, WORKFLOW_SCHEMA } from "@pdmux/core";
import { agentExecSchema, type ExecResult } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostView } from "../hosts/host-view";
import type { McpTier } from "../mcp/mcp-tier";
import type { PatternEvaluator } from "./pattern-evaluator";
import { FLOW_ADVANCE_JOB, FLOW_SAVED_JOB, FLOW_SESSIONS_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * The real engine and service over a SQLite file, with every way out recorded and nothing sent: what a run does to a host, a
 * connection, a tracker or a claim is in `out`, in order. For specs about what a step sends; the engine's own long spec keeps
 * the harness with timing, leases and answers that arrive late.
 */
export type Json = Record<string, unknown>;

export const ORG = "personal:owner";
export const HOST = "11111111-1111-4111-8111-111111111111";
export const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
/** Owns workflows and may not change the fleet. */
export const MEMBER: WorkflowActor = { id: "member", name: "Member", canManage: false };

/** One thing that left the server. */
export interface Outbound {
  kind: "exec" | "dispatch" | "http" | "transfer" | "claim";
  what: Json;
}

/** ⚠ AS THE AGENT DOES: it drops a command that does not fit the contract and says nothing, so no answer ever comes. */
const dropped = (exec: unknown): boolean => !agentExecSchema.safeParse(exec).success;

export interface EngineRun {
  db: DataSource;
  /** The engine of the server process that is there now. */
  readonly engine: WorkflowEngine;
  service: WorkflowsService;
  clock: { now: number };
  /** The places the engine takes, as it has them. */
  slots: AutomationSlots;
  /** The sessions' leases that are taken now. */
  leases: ReadonlySet<string>;
  out: Outbound[];
  /** What a command answers, by its name; exit 0 and no output otherwise. */
  answers: Map<string, Partial<ExecResult>>;
  /** Set while a test keeps an answer back: `settle` then waits for no answer. */
  held: boolean;
  /** Jobs of this name are never written down: the server process ends just before it does. */
  lost: { job: string | null };
  /** Runs every job that is due, and waits for what a step sent to be answered. */
  settle(): Promise<void>;
  /** Saves `raw` and starts it by hand. */
  start(raw: Json, inputs?: Json, options?: { dryRun?: boolean; dryRunFiles?: boolean }): Promise<WorkflowRun>;
  run(id: string): Promise<WorkflowRun>;
  runsOf(workflowId: string): Promise<WorkflowRun[]>;
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
  /** The server process ends and another starts: a new engine over the same database and the same queue. */
  restart(): void;
  /** Another server process beside this one, over the same database and the same queue. */
  beside(): WorkflowEngine;
  /** The minute's sweep of the server process that is there. */
  sweep(): Promise<void>;
}

const made: Array<{ db: DataSource; root: string }> = [];

/** Closes and removes every fixture made since the last call: each spec file passes it to `afterEach`. */
export async function cleanEngineRuns(): Promise<void> {
  for (const one of made.splice(0)) {
    await one.db.destroy();
    await rm(one.root, { recursive: true, force: true });
  }
}

/** A definition with a manual trigger called `start`; `trigger` replaces it. */
export function flow(nodes: Json[], edges: Array<[string, string, string?]>, extra: Json & { trigger?: Json } = {}): Json {
  const { trigger, ...rest } = extra;
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, ...trigger }, ...nodes].map((node) => ({ position: { x: 0, y: 0 }, config: {}, ...node })),
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? "success" })),
    ...rest,
  };
}

/** Matches in place what the pattern worker matches on its own thread; for patterns that finish. */
const inPlace: PatternEvaluator = {
  test: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
  exec: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
  matches: async (_key, left, right) => {
    const prepared = prepareMatch(left, right);
    return prepared.ok ? { ok: true, value: new RegExp(prepared.pattern).test(prepared.subject) } : prepared;
  },
  close: async () => undefined,
  stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
};

let schema: Promise<Buffer> | null = null;

/** An empty database file with every table: made once for the process, for making it takes most of a short test's time. */
function emptyDatabase(): Promise<Buffer> {
  schema ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-engine-schema-"));
    const file = join(root, "schema.sqlite");
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: file, entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    await db.destroy();
    const bytes = await readFile(file);
    await rm(root, { recursive: true, force: true });
    return bytes;
  })();
  return schema;
}

async function ownDatabase(): Promise<DataSource> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-engine-run-"));
  const database = join(root, "test.sqlite");
  await writeFile(database, await emptyDatabase());
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database, entities: APP_ENTITIES, synchronize: false,
    // The file lives as long as the test: nothing is to survive a power cut.
    prepareDatabase: (raw: { pragma: (source: string) => unknown }) => {
      raw.pragma("synchronous = OFF");
      raw.pragma("journal_mode = MEMORY");
    },
  });
  await db.initialize();
  made.push({ db, root });
  return db;
}

/** `shared`: a database of the caller's own, a real PostgreSQL; the caller closes it. */
export async function engineRun(extra: Partial<EngineDependencies> = {}, shared?: DataSource): Promise<EngineRun> {
  const db = shared ?? await ownDatabase();
  const repos = {
    workflows: db.getRepository(Workflow),
    versions: db.getRepository(WorkflowVersion),
    runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep),
    notifyMemory: db.getRepository(WorkflowNotifyMemory),
  };
  const clock = { now: Date.parse("2026-12-16T00:00:00Z") };
  const out: Outbound[] = [];
  const answers = new Map<string, Partial<ExecResult>>();
  const jobs: Array<{ name: string; payload: unknown; dueAt: number; key?: string | undefined }> = [];
  const keys = new Set<string>();
  const lost: EngineRun["lost"] = { job: null };
  const dispatches = new Map<string, SessionDispatch>();
  const leases = new Set<string>();
  const tiers = new Map<string, McpTier>([["owner", "admin"], ["member", "operate"]]);
  const view = (): HostView => ({
    id: HOST, label: "build-1", online: true, enabled: true, tags: ["build"], agentVersion: "0.1.50", capabilities: ["files", "files-transfer-v1"],
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 },
    sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: leases.size > 0 ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null, pending: null } }],
  }) as unknown as HostView;
  const said = (kind: Outbound["kind"]): unknown => new Proxy({}, {
    get: (_target, name) => async (...args: unknown[]) => {
      out.push({ kind, what: { call: String(name), args } });
      throw new AppException("FIXTURE_REFUSED", "The fixture records this call and answers none", 500);
    },
  });
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const deps: EngineDependencies = {
    repos,
    slots,
    dispatch: {
      submit: async (input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; leaseId?: string | null }) => {
        out.push({ kind: "dispatch", what: { action: input.action, ...input.request } });
        const row = { id: input.id ?? randomUUID(), status: "sent", action: input.action, request: input.request, hostId: input.hostId, backend: input.target.backend, sessionKey: input.target.sessionKey, leaseId: input.leaseId ?? null, createdAt: new Date(clock.now), sentAt: new Date(clock.now) } as unknown as SessionDispatch;
        dispatches.set(row.id, row);
        return row;
      },
      get: async (_organizationId: string, id: string) => dispatches.get(id),
      notedUnder: async () => [],
      lease: async (_organizationId: string, _hostId: string, _target: unknown, _caller: unknown, ttlMs: number) => {
        const leaseId = randomUUID();
        leases.add(leaseId);
        return { leaseId, expiresAt: new Date(clock.now + ttlMs).toISOString() };
      },
      renewLease: async () => undefined,
      setRunTags: async () => false,
      releaseLease: async (_organizationId: string, leaseId: string) => {
        await slots.release(leaseId);
        return { released: leases.delete(leaseId) };
      },
    } as unknown as EngineDependencies["dispatch"],
    hosts: { list: async () => [view()], getView: async () => view(), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => clock.now },
    exec: {
      run: async (_organizationId, hostId, input) => {
        if (dropped({ ...input, args: input.args ?? [], cwd: input.cwd ?? null })) return new Promise<ExecResult>(() => undefined);
        out.push({ kind: "exec", what: { hostId, command: input.command, args: input.args ?? [], ...(input.cwd !== undefined ? { cwd: input.cwd } : {}), ...(input.stdin !== undefined ? { stdin: input.stdin } : {}) } });
        return { commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...answers.get(input.command) } as unknown as ExecResult;
      },
    },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS }) },
    authority: { ceilingFor: async (userId) => tiers.get(userId) ?? null },
    queue: {
      enqueue: async (name, payload, options) => {
        if (lost.job === name) return;
        if (options?.deduplicationKey) {
          if (keys.has(options.deduplicationKey)) return;
          keys.add(options.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (options?.delayMs ?? 0), key: options?.deduplicationKey });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    patterns: inPlace,
    flags: { workflows: async () => true, automation: async () => true },
    audit: () => undefined,
    connections: {
      resolve: async (_organizationId, name) => ({
        id: randomUUID(), name, kind: name === "tracker" ? "github" : "http", methods: ["GET", "POST", "DELETE"], headers: {}, internal: false, deployment: null,
        target: { origin: name === "tracker" ? "https://api.github.com" : "https://api.example.test", basePath: "" },
      }) as unknown as Awaited<ReturnType<NonNullable<EngineDependencies["connections"]>["resolve"]>>,
    },
    http: async (request) => {
      out.push({ kind: "http", what: { method: request.method, url: request.url.href, ...(request.body !== undefined ? { body: request.body } : {}) } });
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{}"), truncated: false, address: "203.0.113.1" };
    },
    transfers: said("transfer") as NonNullable<EngineDependencies["transfers"]>,
    claims: said("claim") as NonNullable<EngineDependencies["claims"]>,
    now: () => clock.now,
    // A port that never answers is a server that stopped, unless a spec says how long it is waited for.
    // The longest a timer takes: one that goes off once its test is over has the engine go on over a closed database.
    noticeWaitMs: 2_147_483_647,
    ...extra,
  };
  let engine = new WorkflowEngine(deps);
  const service = new WorkflowsService(repos, engine, () => clock.now);
  const drain = async (): Promise<void> => {
    for (let ran = 0; ; ran++) {
      const index = jobs.findIndex((job) => job.dueAt <= clock.now);
      const [job] = index < 0 ? [] : jobs.splice(index, 1);
      if (!job) return;
      if (ran > 500) throw new Error("The queue did not settle");
      if (job.name === FLOW_START_JOB) await engine.start(job.payload);
      else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
      else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload);
      else if (job.name === FLOW_SAVED_JOB) await engine.removeSaved(job.payload);
      else if (job.name === FLOW_SESSIONS_JOB) await engine.settleSessions(job.payload);
      // A queue's key is taken while its job waits or runs, and free again once the job is done.
      if (job.key !== undefined) keys.delete(job.key);
    }
  };
  const fixture: EngineRun = {
    db, get engine() { return engine; }, service, clock, slots, leases, out, answers, held: false, lost,
    async settle() {
      // A command's or a request's answer is recorded off the job that sent it: wait while a step waits for one.
      for (let tries = 0; tries < 500; tries++) {
        await drain();
        const open = await repos.steps.find({ where: { status: "waiting" } });
        if ((fixture.held || !open.some((step) => step.wakeKind === "exec" || step.wakeKind === "http")) && !jobs.some((job) => job.dueAt <= clock.now)) return;
        await Bun.sleep(2);
      }
      throw new Error("A step never got its answer");
    },
    async start(raw, inputs = {}, options = {}) {
      const workflow = await service.create(ORG, OWNER, raw);
      const { id } = await service.runManual(ORG, workflow.id, OWNER, inputs, options);
      await fixture.settle();
      return fixture.run(id);
    },
    run: (id) => repos.runs.findOneOrFail({ where: { id } }),
    runsOf: (workflowId) => repos.runs.find({ where: { workflowId }, order: { createdAt: "ASC" } }),
    async steps(runId) {
      return new Map((await repos.steps.find({ where: { runId } })).map((row) => [row.nodeId, row]));
    },
    restart() {
      // The queue keeps what a job holds as text.
      for (const job of jobs) job.payload = JSON.parse(JSON.stringify(job.payload));
      engine = new WorkflowEngine(deps);
    },
    beside: () => new WorkflowEngine(deps),
    sweep: () => engine.sweep(),
  };
  return fixture;
}
