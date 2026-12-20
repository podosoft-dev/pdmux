import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { prepareMatch, questionsProblems, readQuestions, WORKFLOW_SCHEMA } from "@pdmux/core";
import { muxActivitySchema, type ExecResult, type MuxAsk } from "@pdmux/protocol";
import type { SessionCheckRequest } from "../agents/agent-check.service";

import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { AcknowledgeAnswer } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostView } from "../hosts/host-view";
import realJudgeResult from "./fixtures/judge-result.json";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

/**
 * `questions: { by: "ai" }` through the real engine: `withQuestions` wraps the task, `awaitTurn`
 * settles on the question through the desk's gate, the judge runs as a host exec, and the answer
 * goes out as a keys dispatch under the run's lease. `ask-desk.spec.ts` drives the desk on a fake
 * port; this drives it through `WorkflowEngine` with the seams `workflow-engine.spec.ts` fakes
 * (dispatch, host views, exec, queue), trimmed to what a task needs.
 */

setDefaultTimeout(20_000);

const ORG = "personal:owner";
const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
const HOST = "11111111-1111-4111-8111-111111111111";
const at = { x: 0, y: 0 };

type Json = Record<string, unknown>;

interface FakeSession {
  name: string;
  tmuxId: string;
  activity: Json;
}

interface PendingExec {
  hostId: string;
  command: string;
  args: string[];
  stdin?: string;
  resolve: (result: ExecResult) => void;
}

/** Session dispatch as the engine sees it: requests recorded, outcomes set by the test (as in `workflow-engine.spec.ts`). */
class FakeDispatch {
  readonly rows = new Map<string, SessionDispatch>();
  readonly submits: Array<{ id: string; action: string; request: Json; leaseId: string | null }> = [];
  readonly leases = new Map<string, { hostId: string; sessionKey: string }>();
  private readonly waits: Array<() => void> = [];

  constructor(private readonly clock: { now: number }, private readonly slots: AutomationSlots) {}

  async submit(input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; caller: { via: string }; leaseId?: string | null }): Promise<SessionDispatch> {
    const id = input.id ?? randomUUID();
    this.submits.push({ id, action: input.action, request: input.request, leaseId: input.leaseId ?? null });
    const row = {
      id, via: input.caller.via, status: "sent", action: input.action, request: input.request, hostId: input.hostId,
      backend: input.target.backend, sessionKey: input.target.sessionKey, leaseId: input.leaseId ?? null,
      textBytes: typeof input.request.text === "string" ? Buffer.byteLength(input.request.text, "utf8") : 0,
      createdAt: new Date(this.clock.now), sentAt: new Date(this.clock.now), lines: null, activity: null, code: null, message: null,
      bypassWarningAccepted: false, folderTrustAccepted: false, folderTrustDeclares: null, folderTrustFolder: null, folderTrustWhy: null, bypassWarningWouldAccept: false,
    } as unknown as SessionDispatch;
    this.rows.set(id, row);
    return row;
  }

  async notedUnder(): Promise<SessionDispatch[]> {
    return [];
  }

  async get(_organizationId: string, id: string): Promise<SessionDispatch> {
    const row = this.rows.get(id);
    if (!row) throw new AppException("DISPATCH_NOT_FOUND", "Not found", 404);
    return row;
  }

  /** A cancel's interrupt waits here unanswered; the cancel never waits on it. */
  async waitFor(organizationId: string, id: string): Promise<SessionDispatch> {
    const row = await this.get(organizationId, id);
    await new Promise<void>((resolve) => this.waits.push(resolve));
    return row;
  }

  async withdraw(organizationId: string, id: string): Promise<SessionDispatch> {
    return this.get(organizationId, id);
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

  async setRunTags(): Promise<boolean> {
    return false;
  }

  async acknowledgeIntervention(): Promise<AcknowledgeAnswer> {
    return { acknowledged: false, reason: "none" };
  }

  async releaseLease(_organizationId: string, leaseId: string): Promise<{ released: boolean }> {
    await this.slots.release(leaseId);
    return { released: this.leases.delete(leaseId) };
  }

  held(hostId: string, sessionKey: string): boolean {
    return [...this.leases.values()].some((lease) => lease.hostId === hostId && lease.sessionKey === sessionKey);
  }

  /** Lets go of every `waitFor` still waiting (teardown). */
  answerWaits(): void {
    for (const answer of this.waits.splice(0)) answer();
  }
}

interface Harness {
  db: DataSource;
  root: string;
  service: WorkflowsService;
  dispatch: FakeDispatch;
  clock: { now: number };
  hostBehindMs: number;
  session: FakeSession;
  execs: PendingExec[];
  audits: AuditEntry[];
  /** The run statuses announced (`WorkflowEvents.run`) and `question:<kind>` for each held question told (`WorkflowEvents.question`), in order. */
  notices: string[];
  drain(): Promise<void>;
  heartbeat(): Promise<void>;
  finish(id: string, status: string, extra?: Json): Promise<void>;
  answer(index: number, result: Partial<ExecResult>): Promise<void>;
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
  run(runId: string): Promise<WorkflowRun>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.dispatch.answerWaits();
    await harness.db.destroy();
    await rm(harness.root, { recursive: true, force: true });
  }
});

/** An agent new enough to name each ask (`askMatch`), with one idle Claude session. */
/** `hostBehindMs`: how far the host's clock is behind the server's; every time the host reports is by it. */
async function harness(opts: { checks?: EngineDependencies["checks"]; hostBehindMs?: number } = {}): Promise<Harness> {
  const hostBehindMs = opts.hostBehindMs ?? 0;
  const root = await mkdtemp(join(tmpdir(), "pdmux-ask-turn-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  const clock = { now: Date.parse("2026-12-15T00:00:00Z") };
  const session: FakeSession = { name: "w1", tmuxId: "$1", activity: { state: "idle", source: "hook", profile: "claude", since: Math.floor((clock.now - hostBehindMs) / 1000) - 60 } };
  const jobs: Array<{ name: string; payload: unknown; dueAt: number }> = [];
  const keys = new Set<string>();
  const execs: PendingExec[] = [];
  const audits: AuditEntry[] = [];
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const dispatch = new FakeDispatch(clock, slots);
  const view = (): HostView => ({
    id: HOST, label: "build-1", online: true, enabled: true, tags: [], agentVersion: "0.1.49", capabilities: ["files", "files-transfer-v1", "exec"],
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 }, clockBehindMs: hostBehindMs,
    sessions: [{
      name: session.name, backend: "tmux", tmuxId: session.tmuxId, attached: 0, windows: 1,
      activity: muxActivitySchema.parse(session.activity),
      automation: { enabled: true, enabledFrom: "session", lease: dispatch.held(HOST, session.tmuxId) ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null, pending: null },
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
    ...(opts.checks ? { checks: opts.checks } : {}),
    repos,
    slots,
    dispatch: dispatch as unknown as EngineDependencies["dispatch"],
    hosts: {
      list: async (organizationId) => (organizationId === ORG ? [view()] : []),
      getView: async (_organizationId, id) => {
        if (id !== HOST) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return view();
      },
      getById: async (id) => (id === HOST ? { organizationId: ORG } : null),
      heartbeatReceivedAt: () => clock.now,
    },
    exec: {
      run: (_organizationId, hostId, input) => new Promise<ExecResult>((resolve) => {
        execs.push({ hostId, command: input.command, args: input.args ?? [], ...(input.stdin !== undefined ? { stdin: input.stdin } : {}), resolve });
      }),
    },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
    authority: { ceilingFor: async (userId) => (userId === OWNER.id ? "admin" : null) },
    queue: {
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
    patterns: {
      test: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
      exec: async (_key, pattern, flags, subject) => ({ ok: true, value: new RegExp(pattern, flags).test(subject) }),
      matches: async (_key, left, right) => {
        const prepared = prepareMatch(left, right);
        if (!prepared.ok) return prepared;
        return { ok: true, value: new RegExp(prepared.pattern).test(prepared.subject) };
      },
      close: async () => undefined,
      stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
    },
    flags: { workflows: async () => true, automation: async () => true },
    audit: (entry) => { audits.push(entry); },
    now: () => clock.now,
  };
  const engine = new WorkflowEngine(deps);
  const notices: string[] = [];
  const quiet = (): void => undefined;
  engine.setPorts({ events: { run: (_run, status) => { notices.push(status); }, stepFailed: quiet, approval: quiet, reminded: quiet, decided: quiet, question: (_run, _step, held) => { notices.push(`question:${held.kind}:${held.id}`); } } });
  const service = new WorkflowsService(repos, engine, () => clock.now);
  let ran = 0;
  const made: Harness = {
    hostBehindMs,
    db, root, service, dispatch, clock, session, execs, audits, notices,
    async drain() {
      for (;;) {
        const index = jobs.findIndex((job) => job.dueAt <= clock.now);
        if (index < 0) return;
        const [job] = jobs.splice(index, 1);
        if (++ran > 2_000) throw new Error("The queue did not settle");
        if (job?.name === FLOW_START_JOB) await engine.start(job.payload);
        else if (job?.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
        else if (job?.name === FLOW_STEP_JOB) await engine.step(job.payload);
      }
    },
    async heartbeat() {
      await engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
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
    async steps(runId) {
      const rows = await repos.steps.find({ where: { runId } });
      return new Map(rows.map((row) => [row.nodeId, row]));
    },
    run: (runId) => repos.runs.findOneOrFail({ where: { id: runId } }),
  };
  harnesses.push(made);
  return made;
}

/** A task with no result file (a prompt and a turn) whose questions an AI answers. */
function askingTask(): Json {
  const nodes = [
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
    { id: "task", type: "agent.task", config: { text: "Run the tests and fix what fails", questions: { by: "ai" } } },
  ];
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Flow",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...nodes.map((node) => ({ position: at, ...node }))],
    edges: [["start", "pick"], ["pick", "task"]].map(([from, to], index) => ({ id: `e${index}`, from, to, when: "success" })),
  };
}

const ASK: MuxAsk = { kind: "permission", tool: "Bash", text: "npm test", questions: [], id: "occ-1" };

/** The judge's exec as the CLI really answers (`fixtures/judge-result.json`, a measured run), with this answer in it. */
const judgeSays = (answer: Json): Partial<ExecResult> => ({ exitCode: 0, stdout: JSON.stringify({ ...realJudgeResult, structured_output: answer }) });

/** The CLI works on the prompt, then stops its turn at the permission question (hooks: `ask`). */
async function untilAsked(h: Harness, flow: Json = askingTask()): Promise<string> {
  const run = await h.service.runManual(ORG, (await h.service.create(ORG, OWNER, flow)).id, OWNER, {});
  await h.drain();
  const prompt = h.dispatch.submits[0];
  expect(prompt?.action).toBe("send");
  await h.finish(prompt?.id ?? "", "done");
  h.clock.now += 2_000;
  h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
  await h.heartbeat();
  h.clock.now += 2_000;
  h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask: ASK };
  await h.heartbeat();
  // The judge thinks for a few seconds.
  h.clock.now += 3_000;
  return run.id;
}

/**
 * The agent's side of a keys dispatch, as `agent/internal/agent/ask_id.go` decides it: an
 * `askId` that is not the open ask's id (or no ask at all) is refused `ASK_CHANGED` and nothing is
 * pressed; a request without one is pressed as it always was.
 */
async function agentPresses(h: Harness, sent: { id: string; request: Json }): Promise<void> {
  const ask = muxActivitySchema.parse(h.session.activity).ask;
  const want = typeof sent.request.askId === "string" ? sent.request.askId : "";
  if (want !== "" && ask?.id !== want) {
    await h.finish(sent.id, "failed", { code: "ASK_CHANGED", message: "The CLI asks something else now" });
    return;
  }
  await h.finish(sent.id, "done");
}

describe("[TC-PDFLOW-650] through the engine, a permission asked in the turn is judged, pressed for that ask and the turn goes on", () => {
  it("runs the judge on the host, presses allow once for that occurrence under the run's lease, records it, and succeeds when the turn ends", async () => {
    const h = await harness();
    const runId = await untilAsked(h);
    // The gate settled the turn on the question: the judge runs on the session's host, its input on stdin only.
    expect(h.execs).toHaveLength(1);
    expect(h.execs[0]).toMatchObject({ hostId: HOST, command: "sh" });
    expect((h.execs[0] as { args?: string[] }).args).toEqual(expect.arrayContaining(["claude", "--tools", "--safe-mode", "--strict-mcp-config"]));
    expect(h.execs[0]?.args).toContain("--json-schema");
    expect(h.execs[0]?.stdin).toContain("npm test");
    expect(h.execs[0]?.args.join(" ")).not.toContain("npm test");
    expect(h.dispatch.submits.filter((sent) => sent.action === "keys")).toHaveLength(0);

    await h.answer(0, judgeSays({ decision: "allow-once", reason: "The task is to run the tests" }));
    const keys = h.dispatch.submits.filter((sent) => sent.action === "keys");
    expect(keys).toHaveLength(1);
    expect(keys[0]?.request).toMatchObject({ askId: "occ-1", answer: { act: "allow" } });
    expect(keys[0]?.leaseId).not.toBeNull();
    await agentPresses(h, keys[0] ?? { id: "", request: {} });

    // Pressed: the CLI goes on with the turn and ends it.
    h.clock.now += 2_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    h.clock.now += 2_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();

    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(task?.output?.decisions).toEqual([
      expect.objectContaining({ kind: "permission", answer: "allow once", reason: "The task is to run the tests", by: "ai", costUsd: realJudgeResult.total_cost_usd }),
    ]);
    expect(task?.output?.costUsd).toBe(realJudgeResult.total_cost_usd);
    expect(task?.output).not.toHaveProperty("desk");
    // One judge, one press: the same question was not judged again after the answer went in.
    expect(h.execs).toHaveLength(1);
    expect(h.audits.filter((entry) => entry.action === "workflow.ask.answered")).toHaveLength(1);
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-652] a run cancelled while the judge thinks presses nothing when the judge answers", () => {
  it("sends no keys once the judge's answer comes back to a cancelled run", async () => {
    const h = await harness();
    const runId = await untilAsked(h);
    expect(h.execs).toHaveLength(1);
    // There is no way to stop the judge's process on the host: the cancel lets it run and ignores its answer.
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.drain();
    await h.answer(0, judgeSays({ decision: "allow-once", reason: "The task is to run the tests" }));
    expect(h.dispatch.submits.filter((sent) => sent.action === "keys")).toHaveLength(0);
    expect((await h.run(runId)).status).toBe("cancelled");
    const task = (await h.steps(runId)).get("task");
    expect(task?.status).toBe("cancelled");
    expect(task?.output?.decisions ?? []).toEqual([]);
  });
});

const EDIT_CALC: MuxAsk = { kind: "permission", tool: "Edit", text: "/work/practice/calc.sh", questions: [], id: "occ-calc" };
const EDIT_TEST: MuxAsk = { kind: "permission", tool: "Edit", text: "/work/practice/test.sh", questions: [], id: "occ-test" };
const CURL: MuxAsk = { kind: "permission", tool: "Bash", text: "curl -sS -m 10 -i http://127.0.0.1:9/x", questions: [], id: "occ-curl" };
/** The host's clock, in whole seconds, as it writes times. */
const second = (h: Harness): number => Math.floor((h.clock.now - h.hostBehindMs) / 1000);

/** A run of the task, with or without `questions`, up to its prompt sent and the CLI working on it. */
async function working(h: Harness, questions: boolean): Promise<string> {
  const flow = askingTask() as { nodes: Array<{ id: string; config: Json }> };
  if (!questions) for (const node of flow.nodes) if (node.id === "task") node.config = { text: node.config.text };
  const run = await h.service.runManual(ORG, (await h.service.create(ORG, OWNER, flow)).id, OWNER, {});
  await h.drain();
  await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
  h.clock.now += 2_000;
  h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
  await h.heartbeat();
  return run.id;
}

/**
 * Case b of the real-CLI proof (Claude Code 2.1.347, agent 0.1.49): the CLI asks for three tools at
 * once. Edit calc.sh is judged and pressed; it works for a moment and shows Edit test.sh; that is
 * judged and pressed, and the curl command's dialog is open 0.22 s after the press went in, before
 * the press was done, with no busy seen between: the agent still says `waiting` since the second
 * test.sh opened. Times as recorded, from the prompt.
 */
async function untilTestPressed(h: Harness): Promise<{ runId: string; press: { id: string; request: Json } }> {
  const runId = await working(h, true);
  h.clock.now += 2_000;
  h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask: EDIT_CALC };
  await h.heartbeat();
  h.clock.now += 2_000;
  await h.answer(0, judgeSays({ decision: "allow-once", reason: "The task adds sub to calc.sh" }));
  await agentPresses(h, h.dispatch.submits.filter((sent) => sent.action === "keys")[0] ?? { id: "", request: {} });
  h.clock.now += 300;
  h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
  await h.heartbeat();
  h.clock.now += 250;
  h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask: EDIT_TEST };
  await h.heartbeat();
  expect(h.execs).toHaveLength(2);
  h.clock.now += 2_300;
  await h.answer(1, judgeSays({ decision: "allow-once", reason: "The task adds a test to test.sh" }));
  const press = h.dispatch.submits.filter((sent) => sent.action === "keys")[1];
  expect(press?.request).toMatchObject({ askId: EDIT_TEST.id, answer: { act: "allow" } });
  return { runId, press: press ?? { id: "", request: {} } };
}

describe("[TC-PDFLOW-674] a dialog the CLI opens right after an answer is taken up, though the agent's `since` did not move", () => {
  it("judges the curl command that opened 0.22 s after the press of the second Edit, by its own id", async () => {
    const h = await harness();
    const { runId, press } = await untilTestPressed(h);
    const waitingSince = muxActivitySchema.parse(h.session.activity).since;
    // The agent pressed Edit test.sh (its id was open); the next dialog opened before the press was done.
    h.clock.now += 220;
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: waitingSince, ask: CURL };
    h.clock.now += 138;
    await h.finish(press.id, "done");
    for (let beat = 0; beat < 3; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    expect(h.execs).toHaveLength(3);
    expect(h.execs[2]?.stdin).toContain("curl -sS -m 10");
    const task = (await h.steps(runId)).get("task");
    expect(task?.status).toBe("waiting");
    expect((task?.output?.desk as Json | undefined)?.ask).toMatchObject({ id: CURL.id });
    expect((await h.run(runId)).status).toBe("running");
  });

  it("without questions, a person who answers both dialogs in the terminal keeps the run going to its end", async () => {
    const h = await harness();
    const runId = await working(h, false);
    h.clock.now += 2_000;
    const waitingSince = second(h);
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: waitingSince, ask: EDIT_CALC };
    await h.heartbeat();
    // A person presses 1 in the pdmux terminal; the next dialog is open 0.22 s later, `since` unmoved.
    h.clock.now += 3_000;
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: waitingSince, ask: EDIT_TEST, humanAnswerAt: second(h) };
    h.clock.now += 220;
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")?.status).toBe("waiting");
    h.clock.now += 4_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h), humanAnswerAt: second(h) };
    await h.heartbeat();
    h.clock.now += 2_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), humanAnswerAt: second(h) - 2 };
    await h.heartbeat();
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(task?.output?.humanAnswerAt).toEqual(expect.any(String));
    expect(h.execs).toHaveLength(0);
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-675] a wait the step cannot take up goes to a person after a short while, and the run stays alive", () => {
  it("hands the still-open dialog to a person 20 s after the press, with the reason, and goes on once the CLI moves", async () => {
    const h = await harness();
    const { runId, press } = await untilTestPressed(h);
    // The agent still holds the occurrence just answered: the step cannot tell what the CLI asks now.
    h.clock.now += 358;
    await h.finish(press.id, "done");
    for (let beat = 0; beat < 3; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    let task = (await h.steps(runId)).get("task");
    expect((task?.output?.desk as Json | undefined)?.held ?? null).toBeNull();
    h.clock.now += 5_000;
    await h.heartbeat();
    task = (await h.steps(runId)).get("task");
    expect(task?.status).toBe("waiting");
    expect((task?.output?.desk as Json | undefined)?.held).toMatchObject({ id: EDIT_TEST.id, why: "unseen" });
    const decisions = (task?.output?.desk as { decisions?: Json[] } | undefined)?.decisions ?? [];
    expect(decisions.at(-1)).toMatchObject({ by: "held", reason: expect.stringContaining("a person answers it") });
    // Handed over once: no judge, no key, and the run is alive.
    h.clock.now += 60_000;
    await h.heartbeat();
    task = (await h.steps(runId)).get("task");
    expect((task?.output?.desk as { decisions?: Json[] } | undefined)?.decisions).toHaveLength(decisions.length);
    expect(h.execs).toHaveLength(2);
    expect(h.dispatch.submits.filter((sent) => sent.action === "keys")).toHaveLength(2);
    expect(task?.status).toBe("waiting");
    expect((await h.run(runId)).status).toBe("running");
    // The person answers in the terminal; the CLI works and ends its turn.
    h.clock.now += 2_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h), humanAnswerAt: second(h) };
    await h.heartbeat();
    h.clock.now += 2_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), humanAnswerAt: second(h) - 2 };
    await h.heartbeat();
    task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(task?.output).toMatchObject({ held: "unseen" });
    expect(task?.output).not.toHaveProperty("askUnseen");
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it.each([["3 minutes behind", 180_000], ["3 minutes ahead", -180_000]])("[TC-PDAUTO-556] on a host whose clock is %s, the answer is recorded when the person gave it", async (_name, hostBehindMs) => {
    const h = await harness({ hostBehindMs });
    const { runId, press } = await untilTestPressed(h);
    h.clock.now += 358;
    await h.finish(press.id, "done");
    for (let beat = 0; beat < 4; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    h.clock.now += 10_000;
    const answered = h.clock.now;
    const humanAnswerAt = second(h);
    h.clock.now += 3_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: humanAnswerAt, humanAnswerAt };
    await h.heartbeat();
    const last = ((await h.steps(runId)).get("task")?.output?.desk as { decisions?: Json[] } | undefined)?.decisions?.at(-1);
    expect(last?.by).toBe("person");
    h.clock.now += 2_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), humanAnswerAt };
    await h.heartbeat();
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "idle" });
    for (const at of [last?.at, task?.output?.humanAnswerAt]) expect(Math.abs(Date.parse(String(at)) - answered)).toBeLessThan(1_000);
  });
});

/** A prompt, a wait that hands the CLI's question to `reply`, its keys, and a wait with a `waiting` branch after them. */
function answeringFlow(): Json {
  const nodes = [
    { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
    { id: "ask", type: "agent.prompt", config: { text: "Fix calc.sh and its test" } },
    { id: "first", type: "agent.wait", config: {} },
    { id: "reply", type: "agent.answer", config: { choice: 1 } },
    { id: "next", type: "agent.wait", config: {} },
    { id: "look", type: "delay", config: { ms: 1_000 } },
  ];
  const edges = [["start", "pick", "success"], ["pick", "ask", "success"], ["ask", "first", "success"], ["first", "reply", "waiting"], ["reply", "next", "success"], ["next", "look", "waiting"]];
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Answer",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...nodes.map((node) => ({ position: at, ...node }))],
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  };
}

describe("[TC-PDFLOW-676] after an agent.answer, a dialog the CLI opens at once is taken up by the next wait, though `since` did not move", () => {
  /** Up to the keys of `reply` sent for Edit calc.sh: the CLI has been `waiting` since `since`. */
  async function answered(h: Harness): Promise<{ runId: string; since: number; keys: string }> {
    const run = await h.service.runManual(ORG, (await h.service.create(ORG, OWNER, answeringFlow())).id, OWNER, {});
    await h.drain();
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    h.clock.now += 2_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    // The dialog opened 3 s before the beat that reports it: the keys go out seconds after `since`.
    h.clock.now += 5_000;
    const since = second(h) - 3;
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since, ask: EDIT_CALC };
    await h.heartbeat();
    expect((await h.steps(run.id)).get("first")).toMatchObject({ status: "succeeded", branch: "waiting" });
    const keys = h.dispatch.submits.find((sent) => sent.action === "keys");
    expect(keys).toBeDefined();
    return { runId: run.id, since, keys: keys?.id ?? "" };
  }

  it("settles on the curl dialog open 0.22 s after the keys, by its own id (case b of the real-CLI proof)", async () => {
    const h = await harness();
    const { runId, since, keys } = await answered(h);
    h.clock.now += 220;
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since, ask: CURL };
    h.clock.now += 138;
    await h.finish(keys, "done");
    for (let beat = 0; beat < 3; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    expect((await h.steps(runId)).get("next")).toMatchObject({ status: "succeeded", branch: "waiting" });
  });

  it("does not read the dialog the keys answered as a new one while it is still open", async () => {
    const h = await harness();
    const { runId, keys } = await answered(h);
    h.clock.now += 358;
    await h.finish(keys, "done");
    for (let beat = 0; beat < 3; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    expect((await h.steps(runId)).get("next")?.status).toBe("waiting");
  });
});

describe("[TC-PDFLOW-682] a question that goes to a person while the step waits is told once, as an approval is", () => {
  it("tells the people who may answer it once, while the run keeps running", async () => {
    const h = await harness();
    const { runId, press } = await untilTestPressed(h);
    h.clock.now += 358;
    await h.finish(press.id, "done");
    expect(h.notices.filter((notice) => notice.startsWith("question"))).toEqual([]);
    for (let beat = 0; beat < 4; beat++) {
      h.clock.now += 5_000;
      await h.heartbeat();
    }
    expect(((await h.steps(runId)).get("task")?.output?.desk as Json | undefined)?.held).toMatchObject({ why: "unseen" });
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toHaveLength(1);
    // The same question, still open: no second notice.
    h.clock.now += 60_000;
    await h.heartbeat();
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toHaveLength(1);
    expect((await h.run(runId)).status).toBe("running");
    expect(h.notices).not.toContain("needs-attention");
  });
});

/** `askingTask` with the step's own limit, `personMinutes` and a `waiting` branch to a hand-over, as asked. */
function heldFlow(options: { timeoutMs: number; personMinutes?: number; waiting?: boolean }): Json {
  const flow = askingTask() as { nodes: Array<Json & { id: string; config: Json }>; edges: Json[] };
  const task = flow.nodes.find((node) => node.id === "task");
  if (!task) throw new Error("no task");
  task.timeoutMs = options.timeoutMs;
  task.config = { ...task.config, questions: { by: "ai", ...(options.personMinutes ? { personMinutes: options.personMinutes } : {}) } };
  if (options.waiting) {
    flow.nodes.push({ id: "person", type: "handoff", config: { message: "A person answers" }, position: at });
    flow.edges.push({ id: "ew", from: "task", to: "person", when: "waiting" });
  }
  return flow;
}

/** The CLI asks; the judge gives the question to a person. Returns the run and when the question was handed over. */
async function heldByJudge(h: Harness, flow: Json, ask: MuxAsk = ASK): Promise<{ runId: string; heldAt: number }> {
  const run = await h.service.runManual(ORG, (await h.service.create(ORG, OWNER, flow)).id, OWNER, {});
  await h.drain();
  await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
  h.clock.now += 2_000;
  h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
  await h.heartbeat();
  h.clock.now += 2_000;
  h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask };
  await h.heartbeat();
  h.clock.now += 3_000;
  await h.answer(0, judgeSays({ decision: "person", reason: "A person decides about the tests" }));
  return { runId: run.id, heldAt: h.clock.now };
}

const heldOf = (step: WorkflowStep | undefined): Json | null | undefined => (step?.output?.desk as Json | undefined)?.held as Json | null | undefined;

describe("[TC-PDFLOW-686] a judge's own time limit does not become the step's: a question held after it stays open", () => {
  it("keeps the step's 2 hours after the judge ran, where the judge's 3 minutes ended the step before", async () => {
    const h = await harness();
    const { runId } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000 }));
    const step = (await h.steps(runId)).get("task");
    expect(step?.status).toBe("waiting");
    expect(step?.deadlineAt?.getTime()).toBe((step?.startedAt?.getTime() ?? 0) + 7_200_000);
    // Ten minutes of heartbeats: the judge's limit (2 minutes and its grace) is long past.
    for (let beat = 0; beat < 20; beat++) {
      h.clock.now += 30_000;
      await h.heartbeat();
    }
    const after = (await h.steps(runId)).get("task");
    expect(after?.status).toBe("waiting");
    expect(heldOf(after)).toMatchObject({ why: "judge", kind: "permission" });
    expect((await h.run(runId)).status).toBe("running");
  });
});

describe("[TC-PDFLOW-687] a held question is told once, goes away when answered in the terminal, and ends the step only at its own limit, saying nobody answered", () => {
  it("tells the owner once; an answer in the terminal clears it and the run goes on to its end", async () => {
    const h = await harness();
    const { runId } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000 }));
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toEqual(["question:permission:occ-1"]);
    h.clock.now += 60_000;
    await h.heartbeat();
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toHaveLength(1);
    // The person answers in the terminal: the CLI works, then ends its turn.
    h.clock.now += 5_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    expect(heldOf((await h.steps(runId)).get("task"))).toBeNull();
    h.clock.now += 5_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), ended: "stop" };
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")?.status).toBe("succeeded");
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("fails at the step's own limit saying nobody answered the CLI's permission question, not that the session did not settle", async () => {
    const h = await harness();
    const { runId } = await heldByJudge(h, heldFlow({ timeoutMs: 600_000 }));
    for (let beat = 0; beat < 24; beat++) {
      h.clock.now += 30_000;
      await h.heartbeat();
    }
    const step = (await h.steps(runId)).get("task");
    expect(step?.status).toBe("failed");
    expect(step?.code).toBe("QUESTION_UNANSWERED");
    expect(step?.message).toBe("Nobody answered the CLI's permission question before the step's time limit");
    expect(step?.message).not.toMatch(/limit.*raise|settle/i);
    expect((await h.run(runId)).code).toBe("QUESTION_UNANSWERED");
  });
});

describe("[TC-PDFLOW-688] `personMinutes`: a held question waits that long, then leaves by `waiting` or fails", () => {
  it("without a `waiting` branch: open at 29 minutes, failed at 30 by its own wake, with the minutes in the reason", async () => {
    const h = await harness();
    const { runId, heldAt } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000, personMinutes: 30 }));
    expect(heldOf((await h.steps(runId)).get("task"))).toMatchObject({ since: heldAt });
    h.clock.now = heldAt + 29 * 60_000;
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")?.status).toBe("waiting");
    expect((await h.steps(runId)).get("task")?.wakeAt?.getTime()).toBe(heldAt + 30 * 60_000);
    // No heartbeat: the step's own wake ends it.
    h.clock.now = heldAt + 30 * 60_000 + 1;
    await h.drain();
    const step = (await h.steps(runId)).get("task");
    expect(step?.status).toBe("failed");
    expect(step?.code).toBe("QUESTION_UNANSWERED");
    expect(step?.message).toBe("Nobody answered the CLI's permission question in 30 minutes");
  });

  it("with a `waiting` branch: stays open and told, then leaves by it after 30 minutes, not at once", async () => {
    const h = await harness();
    const { runId, heldAt } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000, personMinutes: 30, waiting: true }));
    expect((await h.steps(runId)).get("task")?.status).toBe("waiting");
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toEqual(["question:permission:occ-1"]);
    h.clock.now = heldAt + 29 * 60_000;
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")?.status).toBe("waiting");
    h.clock.now = heldAt + 30 * 60_000 + 1;
    await h.heartbeat();
    const step = (await h.steps(runId)).get("task");
    expect(step?.status).toBe("succeeded");
    expect(step?.branch).toBe("waiting");
    expect((await h.run(runId)).status).toBe("handed-over");
  });

  it("without `personMinutes` a `waiting` branch leaves at once, as before, and tells no one itself", async () => {
    const h = await harness();
    const { runId } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000, waiting: true }));
    expect((await h.steps(runId)).get("task")?.branch).toBe("waiting");
    expect(h.notices.filter((notice) => notice.startsWith("question:"))).toEqual([]);
  });

  it("is a setting of `questions`: whole minutes from 1 to 1440, read back by the run", () => {
    expect(readQuestions({ questions: { by: "ai", personMinutes: 30 } })?.personMinutes).toBe(30);
    expect(readQuestions({ questions: { by: "ai" } })?.personMinutes).toBeNull();
    for (const bad of [0, 1441, 1.5, "30"]) expect(questionsProblems({ by: "ai", personMinutes: bad }).map((problem) => problem.field)).toEqual(["personMinutes"]);
    expect(questionsProblems({ by: "ai", personMinutes: 1440 })).toEqual([]);
  });
});

describe("[TC-PDFLOW-702] a step wakes at the earliest of what it waits for now", () => {
  it("a judge launched after a held question was answered wakes by its own limit, not the old held wake", async () => {
    const h = await harness();
    const { runId, heldAt } = await heldByJudge(h, heldFlow({ timeoutMs: 7_200_000, personMinutes: 30 }));
    h.clock.now = heldAt + 5 * 60_000;
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")?.wakeAt?.getTime()).toBe(heldAt + 30 * 60_000);
    // The person answers in the terminal; the CLI works, then asks something new.
    h.clock.now += 5_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    expect(heldOf((await h.steps(runId)).get("task"))).toBeNull();
    h.clock.now += 5_000;
    h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask: { ...ASK, id: "occ-2", text: "npm run build" } };
    await h.heartbeat();
    expect(h.execs).toHaveLength(2);
    const step = (await h.steps(runId)).get("task");
    expect(step?.status).toBe("waiting");
    // The judge has 2 minutes and 15 s of grace; nothing wakes the step for it before the held question's old 30 minutes.
    expect(step?.wakeAt?.getTime() ?? Infinity).toBeLessThanOrEqual(h.clock.now + 135_000);
  });
});

describe("[TC-PDFLOW-703] a held question of the kind `question` is told in true words, once per question", () => {
  const QUESTION: MuxAsk = { kind: "question", text: "Which database?", questions: [{ text: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }], id: "occ-q" };

  it("says nobody answered the CLI's question, not its question question", async () => {
    const h = await harness();
    const { runId } = await heldByJudge(h, heldFlow({ timeoutMs: 600_000 }), QUESTION);
    for (let beat = 0; beat < 24; beat++) {
      h.clock.now += 30_000;
      await h.heartbeat();
    }
    const step = (await h.steps(runId)).get("task");
    expect(step?.code).toBe("QUESTION_UNANSWERED");
    expect(step?.message).toBe("Nobody answered the CLI's question before the step's time limit");
  });

  it("[TC-PDFLOW-704] tells a second question without an id, which the first one's notice does not cover", async () => {
    const h = await harness();
    const { ...bare } = ASK;
    delete bare.id;
    // An agent that gives no id: its questions go to a person without a judge.
    const run = await h.service.runManual(ORG, (await h.service.create(ORG, OWNER, heldFlow({ timeoutMs: 7_200_000, personMinutes: 30 }))).id, OWNER, {});
    await h.drain();
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    const ask = async (text: string): Promise<void> => {
      h.clock.now += 2_000;
      h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
      await h.heartbeat();
      h.clock.now += 2_000;
      h.session.activity = { state: "waiting", source: "hook", profile: "claude", since: second(h), ask: { ...bare, text } };
      await h.heartbeat();
    };
    const told = () => new Set(h.notices.filter((notice) => notice.startsWith("question:")));
    await ask("npm test");
    expect(told().size).toBe(1);
    // The person answers in the terminal; the CLI works, then asks something else, again without an id.
    await ask("npm run build");
    expect((await h.steps(run.id)).get("task")?.status).toBe("waiting");
    expect(told().size).toBe(2);
    // Still the same second question: no third notice.
    h.clock.now += 60_000;
    await h.heartbeat();
    expect(told().size).toBe(2);
  });
});

describe("[TC-PDAUTO-106] a check counts from the prompt of a task whose question an AI answered", () => {
  it("names the prompt's request, not CHECK_PROMPT_NOT_SENT, although the desk let go of the step's request", async () => {
    const checks: SessionCheckRequest[] = [];
    const h = await harness({ checks: { run: (_hostId, request) => new Promise(() => { checks.push(request); }) } });
    const flow = askingTask() as { nodes: Array<Json & { id: string }>; edges: Json[] };
    flow.nodes.push({ id: "check", type: "session.check", config: { since: "task", rules: [{ id: "tests", kind: "ran", tool: "Bash", command: "^npm test\\b" }], timeoutSec: 20 }, position: at });
    flow.edges.push({ id: "e-check", from: "task", to: "check", when: "success" });
    const runId = await untilAsked(h, flow);
    const prompt = h.dispatch.submits[0]?.id;
    await h.answer(0, judgeSays({ decision: "allow-once", reason: "The task is to run the tests" }));
    const keys = h.dispatch.submits.find((sent) => sent.action === "keys");
    await agentPresses(h, keys ?? { id: "", request: {} });
    h.clock.now += 2_000;
    h.session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    h.clock.now += 2_000;
    h.session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();

    const steps = await h.steps(runId);
    // As the recorded runs left it: the answer's request is let go of, the prompt is on the output.
    expect(steps.get("task")).toMatchObject({ status: "succeeded", dispatchId: null, output: expect.objectContaining({ promptId: prompt }) });
    expect(steps.get("check")?.code).toBeNull();
    expect(checks).toHaveLength(1);
    expect(checks[0]?.since).toBe(prompt);
  });
});
