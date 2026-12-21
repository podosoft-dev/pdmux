import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DataSource } from "typeorm";

import { WORKFLOW_SCHEMA, type AiProgramSpec } from "@pdmux/core";
import { heartbeatSchema, type ExecResult, type FsDir, type FsFile, type MuxActivity } from "@pdmux/protocol";
import { programCatalog } from "../ai-programs/ai-program-profiles";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostView } from "../hosts/host-view";
import realJudgeResult from "./fixtures/judge-result.json";
import { clockBehind } from "../hosts/host-clock";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * One host with one Claude Code session, through the real engine: what the server knows of the
 * session is the last heartbeat `beat` sent, read by the contract's own schema, so a field the
 * contract does not take is lost here as it is on the server. The agent's side refuses what the real
 * one refuses (`agent/internal/agent/dispatch.go`, `readyForPrompt`): a prompt goes only to a CLI that
 * is idle at that moment, whatever the server last heard.
 */

type Json = Record<string, unknown>;

export const ORG = "personal:owner";
const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
const HOST = "11111111-1111-4111-8111-111111111111";

export interface WaitHarness {
  clock: { now: number };
  /** The organization's automation switch. */
  fleet: { paused: boolean };
  /** How busy the host's last report said it was. */
  load: { cpuPct: number };
  /** The texts typed into the session, in order: only what the agent was handed and did not refuse. */
  typed: string[];
  /** While `held`, a request stays in the server's queue: the host has no time for it, and only `withdraw` takes it from there. */
  queue: { held: boolean };
  /** The files on the host by path, and the paths that were read. */
  files: Map<string, string>;
  reads: string[];
  /** How often the run's page was told to look again. */
  told: { count: number };
  /** The host's clock, in whole seconds, as it writes times: `agoMs` ago. */
  hostSec(agoMs?: number): number;
  /** The host reports the session, `ms` after the last thing that happened; `since` is now unless given. */
  beat(activity: Partial<MuxActivity> & { state: string }, ms?: number): Promise<void>;
  /** The session changes now, before any heartbeat has said so. */
  turnsTo(state: string): void;
  /** The agent takes the request it was sent and answers `ok`, or refuses it when the CLI is not idle. */
  deliver(): Promise<void>;
  /** Every request the server made, and how it ended. */
  requests(): string[];
  /** What went into the session besides text, in order: the answer a step pressed. */
  pressed: Json[];
  /** How often a judge was started on the host (`judge`), and what the last one answers. */
  judges: { started: number; contexts: unknown[] };
  judged(answer: Json): Promise<void>;
  /** The agent takes the answer it was sent and will not press it. */
  refuse(code: string, message: string): Promise<void>;
  /** The leases this run holds on the session. */
  leases: ReadonlySet<string>;
  /** The places on hosts and accounts, as other work takes them. */
  slots: AutomationSlots;
  /** Another process takes over on the same database, beginning with its sweep. */
  restart(): Promise<void>;
  pass(ms: number): Promise<void>;
  start(definition: Json): Promise<string>;
  /** A person pauses the run, and lets it go on. */
  pause(runId: string): Promise<void>;
  /** Pauses the organization's automation and tells the engine, as saving the setting does. */
  pauseAll(): Promise<void>;
  resumeAll(): Promise<void>;
  resume(runId: string): Promise<void>;
  /** A person cancels it; the run once everything that follows is done. */
  cancel(runId: string): Promise<WorkflowRun>;
  step(runId: string, nodeId: string): Promise<WorkflowStep | null>;
  /** Somebody who may change the fleet, or may not, changes a step still ahead in a run; the code of a refusal, else null. */
  edit(runId: string, canManage: boolean, nodeId: string, config: Json): Promise<string | null>;
  /** Marks a finished step as one this run took over from another, as a continued run has them. */
  carried(runId: string, nodeId: string): Promise<void>;
}

let shared: { db: DataSource; root: string } | null = null;

/** One database for the file, emptied for each harness: making its tables takes most of a test's time. */
async function emptyDatabase(): Promise<DataSource> {
  if (!shared) {
    const root = await mkdtemp(join(tmpdir(), "pdmux-wait-background-"));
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

/**
 * `programs`: what the organization defined, as it is stored. `judge`: the host runs the judge of a step's `questions`.
 * `hostBehindMs`: how far the host's clock is behind the server's; every time the host reports is by it.
 */
export async function waitHarness(options: { programs?: readonly AiProgramSpec[]; judge?: boolean; hostBehindMs?: number } = {}): Promise<WaitHarness> {
  const db = await emptyDatabase();
  const clock = { now: Date.parse("2026-12-16T00:00:00Z") };
  const hostSec = (agoMs = 0): number => Math.floor((clock.now - agoMs - (options.hostBehindMs ?? 0)) / 1000);
  const jobs: Array<{ name: string; payload: unknown; dueAt: number }> = [];
  const keys = new Set<string>();
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const rows = new Map<string, SessionDispatch>();
  const leases = new Set<string>();
  const parsed = (activity: Json): MuxActivity => {
    const beat = heartbeatSchema.parse({ ts: hostSec(), sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", activity }] });
    return beat.sessions[0]?.activity as MuxActivity;
  };
  const before = { source: "hook", profile: "claude", since: hostSec(60_000) };
  let now = parsed({ ...before, state: "idle" });
  let heard = { activity: now, at: clock.now, behind: clockBehind(hostSec(), clock.now) };

  const dispatch = {
    async submit(input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; caller: { via: string }; leaseId?: string | null }): Promise<SessionDispatch> {
      if (!input.leaseId || !leases.has(input.leaseId)) throw new Error("The lease is not held");
      const row = {
        id: input.id ?? randomUUID(), via: input.caller.via, status: made.queue.held ? "queued" : "sent", action: input.action, request: input.request, hostId: input.hostId, backend: input.target.backend, sessionKey: input.target.sessionKey,
        leaseId: input.leaseId, textBytes: 0, createdAt: new Date(clock.now), sentAt: made.queue.held ? null : new Date(clock.now), lines: null, activity: null, code: null, message: null,
      } as unknown as SessionDispatch;
      rows.set(row.id, row);
      return row;
    },
    async get(_organizationId: string, id: string): Promise<SessionDispatch> {
      const row = rows.get(id);
      if (!row) throw new Error("The request was never made");
      return row;
    },
    // As the service: only what is still in the queue, and its end is told as any other.
    async withdraw(organizationId: string, id: string, code: string, message: string): Promise<SessionDispatch> {
      const row = await dispatch.get(organizationId, id);
      if (row.status === "queued") await engine.noteDispatch(Object.assign(row, { status: "expired", code, message }));
      return row;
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
    acknowledgeIntervention: async () => ({ acknowledged: true }),
    async releaseLease(_organizationId: string, leaseId: string): Promise<{ released: boolean }> {
      await slots.release(leaseId);
      return { released: leases.delete(leaseId) };
    },
  };

  const view = (): HostView => ({
    id: HOST, label: "build-1", online: true, enabled: true, tags: [], agentVersion: "0.1.51", capabilities: ["files", "exec"],
    resource: { cpuPct: made.load.cpuPct, memPct: 20, load1: 0.1 }, clockBehindMs: heard.behind,
    sessions: [{
      name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: heard.activity,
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
      getView: async () => view(),
      getById: async (id) => (id === HOST ? { organizationId: ORG } : null),
      heartbeatReceivedAt: () => heard.at,
    },
    exec: {
      run: (_organizationId, _hostId, input) => {
        if (!options.judge) return Promise.reject(new Error("no command is run here"));
        made.judges.started += 1;
        made.judges.contexts.push(input.context);
        return new Promise<ExecResult>((resolve) => { answerJudge = resolve; });
      },
    },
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
    // The worker has its own specs; in place it answers the same for a pattern that finishes.
    patterns: {
      test: async (_key: string, pattern: string, flags: string, subject: string) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
    } as unknown as EngineDependencies["patterns"],
    flags: { workflows: async () => true, automation: async () => true },
    programs: async () => programCatalog(options.programs ?? []),
    audit: () => undefined,
    // As the agent answers: a file that was never written is not in the listing.
    files: {
      async list(_organizationId, _hostId, path) {
        const entries = [...made.files].filter(([key]) => key.startsWith(`${path}/`)).map(([key, text]) => ({ name: key.slice(path.length + 1), dir: false, symlink: false, size: Buffer.byteLength(text), modified: 0, mode: 0o644 }));
        return { requestId: randomUUID(), path, home: "", entries, dropped: 0, truncated: false, error: entries.length === 0 ? "open: no such file or directory" : null } as FsDir;
      },
      async read(_organizationId, _hostId, path) {
        made.reads.push(path);
        const text = made.files.get(path) ?? "";
        return { requestId: randomUUID(), path, lines: text.split("\n"), binary: false, truncated: false, bytes: Buffer.byteLength(text), error: made.files.has(path) ? null : "no such file" } as FsFile;
      },
    },
    now: () => clock.now,
  };
  const engineOf = (): WorkflowEngine => {
    const engine = new WorkflowEngine(deps);
    engine.onChange(() => {
      made.told.count += 1;
    });
    return engine;
  };
  const drain = async (): Promise<void> => {
    for (let ran = 0; ; ran++) {
      const index = jobs.findIndex((job) => job.dueAt <= clock.now);
      if (index < 0) return;
      if (ran > 2_000) throw new Error("The queue did not settle");
      const [job] = jobs.splice(index, 1);
      if (job?.name === FLOW_START_JOB) await engine.start(job.payload);
      else if (job?.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
      else if (job?.name === FLOW_STEP_JOB) await engine.step(job.payload);
    }
  };

  let answerJudge: ((result: ExecResult) => void) | null = null;
  const made: WaitHarness = {
    clock,
    hostSec,
    slots,
    leases,
    async refuse(code, message) {
      const row = [...rows.values()].find((candidate) => candidate.status === "sent");
      if (!row) throw new Error("Nothing was sent to the session");
      clock.now += 500;
      await engine.noteDispatch(Object.assign(row, { status: "refused", code, message, activity: now }));
      await drain();
    },
    pressed: [],
    judges: { started: 0, contexts: [] },
    async judged(answer) {
      if (!answerJudge) throw new Error("No judge was started");
      const before = jobs.length;
      answerJudge({ commandId: "c", exitCode: 0, stdout: JSON.stringify({ ...realJudgeResult, structured_output: answer }), stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult);
      answerJudge = null;
      // The answer is recorded off the job; its wake is what comes next.
      for (let tries = 0; tries < 200 && jobs.length === before; tries++) await Bun.sleep(2);
      await drain();
    },
    fleet: { paused: false },
    queue: { held: false },
    load: { cpuPct: 5 },
    typed: [],
    files: new Map(),
    reads: [],
    told: { count: 0 },
    turnsTo(state) {
      now = { ...now, state };
    },
    requests: () => [...rows.values()].map((row) => [row.status, row.code].filter(Boolean).join(" ")),
    async beat(activity, ms = 2_000) {
      clock.now += ms;
      now = parsed({ source: "hook", profile: "claude", since: hostSec(), ...activity });
      heard = { activity: now, at: clock.now, behind: clockBehind(hostSec(), clock.now) };
      await engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
      await drain();
    },
    async deliver() {
      const row = [...rows.values()].find((candidate) => candidate.status === "sent");
      if (!row) throw new Error("Nothing was sent to the session");
      clock.now += 500;
      if (row.action === "keys") {
        // As `dispatch.go` and `ask_id.go`: only a CLI that asks takes keys, and only for the question they name.
        const changed = now.ask?.id !== row.request?.askId;
        if (now.state === "waiting" && !changed) made.pressed.push({ ...row.request?.answer });
        Object.assign(row, now.state !== "waiting" ? { status: "refused", code: "NOT_WAITING", message: "The CLI asks nothing" } : changed ? { status: "refused", code: "ASK_CHANGED", message: "The CLI asks something else now" } : { status: "done", code: "ok" }, { activity: now });
        await engine.noteDispatch(row);
        await drain();
        return;
      }
      const ready = now.state === "idle";
      if (ready) made.typed.push(String(row.request?.text));
      Object.assign(row, ready ? { status: "done", code: "ok", activity: now } : { status: "refused", code: "NOT_READY", message: `The session is ${now.state}; a prompt goes only to an AI CLI that is idle`, activity: now });
      await engine.noteDispatch(row);
      await drain();
    },
    async restart() {
      engine = engineOf();
      service = new WorkflowsService(repos, engine, () => clock.now);
      await engine.sweep();
      await drain();
    },
    async pass(ms) {
      clock.now += ms;
      await drain();
    },
    async start(definition) {
      const workflow = await service.create(ORG, OWNER, definition);
      const run = await service.runManual(ORG, workflow.id, OWNER, {}, {});
      await drain();
      return run.id;
    },
    async pauseAll() {
      made.fleet.paused = true;
      await engine.automationPaused(ORG);
      await drain();
    },
    async resumeAll() {
      made.fleet.paused = false;
      await engine.automationResumed(ORG);
      await drain();
    },
    async pause(runId) {
      const run = await repos.runs.findOneByOrFail({ id: runId });
      await engine.pause(run, run.revision, OWNER);
      await drain();
    },
    async resume(runId) {
      const run = await repos.runs.findOneByOrFail({ id: runId });
      await engine.resume(run, run.revision, OWNER);
      await drain();
    },
    async cancel(runId) {
      const run = await repos.runs.findOneByOrFail({ id: runId });
      await engine.cancel(run, OWNER, run.revision);
      await drain();
      return repos.runs.findOneByOrFail({ id: runId });
    },
    step: (runId, nodeId) => repos.steps.findOne({ where: { runId, nodeId } }),
    async edit(runId, canManage, nodeId, config) {
      const editor = new WorkflowsService(repos, engine, () => clock.now, async () => programCatalog(options.programs ?? []));
      const { revision } = await repos.runs.findOneByOrFail({ id: runId });
      return editor.editRun(ORG, runId, { ...OWNER, canManage }, { revision, action: "update", nodeId, node: { config } }).then(() => null, (error: { code?: string }) => error.code ?? String(error));
    },
    async carried(runId, nodeId) {
      await repos.steps.update({ runId, nodeId }, { carriedFromRunId: randomUUID() });
    },
  };
  let engine = engineOf();
  let service = new WorkflowsService(repos, engine, () => clock.now);
  return made;
}

/** Picks the session, sends it a prompt unless `nodes` does, and runs `nodes` one after another; `extra` edges leave by a branch. */
export function waitFlow(nodes: Json[], extra: Array<[string, string, string]> = [], after: Json[] = []): Json {
  const at = { x: 0, y: 0 };
  const line: Json[] = [{ id: "start", type: "trigger.manual", config: {} }, { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, ...nodes];
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: [...line, ...after].map((node) => ({ position: at, ...node })),
    edges: [
      ...line.slice(1).map((node, index) => ({ id: `e${index}`, from: line[index]?.id, to: node.id, when: "success" })),
      ...extra.map(([from, to, when], index) => ({ id: `x${index}`, from, to, when })),
    ],
  };
}
