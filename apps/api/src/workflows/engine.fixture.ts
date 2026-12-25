import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareMatch, WORKFLOW_SCHEMA } from "@pdmux/core";
import { muxActivitySchema, type ExecResult, type SessionCheckResult } from "@pdmux/protocol";
import type { DataSource } from "typeorm";

import type { SessionCheckRequest } from "../agents/agent-check.service";
import { LiveOutputs } from "../agents/live-output";
import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostView } from "../hosts/host-view";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * The real `WorkflowEngine` on a SQLite database of its own, with one host and one idle Claude
 * session. What leaves the server is recorded and answered by the test: a dispatch
 * (`finish`), a command (`answerExec`) and a session check (`answerCheck`). The queue runs in
 * the test's own turn (`drain`).
 */

type Json = Record<string, unknown>;

export const ORG = "personal:owner";
export const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
export const HOST = "11111111-1111-4111-8111-111111111111";

type ExecInput = Parameters<EngineDependencies["exec"]["run"]>[2];

export interface EngineHarness {
  service: WorkflowsService;
  engine: WorkflowEngine;
  clock: { now: number };
  /** The queue as a server that stopped leaves it: whatever was to run next is gone, and the sweep has to find it. */
  loseQueue(): void;
  /** Every job queued for later, in order. None of them runs here: the sweep finds what they were for. */
  delayed: Array<{ name: string; delayMs: number }>;
  /** Every dispatch asked for, in order. */
  submits: Array<{ id: string; action: string; request: Json }>;
  /** Every command sent to the host, as the engine handed it over. */
  execs: ExecInput[];
  /** What running commands print, as the engine tells it that a step let go of one. */
  live: LiveOutputs;
  /** Every session check sent to the host. */
  checks: SessionCheckRequest[];
  audits: AuditEntry[];
  drain(): Promise<void>;
  /** The same with every job begun as soon as it is there, as the workers of several servers do. */
  rush(): Promise<void>;
  finish(index: number, status: string): Promise<void>;
  answerExec(index: number, result?: Partial<ExecResult>): Promise<void>;
  answerCheck(index: number, result: Partial<SessionCheckResult>): Promise<void>;
  start(raw: Json, options?: { dryRun?: boolean; inputs?: Record<string, string> }): Promise<{ runId: string; workflowId: string }>;
  /** The stored versions, for what a save would not write. */
  versions(): EngineDependencies["repos"]["versions"];
  /** Runs a workflow once more; the new run's id. */
  again(workflowId: string): Promise<string>;
  /** A run's steps, the latest pass of each node. */
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
  run(runId: string): Promise<WorkflowRun>;
  close(): Promise<void>;
}

/** A definition of `nodes` after a manual trigger `start`. */
export function engineFlow(nodes: Json[], edges: Array<[string, string, string?]>, extra: Json = {}): Json {
  const position = { x: 0, y: 0 };
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, ...nodes.map((node) => ({ position, ...node }))],
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? "success" })),
    ...extra,
  };
}

export async function engineHarness(options: { agentVersion?: string; tags?: string[]; jobs?: EngineDependencies["jobs"]; view?: () => Partial<HostView>; fleetPaused?: () => boolean; nodeRunKeyRefusal?: EngineDependencies["nodeRunKeyRefusal"]; onChange?: () => void; moving?: boolean; db?: DataSource } = {}): Promise<EngineHarness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-engine-"));
  const db = options.db ?? await createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: false }).initialize();
  if (!options.db) {
    // The file goes with the test. Waiting for the disk at each commit was most of a long test's time: 5.3 s against 1.1 s without.
    await db.query("PRAGMA synchronous = OFF");
    await db.synchronize();
  }
  const clock = { now: Date.parse("2026-12-16T00:00:00Z") };
  /** `moving`: time passes between two looks at the clock, as it does. A write held to the time of a row it read long ago then misses. */
  const time = (): number => (options.moving ? ++clock.now : clock.now);
  const jobs: Array<{ name: string; payload: unknown }> = [];
  const keys = new Set<string>();
  const rows = new Map<string, SessionDispatch>();
  const leases = new Set<string>();
  const submits: EngineHarness["submits"] = [];
  const delayed: Array<{ name: string; delayMs: number }> = [];
  const execs: ExecInput[] = [];
  const live = new LiveOutputs();
  const execAnswers: Array<(result: ExecResult) => void> = [];
  const checks: SessionCheckRequest[] = [];
  const checkAnswers: Array<(result: SessionCheckResult & { sent: boolean }) => void> = [];
  const audits: AuditEntry[] = [];
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), time);
  const dispatch = {
    submit: async (input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; leaseId?: string | null }) => {
      const id = input.id ?? randomUUID();
      submits.push({ id, action: input.action, request: input.request });
      const row = {
        id, via: "flow", status: "sent", action: input.action, request: input.request, hostId: input.hostId,
        backend: input.target.backend, sessionKey: input.target.sessionKey, leaseId: input.leaseId ?? null, textBytes: 0,
        createdAt: new Date(clock.now), sentAt: new Date(clock.now), lines: null, activity: null, code: null, message: null,
      } as unknown as SessionDispatch;
      rows.set(id, row);
      return row;
    },
    notedUnder: async () => [],
    get: async (_organizationId: string, id: string) => {
      const row = rows.get(id);
      if (!row) throw new Error(`No dispatch ${id}`);
      return row;
    },
    lease: async () => {
      const leaseId = randomUUID();
      leases.add(leaseId);
      return { leaseId, expiresAt: new Date(clock.now + 60_000).toISOString() };
    },
    renewLease: async () => undefined,
    setRunTags: async () => false,
    acknowledgeIntervention: async () => ({ acknowledged: false as const, reason: "none" as const }),
    releaseLease: async (_organizationId: string, leaseId: string) => {
      await slots.release(leaseId);
      return { released: leases.delete(leaseId) };
    },
  };
  const view = (): HostView => ({
    id: HOST, label: "build-1", online: true, enabled: true, tags: options.tags ?? [], agentVersion: options.agentVersion ?? "0.1.50", capabilities: ["files", "files-transfer-v1", "exec"],
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 },
    sessions: [{
      name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1,
      activity: muxActivitySchema.parse({ state: "idle", source: "hook", profile: "claude", since: Math.floor(clock.now / 1000) - 60 }),
      automation: { enabled: true, enabledFrom: "session", lease: leases.size > 0 ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null, pending: null },
    }],
    ...options.view?.(),
  }) as unknown as HostView;
  const repos = {
    workflows: db.getRepository(Workflow),
    versions: db.getRepository(WorkflowVersion),
    runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep),
    notifyMemory: db.getRepository(WorkflowNotifyMemory),
  };
  const engine = new WorkflowEngine({
    repos,
    slots,
    dispatch: dispatch as unknown as EngineDependencies["dispatch"],
    checks: { run: (_hostId, request) => new Promise((resolve) => { checks.push(request); checkAnswers.push(resolve); }) },
    hosts: {
      list: async () => [view()],
      getView: async () => view(),
      getById: async () => ({ organizationId: ORG }),
      heartbeatReceivedAt: () => clock.now,
    },
    live,
    ...(options.jobs ? { jobs: options.jobs } : {}),
    ...(options.nodeRunKeyRefusal ? { nodeRunKeyRefusal: options.nodeRunKeyRefusal } : {}),
    exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((resolve) => { execs.push(input); execAnswers.push(resolve); }) },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: options.fleetPaused?.() ?? false }) },
    authority: { ceilingFor: async () => "admin" },
    queue: {
      enqueue: async (name, payload, opts) => {
        if (opts?.deduplicationKey) {
          if (keys.has(opts.deduplicationKey)) return;
          keys.add(opts.deduplicationKey);
        }
        if (!opts?.delayMs) jobs.push({ name, payload });
        else delayed.push({ name, delayMs: opts.delayMs });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    patterns: {
      test: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
      exec: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
      matches: async (_key, left, right) => {
        const prepared = prepareMatch(left, right);
        return prepared.ok ? { ok: true, value: new RegExp(prepared.pattern).test(prepared.subject) } : prepared;
      },
      close: async () => undefined,
      stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
    },
    flags: { workflows: async () => true, automation: async () => true },
    audit: (entry) => { audits.push(entry); },
    now: time,
  });
  engine.onChange(() => options.onChange?.());
  const service = new WorkflowsService(repos, engine, () => clock.now);

  const work = async (job: { name: string; payload: unknown }): Promise<void> => {
    if (job.name === FLOW_START_JOB) await engine.start(job.payload);
    else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
    else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload);
  };
  const drain = async (): Promise<void> => {
    for (let ran = 0; jobs.length > 0; ran++) {
      if (ran > 2_000) throw new Error("The queue did not settle");
      const job = jobs.shift();
      if (job) await work(job);
    }
  };
  const rush = async (): Promise<void> => {
    const running = new Set<Promise<void>>();
    while (jobs.length > 0 || running.size > 0) {
      for (const job of jobs.splice(0)) {
        const one: Promise<void> = work(job).finally(() => running.delete(one));
        running.add(one);
      }
      // A job that waits for another is no reason to leave one that has come since.
      await Promise.race([...running, Bun.sleep(1)]);
    }
  };
  /** An answer is recorded off the job: wait for its wake to be queued, then run it. */
  const settled = async (): Promise<void> => {
    for (let tries = 0; tries < 500 && jobs.length === 0; tries++) await Bun.sleep(2);
    await drain();
  };

  return {
    service, engine, clock, delayed, submits, execs, live, checks, audits, drain, rush,
    loseQueue: () => { jobs.length = 0; },
    async finish(index, status) {
      const row = rows.get(submits[index]?.id ?? "");
      if (!row) throw new Error(`No dispatch ${index}`);
      Object.assign(row, { status });
      await engine.noteDispatch(row);
      await drain();
    },
    async answerExec(index, result = {}) {
      const answer = execAnswers[index];
      if (!answer) throw new Error(`No command ${index}`);
      answer({ commandId: randomUUID(), exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...result } as ExecResult);
      await settled();
    },
    async answerCheck(index, result) {
      const answer = checkAnswers[index];
      if (!answer) throw new Error(`No check ${index}`);
      answer({ commandId: randomUUID(), code: "ok", message: "", verdicts: [], sent: true, ...result });
      await settled();
    },
    async start(raw, opts = {}) {
      const workflow = await service.create(ORG, OWNER, raw);
      const run = await service.runManual(ORG, workflow.id, OWNER, opts.inputs ?? {}, ...(opts.dryRun ? [{ dryRun: true }] : []));
      await drain();
      return { runId: run.id, workflowId: workflow.id };
    },
    versions: () => repos.versions,
    async again(workflowId) {
      const run = await service.runManual(ORG, workflowId, OWNER, {});
      await drain();
      return run.id;
    },
    async steps(runId) {
      const found = await repos.steps.find({ where: { runId }, order: { pass: "ASC" } });
      return new Map(found.map((row) => [row.nodeId, row]));
    },
    run: (runId) => repos.runs.findOneOrFail({ where: { id: runId } }),
    async close() {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    },
  };
}
