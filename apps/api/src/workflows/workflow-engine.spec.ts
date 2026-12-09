import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { WORKFLOW_SCHEMA } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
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
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, OWNER_RUN_CAP, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

const ORG = "personal:owner";
const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
const MEMBER: WorkflowActor = { id: "member", name: "Member", canManage: false };
const HOST = "11111111-1111-4111-8111-111111111111";
const HOST2 = "22222222-2222-4222-8222-222222222222";
const at = { x: 0, y: 0 };

type Json = Record<string, unknown>;

interface FakeSession {
  name: string;
  tmuxId: string;
  state?: string;
  profile?: string;
  since?: number;
  enabled?: boolean;
}

interface FakeHost {
  id: string;
  label: string;
  online: boolean;
  tags: string[];
  sessions: FakeSession[];
  load1?: number;
  memPct?: number;
}

interface Job {
  name: string;
  payload: unknown;
  dueAt: number;
}

interface PendingExec {
  hostId: string;
  command: string;
  args: string[];
  cwd?: string;
  resolve: (result: ExecResult) => void;
}

/** Session dispatch as the engine sees it: requests recorded, outcomes set by the test. */
class FakeDispatch {
  readonly rows = new Map<string, SessionDispatch>();
  readonly submits: Array<{ id: string; action: string; request: Json; hostId: string; sessionKey: string; leaseId: string | null }> = [];
  readonly leases = new Map<string, { hostId: string; sessionKey: string }>();
  refuse: string | null = null;

  constructor(private readonly clock: { now: number }, private readonly slots: AutomationSlots) {}

  async submit(input: { id?: string; hostId: string; target: { sessionKey: string }; action: string; request: Json; caller: { via: string }; leaseId?: string | null }): Promise<SessionDispatch> {
    if (this.refuse) throw new AppException(this.refuse, "Refused before it was recorded", 409);
    const id = input.id ?? randomUUID();
    this.submits.push({ id, action: input.action, request: input.request, hostId: input.hostId, sessionKey: input.target.sessionKey, leaseId: input.leaseId ?? null });
    const row = {
      id,
      via: input.caller.via,
      status: "sent",
      action: input.action,
      request: input.request,
      textBytes: typeof input.request.text === "string" ? Buffer.byteLength(input.request.text, "utf8") : 0,
      createdAt: new Date(this.clock.now),
      sentAt: new Date(this.clock.now),
      lines: null,
      activity: null,
      code: null,
      message: null,
    } as unknown as SessionDispatch;
    this.rows.set(id, row);
    return row;
  }

  async get(_organizationId: string, id: string): Promise<SessionDispatch> {
    const row = this.rows.get(id);
    if (!row) throw new AppException("DISPATCH_NOT_FOUND", "Not found", 404);
    return row;
  }

  async lease(_organizationId: string, hostId: string, target: { sessionKey: string }, _caller: unknown, ttlMs: number): Promise<{ leaseId: string; expiresAt: string }> {
    for (const held of this.leases.values()) {
      if (held.hostId === hostId && held.sessionKey === target.sessionKey) throw new AppException("SESSION_LEASED", "Held", 409);
    }
    const leaseId = randomUUID();
    this.leases.set(leaseId, { hostId, sessionKey: target.sessionKey });
    return { leaseId, expiresAt: new Date(this.clock.now + ttlMs).toISOString() };
  }

  async renewLease(): Promise<void> {}

  async releaseLease(_organizationId: string, leaseId: string): Promise<{ released: boolean }> {
    // As the real one: the lease's holder lets go of everything it holds, account slots included.
    await this.slots.release(leaseId);
    return { released: this.leases.delete(leaseId) };
  }

  held(hostId: string, sessionKey: string): boolean {
    return [...this.leases.values()].some((lease) => lease.hostId === hostId && lease.sessionKey === sessionKey);
  }
}

interface Harness {
  db: DataSource;
  root: string;
  engine: WorkflowEngine;
  service: WorkflowsService;
  dispatch: FakeDispatch;
  clock: { now: number };
  state: { workflows: boolean; automation: boolean; paused: boolean; tiers: Map<string, McpTier | null> };
  hosts: FakeHost[];
  jobs: Job[];
  execs: PendingExec[];
  audits: AuditEntry[];
  /** Runs every job that is due now; `skip` leaves jobs of that name queued. */
  drain(skip?: string): Promise<void>;
  /** Moves the clock on and runs what came due. */
  pass(ms: number): Promise<void>;
  /** A heartbeat from a host, as the bus delivers it. */
  heartbeat(hostId?: string): Promise<void>;
  /** A dispatch reached its outcome. */
  finish(id: string, status: string, extra?: Json): Promise<void>;
  /** A command answered. */
  answer(index: number, result: Partial<ExecResult>): Promise<void>;
  run(id: string): Promise<WorkflowRun>;
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.db.destroy();
    await rm(harness.root, { recursive: true, force: true });
  }
});

function viewOf(host: FakeHost, dispatch: FakeDispatch): HostView {
  return {
    id: host.id,
    label: host.label,
    online: host.online,
    enabled: true,
    tags: host.tags,
    resource: { cpuPct: 5, memPct: host.memPct ?? 20, load1: host.load1 ?? 0.1 },
    sessions: host.sessions.map((session) => ({
      name: session.name,
      backend: "tmux",
      tmuxId: session.tmuxId,
      attached: 0,
      windows: 1,
      ...(session.state ? { activity: { state: session.state, source: "process", ...(session.profile ? { profile: session.profile } : {}), ...(session.since !== undefined ? { since: session.since } : {}) } } : {}),
      automation: {
        enabled: session.enabled ?? true,
        lease: dispatch.held(host.id, session.tmuxId) ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null,
        pending: null,
      },
    })),
  } as unknown as HostView;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-test-"));
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"),
    entities: APP_ENTITIES, synchronize: true,
  });
  await db.initialize();
  const clock = { now: Date.parse("2026-12-09T00:00:00Z") };
  const state = { workflows: true, automation: true, paused: false, tiers: new Map<string, McpTier | null>([["owner", "admin"], ["member", "operate"]]) };
  const hosts: FakeHost[] = [{ id: HOST, label: "build-1", online: true, tags: ["build"], sessions: [{ name: "w1", tmuxId: "$1", state: "shell" }] }];
  const jobs: Job[] = [];
  const keys = new Set<string>();
  const execs: PendingExec[] = [];
  const audits: AuditEntry[] = [];
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const dispatch = new FakeDispatch(clock, slots);
  const repos = {
    workflows: db.getRepository(Workflow),
    versions: db.getRepository(WorkflowVersion),
    runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep),
  };
  const deps: EngineDependencies = {
    repos,
    slots,
    dispatch: dispatch as unknown as EngineDependencies["dispatch"],
    hosts: {
      list: async (organizationId) => (organizationId === ORG ? hosts.map((host) => viewOf(host, dispatch)) : []),
      getView: async (_organizationId, id) => {
        const host = hosts.find((candidate) => candidate.id === id);
        if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return viewOf(host, dispatch);
      },
      getById: async (id) => (hosts.some((host) => host.id === id) ? { organizationId: ORG } : null),
    },
    exec: {
      run: (_organizationId, hostId, input) => new Promise<ExecResult>((resolve) => {
        execs.push({ hostId, command: input.command, args: input.args ?? [], ...(input.cwd ? { cwd: input.cwd } : {}), resolve });
      }),
    },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: state.paused }) },
    authority: { ceilingFor: async (userId) => state.tiers.get(userId) ?? null },
    queue: {
      // Like the local provider: a key is used once, ever.
      enqueue: async (name, payload, options) => {
        if (options?.deduplicationKey) {
          if (keys.has(options.deduplicationKey)) return;
          keys.add(options.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (options?.delayMs ?? 0) });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    flags: { workflows: async () => state.workflows, automation: async () => state.automation },
    audit: (entry) => { audits.push(entry); },
    now: () => clock.now,
  };
  const engine = new WorkflowEngine(deps);
  const service = new WorkflowsService(repos, engine, () => clock.now);
  let ran = 0;
  const runJob = async (job: Job): Promise<void> => {
    if (job.name === FLOW_START_JOB) await engine.start(job.payload);
    else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
    else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload);
  };
  const made: Harness = {
    db, root, engine, service, dispatch, clock, state, hosts, jobs, execs, audits,
    async drain(skip) {
      for (;;) {
        const index = jobs.findIndex((job) => job.dueAt <= clock.now && job.name !== skip);
        if (index < 0) return;
        const [job] = jobs.splice(index, 1);
        // A job that keeps queueing itself is a bug, not a slow test.
        if (++ran > 2_000) throw new Error("The queue did not settle");
        if (job) await runJob(job);
      }
    },
    async pass(ms) {
      clock.now += ms;
      await made.drain();
    },
    async heartbeat(hostId = HOST) {
      await engine.noteHostEvent({ type: "host.heartbeat", hostId });
      await made.drain();
    },
    async finish(id, status, extra = {}) {
      const row = dispatch.rows.get(id);
      if (!row) throw new Error(`No dispatch ${id}`);
      Object.assign(row, { status, ...extra });
      await engine.noteDispatch(row);
      await made.drain();
    },
    async answer(index, result) {
      const pending = execs[index];
      if (!pending) throw new Error(`No command ${index}`);
      const before = jobs.length;
      pending.resolve({ commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "", ...result } as ExecResult);
      // The answer is recorded off the job; wait for its wake to be queued.
      for (let tries = 0; tries < 200 && jobs.length === before; tries++) await Bun.sleep(2);
      await made.drain();
    },
    run: (id) => repos.runs.findOneOrFail({ where: { id } }),
    async steps(runId) {
      const rows = await repos.steps.find({ where: { runId } });
      return new Map(rows.map((row) => [row.nodeId, row]));
    },
  };
  harnesses.push(made);
  return made;
}

function definition(nodes: Json[], edges: Array<[string, string, string?]>, extra: Json = {}): Json {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...nodes.map((node) => ({ position: at, config: {}, ...node }))],
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? "success" })),
    ...extra,
  };
}

/** The example workflow: pick a shell, start Claude, prompt it, wait, test, approve, release. */
function example(): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "sonnet", effort: "high", permissionMode: "bypass", cwd: "~/src/tasklist" } },
      { id: "ask", type: "agent.prompt", config: { text: "Fix: {{ inputs.issue }}" } },
      { id: "wait", type: "agent.wait", timeoutMs: 600_000 },
      { id: "tests", type: "host.exec", config: { command: "python3", args: ["-m", "unittest"], cwd: "~/src/tasklist" } },
      { id: "merge", type: "approval", config: { title: "Merge?", message: "exit {{ nodes.tests.output.exitCode }}", options: [{ id: "yes", label: "Merge" }, { id: "no", label: "Drop" }] } },
      { id: "done", type: "lease.release" },
    ],
    [["start", "pick"], ["pick", "launch"], ["launch", "ask"], ["ask", "wait"], ["wait", "tests", "idle"], ["tests", "merge"], ["merge", "done", "yes"], ["merge", "done", "no"]],
    { allowBypass: true, inputs: [{ key: "issue", label: "Issue", type: "text", required: true }] },
  );
}

async function started(h: Harness, raw: Json, inputs: Json = {}, actor: WorkflowActor = OWNER): Promise<{ workflowId: string; runId: string }> {
  const workflow = await h.service.create(ORG, actor, raw);
  const run = await h.service.runManual(ORG, workflow.id, actor, inputs);
  await h.drain();
  return { workflowId: workflow.id, runId: run.id };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return "none";
}

describe("[TC-PDFLOW-008] a workflow drives a coding CLI from an empty shell to an approved result", () => {
  it("starts the CLI, prompts only once it is ready, waits for a fresh idle, tests, asks, releases", async () => {
    const h = await harness();
    const { runId } = await started(h, example(), { issue: "the sort is wrong" });
    let steps = await h.steps(runId);
    expect(steps.get("pick")?.status).toBe("succeeded");
    expect(steps.get("pick")?.output).toMatchObject({ hostId: HOST, sessionKey: "$1" });
    // The start carries everything the CLI is launched with, and no prompt.
    expect(h.dispatch.submits).toHaveLength(1);
    const launch = h.dispatch.submits[0];
    expect(launch?.action).toBe("start");
    expect(launch?.request).toEqual({ program: "claude", model: "sonnet", effort: "high", permissionMode: "bypass", cwd: "~/src/tasklist" });
    expect(launch?.leaseId).toBe(String(steps.get("pick")?.output?.leaseId));
    expect(steps.get("ask")).toBeUndefined();

    await h.finish(launch?.id ?? "", "done");
    const prompt = h.dispatch.submits[1];
    expect(prompt?.action).toBe("send");
    expect(prompt?.request).toEqual({ text: "Fix: the sort is wrong", submit: true });
    await h.finish(prompt?.id ?? "", "done");

    // ⚠ The idle from before the prompt is not the answer.
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 30 });
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.status).toBe("waiting");
    Object.assign(session, { state: "busy" });
    await h.heartbeat();
    Object.assign(session, { state: "idle", since: Math.floor(h.clock.now / 1000) });
    await h.heartbeat();
    steps = await h.steps(runId);
    expect(steps.get("wait")).toMatchObject({ status: "succeeded", branch: "idle" });

    expect(h.execs).toHaveLength(1);
    expect(h.execs[0]).toMatchObject({ hostId: HOST, command: "python3", args: ["-m", "unittest"], cwd: "~/src/tasklist" });
    await h.answer(0, { exitCode: 0, stdout: "OK" });
    const approvals = await h.service.pendingApprovals(ORG, OWNER);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ kind: "step", title: "Merge?", message: "exit 0", nodeId: "merge" });
    await h.service.decide(ORG, approvals[0]?.stepId ?? "", OWNER, "yes");
    await h.drain();

    expect((await h.run(runId)).status).toBe("succeeded");
    expect(h.dispatch.leases.size).toBe(0);
    // ⚠ The trail has codes and lengths, never the prompt or the command's arguments.
    const trail = JSON.stringify(h.audits);
    expect(trail).not.toContain("the sort is wrong");
    expect(trail).not.toContain("unittest");
    expect(h.audits.map((entry) => entry.action)).toEqual(["workflow.run.start", "workflow.exec", "workflow.run.succeeded"]);
  });
});

describe("[TC-PDFLOW-003] a run keeps the version it started with", () => {
  it("finishes on its version after the workflow is saved again, and export then import gives the same definition", async () => {
    const h = await harness();
    const first = definition([{ id: "ask", type: "approval", config: { title: "First", options: [{ id: "ok", label: "OK" }] } }], [["start", "ask"]]);
    const { workflowId, runId } = await started(h, first);
    const second = definition([{ id: "later", type: "delay", config: { ms: 60_000 } }], [["start", "later"]]);
    const saved = await h.service.update(ORG, workflowId, OWNER, second);
    expect(saved.currentVersion).toBe(2);
    // Saving the same definition again makes no version.
    expect((await h.service.update(ORG, workflowId, OWNER, second)).currentVersion).toBe(2);

    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval?.title).toBe("First");
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "ok");
    await h.drain();
    const run = await h.run(runId);
    expect(run).toMatchObject({ status: "succeeded", version: 1 });
    expect([...(await h.steps(runId)).keys()].sort()).toEqual(["ask", "start"]);

    const exported = await h.service.definition(ORG, workflowId);
    const imported = await h.service.create(ORG, OWNER, exported);
    expect(imported.definition).toEqual(exported);
    expect(await h.service.definition(ORG, workflowId, 1)).toEqual(first as never);
  });
});

describe("[TC-PDFLOW-004] one step is taken by one loop", () => {
  it("lets only one of two concurrent looks run a step, and a late duplicate does nothing", async () => {
    const h = await harness();
    const raw = definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "true" } }], [["start", "cmd"]]);
    const workflow = await h.service.create(ORG, OWNER, raw);
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain(FLOW_STEP_JOB);
    const step = (await h.steps(run.id)).get("cmd");
    expect(step?.status).toBe("queued");

    await Promise.all([h.engine.step({ stepId: step?.id }), h.engine.step({ stepId: step?.id })]);
    expect(h.execs).toHaveLength(1);
    await h.drain();
    expect(h.execs).toHaveLength(1);
    await h.answer(0, { exitCode: 0 });
    await h.engine.step({ stepId: step?.id });
    expect(h.execs).toHaveLength(1);
    expect((await h.run(run.id)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-005] an outcome nobody can confirm pauses the run", () => {
  it("never sends a prompt again when its outcome is unknown", async () => {
    const h = await harness();
    const raw = definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "say", type: "agent.prompt", config: { text: "hello" } }],
      [["start", "pick"], ["pick", "say"]],
    );
    const { runId } = await started(h, raw);
    expect(h.dispatch.submits).toHaveLength(1);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "SUBMIT_UNCONFIRMED", message: "Enter not confirmed" });
    expect((await h.steps(runId)).get("say")).toMatchObject({ status: "needs-attention", code: "SUBMIT_UNCONFIRMED" });
    expect((await h.run(runId)).status).toBe("needs-attention");
    await h.pass(10 * 60_000);
    await h.engine.sweep();
    await h.drain();
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("pauses on a command whose agent went silent, and retries only what never reached the host", async () => {
    const h = await harness();
    const raw = definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } }], [["start", "cmd"]]);
    const { runId } = await started(h, raw);
    await h.answer(0, { exitCode: -1, code: "AGENT_SILENT", message: "no answer" });
    expect((await h.steps(runId)).get("cmd")).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    expect((await h.run(runId)).status).toBe("needs-attention");

    const busy = await harness();
    busy.dispatch.refuse = "AGENT_BUSY";
    const prompt = definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "say", type: "agent.prompt", config: { text: "hello" } }],
      [["start", "pick"], ["pick", "say"]],
    );
    const second = await started(busy, prompt);
    expect((await busy.steps(second.runId)).get("say")).toMatchObject({ status: "queued", attempt: 1, code: "AGENT_BUSY" });
    busy.dispatch.refuse = null;
    await busy.pass(5_000);
    expect(busy.dispatch.submits).toHaveLength(1);
    expect((await busy.steps(second.runId)).get("say")?.status).toBe("waiting");
  });
});

describe("[TC-PDFLOW-006] waits wake on what they wait for, and failure follows the definition", () => {
  it("wakes a delay at its time with no job before it", async () => {
    const h = await harness();
    const { runId } = await started(h, definition([{ id: "later", type: "delay", config: { ms: 60_000 } }], [["start", "later"]]));
    expect((await h.steps(runId)).get("later")?.status).toBe("waiting");
    expect(h.jobs.filter((job) => job.dueAt <= h.clock.now)).toHaveLength(0);
    await h.pass(30_000);
    expect((await h.run(runId)).status).toBe("running");
    await h.pass(30_000);
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("fails an approval nobody decides at its timeout, and continues past a failure marked continue", async () => {
    const h = await harness();
    const { runId } = await started(h, definition(
      [{ id: "ask", type: "approval", timeoutMs: 60_000, config: { title: "Go?", options: [{ id: "go", label: "Go" }] } }],
      [["start", "ask"]],
    ));
    await h.pass(61_000);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMEOUT" });
    expect((await h.run(runId)).status).toBe("failed");

    const next = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", onError: "continue", config: { hostId: HOST, command: "false" } },
        { id: "after", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "cmd"], ["cmd", "after"]],
    ));
    await h.answer(0, { exitCode: 1 });
    expect((await h.steps(next.runId)).get("cmd")).toMatchObject({ status: "failed", code: "EXIT_NONZERO" });
    await h.pass(1_000);
    expect((await h.run(next.runId)).status).toBe("succeeded");
  });

  it("retries a failed command as many times as the node says, then follows the branch a condition took", async () => {
    const h = await harness();
    const { runId } = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", retry: { attempts: 1, delayMs: 1_000 }, config: { hostId: HOST, command: "flaky" } },
        { id: "check", type: "condition", config: { left: "{{ nodes.cmd.output.exitCode }}", op: "eq", right: "0" } },
        { id: "tell", type: "notify", config: { title: "Passed" } },
        { id: "never", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "cmd"], ["cmd", "check"], ["check", "tell", "true"], ["check", "never", "false"]],
    ));
    await h.answer(0, { exitCode: 1 });
    expect((await h.steps(runId)).get("cmd")).toMatchObject({ status: "queued", attempt: 1 });
    await h.pass(1_000);
    expect(h.execs).toHaveLength(2);
    await h.answer(1, { exitCode: 0 });
    const steps = await h.steps(runId);
    expect(steps.get("check")).toMatchObject({ status: "succeeded", branch: "true" });
    // No notifier is wired yet: the step says so and the run goes on.
    expect(steps.get("tell")).toMatchObject({ status: "skipped", code: "NOTIFIER_UNAVAILABLE" });
    expect(steps.get("never")).toBeUndefined();
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-007] session.pick chooses within scope and waits when nothing fits", () => {
  it("keeps to the host scope and leaves out hosts that report the program missing, not unknown ones", async () => {
    const h = await harness();
    h.hosts.push({ id: HOST2, label: "other", online: true, tags: ["other"], sessions: [{ name: "w9", tmuxId: "$9", state: "shell" }] });
    const scoped = await started(h, definition([{ id: "pick", type: "session.pick", config: { want: "shell" } }], [["start", "pick"]], { hostScope: { tags: ["other"] } }));
    expect((await h.steps(scoped.runId)).get("pick")?.output).toMatchObject({ hostId: HOST2 });

    const h2 = await harness();
    h2.hosts.push({ id: HOST2, label: "other", online: true, tags: [], sessions: [{ name: "w9", tmuxId: "$9", state: "shell" }] });
    h2.engine.setPorts({ programsOf: (hostId) => (hostId === HOST ? ["codex"] : null) });
    const program = await started(h2, definition([{ id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } }], [["start", "pick"]]));
    expect((await h2.steps(program.runId)).get("pick")?.output).toMatchObject({ hostId: HOST2 });
  });

  it("leaves keepFree shells to the person and waits in line until one more appears", async () => {
    const h = await harness();
    const { runId } = await started(h, definition([{ id: "pick", type: "session.pick", config: { want: "shell", keepFree: 1 } }], [["start", "pick"]]));
    expect((await h.steps(runId)).get("pick")).toMatchObject({ status: "waiting", wakeKind: "pick" });
    h.hosts[0]?.sessions.push({ name: "w2", tmuxId: "$2", state: "shell" });
    await h.heartbeat();
    expect((await h.steps(runId)).get("pick")?.status).toBe("succeeded");
  });

  it("holds an account with the session, so a second run waits for the first to let go", async () => {
    const h = await harness();
    h.hosts[0]?.sessions.push({ name: "w2", tmuxId: "$2", state: "shell" });
    h.engine.setPorts({ accountOf: () => "claude/work" });
    const raw = definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } }, { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } }],
      [["start", "pick"], ["pick", "ask"]],
    );
    const workflow = await h.service.create(ORG, OWNER, raw);
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.steps(first.id)).get("pick")?.output).toMatchObject({ account: "claude/work" });
    expect((await h.steps(second.id)).get("pick")?.status).toBe("waiting");
    expect(h.dispatch.leases.size).toBe(1);

    await h.service.cancelRun(ORG, first.id, OWNER);
    await h.heartbeat();
    expect((await h.steps(second.id)).get("pick")?.status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-009] host.exec is held to run_command's rules", () => {
  it("refuses a read-only owner, and runs two commands per host at a time in arrival order", async () => {
    const h = await harness();
    h.state.tiers.set("owner", "read");
    const refused = await started(h, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "id" } }], [["start", "cmd"]]));
    expect((await h.steps(refused.runId)).get("cmd")).toMatchObject({ status: "failed", code: "TIER_INSUFFICIENT" });
    expect(h.execs).toHaveLength(0);

    h.state.tiers.set("owner", "admin");
    const { runId } = await started(h, definition(
      ["a", "b", "c"].map((id) => ({ id, type: "host.exec", config: { hostId: HOST, command: `job-${id}`, args: ["--token", "s3cret"] } })),
      [["start", "a"], ["start", "b"], ["start", "c"]],
    ));
    expect(h.execs).toHaveLength(2);
    const waiting = [...(await h.steps(runId)).values()].filter((step) => step.status === "queued");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.wakeKind).toBe("slot");
    await h.answer(0, { exitCode: 0 });
    expect(h.execs).toHaveLength(3);
    await h.answer(1, { exitCode: 0 });
    await h.answer(2, { exitCode: 0 });
    expect((await h.run(runId)).status).toBe("succeeded");
    const execs = h.audits.filter((entry) => entry.action === "workflow.exec");
    expect(execs).toHaveLength(3);
    expect(execs[0]?.metadata).toMatchObject({ argCount: 2, exitCode: 0 });
    expect(JSON.stringify(execs)).not.toContain("s3cret");
  });
});

describe("[TC-PDFLOW-010] outside input waits for a person, and bypass is an administrator's", () => {
  it("holds a webhook's run for approval and refuses the unsafe switches to a member", async () => {
    const h = await harness();
    const hook = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (hook.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: at };
    const workflow = await h.service.create(ORG, OWNER, hook);
    const { token } = await h.service.rotateWebhook(ORG, workflow.id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    expect(run.status).toBe("pending");
    await h.drain();
    expect((await h.steps(run.id)).get("later")).toBeUndefined();
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval?.kind).toBe("start");
    expect(await codeOf(h.service.decide(ORG, approval?.stepId ?? "", MEMBER, "approve"))).toBe("WORKFLOW_FORBIDDEN");
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "approve");
    await h.drain();
    await h.pass(1_000);
    expect((await h.run(run.id)).status).toBe("succeeded");

    const rejected = (await h.service.receiveWebhook(token, new Headers(), "{}", async () => true)).run;
    const [second] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, second?.stepId ?? "", OWNER, "reject");
    expect(await h.run(rejected.id)).toMatchObject({ status: "cancelled", code: "START_REJECTED" });

    expect(await codeOf(h.service.create(ORG, MEMBER, example()))).toBe("FLEET_ADMIN_REQUIRED");
    expect(await codeOf(h.service.create(ORG, MEMBER, { ...hook, requireStartApproval: false }))).toBe("FLEET_ADMIN_REQUIRED");
  });
});

describe("[TC-PDFLOW-011] the owner's authority is read again at every step", () => {
  it("stops a run whose owner was demoted, and gives its session back", async () => {
    const h = await harness();
    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } }],
      [["start", "pick"], ["pick", "ask"]],
    ));
    expect((await h.run(runId)).ownerTier).toBe("admin");
    expect(h.dispatch.leases.size).toBe(1);
    h.state.tiers.set("owner", "operate");
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go");
    await h.drain();
    expect(await h.run(runId)).toMatchObject({ status: "failed", code: "OWNER_AUTHORITY_REDUCED" });
    expect(h.dispatch.leases.size).toBe(0);
  });
});

describe("[TC-PDFLOW-012] the fleet's switches and limits hold", () => {
  it("starts no new step while paused or off, and resumes from the sweeper", async () => {
    const h = await harness();
    h.state.paused = true;
    const { runId } = await started(h, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "true" } }], [["start", "cmd"]]));
    expect((await h.steps(runId)).get("cmd")?.status).toBe("queued");
    expect(h.execs).toHaveLength(0);
    h.state.paused = false;
    h.state.workflows = false;
    await h.pass(61_000);
    await h.engine.sweep();
    await h.drain();
    expect(h.execs).toHaveLength(0);
    h.state.workflows = true;
    await h.pass(61_000);
    await h.engine.sweep();
    await h.drain();
    expect(h.execs).toHaveLength(1);

    h.state.automation = false;
    const off = await started(h, definition([{ id: "pick", type: "session.pick", config: { want: "shell" } }], [["start", "pick"]]));
    expect((await h.steps(off.runId)).get("pick")).toMatchObject({ status: "failed", code: "AUTOMATION_DISABLED" });
  });

  it("keeps an owner to their run limit and starts the next when one ends", async () => {
    const h = await harness();
    const raw = definition([{ id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } }], [["start", "ask"]]);
    const workflow = await h.service.create(ORG, OWNER, raw);
    const runs: string[] = [];
    for (let index = 0; index <= OWNER_RUN_CAP; index++) runs.push((await h.service.runManual(ORG, workflow.id, OWNER, {})).id);
    await h.drain();
    const statuses = await Promise.all(runs.map(async (id) => (await h.run(id)).status));
    expect(statuses.filter((status) => status === "running")).toHaveLength(OWNER_RUN_CAP);
    expect(statuses.at(-1)).toBe("queued");
    await h.service.cancelRun(ORG, runs[0] ?? "", OWNER);
    await h.drain();
    expect((await h.run(runs.at(-1) ?? "")).status).toBe("running");
  });

  it("deletes finished runs after thirty days", async () => {
    const h = await harness();
    const { runId } = await started(h, definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]));
    await h.pass(1_000);
    expect((await h.run(runId)).status).toBe("succeeded");
    h.clock.now += 29 * 24 * 60 * 60_000;
    await h.engine.sweep();
    expect(await h.db.getRepository(WorkflowRun).count()).toBe(1);
    h.clock.now += 2 * 24 * 60 * 60_000;
    await h.engine.sweep();
    expect(await h.db.getRepository(WorkflowRun).count()).toBe(0);
  });
});

describe("[TC-PDFLOW-024] an AI start waits while its host is busy", () => {
  it("defers agent.start while load per core or memory is high and starts once it falls", async () => {
    const h = await harness();
    h.engine.setPorts({ coresOf: () => 4 });
    const host = h.hosts[0] as FakeHost;
    host.load1 = 9;
    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "launch", type: "agent.start", config: { program: "claude" } }],
      [["start", "pick"], ["pick", "launch"]],
    ));
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "waiting", output: { heldFor: "load" } });
    expect(h.dispatch.submits).toHaveLength(0);
    host.load1 = 1;
    host.memPct = 95;
    await h.pass(30_000);
    expect((await h.steps(runId)).get("launch")?.output).toMatchObject({ heldFor: "memory" });
    expect(h.dispatch.submits).toHaveLength(0);
    host.memPct = 40;
    await h.pass(30_000);
    expect(h.dispatch.submits.map((submit) => submit.action)).toEqual(["start"]);
  });
});
