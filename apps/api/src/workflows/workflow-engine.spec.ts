import { SaveSlots } from "../issue-trackers/issue-save-step";
import { approvalOpening, type WorkflowMembers } from "./approval-named";
import { approvalForReadKey } from "./run-redaction";
import { afterAll, afterEach, describe, expect, it as bunIt, setDefaultTimeout, spyOn } from "bun:test";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { createHash, randomUUID } from "node:crypto";
import { runForReadKey } from "./run-redaction";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { In, type DataSource } from "typeorm";

import { cleanSubject, isTriggerType, layoutPositions, parseWorkflow, prepareMatch, traceWorkflow, WORKFLOW_ANSWER_KEYS, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { DISPATCH_KEYS, dispatchResultSchema, EXEC_STDIN_MAX, execResultSchema, muxActivitySchema, type ExecResult, type FsDir, type FsFile, type SessionCheckResult } from "@pdmux/protocol";

import type { SessionCheckRequest } from "../agents/agent-check.service";
import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { knownWhy, type AcknowledgeAnswer } from "../automation/session-dispatch.service";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { ClaimsService, type ClaimSessionRef } from "../claims/claims.service";
import { WorkClaim } from "../claims/work-claim.entity";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS, resolveFleetSettings } from "../fleet/fleet-settings";
import { Host } from "../hosts/host.entity";
import type { HostView } from "../hosts/host-view";
import type { McpTier } from "../mcp/mcp-tier";
import { createEgressSender, type AddressResolver, type EgressSender } from "../http-connections/http-egress";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { ObservedNotice } from "../notifications/notice-subject";
import { ProductLogger } from "../logging/product-logger";
import { PdmuxNotices, type PdmuxNotice } from "../notifications/pdmux-notices";
import { WORKFLOW_DECIDE_ACTION, WorkflowNotices } from "../notifications/workflow-notices";
import { createPatternEvaluator, type PatternEvaluator } from "./pattern-evaluator";
import { approvalDecided, EVENT_CHAIN_LIMIT, EVENT_RUNS_PER_HOUR, FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, HTTP_RESPONSE_MAX, OWNER_RUN_CAP, requiredTier, WorkflowEngine, type EngineDependencies, type WorkflowNotice } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { runChipResolver } from "./run-chips";
import { ACTS_ON_PURPOSE, LOOKING_TYPES, nodeActs, runOnlyChecked, stepActs } from "./run-acts";
import { claimNotice, NOTIFY_KEYS_MAX, sweepNoticeMemory } from "./notify-hold";
import { readVerdict } from "./judge";
import issueTemplate from "./fixtures/issue-template.json";
import queueTemplate from "./fixtures/queue-template.json";
import aloneTemplates from "./fixtures/alone-templates.json";
import realJudgeResult from "./fixtures/judge-result.json";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";
import { actorOf } from "./workflow.http";
import { PROMPT_ADDED } from "./prompt-added";

// 20 s per test and hook, not bun's 5 s. The pre-push unit step runs every workspace at once,
// and a starved run took this file's 0.45 s TC-PDFLOW-009 past 5 s on 2026-12-13. It is set
// here because nothing wider works in bun 1.4.4: bunfig ignores a timeout, a preload's
// `setDefaultTimeout` holds for the first test file only, and the `test` script is managed.
setDefaultTimeout(20_000);

const ORG = "personal:owner";
/** Who is a member of which organization now, for an approval's named approvers. Empty unless a test fills it. */
const MEMBERS = new Map<string, Set<string>>();
const MEMBER_BOOK: WorkflowMembers = {
  present: async (organizationId, ids) => new Set(ids.filter((id) => MEMBERS.get(organizationId)?.has(id))),
  names: async (organizationId, ids) => new Map(ids.filter((id) => MEMBERS.get(organizationId)?.has(id)).map((id) => [id, `Name of ${id}`])),
};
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
  /** The whole activity as the agent reports it; parsed with the contract's schema, it replaces state/profile/since. */
  activity?: Json;
}

interface FakeHost {
  id: string;
  label: string;
  online: boolean;
  tags: string[];
  sessions: FakeSession[];
  load1?: number;
  memPct?: number;
  agentVersion?: string;
  /** What the agent can do; every fake host reads files and takes file transfers unless a test says otherwise. */
  capabilities?: string[];
  /** The hook state its agent reported; none unless a test says so. */
  hookState?: unknown;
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
  stdin?: string;
  resolve: (result: ExecResult) => void;
}

/** Session dispatch as the engine sees it: requests recorded, outcomes set by the test. */
class FakeDispatch {
  readonly rows = new Map<string, SessionDispatch>();
  readonly submits: Array<{ id: string; action: string; request: Json; hostId: string; sessionKey: string; leaseId: string | null }> = [];
  readonly leases = new Map<string, { hostId: string; sessionKey: string }>();
  refuse: string | null = null;
  /** An interrupt's answer, by session key; a session without one waits until `answerWaits`. */
  readonly interrupts = new Map<string, { status: string; code: string }>();
  /** `waitFor` calls not answered yet, and the bound each was given. */
  readonly waits: Array<{ id: string; ms: number; answer: () => void }> = [];
  /** How many leases were held when each interrupt was submitted. */
  readonly leasesAtInterrupt: number[] = [];
  /** Interrupts wait in the queue (behind the session's dispatch in flight) instead of going at once. */
  queueInterrupts = false;
  /** The requests taken back with `withdraw`. */
  readonly withdrawn: string[] = [];
  /** A person's typing (`humanInputAt`, seconds) that stopped a lease, as `noteHeartbeat` records it. */
  readonly intervened = new Map<string, number>();
  readonly acknowledged: Array<{ leaseId: string; seen: string }> = [];

  constructor(private readonly clock: { now: number }, private readonly slots: AutomationSlots) {}

  async submit(input: { id?: string; hostId: string; target: { backend?: string; sessionKey: string }; action: string; request: Json; caller: { via: string }; leaseId?: string | null }): Promise<SessionDispatch> {
    if (this.refuse) throw new AppException(this.refuse, "Refused before it was recorded", 409);
    // As the real gate: a lease a person typed into takes nothing.
    if (input.leaseId && this.intervened.has(input.leaseId)) throw new AppException("LEASE_INTERVENED", "A person typed into this session", 409);
    const id = input.id ?? randomUUID();
    this.submits.push({ id, action: input.action, request: input.request, hostId: input.hostId, sessionKey: input.target.sessionKey, leaseId: input.leaseId ?? null });
    if (input.action === "interrupt") this.leasesAtInterrupt.push(this.leases.size);
    const row = {
      id,
      via: input.caller.via,
      status: input.action === "interrupt" && this.queueInterrupts ? "queued" : "sent",
      action: input.action,
      request: input.request,
      hostId: input.hostId,
      backend: input.target.backend,
      sessionKey: input.target.sessionKey,
      leaseId: input.leaseId ?? null,
      textBytes: typeof input.request.text === "string" ? Buffer.byteLength(input.request.text, "utf8") : 0,
      createdAt: new Date(this.clock.now),
      sentAt: new Date(this.clock.now),
      lines: null,
      activity: null,
      code: null,
      message: null,
      // As a stored row: these columns read null or false until an agent's result fills them.
      bypassWarningAccepted: false,
      folderTrustAccepted: false,
      folderTrustDeclares: null,
      folderTrustFolder: null,
      folderTrustWhy: null,
      bypassWarningWouldAccept: false,
    } as unknown as SessionDispatch;
    this.rows.set(id, row);
    return row;
  }

  /** As the real one: the starts and prompts under a lease that asked for a note, oldest first. */
  async notedUnder(_organizationId: string, hostId: string, leaseId: string): Promise<SessionDispatch[]> {
    return [...this.rows.values()]
      .filter((row) => row.hostId === hostId && row.leaseId === leaseId && (row.action === "start" || row.action === "send") && row.request?.noteFolder === true)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async get(_organizationId: string, id: string): Promise<SessionDispatch> {
    const row = this.rows.get(id);
    if (!row) throw new AppException("DISPATCH_NOT_FOUND", "Not found", 404);
    return row;
  }

  /** As the real one: the row at its outcome, or as it stands once the bound passed. */
  async waitFor(organizationId: string, id: string, ms: number): Promise<SessionDispatch> {
    const row = await this.get(organizationId, id);
    const answer = this.interrupts.get(String((row as unknown as { sessionKey?: string }).sessionKey));
    if (answer) {
      Object.assign(row, answer);
      return row;
    }
    await new Promise<void>((resolve) => this.waits.push({ id, ms, answer: resolve }));
    return row;
  }

  /** As the real one: a queued row closes as expired and is never sent; any other is left. */
  async withdraw(organizationId: string, id: string, code: string): Promise<SessionDispatch> {
    const row = await this.get(organizationId, id);
    if (row.status === "queued") {
      Object.assign(row, { status: "expired", code });
      this.withdrawn.push(id);
    }
    return row;
  }

  /** The run id each lease was asked for with: what screens use to show the run on the session. */
  readonly leaseRuns: Array<string | null | undefined> = [];

  /** Lets every waiting `waitFor` return the row as it stands. */
  answerWaits(): void {
    for (const wait of this.waits.splice(0)) wait.answer();
  }

  async lease(_organizationId: string, hostId: string, target: { sessionKey: string }, _caller: unknown, ttlMs: number, runId?: string | null): Promise<{ leaseId: string; expiresAt: string }> {
    this.leaseRuns.push(runId);
    for (const held of this.leases.values()) {
      if (held.hostId === hostId && held.sessionKey === target.sessionKey) throw new AppException("SESSION_LEASED", "Held", 409);
    }
    const leaseId = randomUUID();
    this.leases.set(leaseId, { hostId, sessionKey: target.sessionKey });
    return { leaseId, expiresAt: new Date(this.clock.now + ttlMs).toISOString() };
  }

  async renewLease(): Promise<void> {}

  /** Plain harnesses keep no lease rows; `grantHarness` wires the real store. */
  async setRunTags(_organizationId: string, _leaseId: string, _runId: string, _tags: readonly string[]): Promise<boolean> {
    return false;
  }

  /** As the real one: clears what the holder saw, and nothing typed after it. */
  async acknowledgeIntervention(_organizationId: string, leaseId: string, seen: Date): Promise<AcknowledgeAnswer> {
    this.acknowledged.push({ leaseId, seen: seen.toISOString() });
    const typed = this.intervened.get(leaseId);
    if (typed === undefined) return { acknowledged: false, reason: "none" };
    if (typed * 1000 > seen.getTime()) return { acknowledged: false, reason: "later", intervenedAt: new Date(typed * 1000).toISOString(), intervenedBy: null };
    this.intervened.delete(leaseId);
    return { acknowledged: true };
  }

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
  /**
   * When the server received each host's stored heartbeat (`heartbeatReceivedAt`); null
   * is "not known". A host left out reads as received now: a view is fresh unless a test
   * says when it arrived.
   */
  receipts: Map<string, number | null>;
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

/**
 * The body of the test now running, settled either way.
 *
 * ⚠ WHEN A TEST TIMES OUT, BUN RUNS `afterEach` WHILE ITS BODY IS STILL RUNNING. The teardown
 * then closed the harness's database under it, and the body's next query failed with
 * "Cannot use a closed database", printed as an unhandled error between tests before the
 * timeout itself. That second error reads as another test's work outliving its database; it
 * was the slow test's own (TC-PDFLOW-009, starved past 5 s in a pre-push run, 2026-12-13).
 * So the teardown lets a body still running finish first, for a bounded time.
 */
let running: Promise<void> | null = null;
/** How long a teardown waits for a body still running; well inside the hook's own time limit. */
const TEARDOWN_WAIT_MS = 3_000;

function it(name: string, body: () => unknown, timeout?: number): void {
  bunIt(name, () => {
    const run = (async () => body())();
    running = run.then(() => undefined, () => undefined);
    return run;
  }, timeout);
}

afterEach(async () => {
  const body = running;
  running = null;
  if (body) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([body, new Promise<void>((resolve) => { timer = setTimeout(resolve, TEARDOWN_WAIT_MS); })]);
    clearTimeout(timer);
  }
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
    agentVersion: host.agentVersion ?? "0.1.47",
    capabilities: host.capabilities ?? ["files", "files-transfer-v1"],
    resource: { cpuPct: 5, memPct: host.memPct ?? 20, load1: host.load1 ?? 0.1 },
    ...(host.hookState !== undefined ? { hookState: host.hookState } : {}),
    sessions: host.sessions.map((session) => ({
      name: session.name,
      backend: "tmux",
      tmuxId: session.tmuxId,
      attached: 0,
      windows: 1,
      ...(session.activity ? { activity: muxActivitySchema.parse(session.activity) } : {}),
      ...(!session.activity && session.state ? { activity: { state: session.state, source: "process", ...(session.profile ? { profile: session.profile } : {}), ...(session.since !== undefined ? { since: session.since } : {}) } } : {}),
      automation: {
        enabled: session.enabled ?? true,
        enabledFrom: "session",
        lease: dispatch.held(host.id, session.tmuxId) ? { leaseId: "x", expiresAt: "", intervenedAt: null } : null,
        pending: null,
      },
    })),
  } as unknown as HostView;
}

/** The notices a harness's engine sends, as the notifier would get them. */
function noticesFor(h: Harness, locales: Record<string, string> = {}): { sent: PdmuxNotice[]; notices: WorkflowNotices } {
  const sent: PdmuxNotice[] = [];
  const notices = new WorkflowNotices({ emit: async (notice) => { sent.push(notice); } }, {
    workflows: h.db.getRepository(Workflow),
    steps: h.db.getRepository(WorkflowStep),
    authority: { ceilingFor: async (userId) => h.state.tiers.get(userId) ?? null },
    decide: (step, option, by) => h.engine.decide(step, option, by),
    userName: async (userId) => (userId === "owner" ? "Owner" : null),
    userLocale: async (userId) => locales[userId] ?? null,
    now: () => h.clock.now,
  });
  h.engine.setPorts({ notifier: notices, events: notices });
  return { sent, notices };
}

describe("[TC-PDNOTIFY-004] run, step and approval transitions become workflow events", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-040] announces start, approval, decision, the notify node and the end, and an approval button decides as its owner", async () => {
    const h = await harness();
    const { sent, notices } = noticesFor(h);
    const { runId } = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "ask", type: "approval", config: { title: "Ship it?", message: "{{ nodes.cmd.output.stdout }}", options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }] } },
        { id: "tell", type: "notify", config: { title: "Shipped", message: "Build is out", level: "warning" } },
      ],
      [["start", "cmd"], ["cmd", "ask"], ["ask", "tell", "go"]],
    ));
    await h.answer(0, { exitCode: 0, stdout: "token=sk-live-123 build ok" });
    await settle();
    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    expect(request?.actions?.map((action) => [action.handler, action.label, action.payload])).toEqual([
      [WORKFLOW_DECIDE_ACTION, "Ship", { stepId: expect.any(String), option: "go" }],
      [WORKFLOW_DECIDE_ACTION, "Hold", { stepId: expect.any(String), option: "stop" }],
    ]);
    // The approval's own deadline (seven days by default) bounds the link's life.
    expect(request?.actionTtlSeconds).toBe(7 * 24 * 60 * 60);
    expect(request?.path).toBe(`/workflows/runs/${runId}`);

    const handler = notices.actionHandler();
    const ship = request?.actions?.[0];
    const context = { userId: "member", payload: ship?.payload, label: "Ship", via: "telegram" as const };
    expect(await handler.authorize?.(context)).toBe(false);
    expect(await handler.authorize?.({ ...context, userId: "stranger" })).toBe(false);
    expect(await handler.authorize?.({ ...context, userId: "owner" })).toBe(true);
    expect(await handler.run({ ...context, userId: "owner" })).toBe("Chose Ship");
    await h.drain();
    await settle();

    expect((await h.run(runId)).status).toBe("succeeded");
    // Where the button was pressed is kept with the answer.
    expect((await h.steps(runId)).get("ask")?.decision).toMatchObject({ option: "go", byId: "owner", byName: "Owner", via: { kind: "telegram" } });
    expect(sent.map((notice) => notice.event)).toEqual([
      "workflow.run.started",
      "workflow.approval.requested",
      "workflow.approval.decided",
      "workflow.notify",
      "workflow.run.succeeded",
    ]);
    expect(sent.find((notice) => notice.event === "workflow.notify")).toMatchObject({ severity: "warning", title: "Shipped", message: "Build is out" });
    // [TC-PDNOTIFY-005] What the command printed reached the approval page, not a notification.
    expect(JSON.stringify(sent)).not.toContain("sk-live-123");
    // A press after the answer does not claim a choice: it says who answered first, in words.
    expect(await handler.authorize?.({ ...context, userId: "owner" })).toBe(true);
    await expect(handler.run({ ...context, userId: "owner", label: "Hold", payload: request?.actions?.[1]?.payload })).rejects.toMatchObject({
      code: "APPROVAL_DECIDED",
      details: { reply: "Owner already answered Ship" },
    });
    expect(await handler.authorize?.({ ...context, userId: "stranger" })).toBe(false);
  });

  it("[TC-PDFLOW-041] tells a late press who answered on another screen, before and after the step moves on", async () => {
    const h = await harness();
    const { sent, notices } = noticesFor(h);
    const { runId } = await started(h, definition([{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }] } }], [["start", "ask"]]));
    await h.drain();
    await settle();
    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    const hold = request?.actions?.[1];
    expect(hold?.label).toBe("Hold");
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    // A key answers on its own path; the Telegram buttons are still there.
    await h.service.decide(ORG, approval?.stepId ?? "", { ...OWNER, viaKey: { id: "key-b", name: "reviewer bot" } }, "go");
    const handler = notices.actionHandler();
    const press = { userId: "owner", payload: hold?.payload, label: "Hold", via: "telegram" as const };
    await expect(handler.run(press)).rejects.toMatchObject({ code: "APPROVAL_DECIDED", details: { reply: "Owner already answered Ship" } });
    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
    await expect(handler.run(press)).rejects.toMatchObject({ details: { reply: "Owner already answered Ship" } });
    expect((await h.steps(runId)).get("ask")?.decision).toMatchObject({ option: "go", via: { kind: "mcp" } });
  });

  it("[TC-PDFLOW-042] says an approval in each reader's language: its words, its buttons, the answer and a late press", async () => {
    const h = await harness();
    const { sent, notices } = noticesFor(h, { owner: "ko-KR" });
    const { runId } = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
        {
          id: "ask",
          type: "approval",
          config: {
            title: "Ship {{ nodes.cmd.output.stdout }}?",
            message: "Checks passed",
            localized: { ko: { title: "{{ nodes.cmd.output.stdout }} 내보낼까요?", message: "검사를 통과했습니다" } },
            options: [{ id: "go", label: "Ship it", labels: { ko: "내보내기" } }, { id: "stop", label: "Hold", labels: { ko: "보류" } }],
          },
        },
      ],
      [["start", "cmd"], ["cmd", "ask"]],
    ));
    await h.answer(0, { exitCode: 0, stdout: "v2" });
    await settle();
    // The translated words are rendered like the words they translate.
    expect((await h.steps(runId)).get("ask")?.output).toMatchObject({ title: "Ship v2?", localized: { ko: { title: "v2 내보낼까요?", message: "검사를 통과했습니다" } } });
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval?.localized).toEqual({ ko: { title: "v2 내보낼까요?", message: "검사를 통과했습니다" } });
    expect(approval?.options[0]).toEqual({ id: "go", label: "Ship it", labels: { ko: "내보내기" } });

    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    expect(request?.actions?.map((action) => [action.label, action.labels])).toEqual([
      ["Ship it", { en: "Ship it", ko: "내보내기" }],
      ["Hold", { en: "Hold", ko: "보류" }],
    ]);
    expect(request?.title).toContain("Ship v2?");
    expect(request?.localized.ko.title).toContain("v2 내보낼까요?");
    expect(request?.localized.ko.message).toContain("내보내기 / 보류");

    // The person who pressed reads Korean; the record and the English notice keep the author's words.
    const handler = notices.actionHandler();
    const press = { userId: "owner", payload: request?.actions?.[0]?.payload, label: "Ship it", via: "telegram" as const };
    expect(await handler.run(press)).toBe("「내보내기」(으)로 답했습니다.");
    await settle();
    const decided = sent.find((notice) => notice.event === "workflow.approval.decided");
    expect(decided?.message).toContain("Ship it");
    expect(decided?.localized.ko.message).toContain("내보내기");
    await expect(handler.run({ ...press, payload: request?.actions?.[1]?.payload })).rejects.toMatchObject({
      details: { reply: "Owner 님이 이미 「내보내기」(으)로 답했습니다." },
    });
    // A late answer on the page or through a key carries the labels, so that screen names it in its reader's language.
    await expect(h.service.decide(ORG, approval?.stepId ?? "", OWNER, "stop")).rejects.toMatchObject({
      code: "APPROVAL_DECIDED",
      details: { decision: { option: "go", label: "Ship it", labels: { ko: "내보내기" } } },
    });
  });

  it("[TC-PDFLOW-631] fills an approval's facts once when it opens and lists them, never in its notification or for a read key", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const facts = [{ label: "Build", labels: { ko: "빌드" }, value: "{{ nodes.cmd.output.stdout }}" }, { label: "Ref", value: "{{ trigger.ref }}" }];
    const { runId } = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "ask", type: "approval", config: { title: "Ship?", message: "Checks passed", options: [{ id: "go", label: "Ship" }], facts } },
      ],
      [["start", "cmd"], ["cmd", "ask"]],
    ));
    await h.answer(0, { exitCode: 0, stdout: "v2\nall green" });
    await settle();
    const filled = [{ label: "Build", labels: { ko: "빌드" }, value: "v2 all green" }, { label: "Ref", value: null }];
    expect((await h.steps(runId)).get("ask")?.output?.facts).toEqual(filled);
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval?.facts).toEqual(filled);
    expect(approval ? approvalForReadKey(approval).facts : "none").toBeUndefined();
    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    expect(request).toBeDefined();
    expect(JSON.stringify(request)).not.toContain("all green");
    // A later wake (a reminder) keeps what it stored: the facts are not filled again.
    const context = { inputs: {}, trigger: {}, nodes: { cmd: { output: { stdout: "v3" } } } };
    expect(approvalOpening({ facts }, context, { facts: filled }).facts).toEqual(filled);
    expect(approvalOpening({ facts, approvers: ["a"] }, context, null)).toEqual({ facts: [{ label: "Build", labels: { ko: "빌드" }, value: "v3" }, { label: "Ref", value: null }], approvers: ["a"] });
  });

  it("[TC-PDFLOW-632] names approvers only from the organization's members, and only a person on the page writes them", async () => {
    const h = await harness();
    MEMBERS.clear();
    MEMBERS.set(ORG, new Set(["owner", "reviewer"]));
    MEMBERS.set(OTHER_ORG, new Set(["stranger"]));
    const raw = (approvers: string[]): Json => definition([{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], approvers } }], [["start", "ask"]]);
    const saved = await h.service.create(ORG, PERSON, raw(["reviewer"]));
    // A member of another organization is not one of this one's.
    expect(await codeOf(h.service.create(ORG, PERSON, raw(["stranger"])))).toBe("APPROVER_NOT_MEMBER");
    MEMBERS.get(ORG)?.delete("reviewer");
    // Someone who left: saving again, even unchanged, asks to remove them.
    const left = await errorOf(h.service.update(ORG, saved.id, PERSON, raw(["reviewer"])));
    expect([left.code, left.details]).toEqual(["APPROVER_NOT_MEMBER", { approval: "ask", approvers: ["reviewer"] }]);
    expect(left.message).toContain("remove them from its approvers");
    MEMBERS.get(ORG)?.add("reviewer");
    // A key names nobody new, on a new approval or an existing one; taking a name away is fine.
    expect(await codeOf(h.service.create(ORG, OWNER, raw(["reviewer"])))).toBe("APPROVAL_NEEDS_PERSON");
    expect(await codeOf(h.service.update(ORG, saved.id, OWNER, raw(["reviewer", "owner"])))).toBe("APPROVAL_NEEDS_PERSON");
    expect(await codeOf(h.service.update(ORG, saved.id, OWNER, raw([])))).toBe("none");
    // Nor on a running run, by changing an approval that has not opened or by adding one; a person on the page may.
    const { runId } = await started(h, gated([{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }] } }], [["gate", "cmd"], ["cmd", "ask"]]));
    const revision = (await h.run(runId)).revision;
    const asking = { config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], approvers: ["reviewer"] } };
    expect(await codeOf(h.service.editRun(ORG, runId, OWNER, { revision, action: "update", nodeId: "ask", node: asking }))).toBe("APPROVAL_NEEDS_PERSON");
    expect(await codeOf(h.service.editRun(ORG, runId, OWNER, { revision, action: "insert", nodeId: "cmd", position: "after", node: { type: "approval", ...asking } }))).toBe("APPROVAL_NEEDS_PERSON");
    expect(await codeOf(h.service.editRun(ORG, runId, PERSON, { revision, action: "update", nodeId: "ask", node: asking }))).toBe("none");
    MEMBERS.clear();
  });

  it("[TC-PDFLOW-633] lets a member the approval names answer it on the page, and refuses everyone else", async () => {
    const h = await harness();
    MEMBERS.clear();
    MEMBERS.set(ORG, new Set(["owner", "reviewer", "leaver", "bystander"]));
    MEMBERS.set(OTHER_ORG, new Set(["reviewer"]));
    const { runId } = await started(h, definition([{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], approvers: ["reviewer", "leaver"] } }], [["start", "ask"]]), {}, PERSON);
    await h.drain();
    await settle();
    const person = (id: string): WorkflowActor => ({ id, name: id, canManage: false, person: true });
    // Another run's approval that names nobody: the owner sees both, the named member only theirs.
    await started(h, definition([{ id: "other", type: "approval", config: { title: "Other?", options: [{ id: "go", label: "Go" }] } }], [["start", "other"]]), {}, PERSON);
    await h.drain();
    await settle();
    const shown = await h.service.pendingApprovals(ORG, person("reviewer"));
    expect(shown.map((approval) => approval.runId)).toEqual([runId]);
    expect(await h.service.pendingApprovals(ORG, PERSON)).toHaveLength(2);
    const [seen] = shown;
    const stepId = seen?.stepId ?? "";
    // Being named is no right on the run itself.
    expect(await codeOf(h.service.cancelRun(ORG, runId, person("reviewer")))).toBe("WORKFLOW_FORBIDDEN");
    expect(await codeOf(h.service.editRun(ORG, runId, person("reviewer"), { revision: (await h.run(runId)).revision, action: "delete", nodeId: "ask" }))).toBe("WORKFLOW_FORBIDDEN");
    // Not named.
    expect(await h.service.pendingApprovals(ORG, person("bystander"))).toEqual([]);
    expect(await codeOf(h.service.decide(ORG, stepId, person("bystander"), "go"))).toBe("WORKFLOW_FORBIDDEN");
    // Named, but left the organization: read now, not from the definition.
    MEMBERS.get(ORG)?.delete("leaver");
    expect(await h.service.pendingApprovals(ORG, person("leaver"))).toEqual([]);
    expect(await codeOf(h.service.decide(ORG, stepId, person("leaver"), "go"))).toBe("WORKFLOW_FORBIDDEN");
    // Named, asking from another organization.
    expect(await codeOf(h.service.decide(OTHER_ORG, stepId, person("reviewer"), "go"))).toBe("APPROVAL_NOT_FOUND");
    // A key of a named member: a program, not a person on the page.
    expect(await h.service.pendingApprovals(ORG, { ...person("reviewer"), person: false, viaKey: { id: "key-r", name: "reviewer key" } })).toEqual([]);
    expect(await codeOf(h.service.decide(ORG, stepId, { ...person("reviewer"), viaKey: { id: "key-r", name: "reviewer key" } }, "go"))).toBe("WORKFLOW_FORBIDDEN");
    expect(await codeOf(h.service.decide(ORG, stepId, { ...person("reviewer"), person: false }, "go"))).toBe("WORKFLOW_FORBIDDEN");
    expect(await h.service.decide(ORG, stepId, person("reviewer"), "go")).toEqual({ stepId, option: "go", runId, namedApprover: true });
    await h.drain();
    expect((await h.steps(runId)).get("ask")?.output).toMatchObject({ decision: "go", decidedBy: "reviewer" });
    // The owner answers as before, and is not a named approver.
    MEMBERS.clear();
  });

  it("[TC-PDFLOW-667] tells each reader of a run whether they may answer its approval, by the rule the answer keeps", async () => {
    const h = await harness();
    MEMBERS.clear();
    MEMBERS.set(ORG, new Set(["owner", "reviewer", "leaver", "bystander"]));
    const { runId } = await started(h, definition([{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], approvers: ["reviewer", "leaver"] } }], [["start", "ask"]]), {}, PERSON);
    await h.drain();
    await settle();
    const person = (id: string): WorkflowActor => ({ id, name: id, canManage: false, person: true });
    MEMBERS.get(ORG)?.delete("leaver");
    const answerOf = async (reader?: WorkflowActor) => (await h.service.getRun(ORG, runId, reader)).steps.find((step) => step.nodeId === "ask")?.answer;
    // Who may: the owner, then the named members who still are; somebody who left is not offered.
    const who = [PERSON.name, "Name of reviewer"];
    expect(await answerOf(PERSON)).toEqual({ yours: true, who });
    expect(await answerOf(person("reviewer"))).toEqual({ yours: true, who });
    expect(await answerOf(person("bystander"))).toEqual({ yours: false, who });
    expect(await answerOf(person("leaver"))).toEqual({ yours: false, who });
    expect(await answerOf({ ...person("reviewer"), viaKey: { id: "key-r", name: "reviewer key" } })).toEqual({ yours: false, who });
    // Without a reader (a tool's read) the run says nothing about it.
    expect(await answerOf()).toBeUndefined();
    // The answer agrees with the page for every one of them.
    const stepId = (await h.service.pendingApprovals(ORG, PERSON))[0]?.stepId ?? "";
    expect(await codeOf(h.service.decide(ORG, stepId, person("bystander"), "go"))).toBe("WORKFLOW_FORBIDDEN");
    expect(await codeOf(h.service.decide(ORG, stepId, person("leaver"), "go"))).toBe("WORKFLOW_FORBIDDEN");
    expect(await h.service.decide(ORG, stepId, person("reviewer"), "go")).toMatchObject({ namedApprover: true });
    await h.drain();
    // Answered: nothing is left to ask anybody.
    expect(await answerOf(person("bystander"))).toBeUndefined();
    MEMBERS.clear();
  });

  it("[TC-PDFLOW-634] refuses a named approver once the approval timed out or was answered", async () => {
    const h = await harness();
    MEMBERS.clear();
    MEMBERS.set(ORG, new Set(["owner", "reviewer"]));
    const reviewer: WorkflowActor = { id: "reviewer", name: "Reviewer", canManage: false, person: true };
    const ask = (id: string, extra: Json): Json => ({ id, type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }], approvers: ["reviewer"], ...extra } });
    const timed = await started(h, definition([ask("ask", { timeLimitMinutes: 1 })], [["start", "ask"]]), {}, PERSON);
    await h.drain();
    const [waiting] = await h.service.pendingApprovals(ORG, reviewer);
    h.clock.now += 61_000;
    await h.drain();
    await settle();
    expect((await h.steps(timed.runId)).get("ask")?.output?.timedOut).toBe(true);
    const late = await codeOf(h.service.decide(ORG, waiting?.stepId ?? "", reviewer, "go"));
    expect(late).toBe(await codeOf(h.service.decide(ORG, waiting?.stepId ?? "", PERSON, "go")));
    expect(late).not.toBe("none");
    const answered = await started(h, definition([ask("ask", {})], [["start", "ask"]]), {}, PERSON);
    await h.drain();
    const [open] = await h.service.pendingApprovals(ORG, reviewer);
    expect(open?.runId).toBe(answered.runId);
    // The owner answers as before: not as a named approver.
    expect(await h.service.decide(ORG, open?.stepId ?? "", PERSON, "stop")).toEqual({ stepId: open?.stepId, option: "stop", runId: answered.runId });
    await h.drain();
    expect(await codeOf(h.service.decide(ORG, open?.stepId ?? "", reviewer, "go"))).not.toBe("none");
    expect((await h.steps(answered.runId)).get("ask")?.output).toMatchObject({ decision: "stop" });
    // Two named people answer at the same moment: one answer counts.
    MEMBERS.get(ORG)?.add("second");
    const both = await started(h, definition([ask("ask", { approvers: ["reviewer", "second"] })], [["start", "ask"]]), {}, PERSON);
    await h.drain();
    const [race] = (await h.service.pendingApprovals(ORG, reviewer)).filter((approval) => approval.runId === both.runId);
    const second: WorkflowActor = { id: "second", name: "Second", canManage: false, person: true };
    const answers = await Promise.allSettled([h.service.decide(ORG, race?.stepId ?? "", reviewer, "go"), h.service.decide(ORG, race?.stepId ?? "", second, "stop")]);
    expect(answers.filter((answer) => answer.status === "fulfilled")).toHaveLength(1);
    await h.drain();
    expect((await h.steps(both.runId)).get("ask")?.output?.decision).toBe(answers[0]?.status === "fulfilled" ? "go" : "stop");
    MEMBERS.clear();
  });

  it("announces a failed step and the run it failed", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    await started(h, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "false" } }], [["start", "cmd"]]));
    await h.answer(0, { exitCode: 1, stderr: "password=hunter2" });
    await settle();
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started", "workflow.step.failed", "workflow.run.failed"]);
    expect(sent[1]?.message).toContain("EXIT_NONZERO");
    expect(JSON.stringify(sent)).not.toContain("hunter2");
  });
});

/**
 * The schema every harness starts from, built once for this file.
 *
 * Building it with `synchronize` cost 60 of the 65 ms a harness database took, and this file makes
 * 591 of them (measured 2026-12-15: 45 s of a 150 s run in set-up). Each harness still gets its own
 * file, a copy of this one, so no row of one test can reach another.
 */
let schema: Promise<{ root: string; file: string }> | null = null;
function schemaFile(): Promise<{ root: string; file: string }> {
  schema ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-schema-"));
    const file = join(root, "schema.sqlite");
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: file, entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    await db.destroy();
    return { root, file };
  })();
  return schema;
}

afterAll(async () => {
  if (schema) await rm((await schema).root, { recursive: true, force: true });
});

async function harness(extra: Partial<EngineDependencies> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-test-"));
  const database = join(root, "test.sqlite");
  await copyFile((await schemaFile()).file, database);
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database,
    entities: APP_ENTITIES, synchronize: false,
    // A test's database is thrown away after it: waiting for the disk on every commit buys nothing.
    prepareDatabase: (raw: { pragma: (source: string) => unknown }) => {
      raw.pragma("synchronous = OFF");
      raw.pragma("journal_mode = MEMORY");
    },
  });
  await db.initialize();
  const clock = { now: Date.parse("2026-12-09T00:00:00Z") };
  const state = { workflows: true, automation: true, paused: false, tiers: new Map<string, McpTier | null>([["owner", "admin"], ["member", "operate"]]) };
  const hosts: FakeHost[] = [{ id: HOST, label: "build-1", online: true, tags: ["build"], sessions: [{ name: "w1", tmuxId: "$1", state: "shell" }] }];
  const jobs: Job[] = [];
  const keys = new Set<string>();
  const execs: PendingExec[] = [];
  const audits: AuditEntry[] = [];
  const receipts = new Map<string, number | null>();
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now);
  const dispatch = new FakeDispatch(clock, slots);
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
      list: async (organizationId) => (organizationId === ORG ? hosts.map((host) => viewOf(host, dispatch)) : []),
      getView: async (_organizationId, id) => {
        const host = hosts.find((candidate) => candidate.id === id);
        if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return viewOf(host, dispatch);
      },
      getById: async (id) => (hosts.some((host) => host.id === id) ? { organizationId: ORG } : null),
      heartbeatReceivedAt: (id) => (receipts.has(id) ? receipts.get(id) ?? null : clock.now),
    },
    exec: {
      run: (_organizationId, hostId, input) => new Promise<ExecResult>((resolve) => {
        execs.push({ hostId, command: input.command, args: input.args ?? [], ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.stdin !== undefined ? { stdin: input.stdin } : {}), resolve });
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
    // The engine's specs are about the engine, not about threads: an evaluator that matches in place
    // gives what the worker gives for a pattern that finishes. The worker has its own specs.
    patterns: {
      test: async (_key, pattern, flags, subject) => {
        try {
          return { ok: true, value: new RegExp(pattern, flags).test(subject) };
        } catch {
          return { ok: false, code: "BAD_PATTERN", message: "The pattern is not a regular expression" };
        }
      },
      exec: async (_key, pattern, flags, subject) => {
        const found = new RegExp(pattern, flags).exec(subject);
        return { ok: true, value: found !== null, ...(found ? { groups: { ...(found.groups ?? {}) } } : {}) };
      },
      matches: async (_key, left, right) => {
        const prepared = prepareMatch(left, right);
        if (!prepared.ok) return prepared;
        return { ok: true, value: new RegExp(prepared.pattern).test(prepared.subject) };
      },
      close: async () => undefined,
      stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
    },
    flags: { workflows: async () => state.workflows, automation: async () => state.automation },
    audit: (entry) => { audits.push(entry); },
    now: () => clock.now,
    ...extra,
  };
  const engine = new WorkflowEngine(deps);
  const service = new WorkflowsService(repos, engine, () => clock.now, undefined, MEMBER_BOOK);
  let ran = 0;
  const runJob = async (job: Job): Promise<void> => {
    if (job.name === FLOW_START_JOB) await engine.start(job.payload);
    else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
    else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload);
  };
  const made: Harness = {
    db, root, engine, service, dispatch, clock, state, hosts, jobs, execs, audits, receipts,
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
    expect(launch?.request).toEqual({ program: "claude", model: "sonnet", effort: "high", permissionMode: "bypass", cwd: "~/src/tasklist", acceptBypassWarning: true, acceptFolderTrust: true });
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

describe("[TC-PDFLOW-028] an empty model, effort and permission reach the host as nothing", () => {
  it("starts the program with no model, no effort and the default permission", async () => {
    const h = await harness();
    const bare = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude" } },
      ],
      [["start", "pick"], ["pick", "launch"]],
    );
    await started(h, bare);
    // No key at all, so the agent's argv has no flag for any of them (`Launch.Argv`).
    expect(h.dispatch.submits[0]?.request).toStrictEqual({ program: "claude", permissionMode: "default" });
  });
});

describe("[TC-PDFLOW-056] an agent.start in plan mode", () => {
  const plan = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: "plan" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
  );

  it("fails at once on a host whose agent is too old, and sends nothing", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.46";
    const { runId } = await started(h, plan());
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(h.dispatch.submits).toHaveLength(0);
  });

  it("starts the CLI in plan mode on a host whose agent understands it", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    await started(h, plan());
    expect(h.dispatch.submits[0]?.request).toStrictEqual({ program: "claude", permissionMode: "plan" });
  });
});

describe("[TC-PDFLOW-071] an agent.start that plans first with bypass on offer", () => {
  const flow = (extra: Json = { allowBypass: true }): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: "planBypass" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    extra,
  );

  it("takes the same permission as bypass: allowBypass, saved by an administrator", async () => {
    const h = await harness();
    expect(await codeOf(h.service.create(ORG, OWNER, flow({})))).toBe("WORKFLOW_INVALID");
    expect(await codeOf(h.service.create(ORG, MEMBER, flow()))).toBe("FLEET_ADMIN_REQUIRED");
    expect(requiredTier({ type: "agent.start", config: { permissionMode: "planBypass" } })).toBe("admin");
  });

  it("fails at once on an agent from before the mode, and starts it on one that knows it", async () => {
    const old = await harness();
    (old.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const { runId } = await started(old, flow());
    expect((await old.steps(runId)).get("launch")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(old.dispatch.submits).toHaveLength(0);

    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.48-dev.2+gabc";
    await started(h, flow());
    expect(h.dispatch.submits[0]?.request).toStrictEqual({ program: "claude", permissionMode: "planBypass", acceptBypassWarning: true, acceptFolderTrust: true });
  });

  it("refuses a run edit that sets it to somebody who may not change the fleet", async () => {
    const h = await harness();
    const gate = definition(
      [
        { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } },
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: "default" } },
      ],
      [["start", "gate"], ["gate", "pick", "go"], ["pick", "launch"]],
      { allowBypass: true },
    );
    const { runId } = await started(h, gate);
    const revision = (await h.run(runId)).revision;
    const node = { config: { program: "claude", permissionMode: "planBypass" } };
    expect(await codeOf(h.service.editRun(ORG, runId, { ...OWNER, canManage: false }, { revision, action: "update", nodeId: "launch", node }))).toBe("FLEET_ADMIN_REQUIRED");
  });
});

/** A harness whose host runs an agent that knows plan then bypass (0.1.48). */
async function current(): Promise<Harness> {
  const h = await harness();
  (h.hosts[0] as FakeHost).agentVersion = "0.1.48";
  return h;
}

describe("[TC-PDFLOW-104] a start under allowBypass carries the consent to accept the CLI's warning", () => {
  const flow = (mode: string, extra: Json = { allowBypass: true }): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: mode } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    extra,
  );

  it("[TC-PDFLOW-104] sets it for bypass and plan then bypass, and for no other mode", async () => {
    for (const mode of ["bypass", "planBypass"]) {
      const h = await current();
      await started(h, flow(mode));
      expect(h.dispatch.submits[0]?.request).toMatchObject({ permissionMode: mode, acceptBypassWarning: true });
    }
    for (const mode of ["default", "acceptEdits", "plan"]) {
      const h = await current();
      await started(h, flow(mode));
      expect(h.dispatch.submits[0]?.request).not.toHaveProperty("acceptBypassWarning");
      // allowBypass on the workflow does not reach a start that does not ask before nothing.
      const without = await current();
      await started(without, flow(mode, {}));
      expect(without.dispatch.submits[0]?.request).not.toHaveProperty("acceptBypassWarning");
    }
  });

  it("[TC-PDFLOW-104] sends nothing when allowBypass is missing or its owner may no longer change the fleet", async () => {
    const h = await current();
    expect(await codeOf(h.service.create(ORG, OWNER, flow("bypass", {})))).toBe("WORKFLOW_INVALID");
    expect(await codeOf(h.service.create(ORG, MEMBER, flow("planBypass")))).toBe("FLEET_ADMIN_REQUIRED");
    expect(h.dispatch.submits).toHaveLength(0);
  });
});

describe("[TC-PDFLOW-661] a start's output keeps the mode its CLI came up in", () => {
  it("[TC-PDFLOW-661] a start that sent no mode flag and found the CLI in auto keeps the mode and says it was the program's default", async () => {
    const h = await current();
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku" } },
      ],
      [["start", "pick"], ["pick", "launch"]],
    );
    const { runId } = await started(h, raw);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen", permissionMode: "auto" } });
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "succeeded", output: expect.objectContaining({ program: "claude", state: "idle", permissionModeShown: "auto", autoModeByDefault: true }) });
  });
});

describe("[TC-PDFLOW-106] an accepted warning is on the step's record and in the audit", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "planBypass" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );
  const accepted = (h: Harness): AuditEntry[] => h.audits.filter((entry) => entry.action === "workflow.run.bypass-warning-accepted");

  it("[TC-PDFLOW-106] records it on a start that ended ready, with one audit row naming the host, the program and the consent", async () => {
    const h = await current();
    const { workflowId, runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, bypassWarningAccepted: true });
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "succeeded", output: expect.objectContaining({ program: "claude", state: "idle", bypassWarningAccepted: true }) });
    expect(accepted(h)).toEqual([
      expect.objectContaining({
        actorId: OWNER.id,
        targetType: "workflow",
        targetId: workflowId,
        metadata: { runId, version: 1, nodeId: "launch", hostId: HOST, program: "claude", permissionMode: "planBypass", consent: "allowBypass" },
      }),
    ]);
  });

  it("[TC-PDFLOW-106] records it when a second question then stopped the start, and says nothing when no warning was shown", async () => {
    const h = await current();
    const { runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started, its bypass warning was accepted, and it is asking something else first", bypassWarningAccepted: true });
    expect((await h.run(runId)).status).toBe("needs-attention");
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "needs-attention", code: "START_WAITING", output: { bypassWarningAccepted: true } });
    expect(accepted(h)).toHaveLength(1);

    // A host that had accepted it before: no warning, no record, no row.
    const seen = await current();
    const again = await started(seen, flow());
    await seen.finish(seen.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, bypassWarningAccepted: false });
    expect((await seen.steps(again.runId)).get("launch")?.output).not.toHaveProperty("bypassWarningAccepted");
    expect(accepted(seen)).toHaveLength(0);
  });

  it("[TC-PDFLOW-106] an agent older than the field stops at the warning as before, with nothing recorded", async () => {
    // The row of an agent that never sent the field: the column's default.
    const h = await current();
    const { runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
    const step = (await h.steps(runId)).get("launch");
    expect(step).toMatchObject({ status: "needs-attention", code: "START_WAITING" });
    expect(step?.output ?? {}).not.toHaveProperty("bypassWarningAccepted");
    expect(accepted(h)).toHaveLength(0);
  });
});

describe("[TC-PDFLOW-151] a start under allowBypass carries the consent to accept the CLI's folder-trust question", () => {
  const flow = (mode: string, extra: Json = { allowBypass: true }): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: mode, cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    extra,
  );

  it("[TC-PDFLOW-151] sets it with the warning's for bypass and plan then bypass, beside the folder the step named, and for no other mode", async () => {
    for (const mode of ["bypass", "planBypass"]) {
      const h = await current();
      await started(h, flow(mode));
      expect(h.dispatch.submits[0]?.request).toMatchObject({ permissionMode: mode, cwd: "~/work/issue-42", acceptBypassWarning: true, acceptFolderTrust: true });
    }
    for (const mode of ["default", "acceptEdits", "plan"]) {
      for (const extra of [{ allowBypass: true }, {}]) {
        const h = await current();
        await started(h, flow(mode, extra));
        expect(h.dispatch.submits[0]?.request).not.toHaveProperty("acceptFolderTrust");
      }
    }
    // Without allowBypass a workflow cannot ask before nothing at all.
    const h = await current();
    expect(await codeOf(h.service.create(ORG, OWNER, flow("planBypass", {})))).toBe("WORKFLOW_INVALID");
  });
});

describe("[TC-PDFLOW-152] an accepted folder-trust question is on the step's record and in the audit", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "planBypass", cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );
  const rows = (h: Harness): string[] => h.audits.map((entry) => entry.action).filter((action) => action.endsWith("-accepted"));

  it("[TC-PDFLOW-152] records it alone, and with the warning as two audit rows, folder first, the first naming the folder", async () => {
    const h = await current();
    const { workflowId, runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, folderTrustFolder: "/home/u/work/issue-42" });
    const output = (await h.steps(runId)).get("launch")?.output ?? {};
    expect(output).toMatchObject({ state: "idle", folderTrustAccepted: true, trustedFolder: "/home/u/work/issue-42" });
    expect(output).not.toHaveProperty("bypassWarningAccepted");
    expect(h.audits.filter((entry) => entry.action === "workflow.run.folder-trust-accepted")).toEqual([
      expect.objectContaining({
        actorId: OWNER.id,
        targetType: "workflow",
        targetId: workflowId,
        metadata: { runId, version: 1, nodeId: "launch", hostId: HOST, program: "claude", permissionMode: "planBypass", consent: "allowBypass", folder: "/home/u/work/issue-42" },
      }),
    ]);

    const both = await current();
    const second = await started(both, flow());
    await both.finish(both.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, bypassWarningAccepted: true });
    expect((await both.steps(second.runId)).get("launch")?.output).toMatchObject({ folderTrustAccepted: true, bypassWarningAccepted: true });
    expect(rows(both)).toEqual(["workflow.run.folder-trust-accepted", "workflow.run.bypass-warning-accepted"]);
    expect(both.audits.find((entry) => entry.action === "workflow.run.bypass-warning-accepted")?.metadata).not.toHaveProperty("folder");
  });

  it("[TC-PDFLOW-152] records it when a question after it stopped the start, or the CLI quit after it, and not when it was never asked", async () => {
    const h = await current();
    const { runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started, its folder-trust question was accepted, and it is asking something else first", folderTrustAccepted: true });
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "needs-attention", output: { folderTrustAccepted: true } });
    expect(rows(h)).toEqual(["workflow.run.folder-trust-accepted"]);

    const quit = await current();
    const second = await started(quit, flow());
    await quit.finish(quit.dispatch.submits[0]?.id ?? "", "failed", { code: "START_FAILED", message: "The shell is back at its prompt", folderTrustAccepted: true });
    expect((await quit.steps(second.runId)).get("launch")).toMatchObject({ status: "failed", code: "START_FAILED", output: { folderTrustAccepted: true } });
    expect(rows(quit)).toEqual(["workflow.run.folder-trust-accepted"]);

    const trusted = await current();
    const third = await started(trusted, flow());
    await trusted.finish(trusted.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: false });
    expect((await trusted.steps(third.runId)).get("launch")?.output).not.toHaveProperty("folderTrustAccepted");
    expect(rows(trusted)).toEqual([]);
  });
});

describe("[TC-PDFLOW-411] why a start left the folder-trust question to a person is on the step's record, with no audit row", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );

  it("[TC-PDFLOW-411] names the words beside a waiting start, and an accepted one has none", async () => {
    for (const words of [["settings"], ["settings", "hooks", "mcp"], ["mcp"]]) {
      const h = await current();
      const { runId } = await started(h, flow());
      await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", {
        code: "START_WAITING",
        message: "claude started and is asking something first (a folder-trust question: the folder declares MCP servers, and a start answers it only for a folder that declares nothing)",
        folderTrustDeclares: words,
      });
      const step = (await h.steps(runId)).get("launch");
      expect(step).toMatchObject({ status: "needs-attention", code: "START_WAITING", output: { folderTrustDeclares: words } });
      expect(step?.output).not.toHaveProperty("folderTrustAccepted");
      expect(step?.output).not.toHaveProperty("trustedFolder");
      expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    }
    const plain = await current();
    const { runId } = await started(plain, flow());
    await plain.finish(plain.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, folderTrustDeclares: null });
    expect((await plain.steps(runId)).get("launch")?.output).not.toHaveProperty("folderTrustDeclares");
  });
});

describe("[TC-PDFLOW-477] an accepted folder-trust question names the folder, cleaned and cut, in its audit row and on the step's record", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );
  /** The folder the record and the audit row say for a dispatch whose agent reported `folder`. */
  const said = async (folder: string | undefined): Promise<{ output: unknown; audit: unknown }> => {
    const h = await current();
    const { runId } = await started(h, flow());
    const row = h.dispatch.rows.get(h.dispatch.submits[0]?.id ?? "");
    await h.finish(row?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, folderTrustFolder: folder ?? null });
    const output = (await h.steps(runId)).get("launch")?.output as Record<string, unknown> | undefined;
    const audit = h.audits.find((entry) => entry.action === "workflow.run.folder-trust-accepted")?.metadata as Record<string, unknown> | undefined;
    return { output: output?.trustedFolder, audit: audit?.folder };
  };

  it("[TC-PDFLOW-477] shows each control character, separator and direction mark as U+FFFD", async () => {
    const shown = "~/work/a\ufffdb\ufffdc\ufffdd\ufffde";
    expect(await said("~/work/a\u0007b\u202ec\u2028d\u2066e")).toEqual({ output: shown, audit: shown });
    expect(await said("/srv/mes données 😀")).toEqual({ output: "/srv/mes données 😀", audit: "/srv/mes données 😀" });
  });

  it("[TC-PDFLOW-477] cuts a long folder on a whole character, an emoji at the cut included, and says it was cut", async () => {
    const long = `/${"a".repeat(510)}😀${"b".repeat(400)}`;
    // The shared cut counts characters (code points), so the emoji that ends the 512th character is kept whole.
    const cut = `/${"a".repeat(510)}😀…`;
    expect(await said(long)).toEqual({ output: cut, audit: cut });
    const lone = await said(`/${"a".repeat(511)}😀`);
    expect(lone).toEqual({ output: `/${"a".repeat(511)}…`, audit: `/${"a".repeat(511)}…` });
  });

  it("[TC-PDFLOW-477] names none when the agent did not report one, and never the step's folder in its place", async () => {
    expect(await said(undefined)).toEqual({ output: undefined, audit: undefined });
  });
});

describe("[TC-PDFLOW-531] a start's record and audit row name the folder its agent judged, links resolved, and never the step's", () => {
  const flow = (cwd: string): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );

  it("[TC-PDFLOW-531] the step named a link; the record, the audit row and the page say the folder behind it", async () => {
    const h = await current();
    const { runId } = await started(h, flow("~/link-to-work"));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, folderTrustFolder: "/srv/work/issue-42" });
    expect((await h.steps(runId)).get("launch")?.output).toMatchObject({ trustedFolder: "/srv/work/issue-42" });
    expect(h.audits.find((entry) => entry.action === "workflow.run.folder-trust-accepted")?.metadata).toMatchObject({ folder: "/srv/work/issue-42" });
  });

  it("[TC-PDFLOW-531] a start that waits names the folder and why, a why it does not know as other, and no audit row", async () => {
    for (const [result, said] of [
      [{ folderTrustFolder: "/home/u", folderTrustWhy: "home" }, { folderTrustFolder: "/home/u", folderTrustWhy: "home" }],
      [{ folderTrustFolder: "/w", folderTrustWhy: "below", folderTrustDeclares: ["settings", "mcp"] }, { folderTrustFolder: "/w", folderTrustWhy: "below", folderTrustDeclares: ["settings", "mcp"] }],
      [{ folderTrustFolder: "/w", folderTrustWhy: "other" }, { folderTrustFolder: "/w", folderTrustWhy: "other" }],
    ] as Array<[Json, Json]>) {
      const h = await current();
      const { runId } = await started(h, flow("~/work/issue-42"));
      await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first", ...result });
      const output = (await h.steps(runId)).get("launch")?.output ?? {};
      expect(output).toMatchObject(said);
      expect(output).not.toHaveProperty("trustedFolder");
      expect(output).not.toHaveProperty("dryRunStart");
      expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    }
  });

  it("[TC-PDFLOW-591] a start that waits because another user can change the folder says shared, as the service keeps the agent's word", async () => {
    const h = await current();
    const { runId } = await started(h, flow("~/work/issue-42"));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first", folderTrustFolder: "/srv/work/issue-42", folderTrustWhy: knownWhy("shared") });
    const output = (await h.steps(runId)).get("launch")?.output ?? {};
    expect(output).toMatchObject({ folderTrustFolder: "/srv/work/issue-42", folderTrustWhy: "shared" });
    expect(output).not.toHaveProperty("trustedFolder");
    expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
  });
});

describe("[TC-PDFLOW-532] a start whose folder has a part that filled in empty does not consent to trusting it", () => {
  const flow = (cwd: string): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true, inputs: [{ key: "issue", label: "Issue", type: "string", default: "" }, { key: "space", label: "Space", type: "string", default: " " }] },
  );

  // A command before the start that printed nothing: `~/work/{{ nodes.name.output.stdout }}` is `~/work/`.
  const fromCommand = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "name", type: "host.exec", config: { command: "branch-name" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/{{ nodes.name.output.stdout }}" } },
    ],
    [["start", "pick"], ["pick", "name"], ["name", "launch"]],
    { allowBypass: true },
  );
  const held = async (h: Harness, runId: string, cwd: string): Promise<void> => {
    const request = h.dispatch.submits[0]?.request;
    expect(request).toMatchObject({ cwd, acceptBypassWarning: true, folderTrustHeld: true });
    expect(request).not.toHaveProperty("acceptFolderTrust");
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
    expect((await h.steps(runId)).get("launch")?.output).toMatchObject({ folderTrustHeld: true });
  };

  it("[TC-PDFLOW-532] still starts, with the warning's consent only, and its record says the folder was held", async () => {
    for (const [cwd, inputs, sent] of [
      ["~/work/{{ inputs.issue }}", { issue: " " }, "~/work/ "],
      ["~/work/{{ inputs.space }}", {}, "~/work/ "],
      ["~/work/{{ inputs.issue }}/x", { issue: "  " }, "~/work/  /x"],
    ] as Array<[string, Json, string]>) {
      const h = await current();
      const { runId } = await started(h, flow(cwd), inputs);
      await held(h, runId, sent);
    }
    const h = await current();
    const { runId } = await started(h, fromCommand());
    await h.answer(0, { exitCode: 0, stdout: "" });
    await held(h, runId, "~/work/");
    // Filled in: both consents, and no note.
    const filled = await current();
    await started(filled, flow("~/work/{{ inputs.issue }}"), { issue: "42" });
    expect(filled.dispatch.submits[0]?.request).toMatchObject({ cwd: "~/work/42", acceptBypassWarning: true, acceptFolderTrust: true });
    expect(filled.dispatch.submits[0]?.request).not.toHaveProperty("folderTrustHeld");
  });

  it("[TC-PDFLOW-532] an input left empty starts nothing in a folder that names it", async () => {
    const h = await current();
    const { runId } = await started(h, flow("~/work/{{ inputs.issue }}"), { issue: "" });
    expect(h.dispatch.submits).toEqual([]);
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
  });
});

describe("[TC-PDFLOW-571] a start whose agent was too old to be sent its consents says which release it needs", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );

  it("[TC-PDFLOW-571] a run's and a dry run's start that waited name the release; one sent its consents names none", async () => {
    for (const [dry, withheld] of [[false, true], [true, true], [false, false], [true, false]] as Array<[boolean, boolean]>) {
      const h = await current();
      const { runId } = dry ? await startedDry(h, flow()) : await started(h, flow());
      const id = h.dispatch.submits[0]?.id ?? "";
      const row = h.dispatch.rows.get(id);
      // As the service records it when it sends the start (SessionDispatchService.consentWithheld).
      if (row && withheld) row.request = { ...row.request, startConsentWithheld: true };
      await h.finish(id, "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
      const output = (await h.steps(runId)).get("launch")?.output ?? {};
      if (withheld) expect([dry, output]).toMatchObject([dry, { startConsentFloor: "0.1.49" }]);
      else expect(output).not.toHaveProperty("startConsentFloor");
      if (dry) expect(output).toMatchObject({ dryRunStart: "could-not-tell" });
      expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    }
  });
});

describe("[TC-PDFLOW-534] a folder shown on a record has every format character cleaned", () => {
  it("[TC-PDFLOW-534] U+061C, the zero-width ones and every other format character read as U+FFFD", async () => {
    const h = await current();
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/w" } },
      ],
      [["start", "pick"], ["pick", "launch"]],
      { allowBypass: true },
    );
    const { runId } = await started(h, raw);
    const folder = "/w/a\u061cb\u200bc\u200dd\u2060e\ufeff\u00adf\u{e0041}g\u200eh";
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", { activity: { state: "idle", source: "screen" }, folderTrustAccepted: true, folderTrustFolder: folder });
    const shown = "/w/a\ufffdb\ufffdc\ufffdd\ufffde\ufffd\ufffdf\ufffdg\ufffdh";
    expect((await h.steps(runId)).get("launch")?.output).toMatchObject({ trustedFolder: shown });
    expect(h.audits.find((entry) => entry.action === "workflow.run.folder-trust-accepted")?.metadata).toMatchObject({ folder: shown });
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

  it("reads the hosts' reported programs and accounts without anyone wiring them", async () => {
    // The module never called `setPorts` for these, so the running app ignored what
    // hosts reported. Nothing is set by hand here: the engine must read the host facts.
    const h = await harness();
    h.hosts.push({ id: HOST2, label: "other", online: true, tags: [], sessions: [{ name: "w9", tmuxId: "$9", state: "shell" }] });
    hostAiFacts.notePrograms(HOST, { checkedAt: 0, programs: [{ id: "codex", version: null }] });
    hostAiFacts.notePrograms(HOST2, { checkedAt: 0, programs: [{ id: "claude", version: null }] });
    hostAiFacts.noteLabels(HOST2, { claude: "work" });
    try {
      const { runId } = await started(h, definition([{ id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } }], [["start", "pick"]]));
      expect((await h.steps(runId)).get("pick")?.output).toMatchObject({ hostId: HOST2, account: expect.stringContaining("work") });
    } finally {
      hostAiFacts.forget(HOST);
      hostAiFacts.forget(HOST2);
    }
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
    h.engine.setPorts({ accountOf: () => "work" });
    const raw = definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } }, { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } }],
      [["start", "pick"], ["pick", "ask"]],
    );
    const workflow = await h.service.create(ORG, OWNER, raw);
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.steps(first.id)).get("pick")?.output).toMatchObject({ account: "work" });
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

describe("[TC-PDFLOW-041] a late answer hears who answered first", () => {
  const KEY: WorkflowActor = { ...OWNER, viaKey: { id: "key-b", name: "reviewer bot" } };
  const gate = (): Json => definition([{ id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Ship it" }, { id: "stop", label: "Hold" }] } }], [["start", "ask"]]);

  async function refusal(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: unknown }> {
    try {
      await promise;
    } catch (error) {
      return error as { code?: string; statusCode?: number; message?: string; details?: unknown };
    }
    throw new Error("the second answer was accepted");
  }

  it("names the choice, the person and where they answered, before and after the step moved on", async () => {
    const h = await harness();
    const { runId } = await started(h, gate());
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    const stepId = approval?.stepId ?? "";
    await h.service.decide(ORG, stepId, KEY, "go");

    // Written, not yet read by the loop: the step still waits.
    const early = await refusal(h.service.decide(ORG, stepId, OWNER, "stop"));
    expect(early).toMatchObject({
      code: "APPROVAL_DECIDED",
      statusCode: 409,
      message: `Already answered "Ship it" by ${OWNER.name}`,
      details: { decision: { option: "go", label: "Ship it", byName: OWNER.name, via: { kind: "mcp", keyName: "reviewer bot" } } },
    });
    // The key's id stays on the run; the refusal names the key by the name its person gave it.
    expect(JSON.stringify(early.details)).not.toContain("key-b");

    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
    const late = await refusal(h.service.decide(ORG, stepId, OWNER, "stop"));
    expect(late).toMatchObject({ code: "APPROVAL_DECIDED", details: { decision: { option: "go", byName: OWNER.name } } });
    expect((await h.steps(runId)).get("ask")?.decision).toMatchObject({ option: "go" });
  });

  it("tells only someone who could have answered", async () => {
    const h = await harness();
    await started(h, gate());
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go");
    expect((await refusal(h.service.decide(ORG, approval?.stepId ?? "", MEMBER, "stop"))).code).toBe("WORKFLOW_FORBIDDEN");
  });

  it("answers the engine's race the same way", () => {
    const refused = approvalDecided({
      decision: { option: "stop", byId: "u", byName: "Alice", at: "2026-12-12T08:00:00.000Z", via: { kind: "telegram" } },
      output: { options: [{ id: "stop", label: "Hold" }] },
    });
    expect(refused).toMatchObject({
      code: "APPROVAL_DECIDED",
      message: 'Already answered "Hold" by Alice',
      details: { decision: { option: "stop", label: "Hold", byName: "Alice", via: { kind: "telegram" } } },
    });
  });
});

describe("[TC-PDMCP-077] a key never answers for a run it started, and an answer names the key", () => {
  const KEY_A: WorkflowActor = { ...OWNER, viaKey: { id: "key-a", name: "ci runner" } };
  const KEY_B: WorkflowActor = { ...OWNER, viaKey: { id: "key-b", name: "reviewer bot" } };
  const gate = (): Json => definition([{ id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } }], [["start", "ask"]]);

  it("refuses the key that started the run, lets another key decide, and keeps which key it was", async () => {
    const h = await harness();
    const { runId } = await started(h, gate(), {}, KEY_A);
    expect((await h.run(runId)).startedViaKeyId).toBe("key-a");
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    const stepId = approval?.stepId ?? "";

    // The same credential asked to go through the gate; it does not open it.
    expect(await codeOf(h.service.decide(ORG, stepId, KEY_A, "go"))).toBe("APPROVAL_STARTED_BY_THIS_KEY");
    expect((await h.steps(runId)).get("ask")?.decision).toBeNull();

    await h.service.decide(ORG, stepId, KEY_B, "go");
    expect((await h.steps(runId)).get("ask")?.decision).toMatchObject({
      option: "go",
      byId: OWNER.id,
      byName: OWNER.name,
      via: { kind: "mcp", keyId: "key-b", keyName: "reviewer bot" },
    });
    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("leaves a person's answer and a person's run as they were: no key, no via", async () => {
    const h = await harness();
    const { runId } = await started(h, gate());
    expect((await h.run(runId)).startedViaKeyId).toBeNull();
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    // A key may decide a run a person started — the rule is about the key's own runs.
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go");
    const decision = (await h.steps(runId)).get("ask")?.decision;
    expect(decision).toMatchObject({ option: "go", byId: OWNER.id });
    expect(decision).not.toHaveProperty("via");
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

describe("[TC-PDFLOW-053] a schedule tick at the run limit is skipped, not queued", () => {
  it("creates no run while one holds the only slot, and starts one when it ends", async () => {
    const h = await harness();
    const raw = definition(
      [{ id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } }],
      [["start", "ask"]],
      { concurrency: { maxRuns: 1 } },
    );
    (raw.nodes as Json[])[0] = { id: "start", type: "trigger.schedule", config: { cron: "*/5 * * * *" }, position: at };
    const workflow = await h.service.create(ORG, OWNER, raw);
    const held = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.run(held.id)).status).toBe("running");
    const tick = async (): Promise<void> => {
      await h.engine.start({ workflowId: workflow.id, scheduled: true });
      await h.drain();
    };
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count({ where: { workflowId: workflow.id } });
    for (let index = 0; index < 3; index++) {
      h.clock.now += 5 * 60_000;
      await tick();
    }
    expect(await runs(), "a tick at the limit queued a run").toBe(1);
    await h.service.cancelRun(ORG, held.id, OWNER);
    await h.drain();
    h.clock.now += 5 * 60_000;
    await tick();
    expect(await runs()).toBe(2);
  });
});

describe("[TC-PDFLOW-054] a turned-off workflow can be run by hand and by nothing else", () => {
  it("runs for a person who allows it, refuses a caller who does not, and starts nothing on a tick", async () => {
    const h = await harness();
    const raw = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (raw.nodes as Json[])[0] = { id: "start", type: "trigger.schedule", config: { cron: "*/5 * * * *" }, position: at };
    const workflow = await h.service.create(ORG, OWNER, raw);
    await h.service.setEnabled(ORG, workflow.id, OWNER, false);
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count({ where: { workflowId: workflow.id } });

    expect(await codeOf(h.service.runManual(ORG, workflow.id, OWNER, {}))).toBe("WORKFLOW_DISABLED");
    expect(await codeOf(h.service.runManual(ORG, workflow.id, OWNER, {}, { allowDisabled: false }))).toBe("WORKFLOW_DISABLED");
    expect(await runs()).toBe(0);

    // Later than the switch, as a person is: a run of the same instant counts as one that waited (`workflow-pause.ts`).
    h.clock.now += 1_000;
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {}, { allowDisabled: true });
    await h.drain();
    expect((await h.run(run.id)).status).toBe("running");
    expect(await runs()).toBe(1);

    h.clock.now += 5 * 60_000;
    await h.engine.start({ workflowId: workflow.id, scheduled: true });
    await h.drain();
    expect(await runs(), "a schedule tick started a turned-off workflow").toBe(1);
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

async function errorOf(promise: Promise<unknown>): Promise<AppException> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("Expected a refusal");
}

/** start → gate (an approval the run waits at) → cmd, plus what a test adds after the gate. */
function gated(extra: Json[] = [], edges: Array<[string, string, string?]> = [["gate", "cmd"]]): Json {
  return definition(
    [
      { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } },
      { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "echo", args: ["one"] } },
      ...extra,
    ],
    [["start", "gate"], ...edges],
  );
}

async function decideGate(h: Harness, runId: string): Promise<void> {
  const approval = (await h.service.pendingApprovals(ORG, OWNER)).find((candidate) => candidate.runId === runId);
  await h.service.decide(ORG, approval?.stepId ?? "", OWNER, approval?.options[0]?.id ?? "");
  await h.drain();
}

/** Gets `cmd` made and left in line unstarted: the fleet's automation is paused when the gate opens. */
async function heldInLine(h: Harness): Promise<{ runId: string; workflowId: string }> {
  const ids = await started(h, gated());
  h.state.paused = true;
  await decideGate(h, ids.runId);
  expect((await h.steps(ids.runId)).get("cmd")).toMatchObject({ status: "queued", startedAt: null });
  return ids;
}

async function unpause(h: Harness): Promise<void> {
  h.state.paused = false;
  h.clock.now += 61_000;
  await h.engine.sweep();
  await h.drain();
}

const echo = (args: string[]): Json => ({ config: { hostId: HOST, command: "echo", args } });

describe("[TC-PDAUTO-201] a run edit keeps a step in its repeat group", () => {
  /** gate, then a group of two commands whose second asks for another pass. */
  const grouping = (): Json =>
    definition(
      [
        { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } },
        { id: "review", type: "repeat", config: { max: 2 } },
        { id: "cmd", type: "host.exec", group: "review", config: { hostId: HOST, command: "echo", args: ["one"] } },
        { id: "nudge", type: "host.exec", group: "review", config: { hostId: HOST, command: "echo", args: ["nudge"] } },
      ],
      [["start", "gate"], ["gate", "review"], ["cmd", "nudge"], ["nudge", "review"]],
    );
  const groupsOf = (definitionOfRun: { nodes: Array<{ id: string; group?: string }> } | null | undefined): Array<string | undefined> => (definitionOfRun?.nodes ?? []).map((node) => node.group);

  it("updates and inserts next to a step in a group, and the run goes on with the changed step inside it", async () => {
    const h = await harness();
    const { runId } = await started(h, grouping());
    let revision = (await h.run(runId)).revision;
    const updated = await h.service.editRun(ORG, runId, OWNER, { revision, action: "update", nodeId: "nudge", node: { name: "Nudge", config: { hostId: HOST, command: "echo", args: ["nudged"] }, retry: { attempts: 2, delayMs: 1_000 } } });
    revision = updated.run.revision;
    expect(updated.run.definition?.nodes.find((node) => node.id === "nudge")).toMatchObject({ group: "review", retry: { attempts: 2, delayMs: 1_000 } });
    const inserted = await h.service.editRun(ORG, runId, OWNER, { revision, action: "insert", nodeId: "nudge", position: "after", node: { type: "host.exec", ...echo(["after"]) } });
    expect(inserted.run.definition?.nodes.find((node) => node.id === inserted.nodeId)?.group).toBe("review");
    expect(groupsOf(inserted.run.definition).filter((group) => group === "review")).toHaveLength(3);
    await decideGate(h, runId);
    await h.answer(0, { exitCode: 0 });
    expect(h.execs.map((exec) => exec.args)).toEqual([["one"], ["nudged"]]);
  });

  it("refuses a group in the body with a sentence that says the group cannot change", async () => {
    const h = await harness();
    const { runId } = await started(h, grouping());
    const error = await errorOf(h.service.editRun(ORG, runId, OWNER, { revision: (await h.run(runId)).revision, action: "update", nodeId: "nudge", node: { config: echo(["x"]).config, group: "review" } }));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("cannot be changed");
    expect(error.message).not.toContain("unknown:");
  });
});

describe("[TC-PDFLOW-072] a run edit that puts settings at the top level is told where they go", () => {
  it("names `config` in the refusal for a flat body and for a missing config", async () => {
    const h = await harness();
    const { runId } = await started(h, gated());
    const before = await h.run(runId);
    for (const node of [{ prompt: "new" }, {}, { config: "text" }]) {
      const error = await errorOf(h.service.editRun(ORG, runId, OWNER, { revision: before.revision, action: "update", nodeId: "cmd", node }));
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toContain('put the settings under "config"');
    }
    const flat = await errorOf(h.service.editRun(ORG, runId, OWNER, { revision: before.revision, action: "update", nodeId: "cmd", node: { prompt: "new" } }));
    expect(flat.message).toContain("unknown: prompt");
  });
});

describe("[TC-PDFLOW-017] a person changes the steps still ahead of a run", () => {
  it("applies an edit once at the revision it names, records who changed what, and leaves the version alone", async () => {
    const h = await harness();
    const { runId, workflowId } = await started(h, gated());
    const before = await h.run(runId);
    const edited = await h.service.editRun(ORG, runId, OWNER, { revision: before.revision, action: "update", nodeId: "cmd", node: echo(["two"]) });
    expect(edited.fields).toEqual(["config.args"]);
    expect(edited.run.revision).toBe(before.revision + 1);
    // The same request again names a revision that is gone: applied exactly once.
    const twice = await errorOf(h.service.editRun(ORG, runId, OWNER, { revision: before.revision, action: "update", nodeId: "cmd", node: echo(["three"]) }));
    expect(twice.code).toBe("RUN_REVISION_CHANGED");
    expect(twice.details).toEqual({ revision: edited.run.revision });
    expect(await codeOf(h.service.editRun(ORG, runId, MEMBER, { revision: edited.run.revision, action: "delete", nodeId: "cmd" }))).toBe("WORKFLOW_FORBIDDEN");
    // The approval the run waits at has started: it cannot change.
    expect(await codeOf(h.service.editRun(ORG, runId, OWNER, { revision: edited.run.revision, action: "update", nodeId: "gate", node: { config: { title: "Other", options: [{ id: "go", label: "Go" }] } } }))).toBe("STEP_STARTED");

    expect(edited.run.changes).toEqual([expect.objectContaining({ action: "update", nodeId: "cmd", byId: "owner", byName: "Owner", fields: ["config.args"], revision: edited.run.revision })]);
    // Who, when and which setting — never the value.
    expect(JSON.stringify(edited.run.changes)).not.toContain("two");
    expect(edited.run.definition?.nodes.find((node) => node.id === "cmd")?.config.args).toEqual(["two"]);
    expect((await h.service.definition(ORG, workflowId)).nodes.find((node) => node.id === "cmd")?.config.args).toEqual(["one"]);
    expect((await h.service.get(ORG, workflowId)).currentVersion).toBe(1);

    await decideGate(h, runId);
    expect(h.execs.map((exec) => exec.args)).toEqual([["two"]]);
    await h.answer(0, { exitCode: 0 });
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("takes a waiting step out and puts manual steps in before and after another, each run once", async () => {
    const h = await harness();
    const { runId } = await started(h, gated([{ id: "hold", type: "delay", config: { ms: 60_000 } }], [["gate", "hold"], ["hold", "cmd"]]));
    let revision = (await h.run(runId)).revision;
    const removed = await h.service.editRun(ORG, runId, OWNER, { revision, action: "delete", nodeId: "hold" });
    revision = removed.run.revision;
    const manual = { type: "approval", config: { title: "Check the branch by hand", options: [{ id: "done", label: "Done" }] } };
    const before = await h.service.editRun(ORG, runId, OWNER, { revision, action: "insert", nodeId: "cmd", position: "before", node: manual });
    expect(before.nodeId).toBe("approval");
    const after = await h.service.editRun(ORG, runId, OWNER, { revision: before.run.revision, action: "insert", nodeId: "cmd", position: "after", node: { type: "host.exec", ...echo(["after"]) } });
    expect(after.nodeId).toBe("exec");
    expect(after.run.changes.map((change) => [change.action, change.nodeId, change.newNodeId ?? null, change.position ?? null])).toEqual([
      ["delete", "hold", null, null],
      ["insert", "cmd", "approval", "before"],
      ["insert", "cmd", "exec", "after"],
    ]);

    await decideGate(h, runId);
    // No delay: the inserted step asks first, and the command waits for it.
    expect(h.execs).toHaveLength(0);
    const asked = (await h.service.pendingApprovals(ORG, OWNER)).find((candidate) => candidate.runId === runId);
    expect(asked).toMatchObject({ nodeId: "approval", title: "Check the branch by hand" });
    await decideGate(h, runId);
    expect(h.execs.map((exec) => exec.args)).toEqual([["one"]]);
    await h.answer(0, { exitCode: 0 });
    expect(h.execs.map((exec) => exec.args)).toEqual([["one"], ["after"]]);
    await h.answer(1, { exitCode: 0 });
    const steps = await h.steps(runId);
    expect(steps.has("hold")).toBe(false);
    expect([...steps.keys()].sort()).toEqual(["approval", "cmd", "exec", "gate", "start"]);
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("refuses an edit made before a step started, with the revision it missed", async () => {
    const h = await harness();
    const { runId } = await heldInLine(h);
    // The person reads the run while the command is still in line…
    const seen = (await h.run(runId)).revision;
    // …and the command starts before their edit arrives.
    await unpause(h);
    expect(h.execs.map((exec) => exec.args)).toEqual([["one"]]);
    const current = (await h.run(runId)).revision;
    expect(current).toBeGreaterThan(seen);
    const late = await errorOf(h.service.editRun(ORG, runId, OWNER, { revision: seen, action: "update", nodeId: "cmd", node: echo(["two"]) }));
    expect(late.code).toBe("RUN_REVISION_CHANGED");
    expect(late.details).toEqual({ revision: current });
    expect(await codeOf(h.service.editRun(ORG, runId, OWNER, { revision: current, action: "update", nodeId: "cmd", node: echo(["two"]) }))).toBe("STEP_STARTED");
    expect((await h.run(runId)).changes).toBeNull();
  });

  it("makes a step that read the run before an edit look again, so it runs what the edit says", async () => {
    const h = await harness();
    const { runId } = await heldInLine(h);
    // The loop that starts `cmd` reads the run, then a person's edit lands before it acts.
    // The edit is made as an advance on the old definition would see it: it does not know
    // the step is there, so nothing wakes it — only the run's revision can stop it.
    const engine = h.engine as unknown as { wake: (stepId: string) => Promise<void>; deps: EngineDependencies };
    const resolve = engine.deps.settings.resolve.bind(engine.deps.settings);
    let armed = true;
    engine.deps.settings = {
      resolve: async (organizationId) => {
        if (armed) {
          armed = false;
          const wake = engine.wake;
          engine.wake = async () => undefined;
          try {
            await h.service.editRun(ORG, runId, OWNER, { revision: (await h.run(runId)).revision, action: "update", nodeId: "cmd", node: echo(["three"]) });
          } finally {
            engine.wake = wake;
          }
        }
        return resolve(organizationId);
      },
    };
    await unpause(h);
    expect(armed).toBe(false);
    expect(h.execs.map((exec) => exec.args)).toEqual([["three"]]);
  });

  it("drops a step already in line when a person puts another before it, and makes it again in turn", async () => {
    const h = await harness();
    const { runId } = await heldInLine(h);
    const manual = { type: "approval", config: { title: "Look first", options: [{ id: "ok", label: "OK" }] } };
    await h.service.editRun(ORG, runId, OWNER, { revision: (await h.run(runId)).revision, action: "insert", nodeId: "cmd", position: "before", node: manual });
    await unpause(h);
    let steps = await h.steps(runId);
    expect(h.execs).toHaveLength(0);
    expect(steps.has("cmd")).toBe(false);
    expect(steps.get("approval")?.status).toBe("waiting");
    await decideGate(h, runId);
    steps = await h.steps(runId);
    expect(steps.get("cmd")?.status).toBe("waiting");
    expect(h.execs).toHaveLength(1);
  });

  it("pauses a run so nothing new starts, lets a step under way finish, and resumes it", async () => {
    const h = await harness();
    const { runId } = await started(h, gated());
    const run = await h.run(runId);
    const paused = await h.service.pauseRun(ORG, runId, OWNER, run.revision);
    expect(paused.status).toBe("paused");
    expect(await codeOf(h.service.pauseRun(ORG, runId, OWNER, run.revision))).toBe("RUN_REVISION_CHANGED");
    expect(await codeOf(h.service.pauseRun(ORG, runId, OWNER, paused.revision))).toBe("RUN_NOT_RUNNING");
    // The approval under way still takes its answer; the command after it does not start.
    await decideGate(h, runId);
    let steps = await h.steps(runId);
    expect(steps.get("gate")?.status).toBe("succeeded");
    expect(steps.has("cmd")).toBe(false);
    await h.pass(5 * 60_000);
    await h.engine.sweep();
    await h.drain();
    expect(h.execs).toHaveLength(0);
    const current = await h.run(runId);
    expect(current.status).toBe("paused");
    const resumed = await h.service.resumeRun(ORG, runId, OWNER, current.revision);
    expect(resumed.status).toBe("running");
    await h.drain();
    expect(h.execs).toHaveLength(1);
    steps = await h.steps(runId);
    expect(steps.get("cmd")?.status).toBe("waiting");
    expect(resumed.changes.map((change) => change.action)).toEqual(["pause", "resume"]);
  });

  it("cancels only at the revision a person saw", async () => {
    const h = await harness();
    const { runId } = await started(h, gated());
    const run = await h.run(runId);
    expect(await codeOf(h.service.cancelRun(ORG, runId, OWNER, run.revision - 1))).toBe("RUN_REVISION_CHANGED");
    expect((await h.service.cancelRun(ORG, runId, OWNER, run.revision)).status).toBe("cancelled");
  });
});

describe("[TC-PDMCP-104] a CLI that asks before nothing is set only by an administrator, in a run edit too", () => {
  it("[TC-PDMCP-104] refuses an editor without fleet authority, and lets one with it through", async () => {
    const h = await harness();
    const launch = { config: { program: "claude", model: "sonnet", effort: "high", permissionMode: "bypass", cwd: "~/src/tasklist" } };
    // The gate holds the run before the CLI starts, so `launch` is still ahead.
    const flow = definition(
      [
        { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } },
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", ...launch },
      ],
      [["start", "gate"], ["gate", "pick", "go"], ["pick", "launch"]],
      { allowBypass: true },
    );
    const { runId } = await started(h, flow);
    const revision = (await h.run(runId)).revision;
    // The owner as a fleet token below admin sees them: same id, no fleet authority.
    const asToken: WorkflowActor = { ...OWNER, canManage: false };
    expect(await codeOf(h.service.editRun(ORG, runId, asToken, { revision, action: "update", nodeId: "launch", node: launch }))).toBe("FLEET_ADMIN_REQUIRED");
    expect(await codeOf(h.service.editRun(ORG, runId, asToken, { revision, action: "insert", nodeId: "launch", position: "after", node: { type: "agent.start", ...launch } }))).toBe("FLEET_ADMIN_REQUIRED");
    // The same step without bypass is an ordinary edit.
    const plain = await h.service.editRun(ORG, runId, asToken, { revision, action: "update", nodeId: "launch", node: { config: { ...launch.config, permissionMode: "default" } } });
    expect(plain.fields).toEqual(["config.permissionMode"]);
    const admin = await h.service.editRun(ORG, runId, OWNER, { revision: plain.run.revision, action: "update", nodeId: "launch", node: launch });
    expect(admin.fields).toEqual(["config.permissionMode"]);
  });
});

describe("[TC-PDFLOW-017] a person tries again or passes over the step that stopped a run", () => {
  function picked(): Json {
    return definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "say", type: "agent.prompt", config: { text: "hello" } },
      ],
      [["start", "pick"], ["pick", "cmd"], ["cmd", "say"]],
    );
  }

  it("retries a step that needs attention, once, at the revision a person saw", async () => {
    const h = await harness();
    const { runId } = await started(h, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } }], [["start", "cmd"]]));
    await h.answer(0, { exitCode: -1, code: "AGENT_SILENT", message: "no answer" });
    const run = await h.run(runId);
    expect(run.status).toBe("needs-attention");
    const step = (await h.steps(runId)).get("cmd") as WorkflowStep;
    const retried = await h.service.retryStep(ORG, runId, step.id, OWNER, run.revision);
    expect(retried.outcome).toBe("retried");
    expect(await codeOf(h.service.retryStep(ORG, runId, step.id, OWNER, run.revision))).toBe("RUN_REVISION_CHANGED");
    await h.drain();
    expect(h.execs).toHaveLength(2);
    await h.answer(1, { exitCode: 0 });
    expect((await h.run(runId)).status).toBe("succeeded");
    expect((await h.steps(runId)).get("cmd")).toMatchObject({ status: "succeeded", attempt: 1 });
    expect(retried.run.changes).toEqual([expect.objectContaining({ action: "retry", nodeId: "cmd", byName: "Owner" })]);
  });

  it("opens a failed run again with its session held again, or refuses when somebody took it", async () => {
    const h = await harness();
    const { runId } = await started(h, picked());
    const lease = String((await h.steps(runId)).get("pick")?.output?.leaseId);
    await h.answer(0, { exitCode: 2 });
    let run = await h.run(runId);
    expect(run.status).toBe("failed");
    expect(h.dispatch.held(HOST, "$1")).toBe(false);
    const cmd = (await h.steps(runId)).get("cmd") as WorkflowStep;

    // Somebody else holds the session now: the run stays failed and nothing is half-taken.
    const other = await h.dispatch.lease(ORG, HOST, { sessionKey: "$1" }, null, 60_000);
    expect(await codeOf(h.service.retryStep(ORG, runId, cmd.id, OWNER, run.revision))).toBe("SESSION_TAKEN");
    expect((await h.run(runId)).status).toBe("failed");
    await h.dispatch.releaseLease(ORG, other.leaseId);

    const retried = await h.service.retryStep(ORG, runId, cmd.id, OWNER, run.revision);
    expect(retried.run.status).toBe("running");
    expect(h.dispatch.held(HOST, "$1")).toBe(true);
    const again = String((await h.steps(runId)).get("pick")?.output?.leaseId);
    expect(again).not.toBe(lease);
    await h.drain();
    await h.answer(1, { exitCode: 0 });
    // The prompt goes in under the lease the run holds now.
    expect(h.dispatch.submits.map((submit) => [submit.action, submit.leaseId])).toEqual([["send", again]]);
    run = await h.run(runId);
    expect(run.status).toBe("running");
  });

  it("skips a failed step and goes on past it", async () => {
    const h = await harness();
    const { runId } = await started(h, picked());
    await h.answer(0, { exitCode: 2 });
    const run = await h.run(runId);
    const cmd = (await h.steps(runId)).get("cmd") as WorkflowStep;
    const pick = (await h.steps(runId)).get("pick") as WorkflowStep;
    expect(await codeOf(h.service.skipStep(ORG, runId, pick.id, OWNER, run.revision))).toBe("STEP_NOT_RETRYABLE");
    const skipped = await h.service.skipStep(ORG, runId, cmd.id, OWNER, run.revision);
    expect(skipped.run.changes).toEqual([expect.objectContaining({ action: "skip", nodeId: "cmd" })]);
    await h.drain();
    expect((await h.steps(runId)).get("cmd")).toMatchObject({ status: "skipped", code: "SKIPPED_BY_PERSON" });
    expect(h.dispatch.submits.map((submit) => submit.action)).toEqual(["send"]);
  });

  it("does not type a CLI start twice: carries on once the CLI is ready, refuses while it still asks, restarts only at a shell", async () => {
    const launchFlow = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude" } },
        { id: "ask", type: "agent.prompt", config: { text: "hello" } },
      ],
      [["start", "pick"], ["pick", "launch"], ["launch", "ask"]],
    );
    const waiting = async (h: Harness): Promise<{ runId: string; step: WorkflowStep; session: FakeSession }> => {
      const { runId } = await started(h, launchFlow);
      // Claude's first launch in a folder asks whether to trust it before anything else.
      await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
      expect((await h.run(runId)).status).toBe("needs-attention");
      return { runId, step: (await h.steps(runId)).get("launch") as WorkflowStep, session: h.hosts[0]?.sessions[0] as FakeSession };
    };

    const h = await harness();
    const { runId, step, session } = await waiting(h);
    Object.assign(session, { state: "waiting", profile: "claude" });
    const revision = (await h.run(runId)).revision;
    const still = await errorOf(h.service.retryStep(ORG, runId, step.id, OWNER, revision));
    expect(still.code).toBe("AGENT_STILL_WAITING");
    expect((await h.run(runId)).status).toBe("needs-attention");
    // A person answered the dialog in the terminal: the CLI is ready for its prompt.
    Object.assign(session, { state: "idle" });
    const resumed = await h.service.retryStep(ORG, runId, step.id, OWNER, revision);
    expect(resumed.outcome).toBe("continued");
    await h.drain();
    expect((await h.steps(runId)).get("launch")).toMatchObject({ status: "succeeded", output: expect.objectContaining({ program: "claude", state: "idle", continuedBy: "Owner" }) });
    expect(resumed.run.changes).toEqual([expect.objectContaining({ action: "continue", nodeId: "launch" })]);
    expect(h.dispatch.submits.map((submit) => submit.action)).toEqual(["start", "send"]);

    // Back at a plain shell (the CLI quit): only then is it started again.
    const shell = await harness();
    const second = await waiting(shell);
    Object.assign(second.session, { state: "shell" });
    const restarted = await shell.service.retryStep(ORG, second.runId, second.step.id, OWNER, (await shell.run(second.runId)).revision);
    expect(restarted.outcome).toBe("retried");
    await shell.drain();
    expect(shell.dispatch.submits.map((submit) => submit.action)).toEqual(["start", "start"]);
  });
});


// ---------------------------------------------------------------- event triggers

function onEvent(config: Json, nodes: Json[] = [{ id: "tell", type: "condition", config: { left: "{{ trigger.event.host.label }}", op: "exists" } }], extra: Json = {}): Json {
  const raw = definition(nodes, nodes.length > 0 ? [["start", String(nodes[0]?.id)]] : [], extra) as { nodes: Json[] };
  raw.nodes[0] = { id: "start", type: "trigger.event", config, position: at };
  return raw;
}

function waiting(overrides: Omit<Partial<ObservedNotice>, "subject"> & { subject?: Partial<ObservedNotice["subject"]> } = {}): ObservedNotice {
  return {
    event: "session.waiting",
    severity: "warning",
    dedupeKey: `session.waiting:${HOST}:$1:${Date.now()}:${Math.random()}`,
    ...overrides,
    subject: { organizationId: ORG, host: { id: HOST, label: "build-1" }, session: { name: "w1", program: "claude" }, ...overrides.subject },
  };
}

async function eventRuns(h: Harness, workflowId: string): Promise<WorkflowRun[]> {
  return h.db.getRepository(WorkflowRun).find({ where: { workflowId, trigger: "event" }, order: { createdAt: "ASC" } });
}

describe("[TC-PDFLOW-029] workflows start on pdmux events", () => {
  it("a matching notice starts one run, with names and states to read, however often it is sent", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, onEvent({ event: "session.waiting", program: "claude" }));
    const notice = waiting();
    await h.engine.noteNotice(notice);
    await h.engine.noteNotice(notice);
    await h.drain();
    const runs = await eventRuns(h, workflow.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("succeeded");
    expect(runs[0]?.triggerData?.event).toEqual({
      name: "session.waiting",
      severity: "warning",
      at: expect.any(String),
      depth: 1,
      subject: `host:${HOST}:session:w1`,
      host: { id: HOST, label: "build-1" },
      session: { name: "w1", program: "claude" },
    });
    // The template read the host's label; the condition saw it.
    expect((await h.steps(String(runs[0]?.id))).get("tell")?.output).toEqual({ result: true });
    // The same notice reaching the start job again — a second API process, a queue that forgot
    // the key — after the first run ended still starts nothing: the run is keyed by the notice.
    await h.engine.start({ event: { name: notice.event, severity: notice.severity, dedupeKey: notice.dedupeKey, subject: notice.subject } });
    await h.drain();
    expect(await eventRuns(h, workflow.id)).toHaveLength(1);
  });

  it("the trigger's filters and the workflow's host scope decide which notices count", async () => {
    const h = await harness();
    h.hosts.push({ id: HOST2, label: "other", online: true, tags: ["lab"], sessions: [] });
    const claude = await h.service.create(ORG, OWNER, onEvent({ event: "session.waiting", program: "claude" }, undefined, { hostScope: { tags: ["build"] } }));
    const critical = await h.service.create(ORG, OWNER, onEvent({ event: "usage.threshold", minSeverity: "critical" }));
    const usage = (severity: string, usedPct: number): ObservedNotice => ({
      event: "usage.threshold",
      severity: severity as ObservedNotice["severity"],
      dedupeKey: `usage.threshold:${HOST}:claude::5h:${usedPct}`,
      subject: { organizationId: ORG, host: { id: HOST, label: "build-1" }, usage: { provider: "claude", window: "5h", usedPct } },
    });
    await h.engine.noteNotice(waiting({ subject: { session: { name: "w1", program: "codex" } } }));
    await h.engine.noteNotice(waiting({ subject: { host: { id: HOST2, label: "other" } } }));
    await h.engine.noteNotice(waiting({ subject: { organizationId: "personal:someone-else" } }));
    await h.engine.noteNotice(usage("warning", 92));
    await h.drain();
    expect(await eventRuns(h, claude.id)).toHaveLength(0);
    expect(await eventRuns(h, critical.id)).toHaveLength(0);
    await h.engine.noteNotice(waiting());
    await h.engine.noteNotice(usage("critical", 100));
    await h.drain();
    expect(await eventRuns(h, claude.id)).toHaveLength(1);
    expect((await eventRuns(h, critical.id))[0]?.triggerData?.event).toMatchObject({ usage: { provider: "claude", window: "5h", usedPct: 100 } });
    // Off, a notice queues nothing at all.
    h.state.workflows = false;
    const before = h.jobs.length;
    await h.engine.noteNotice(waiting());
    expect(h.jobs.length).toBe(before);
  });

  it("a workflow never starts on its own failure, and a chain of failures stops at its limit", async () => {
    const h = await harness();
    const sent: PdmuxNotice[] = [];
    const notices = new PdmuxNotices(async (request) => { sent.push(request as unknown as PdmuxNotice); });
    notices.observe((notice) => void h.engine.noteNotice(notice));
    const workflowNotices = new WorkflowNotices(notices, {
      workflows: h.db.getRepository(Workflow),
      steps: h.db.getRepository(WorkflowStep),
      authority: { ceilingFor: async (userId) => h.state.tiers.get(userId) ?? null },
      decide: (step, option, by) => h.engine.decide(step, option, by),
      userName: async () => "Owner",
      now: () => h.clock.now,
    });
    h.engine.setPorts({ notifier: workflowNotices, events: workflowNotices });
    const settle = async (): Promise<void> => {
      await Bun.sleep(20);
      await h.drain();
    };
    // A deploy that fails, and a handler that fails too: each hears the other.
    const deploy = await h.service.create(ORG, OWNER, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "deploy" } }], [["start", "cmd"]], { name: "Deploy" }));
    const handler = await h.service.create(ORG, OWNER, onEvent({ event: "workflow.run.failed" }, [{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "page" } }]));
    const run = await h.service.runManual(ORG, deploy.id, OWNER, {});
    await h.drain();
    await h.answer(0, { exitCode: 1 });
    await settle();
    const first = await eventRuns(h, handler.id);
    expect(first).toHaveLength(1);
    expect(first[0]?.triggerData?.event).toMatchObject({ name: "workflow.run.failed", depth: 1, workflow: { id: deploy.id, name: "Deploy", runId: run.id, code: expect.any(String) } });
    // The handler's own failure does not start the handler again, nor anything past the limit.
    await h.answer(1, { exitCode: 1 });
    await settle();
    expect(await eventRuns(h, handler.id)).toHaveLength(1);
    expect(h.execs).toHaveLength(2);
    // A deep chain: an event already EVENT_CHAIN_LIMIT runs deep starts nothing more.
    const failed = (depth: number): ObservedNotice => ({
      event: "workflow.run.failed",
      severity: "critical",
      dedupeKey: `workflow.run.failed:${randomUUID()}`,
      subject: { organizationId: ORG, workflow: { id: randomUUID(), name: "Elsewhere", runId: randomUUID() }, depth },
    });
    await h.engine.noteNotice(failed(EVENT_CHAIN_LIMIT));
    await settle();
    expect(await eventRuns(h, handler.id)).toHaveLength(1);
    // The notifier got the subject's words in its message, never the subject itself.
    expect(sent.every((notice) => !("subject" in notice))).toBe(true);
  });

  it("one open run per subject, and at most an hour's worth of runs from events", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, onEvent({ event: "session.waiting" }, [{ id: "hold", type: "delay", config: { ms: 60_000 } }]));
    await h.engine.noteNotice(waiting());
    await h.drain();
    // The same session waits again while the first run is still going: nothing new.
    await h.engine.noteNotice(waiting());
    await h.drain();
    expect(await eventRuns(h, workflow.id)).toHaveLength(1);
    await h.pass(61_000);
    expect((await eventRuns(h, workflow.id))[0]?.status).toBe("succeeded");
    // Ended, the next wait starts a run; past the hour's limit, events are dropped.
    for (let index = 0; index < EVENT_RUNS_PER_HOUR + 3; index++) {
      await h.engine.noteNotice(waiting({ subject: { session: { name: `s${index}`, program: "claude" } } }));
    }
    await h.drain();
    expect(await eventRuns(h, workflow.id)).toHaveLength(EVENT_RUNS_PER_HOUR);
  });
});

// ---------------------------------------------------------------- http.request

interface Hit {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

function receiver(respond: (request: Request) => Response | Promise<Response> = () => Response.json({ ok: true, id: 7 })): { url: string; hits: Hit[]; stop: () => void } {
  const hits: Hit[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      hits.push({ method: request.method, path: `${url.pathname}${url.search}`, headers: Object.fromEntries(request.headers), body: await request.text() });
      return respond(request);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, hits, stop: () => server.stop(true) };
}

function connection(name: string, url: string, overrides: Partial<ResolvedConnection> = {}): ResolvedConnection {
  const parsed = new URL(url);
  return { id: randomUUID(), name, target: { origin: parsed.origin, basePath: parsed.pathname.replace(/\/+$/, "") }, methods: ["GET", "POST"], headers: { authorization: "Bearer s3cret" }, internal: true, kind: "http", deployment: null, siteUrl: null, ...overrides };
}

async function httpHarness(connections: ResolvedConnection[], sender?: EgressSender, resolver?: AddressResolver, extra: Partial<EngineDependencies> = {}): Promise<Harness> {
  const byName = new Map(connections.map((entry) => [entry.name, entry]));
  return harness({
    connections: { resolve: async (_organizationId, name) => byName.get(name) ?? null },
    http: sender ?? createEgressSender(resolver ?? (async () => [{ address: "127.0.0.1", family: 4 }])),
    ...extra,
  });
}

/**
 * Waits for a request's answer to be written and its wake queued, then runs what follows.
 * A stub that answers at once is often handled inside the drain that started the run, so
 * when no step is waiting on an answer there is nothing to wait for. Polling the full 1.5 s
 * then put the issue specs at 4.7 s of a 5 s budget, and a busy machine failed them.
 */
async function settleHttp(h: Harness): Promise<void> {
  const steps = h.db.getRepository(WorkflowStep);
  for (let tries = 0; tries < 300; tries++) {
    if (h.jobs.some((job) => job.name === FLOW_STEP_JOB && job.dueAt <= h.clock.now)) break;
    if ((await steps.countBy({ status: "waiting", wakeKind: "http" })) === 0) break;
    await Bun.sleep(5);
  }
  await h.drain();
}

const call = (config: Json, extra: Json = {}): Json => definition([{ id: "call", type: "http.request", config, ...extra }], [["start", "call"]], { inputs: [{ key: "title", label: "Title", type: "string", default: "x" }] });

describe("[TC-PDFLOW-030] http.request goes through a named connection and nowhere else", () => {
  const servers: Array<{ stop: () => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
  });

  it("sends the connection's secret header and a JSON body, and keeps the answer", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", `${tracker.url}/api`)]);
    const { runId } = await started(h, call({ connection: "tracker", method: "POST", path: "/issues/{{ inputs.title }}", body: { title: "{{ inputs.title }}", n: 1 } }), { title: 'a"b/c?d' });
    await settleHttp(h);
    expect(tracker.hits).toHaveLength(1);
    expect(tracker.hits[0]).toMatchObject({ method: "POST", path: "/api/issues/a%22b%2Fc%3Fd", body: '{"title":"a\\"b/c?d","n":1}' });
    expect(tracker.hits[0]?.headers).toMatchObject({ authorization: "Bearer s3cret", "content-type": "application/json" });
    expect((await h.run(runId)).status).toBe("succeeded");
    expect((await h.steps(runId)).get("call")?.output).toMatchObject({ connection: "tracker", method: "POST", status: 200, json: { ok: true, id: 7 }, truncated: false });
    // The audit says which connection and what status, never the path, the body or the key.
    const audit = h.audits.find((entry) => entry.action === "workflow.http");
    expect(audit?.metadata).toEqual({ runId, workflowId: expect.any(String), stepId: expect.any(String), method: "POST", status: 200, code: null });
    expect(JSON.stringify(h.audits)).not.toContain("s3cret");
    expect(JSON.stringify(h.audits)).not.toContain("issues");
    // A value that would climb out of the base path once a server decodes it is refused.
    const climbing = await started(h, call({ connection: "tracker", method: "GET", path: "/issues/{{ inputs.title }}" }), { title: "../../admin" });
    await h.drain();
    expect((await h.steps(climbing.runId)).get("call")?.code).toBe("HTTP_PATH_INVALID");
    expect(tracker.hits).toHaveLength(1);
  });

  it("refuses a private address on a connection that is not internal, and does not retry it", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", tracker.url, { internal: false })]);
    const { runId } = await started(h, call({ connection: "tracker", method: "GET", path: "/x" }, { retry: { attempts: 3, delayMs: 1_000 } }));
    await settleHttp(h);
    await h.pass(10_000);
    expect(tracker.hits).toHaveLength(0);
    const step = (await h.steps(runId)).get("call");
    expect(step).toMatchObject({ status: "failed", code: "HTTP_PRIVATE_ADDRESS", attempt: 0 });
    expect(step?.output).toMatchObject({ sent: false });
  });

  it("connects to the address it checked: a name answering public and private is refused, a pinned one is reached", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const port = new URL(tracker.url).port;
    // Not a public name; only the checked answer can take the socket there.
    const rebinding: AddressResolver = async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }];
    const h = await httpHarness([connection("public", `https://tracker.invalid:${port}`, { internal: false })], undefined, rebinding);
    const refused = await started(h, call({ connection: "public", method: "GET", path: "/x" }));
    await settleHttp(h);
    expect((await h.steps(refused.runId)).get("call")?.code).toBe("HTTP_PRIVATE_ADDRESS");
    const pinned = await httpHarness([connection("lab", `http://tracker.invalid:${port}`)], undefined, async () => [{ address: "127.0.0.1", family: 4 }]);
    const reached = await started(pinned, call({ connection: "lab", method: "GET", path: "/hook" }));
    await settleHttp(pinned);
    expect((await pinned.steps(reached.runId)).get("call")?.status).toBe("succeeded");
    expect(tracker.hits.map((hit) => [hit.path, hit.headers.host])).toEqual([["/hook", `tracker.invalid:${port}`]]);
  });

  it("does not follow a redirect to another origin, and a value never names a host", async () => {
    const elsewhere = receiver();
    const tracker = receiver((request) => (new URL(request.url).pathname === "/move" ? new Response(null, { status: 302, headers: { location: `${elsewhere.url}/steal` } }) : Response.json({})));
    servers.push(elsewhere, tracker);
    const h = await httpHarness([connection("tracker", tracker.url)]);
    const moved = await started(h, call({ connection: "tracker", method: "GET", path: "/move" }));
    await settleHttp(h);
    expect(elsewhere.hits).toHaveLength(0);
    expect((await h.steps(moved.runId)).get("call")).toMatchObject({ status: "failed", code: "HTTP_REDIRECT_NOT_FOLLOWED", output: { status: 302, headers: { location: `${elsewhere.url}/steal` } } });
    const injected = await started(h, call({ connection: "tracker", method: "GET", path: "/{{ inputs.title }}" }), { title: `@${new URL(elsewhere.url).host}/x` });
    await settleHttp(h);
    expect((await h.steps(injected.runId)).get("call")?.status).toBe("succeeded");
    expect(elsewhere.hits).toHaveLength(0);
    expect(tracker.hits.at(-1)?.path).toBe(`/%40${encodeURIComponent(new URL(elsewhere.url).host)}%2Fx`);
    // A path that climbs out of the base path is refused before anything is sent.
    const climbing = await started(h, call({ connection: "tracker", method: "GET", path: "/%2e%2e/admin" }));
    await h.drain();
    expect((await h.steps(climbing.runId)).get("call")?.code).toBe("HTTP_PATH_INVALID");
  });

  it("reads at most its cap, refuses a method the connection does not allow, retries a 503 by the node's policy", async () => {
    let calls = 0;
    const tracker = receiver((request) => {
      calls += 1;
      if (new URL(request.url).pathname === "/big") return new Response("x".repeat(HTTP_RESPONSE_MAX + 50_000), { headers: { "content-type": "text/plain", "set-cookie": "s=1" } });
      return new Response("busy", { status: calls === 1 ? 503 : 200 });
    });
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", tracker.url, { methods: ["GET"] })]);
    const big = await started(h, call({ connection: "tracker", method: "GET", path: "/big" }));
    await settleHttp(h);
    const output = (await h.steps(big.runId)).get("call")?.output ?? {};
    expect(output).toMatchObject({ status: 200, truncated: true, bytes: HTTP_RESPONSE_MAX });
    expect(String(output.text).length).toBe(16 * 1024);
    // Cookies and the rest of the headers stay behind.
    expect(output.headers).toEqual({ "content-type": "text/plain", "content-length": String(HTTP_RESPONSE_MAX + 50_000) });
    const post = await started(h, call({ connection: "tracker", method: "POST", path: "/x" }));
    await h.drain();
    expect((await h.steps(post.runId)).get("call")?.code).toBe("HTTP_METHOD_NOT_ALLOWED");
    calls = 0;
    const flaky = await started(h, call({ connection: "tracker", method: "GET", path: "/flaky" }, { retry: { attempts: 1, delayMs: 1_000 } }));
    await settleHttp(h);
    await h.pass(2_000);
    await settleHttp(h);
    expect(calls).toBe(2);
    expect((await h.steps(flaky.runId)).get("call")).toMatchObject({ status: "succeeded", attempt: 1 });
  });

  it("an answer that never arrives is a question for a person, not a resend", async () => {
    const sends: string[] = [];
    const h = await httpHarness([connection("tracker", "https://tracker.example")], async (request) => {
      sends.push(request.url.href);
      return new Promise(() => undefined);
    });
    const { runId } = await started(h, call({ connection: "tracker", method: "POST", path: "/x" }, { timeoutMs: 5_000, retry: { attempts: 3, delayMs: 1_000 } }));
    await h.pass(5_000 + 30_000 + 1_000);
    expect(sends).toEqual(["https://tracker.example/x"]);
    expect((await h.run(runId)).status).toBe("needs-attention");
    expect((await h.steps(runId)).get("call")).toMatchObject({ status: "needs-attention", code: "HTTP_UNCONFIRMED" });
  });
});

describe("[TC-PDFLOW-036] issue steps speak to a tracker through its connection", () => {
  const github = (overrides: Partial<ResolvedConnection> = {}): ResolvedConnection =>
    connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false, ...overrides });
  const ISSUE = { number: 5, title: "Crash on save", body: "Steps", html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" } };
  const LIST = "/repos/acme/app/issues?state=open&labels=ready&sort=created&direction=asc&per_page=30&page=1";
  const queue = (extra: Json = {}): Json =>
    definition(
      [
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", labels: ["ready"] } },
        { id: "claim", type: "issue.update", config: { connection: "github", issue: "{{ nodes.find.output.key }}", addLabels: ["working"], removeLabels: ["ready"], comment: "Taking {{ nodes.find.output.title }}" }, ...extra },
        { id: "idle", type: "notify", config: { title: "Nothing to do" } },
      ],
      [["start", "find"], ["find", "claim", "found"], ["find", "idle", "none"]],
    );

  it("finds the next issue, branches on it, and changes it in one step; the audit keeps ids and codes", async () => {
    const sent: string[] = [];
    const bodies: unknown[] = [];
    let open: unknown[] = [ISSUE];
    const h = await httpHarness([github()], async (request) => {
      sent.push(`${request.method} ${request.url.pathname}${request.url.search}`);
      if (request.body) bodies.push(JSON.parse(request.body) as unknown);
      const json = request.method === "GET" ? open : request.url.pathname.endsWith("/comments") ? { id: 9, html_url: "https://github.com/acme/app/issues/5#issuecomment-9" } : [];
      return { status: request.method === "POST" && request.url.pathname.endsWith("/comments") ? 201 : 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
    });
    const { runId } = await started(h, queue());
    await settleHttp(h);
    await settleHttp(h);
    const steps = await h.steps(runId);
    expect(steps.get("find")).toMatchObject({ status: "succeeded", branch: "found", output: { found: true, key: "acme/app#5", title: "Crash on save", url: "https://github.com/acme/app/issues/5" } });
    expect(steps.get("idle")).toBeUndefined();
    expect(sent).toEqual([`GET ${LIST}`, "POST /repos/acme/app/issues/5/labels", "DELETE /repos/acme/app/issues/5/labels/ready", "POST /repos/acme/app/issues/5/comments"]);
    expect(bodies).toEqual([{ labels: ["working"] }, { body: "Taking Crash on save" }]);
    expect(steps.get("claim")).toMatchObject({ status: "succeeded", output: { key: "acme/app#5", added: ["working"], removed: ["ready"], comment: { id: "9" } } });
    expect((await h.run(runId)).status).toBe("succeeded");
    const audits = h.audits.filter((entry) => entry.action === "workflow.issue");
    expect(audits.map((entry) => entry.metadata)).toEqual([
      { runId, workflowId: expect.any(String), stepId: expect.any(String), tracker: "github", operation: "find", code: null },
      { runId, workflowId: expect.any(String), stepId: expect.any(String), tracker: "github", operation: "update", code: null },
    ]);
    expect(JSON.stringify(h.audits)).not.toContain("Crash on save");
    expect(JSON.stringify(h.audits)).not.toContain("s3cret");

    // An empty queue takes the `none` branch and changes nothing.
    open = [];
    sent.length = 0;
    const empty = await started(h, queue());
    await settleHttp(h);
    const quiet = await h.steps(empty.runId);
    expect(quiet.get("find")).toMatchObject({ status: "succeeded", branch: "none", output: { found: false } });
    expect(quiet.get("claim")).toBeUndefined();
    expect(sent).toEqual([`GET ${LIST}`]);
  });

  it("refuses a plain connection, does not retry a refusal, and retries a busy tracker by the node's policy", async () => {
    const plain = await httpHarness([connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"] })], async () => {
      throw new Error("nothing is sent through a plain connection");
    });
    const refused = await started(plain, queue());
    await plain.drain();
    expect((await plain.steps(refused.runId)).get("find")?.code).toBe("CONNECTION_NOT_TRACKER");

    let calls = 0;
    const answers = [401, 503, 200];
    const h = await httpHarness([github()], async () => {
      const status = answers[Math.min(calls, answers.length - 1)] ?? 200;
      calls += 1;
      return { status, headers: { "content-type": "application/json" }, body: Buffer.from(status === 200 ? "[]" : '{"message":"Bad credentials"}'), truncated: false, address: "203.0.113.1" };
    });
    const denied = await started(h, definition([{ id: "find", type: "issue.find", retry: { attempts: 3, delayMs: 1_000 }, config: { connection: "github", project: "acme/app" } }], [["start", "find"]]));
    await settleHttp(h);
    await h.pass(2_000);
    await settleHttp(h);
    expect(calls).toBe(1);
    expect((await h.steps(denied.runId)).get("find")).toMatchObject({ status: "failed", code: "ISSUE_TRACKER_DENIED", output: { connection: "github", tracker: "github", operation: "find", code: "ISSUE_TRACKER_DENIED", status: 401 } });
    const busy = await started(h, definition([{ id: "find", type: "issue.find", retry: { attempts: 1, delayMs: 1_000 }, config: { connection: "github", project: "acme/app" } }], [["start", "find"]]));
    await settleHttp(h);
    await h.pass(2_000);
    await settleHttp(h);
    expect(calls).toBe(3);
    expect((await h.steps(busy.runId)).get("find")).toMatchObject({ status: "succeeded", attempt: 1, branch: "none" });
  }, 20_000);

  it("is an operator's act, as a request is", () => {
    expect(requiredTier({ type: "issue.find", config: {} })).toBe("operate");
    expect(requiredTier({ type: "issue.update", config: {} })).toBe("operate");
  });
});

describe("[TC-PDFLOW-116] issue.get reads an issue in full and keeps its words out of audits and notices", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  const WORDS = "sk-live-from-the-issue";
  const ISSUE = { number: 5, title: "Crash on save", body: `Steps with ${WORDS}\n[log](https://github.com/user-attachments/files/9/log.txt)`, html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" }, assignee: null, assignees: [], comments: 2 };
  const COMMENTS = [
    { id: 1, created_at: "2026-12-11T10:00:00Z", user: { login: "hana" }, body: `first ${WORDS}` },
    { id: 2, created_at: "2026-12-11T11:00:00Z", user: { login: "octo" }, body: "second" },
  ];
  const flow = (get: Json = {}): Json =>
    definition(
      [
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 5, attachments: true, ...get } },
        { id: "claim", type: "issue.update", config: { connection: "github", issue: "{{ nodes.read.output.key }}", assignee: "@me", comment: "Read {{ nodes.read.output.comments.1.body }}" } },
      ],
      [["start", "read"], ["read", "claim"]],
    );
  const answer = (status: number, json: unknown, headers: Record<string, string> = {}) =>
    ({ status, headers: { "content-type": "application/json", ...headers }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" });

  it("returns the full read to later steps and keeps the issue's text out of the audit entries and the notices", async () => {
    const sent: string[] = [];
    const h = await httpHarness([github()], async (request) => {
      sent.push(`${request.method} ${request.url.pathname}${request.url.search}`);
      if (request.url.pathname === "/user") return answer(200, { login: "robot" });
      if (request.url.pathname.endsWith("/comments") && request.method === "POST") return answer(201, { id: 3 });
      if (request.url.pathname.endsWith("/comments")) return answer(200, COMMENTS);
      if (request.method === "PATCH") return answer(200, { assignees: [{ login: "robot" }] });
      return answer(200, ISSUE);
    });
    const { sent: notices } = noticesFor(h);
    const { runId } = await started(h, flow());
    await settleHttp(h);
    await settleHttp(h);
    await Bun.sleep(20);
    const steps = await h.steps(runId);
    expect(steps.get("read")).toMatchObject({
      status: "succeeded",
      output: {
        key: "acme/app#5", commentCount: 2, assignee: null,
        comments: [{ id: "1", author: "hana", body: `first ${WORDS}` }, { id: "2", author: "octo", body: "second" }],
        attachments: [{ name: "log", ref: "https://github.com/user-attachments/files/9/log.txt", source: "description" }],
      },
    });
    expect(steps.get("claim")).toMatchObject({ status: "succeeded", output: { assignee: "robot" } });
    expect(sent).toEqual([
      "GET /repos/acme/app/issues/5",
      "GET /repos/acme/app/issues/5/comments?per_page=5&page=1",
      // Whose the comments are, and then whom "@me" assigns.
      "GET /user",
      "GET /user",
      "PATCH /repos/acme/app/issues/5",
      "POST /repos/acme/app/issues/5/comments",
    ]);
    const audits = h.audits.filter((entry) => entry.action === "workflow.issue");
    expect(audits.map((entry) => entry.metadata)).toEqual([
      { runId, workflowId: expect.any(String), stepId: expect.any(String), tracker: "github", operation: "get", code: null },
      { runId, workflowId: expect.any(String), stepId: expect.any(String), tracker: "github", operation: "update", code: null },
    ]);
    for (const text of [WORDS, "Crash on save", "log.txt", "hana", "second"]) {
      expect(JSON.stringify(h.audits), `audit holds ${text}`).not.toContain(text);
      expect(JSON.stringify(notices), `a notice holds ${text}`).not.toContain(text);
    }
    expect(notices.length).toBeGreaterThan(0);
  });

  it("is a look, not an act: a run of only issue.get is quiet, and the node is an operator's", async () => {
    expect(nodeActs({ type: "issue.get", config: {} })).toBe(false);
    // Saving writes files to a host: a run that did it is announced like one that ran a command.
    expect(nodeActs({ type: "issue.get", config: { save: {} } })).toBe(true);
    expect(requiredTier({ type: "issue.get", config: {} })).toBe("operate");
    const h = await httpHarness([github()], async (request) => (request.url.pathname.endsWith("/comments") ? answer(200, COMMENTS) : answer(200, ISSUE)));
    const { sent: notices } = noticesFor(h);
    const { runId } = await started(h, definition([{ id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5" } }], [["start", "read"]]));
    await settleHttp(h);
    await Bun.sleep(20);
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(notices.filter((notice) => notice.path === `/workflows/runs/${runId}`)).toEqual([]);
  });

  it("a tracker that keeps limiting the step is one clear code the node's retry settings act on", async () => {
    let calls = 0;
    const h = await httpHarness([github()], async (request) => {
      if (request.url.pathname === "/user") return answer(200, { login: "robot" });
      calls += 1;
      return calls <= 2 ? answer(429, { message: "API rate limit exceeded" }, { "retry-after": "0" }) : answer(200, { ...ISSUE, comments: 0 });
    });
    const { runId } = await started(h, definition([{ id: "read", type: "issue.get", retry: { attempts: 1, delayMs: 1_000 }, config: { connection: "github", issue: "acme/app#5", comments: 0 } }], [["start", "read"]]));
    await settleHttp(h);
    await h.pass(2_000);
    await settleHttp(h);
    expect(calls).toBe(3);
    expect((await h.steps(runId)).get("read")).toMatchObject({ status: "succeeded", attempt: 1 });
    const stuck = await httpHarness([github()], async () => answer(429, { message: "API rate limit exceeded" }, { "retry-after": "0" }));
    const failed = await started(stuck, definition([{ id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5" } }], [["start", "read"]]));
    await settleHttp(stuck);
    expect((await stuck.steps(failed.runId)).get("read")).toMatchObject({ status: "failed", code: "ISSUE_TRACKER_RATE_LIMITED", output: { operation: "get", status: 429 } });
  }, 20_000);
});

describe("[TC-PDNOTIFY-010] a run that only looked is not announced", () => {
  const settle = (): Promise<void> => Bun.sleep(20);
  const tracker = (overrides: Partial<ResolvedConnection> = {}): ResolvedConnection =>
    connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false, ...overrides });
  const ISSUE = { number: 5, title: "Crash on save", body: "Steps", html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" } };
  // The shape of the issue workflow that asked for this: look every 30 minutes, act only on a find.
  const queue = (): Json =>
    definition(
      [
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", labels: ["ready"] } },
        { id: "claim", type: "issue.update", config: { connection: "github", issue: "{{ nodes.find.output.key }}", addLabels: ["working"], removeLabels: ["ready"] } },
      ],
      [["start", "find"], ["find", "claim", "found"]],
    );
  const eventsOf = (sent: PdmuxNotice[], runId: string): string[] =>
    sent.filter((notice) => notice.path === `/workflows/runs/${runId}`).map((notice) => notice.event);

  it("sends nothing for an empty queue, and announces a found issue once, when it is claimed", async () => {
    let open: unknown[] = [];
    const h = await httpHarness([tracker()], async (request) => {
      const json = request.method === "GET" ? open : [];
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
    });
    const { sent } = noticesFor(h);
    const empty = await started(h, queue());
    await settleHttp(h);
    await settle();
    expect((await h.run(empty.runId)).status).toBe("succeeded");
    expect((await h.steps(empty.runId)).get("find")).toMatchObject({ branch: "none" });
    expect(eventsOf(sent, empty.runId), "a run that changed nothing was announced").toEqual([]);

    open = [ISSUE];
    const found = await started(h, queue());
    await settleHttp(h);
    await settleHttp(h);
    await settle();
    expect((await h.run(found.runId)).status).toBe("succeeded");
    expect(eventsOf(sent, found.runId)).toEqual(["workflow.run.started", "workflow.run.succeeded"]);
  });

  it("says a run that only looked failed, without saying it started", async () => {
    const h = await httpHarness([tracker({ kind: "http" })], async () => {
      throw new Error("nothing is sent through a plain connection");
    });
    const { sent } = noticesFor(h);
    const { runId } = await started(h, queue());
    await h.drain();
    await settle();
    expect((await h.run(runId)).status).toBe("failed");
    expect(eventsOf(sent, runId)).toEqual(["workflow.step.failed", "workflow.run.failed"]);
  });

  it("takes a GET and a condition as looking, and any other method as acting", async () => {
    const h = await httpHarness([connection("api", "https://api.example")], async () =>
      ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{}"), truncated: false, address: "203.0.113.1" }));
    const { sent } = noticesFor(h);
    const look = (method: string): Json => definition(
      [
        { id: "call", type: "http.request", config: { connection: "api", method, path: "/status" } },
        { id: "check", type: "condition", config: { left: "{{ nodes.call.output.status }}", op: "eq", right: "200" } },
      ],
      [["start", "call"], ["call", "check"]],
    );
    const get = await started(h, look("GET"));
    await settleHttp(h);
    await settle();
    expect((await h.run(get.runId)).status).toBe("succeeded");
    expect(eventsOf(sent, get.runId)).toEqual([]);

    const post = await started(h, look("POST"));
    await settleHttp(h);
    await settle();
    expect((await h.run(post.runId)).status).toBe("succeeded");
    expect(eventsOf(sent, post.runId)).toEqual(["workflow.run.started", "workflow.run.succeeded"]);
  });

  it("announces a start a person approved, even when the run then only looks", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const hook = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (hook.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: at };
    const workflow = await h.service.create(ORG, OWNER, hook);
    const { token } = await h.service.rotateWebhook(ORG, workflow.id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "approve");
    await h.drain();
    await h.pass(1_000);
    await settle();
    expect((await h.run(run.id)).status).toBe("succeeded");
    expect(eventsOf(sent, run.id)).toEqual(["workflow.approval.requested", "workflow.approval.decided", "workflow.run.started", "workflow.run.succeeded"]);
  });

  it("[TC-PDNOTIFY-032] acts for every node type it does not know to only look", () => {
    expect(nodeActs({ type: "trigger.schedule", config: {} })).toBe(false);
    for (const type of ["condition", "delay", "issue.find"]) expect(nodeActs({ type, config: {} }), type).toBe(false);
    expect(nodeActs({ type: "http.request", config: { method: "GET" } })).toBe(false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(nodeActs({ type: "http.request", config: { method } }), method).toBe(true);
    for (const type of ["issue.update", "approval", "notify", "session.pick", "agent.start", "agent.prompt", "agent.wait", "session.screen", "lease.release", "some.future"]) {
      expect(nodeActs({ type, config: {} }), type).toBe(true);
    }
    // [TC-PDNOTIFY-032] A command only looks when its author said so.
    expect(nodeActs({ type: "host.exec", config: { readOnly: true } })).toBe(false);
    expect(nodeActs({ type: "host.exec", config: { readOnly: false } })).toBe(true);
    expect(nodeActs({ type: "host.exec", config: {} })).toBe(true);
    const nodes = [{ id: "look", type: "condition", config: {}, position: at }];
    expect(stepActs({ nodeId: "look", decision: null }, { nodes })).toBe(false);
    expect(stepActs({ nodeId: "gone", decision: null }, { nodes })).toBe(true);
  });
});

/**
 * A dispatch's outcome as the agent's `dispatchResult` frame carries it, parsed with the
 * contract's own schema, so a fake never answers in a shape the agent cannot send.
 */
function agentResult(code: string, activity?: Json): Json {
  const parsed = dispatchResultSchema.parse({ commandId: randomUUID(), code, ...(activity ? { activity } : {}) });
  return { code: parsed.code, message: parsed.message, activity: parsed.activity ?? null };
}

describe("[TC-PDFLOW-057] agent.answer answers what the CLI asks", () => {
  const answering = (config: Json): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "reply", type: "agent.answer", config },
    ],
    [["start", "pick"], ["pick", "reply"]],
    { inputs: [{ key: "why", label: "Why", type: "string", default: "tests first" }] },
  );

  it("moves to the n-th option, types the text on its row, submits it, and records when it sent", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const { runId } = await started(h, answering({ choice: 3, text: "because {{ inputs.why }}", timeoutSec: 20 }));
    const sent = h.dispatch.submits[0];
    expect(sent?.action).toBe("keys");
    expect(sent?.request).toStrictEqual({ keys: ["down", "down"], text: "because tests first", submit: true, timeoutMs: 20_000 });
    expect(sent?.leaseId).toBe(String((await h.steps(runId)).get("pick")?.output?.leaseId));
    await h.finish(sent?.id ?? "", "done", agentResult("ok", { state: "busy", source: "hook" }));
    const reply = (await h.steps(runId)).get("reply");
    expect(reply).toMatchObject({ status: "succeeded" });
    expect(reply?.output).toEqual({ state: "busy", sentAt: new Date(h.clock.now).toISOString(), sessionKey: expect.any(String) });
    // The typed text is the prompt's kind of secret: nowhere in the trail.
    expect(JSON.stringify(h.audits)).not.toContain("tests first");
  });

  it("presses keys as written and sends no Enter of its own without text", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    await started(h, answering({ keys: ["escape"] }));
    expect(h.dispatch.submits[0]?.request).toStrictEqual({ keys: ["escape"], text: "", submit: false });
    // Several questions: one answer each, then the submit row's Enter.
    const several = await harness();
    (several.hosts[0] as FakeHost).agentVersion = "0.1.47";
    await started(several, answering({ choice: [2, 1] }));
    expect(several.dispatch.submits[0]?.request).toStrictEqual({ keys: ["down", "enter", "enter", "enter"], text: "", submit: false });
  });

  it("passes the agent's refusal through, and refuses an agent too old to press keys before sending", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const { runId } = await started(h, answering({ choice: 1 }));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "refused", agentResult("NOT_WAITING", { state: "idle", source: "hook" }));
    expect((await h.steps(runId)).get("reply")).toMatchObject({ status: "failed", code: "NOT_WAITING" });

    const old = await harness();
    (old.hosts[0] as FakeHost).agentVersion = "0.1.46";
    const second = await started(old, answering({ choice: 1 }));
    expect((await old.steps(second.runId)).get("reply")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(old.dispatch.submits).toHaveLength(0);
  });

  it("never presses again after keys may have gone in, even under a retry policy, but asks again after a refusal", async () => {
    const retried = (config: Json): Json => {
      const raw = answering(config) as { nodes: Json[] };
      return { ...raw, nodes: raw.nodes.map((node) => (node.id === "reply" ? { ...node, retry: { attempts: 2, delayMs: 1_000 } } : node)) };
    };
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const { runId } = await started(h, retried({ choice: 2 }));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "failed", agentResult("KEYS_NO_EFFECT", { state: "waiting", source: "hook" }));
    await h.pass(5_000);
    await h.pass(5_000);
    expect(h.dispatch.submits.filter((submit) => submit.action === "keys")).toHaveLength(1);
    expect((await h.steps(runId)).get("reply")).toMatchObject({ status: "failed", code: "KEYS_NO_EFFECT", attempt: 0 });

    // Refused: the agent pressed nothing, so the node's policy may ask again.
    const refused = await harness();
    (refused.hosts[0] as FakeHost).agentVersion = "0.1.47";
    await started(refused, retried({ choice: 2 }));
    await refused.finish(refused.dispatch.submits[0]?.id ?? "", "refused", agentResult("NOT_WAITING", { state: "idle", source: "hook" }));
    await refused.pass(5_000);
    expect(refused.dispatch.submits.filter((submit) => submit.action === "keys")).toHaveLength(2);
  });

  it("fails, and never retries, when the keys answered before the text could be typed, and says where the text goes", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const raw = answering({ choice: 2, text: "because" }) as { nodes: Json[] };
    const { runId } = await started(h, { ...raw, nodes: raw.nodes.map((node) => (node.id === "reply" ? { ...node, retry: { attempts: 2, delayMs: 1_000 } } : node)) });
    await h.finish(h.dispatch.submits[0]?.id ?? "", "failed", agentResult("KEYS_TEXT_UNWRITTEN", { state: "busy", source: "hook" }));
    await h.pass(5_000);
    const reply = (await h.steps(runId)).get("reply");
    expect(reply).toMatchObject({ status: "failed", code: "KEYS_TEXT_UNWRITTEN", attempt: 0 });
    expect(reply?.message).toContain("agent.prompt");
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("knows the same keys as the agent, and acts", () => {
    expect([...WORKFLOW_ANSWER_KEYS]).toEqual([...DISPATCH_KEYS]);
    expect(nodeActs({ type: "agent.answer", config: { choice: 1 } })).toBe(true);
  });
});

/** A pick, a prompt, a wait and what follows it: the shape every agent.wait test drives. */
function waitFlow(after: Json[] = [], edges: Array<[string, string, string?]> = [], waitNode: Json = {}): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "ask", type: "agent.prompt", config: { text: "Plan the fix" } },
      { id: "wait", type: "agent.wait", ...waitNode },
      ...after,
    ],
    [["start", "pick"], ["pick", "ask"], ["ask", "wait"], ...edges],
  );
}

/** Starts `raw` on an idle Claude session and sends its prompt; returns the run and the session to drive. */
async function prompted(h: Harness, raw: Json): Promise<{ runId: string; session: FakeSession }> {
  const session = h.hosts[0]?.sessions[0] as FakeSession;
  Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
  const { runId } = await started(h, raw);
  await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
  return { runId, session };
}

describe("[TC-PDFLOW-058] agent.wait says what the CLI asks, how its turn ended and when a person typed", () => {
  const ask = {
    kind: "question",
    text: "Which approach? token=sk-live-456",
    questions: [{ header: "Approach", text: "Which approach?", options: [{ label: "Patch" }, { label: "Rewrite", description: "Start over" }] }],
  };

  it("records them, and the next steps read nested fields of what was asked", async () => {
    const h = await harness();
    const raw = waitFlow(
      [
        { id: "check", type: "condition", config: { left: "{{ nodes.wait.output.ask.questions.0.options.1.label }}", op: "eq", right: "Rewrite" } },
        { id: "kind", type: "condition", config: { left: "{{ nodes.wait.output.ask.kind }}", op: "eq", right: "question" } },
      ],
      [["wait", "check", "waiting"], ["check", "kind", "true"]],
    );
    const { runId, session } = await prompted(h, raw);
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state: "waiting", source: "hook", profile: "claude", since: now, humanInputAt: now - 30, ask };
    await h.heartbeat();
    const steps = await h.steps(runId);
    expect(steps.get("wait")).toMatchObject({ status: "succeeded", branch: "waiting" });
    expect(steps.get("wait")?.output).toMatchObject({ state: "waiting", ask: muxActivitySchema.parse({ state: "waiting", source: "hook", ask }).ask, ended: null, humanInputAt: new Date((now - 30) * 1000).toISOString() });
    expect(steps.get("check")).toMatchObject({ status: "succeeded", branch: "true" });
    expect(steps.get("kind")).toMatchObject({ status: "succeeded", branch: "true" });
    // What the CLI asked can hold a secret: never in the audit trail.
    expect(JSON.stringify(h.audits)).not.toContain("sk-live-456");
  });

  it("records nothing asked and no typing as null", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow());
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.output).toMatchObject({ state: "idle", ask: null, ended: null, humanInputAt: null });
  });
});

describe("[TC-PDFLOW-059] a turn that did not end normally is not a success", () => {
  const settle = async (h: Harness, session: FakeSession, ended: string): Promise<void> => {
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), ended };
    await h.heartbeat();
  };

  // On Claude Code 2.1.345 a rejected plan and an Escape both end the turn without its stop
  // hook, so both reach the server as `ended: "interrupt"`.
  for (const cause of ["a rejected plan", "an Escape"]) {
    it(`fails the wait with AGENT_TURN_INTERRUPTED after ${cause}, with what the activity said`, async () => {
      const h = await harness();
      const { runId, session } = await prompted(h, waitFlow([{ id: "next", type: "delay", config: { ms: 1_000 } }], [["wait", "next", "idle"]]));
      await settle(h, session, "interrupt");
      const wait = (await h.steps(runId)).get("wait");
      expect(wait).toMatchObject({ status: "failed", code: "AGENT_TURN_INTERRUPTED" });
      expect(wait?.output).toMatchObject({ state: "idle", ended: "interrupt" });
      expect((await h.steps(runId)).get("next")).toBeUndefined();
      expect((await h.run(runId)).status).toBe("failed");
    });
  }

  it("follows the interrupted edge when the node has one, for an interrupt and for a failure", async () => {
    for (const ended of ["interrupt", "failure"]) {
      const h = await harness();
      const raw = waitFlow([{ id: "again", type: "delay", config: { ms: 1_000 } }], [["wait", "again", "interrupted"]]);
      const { runId, session } = await prompted(h, raw);
      await settle(h, session, ended);
      expect((await h.steps(runId)).get("wait"), ended).toMatchObject({ status: "succeeded", branch: "interrupted" });
    }
  });

  it("fails with AGENT_TURN_FAILED on a failure, and succeeds as before on a stop or when the CLI does not say", async () => {
    const h = await harness();
    const failed = await prompted(h, waitFlow());
    await settle(h, failed.session, "failure");
    expect((await h.steps(failed.runId)).get("wait")).toMatchObject({ status: "failed", code: "AGENT_TURN_FAILED" });

    for (const ended of ["stop", undefined]) {
      const ok = await harness();
      const { runId, session } = await prompted(ok, waitFlow());
      session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(ok.clock.now / 1000), ...(ended ? { ended } : {}) };
      await ok.heartbeat();
      expect((await ok.steps(runId)).get("wait"), String(ended)).toMatchObject({ status: "succeeded", branch: "idle" });
    }
  });

  it("reads an ending from before the wait as no ending when the run sent nothing, and one begun after it as this turn's", async () => {
    // A pick and a wait: the run sends nothing, so the wait's own start is the reference.
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "wait", type: "agent.wait" },
        { id: "next", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "pick"], ["pick", "wait"], ["wait", "next", "idle"]],
    );
    const h = await harness();
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    // Idle for an hour since a turn somebody interrupted, long before this run.
    const old = Math.floor(h.clock.now / 1000) - 3600;
    Object.assign(session, { state: "idle", profile: "claude", since: old });
    session.activity = { state: "idle", source: "hook", profile: "claude", since: old, ended: "interrupt" };
    const { runId } = await started(h, raw);
    await h.heartbeat();
    const wait = (await h.steps(runId)).get("wait");
    expect({ status: wait?.status, code: wait?.code ?? null, branch: wait?.branch }).toEqual({ status: "succeeded", code: null, branch: "idle" });
    expect(wait?.output).toMatchObject({ state: "idle", ended: null });

    // The same ending, in the second the wait began, is this turn's.
    const later = await harness();
    const busy = later.hosts[0]?.sessions[0] as FakeSession;
    Object.assign(busy, { state: "idle", profile: "claude", since: Math.floor(later.clock.now / 1000) - 3600 });
    busy.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(later.clock.now / 1000), ended: "interrupt" };
    const second = await started(later, raw);
    await later.heartbeat();
    expect((await later.steps(second.runId)).get("wait")).toMatchObject({ status: "failed", code: "AGENT_TURN_INTERRUPTED" });
  });
});

describe("[TC-PDFLOW-060] a person typing into the session is not a failure", () => {
  const typedAt = async (h: Harness, session: FakeSession, offsetSec: number): Promise<void> => {
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state: "idle", source: "hook", profile: "claude", since: now, ended: "stop", humanInputAt: now + offsetSec };
    await h.heartbeat();
  };

  it("follows the intervened edge when a person typed after the run's last send", async () => {
    const h = await harness();
    const raw = waitFlow([{ id: "look", type: "delay", config: { ms: 1_000 } }], [["wait", "look", "intervened"]]);
    const { runId, session } = await prompted(h, raw);
    await h.pass(10_000);
    await typedAt(h, session, -2);
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(wait?.output?.humanInputAt).toBe(new Date((Math.floor(h.clock.now / 1000) - 2) * 1000).toISOString());
  });

  it("acknowledges the typing it saw when it takes the edge, so the branch can send to the session again", async () => {
    // The same typing stops the lease. Taking the edge without acknowledging it left a dead end:
    // the next prompt was refused with LEASE_INTERVENED.
    const followUp = (edge: string): Json => waitFlow([{ id: "again", type: "agent.prompt", config: { text: "Go on from what you were told" } }], [["wait", "again", edge]]);
    const h = await harness();
    const { runId, session } = await prompted(h, followUp("intervened"));
    const leaseId = String((await h.steps(runId)).get("pick")?.output?.leaseId);
    await h.pass(10_000);
    const typed = Math.floor(h.clock.now / 1000) - 2;
    h.dispatch.intervened.set(leaseId, typed);
    await typedAt(h, session, -2);
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect((await h.steps(runId)).get("again")).toMatchObject({ status: "waiting", code: null });
    expect(h.dispatch.submits.map((submit) => submit.request.text)).toEqual(["Plan the fix", "Go on from what you were told"]);
    expect(h.dispatch.acknowledged).toEqual([{ leaseId, seen: new Date(typed * 1000).toISOString() }]);

    // Without the edge nothing changes: the wait succeeds on idle, the lease stays stopped.
    const plain = await harness();
    const second = await prompted(plain, followUp("idle"));
    const plainLease = String((await plain.steps(second.runId)).get("pick")?.output?.leaseId);
    await plain.pass(10_000);
    plain.dispatch.intervened.set(plainLease, Math.floor(plain.clock.now / 1000) - 2);
    await typedAt(plain, second.session, -2);
    expect((await plain.steps(second.runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(plain.dispatch.acknowledged).toEqual([]);
    expect((await plain.steps(second.runId)).get("again")).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
  });

  it("succeeds on idle as before without that edge, and does not count typing from before the send", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow());
    await h.pass(10_000);
    await typedAt(h, session, -2);
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputAt: expect.any(String) } });

    const before = await harness();
    const raw = waitFlow([{ id: "look", type: "delay", config: { ms: 1_000 } }], [["wait", "look", "intervened"]]);
    const second = await prompted(before, raw);
    await before.pass(10_000);
    // Typed 20 s ago: before the prompt went in 10 s ago.
    await typedAt(before, second.session, -20);
    expect((await before.steps(second.runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle" });
  });
});

describe("[TC-PDFLOW-641] a person who answers the CLI's own question does not stop the run (#69)", () => {
  const intervenedFlow = (): Json => waitFlow([{ id: "look", type: "delay", config: { ms: 1_000 } }], [["wait", "look", "intervened"]]);
  const settled = async (h: Harness, session: FakeSession, extra: Record<string, unknown>, state = "idle"): Promise<void> => {
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state, source: "hook", profile: "claude", since: now, ...(state === "idle" ? { ended: "stop" } : {}), ...extra } as FakeSession["activity"];
    await h.heartbeat();
  };

  it("[TC-PDFLOW-641] an answer takes no intervened branch, and the step keeps when it came", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    const answeredAt = Math.floor(h.clock.now / 1000) - 2;
    await settled(h, session, { humanAnswerAt: answeredAt });
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputAt: null, humanAnswerAt: new Date(answeredAt * 1000).toISOString() } });
  });

  it("[TC-PDFLOW-662] an answer given through pdmux's own request is the step's answer, asked of the step's session", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    const servedAt = h.clock.now - 2_000;
    const asked: unknown[][] = [];
    Object.assign(h.dispatch, {
      personAnsweredSince: async (...args: unknown[]): Promise<number | null> => {
        asked.push(args);
        return servedAt;
      },
    });
    await settled(h, session, {});
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputAt: null, humanAnswerAt: new Date(servedAt).toISOString() } });
    expect(asked.at(-1)?.[2]).toMatchObject({ backend: "tmux" });
  });

  it("[TC-PDFLOW-642] an answer from before the step's request is not kept, and typing still takes intervened", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow());
    await h.pass(10_000);
    // Answered 20 s ago: before the prompt went in 10 s ago.
    await settled(h, session, { humanAnswerAt: Math.floor(h.clock.now / 1000) - 20 });
    expect((await h.steps(runId)).get("wait")?.output).not.toHaveProperty("humanAnswerAt");

    const typed = await harness();
    const second = await prompted(typed, intervenedFlow());
    await typed.pass(10_000);
    const now = Math.floor(typed.clock.now / 1000);
    await settled(typed, second.session, { humanAnswerAt: now - 3, humanInputAt: now - 1, humanInputBy: { source: "keys" } });
    expect((await typed.steps(second.runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "intervened", output: { humanInputBy: { source: "keys" } } });
  });

  it("[TC-PDFLOW-643] a question still open takes waiting where drawn, answered or not; without the branch the wait runs into its limit", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow([{ id: "look", type: "delay", config: { ms: 1_000 } }], [["wait", "look", "waiting"]]));
    await h.pass(10_000);
    await settled(h, session, { humanAnswerAt: Math.floor(h.clock.now / 1000) - 1 }, "waiting");
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "waiting" });

    const bare = await harness();
    const second = await prompted(bare, waitFlow());
    await bare.pass(10_000);
    await settled(bare, second.session, {}, "waiting");
    // No reminder, no branch: the step keeps waiting until its limit (WAIT_TIMEOUT, read from the engine).
    expect((await bare.steps(second.runId)).get("wait")).toMatchObject({ status: "waiting", wakeKind: "session" });
  });
});

describe("[TC-PDFLOW-306] agent.wait says what a person's input was, beside when", () => {
  const intervenedFlow = (): Json => waitFlow([{ id: "look", type: "delay", config: { ms: 1_000 } }], [["wait", "look", "intervened"]]);
  const typedBy = async (h: Harness, session: FakeSession, humanInputBy: Record<string, unknown> | undefined, offsetSec = -2): Promise<void> => {
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state: "idle", source: "hook", profile: "claude", since: now, ended: "stop", humanInputAt: now + offsetSec, ...(humanInputBy ? { humanInputBy } : {}) };
    await h.heartbeat();
  };

  it("[TC-PDFLOW-306] keeps keys typed through pdmux on the intervened branch", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    await typedBy(h, session, { source: "keys" });
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(wait?.output?.humanInputBy).toEqual({ source: "keys" });
  });

  it("[TC-PDFLOW-307] keeps a prompt's tag and origin", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    await typedBy(h, session, { source: "prompt", tag: "relay-next", origin: "typed" });
    expect((await h.steps(runId)).get("wait")?.output?.humanInputBy).toEqual({ source: "prompt", tag: "relay-next", origin: "typed" });
  });

  it("[TC-PDFLOW-308] takes the branch as before from an older agent, and says null for what it was", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    await typedBy(h, session, undefined);
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(wait?.output).toMatchObject({ humanInputAt: expect.any(String), humanInputBy: null });
  });

  it("[TC-PDFLOW-309] says null with no input time, whatever else came", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow());
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), humanInputBy: { source: "keys" } };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.output).toMatchObject({ humanInputAt: null, humanInputBy: null });
  });

  it("[TC-PDFLOW-310] keeps only plain words, and nothing of a prompt", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    await typedBy(h, session, { source: "prompt", tag: "<script>", origin: "Typed By Hand", text: "ship it" });
    const output = (await h.steps(runId)).get("wait")?.output;
    expect(output?.humanInputBy).toEqual({ source: "prompt" });
    expect(JSON.stringify(output)).not.toContain("ship it");
  });

  it("[TC-PDFLOW-311] keeps it on the idle branch too, where the node has no intervened edge", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, waitFlow());
    await h.pass(10_000);
    await typedBy(h, session, { source: "keys" });
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputBy: { source: "keys" } } });
  });

  it("[TC-PDFLOW-321] a key typed into the run's tmux session takes the intervened branch", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    expect(session.tmuxId).toBeDefined();
    await h.pass(10_000);
    // What the agent reports for a person's key through a pdmux viewer on tmux, since 0.1.49.
    await typedBy(h, session, { source: "keys" }, -1);
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "intervened", output: { humanInputBy: { source: "keys" } } });
  });

  it("[TC-PDFLOW-323] a tmux session with no input time settles on idle, as one a person only looked at", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, intervenedFlow());
    await h.pass(10_000);
    session.activity = { state: "idle", source: "screen", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle", output: { humanInputAt: null, humanInputBy: null } });
  });
});

describe("[TC-PDFLOW-062] a wait counts only what the run sent to its own session", () => {
  const idleSince = (h: Harness, session: FakeSession, offsetSec: number): void => {
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) + offsetSec };
  };

  it("is not held back by a prompt the run sent to another session on the same host", async () => {
    const h = await harness();
    const [a] = h.hosts[0]?.sessions ?? [];
    Object.assign(a as FakeSession, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
    const b: FakeSession = { name: "w2", tmuxId: "$2", state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 };
    h.hosts[0]?.sessions.push(b);
    const raw = definition(
      [
        { id: "pickA", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "askA", type: "agent.prompt", config: { session: "pickA", text: "one" } },
        { id: "pickB", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "askB", type: "agent.prompt", config: { session: "pickB", text: "two" } },
        { id: "waitA", type: "agent.wait", config: { session: "pickA" } },
      ],
      [["start", "pickA"], ["pickA", "askA"], ["askA", "pickB"], ["pickB", "askB"], ["askB", "waitA"]],
    );
    const { runId } = await started(h, raw);
    // A settles 30 s after its prompt; B's prompt goes in 30 s after that.
    await h.pass(30_000);
    idleSince(h, a as FakeSession, 0);
    await h.pass(30_000);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");
    expect(h.dispatch.submits.map((submit) => submit.sessionKey)).toEqual(["$1", "$2"]);
    await h.heartbeat();
    expect((await h.steps(runId)).get("waitA")).toMatchObject({ status: "succeeded", branch: "idle" });
  });

  it("counts an answer as a send, so an idle from before the answer is not the CLI's reply to it", async () => {
    const h = await harness();
    (h.hosts[0] as FakeHost).agentVersion = "0.1.47";
    const answering = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "ask", type: "agent.prompt", config: { text: "Plan the fix" } },
        { id: "reply", type: "agent.answer", config: { choice: 1 } },
        { id: "wait", type: "agent.wait" },
      ],
      [["start", "pick"], ["pick", "ask"], ["ask", "reply"], ["reply", "wait"]],
    );
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
    const { runId } = await started(h, answering);
    // The CLI settles 30 s after the prompt; the answer goes in 30 s after that.
    await h.pass(30_000);
    idleSince(h, session, 0);
    await h.pass(30_000);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    expect(h.dispatch.submits[1]?.action).toBe("keys");
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.status).toBe("waiting");
    idleSince(h, session, 0);
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")).toMatchObject({ status: "succeeded", branch: "idle" });
  });

  // Measured on Claude Code 2.1.346: a turn went idle at 15:58:15, the next prompt was sent at
  // 15:58:15.173 and submitted at .784, and the wait after it finished at 15:58:16.052 on the old
  // idle while the new turn ran on to 16.644. `since` is whole seconds: the old idle began in the
  // second of the send. Both are ordered on the server's clock instead.
  /** A prompt sent 173 ms into a second, and the host's reading of the session received `receivedMs` after the send finished. */
  const sameSecond = async (h: Harness, raw: Json, activity: FakeSession["activity"], receivedMs: number): Promise<string> => {
    h.clock.now += 173;
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
    const { runId } = await started(h, raw);
    h.receipts.set(HOST, h.clock.now + receivedMs);
    session.activity = activity;
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    return runId;
  };
  const second = (h: Harness): number => Math.floor(h.clock.now / 1000);

  it("does not take an idle the server had before the send finished, though it began in the send's second", async () => {
    const h = await harness();
    const runId = await sameSecond(h, waitFlow(), undefined, -100);
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), ended: "stop" };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.status).toBe("waiting");
    // Nothing known of when the view arrived (after a restart, say) is not after the send either.
    h.receipts.set(HOST, null);
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.status).toBe("waiting");
    // A busy reading from before the send finished is not the new turn's work.
    h.receipts.set(HOST, h.clock.now - 100);
    session.activity = { state: "busy", source: "hook", profile: "claude", since: second(h) };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.output?.sawWork).toBeUndefined();
  });

  it("takes a turn that began and ended in the send's own second once a reading received after the send shows it idle", async () => {
    const h = await harness();
    const runId = await sameSecond(h, waitFlow(), undefined, -100);
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    session.activity = { state: "idle", source: "hook", profile: "claude", since: second(h), ended: "stop" };
    await h.heartbeat();
    expect((await h.steps(runId)).get("wait")?.status).toBe("waiting");
    await h.pass(400);
    h.receipts.set(HOST, h.clock.now);
    await h.heartbeat();
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(wait?.output).toMatchObject({ state: "idle", ended: "stop", since: second(h) });
  });

  it("holds a waiting and an interrupted reading to the same rule", async () => {
    const ask = { kind: "plan", text: "Create hello.txt", questions: [] };
    const cases: Array<{ edge: string; activity: (h: Harness) => NonNullable<FakeSession["activity"]> }> = [
      { edge: "waiting", activity: (h) => ({ state: "waiting", source: "hook", profile: "claude", since: second(h), ask }) },
      { edge: "interrupted", activity: (h) => ({ state: "idle", source: "screen", profile: "claude", since: second(h), ended: "interrupt" }) },
    ];
    for (const { edge, activity } of cases) {
      const h = await harness();
      const runId = await sameSecond(h, waitFlow([{ id: "next", type: "delay", config: { ms: 1_000 } }], [["wait", "next", edge]]), undefined, -100);
      (h.hosts[0]?.sessions[0] as FakeSession).activity = activity(h);
      await h.heartbeat();
      expect((await h.steps(runId)).get("wait")?.status, edge).toBe("waiting");
      await h.pass(400);
      h.receipts.set(HOST, h.clock.now);
      await h.heartbeat();
      expect((await h.steps(runId)).get("wait"), edge).toMatchObject({ status: "succeeded", branch: edge });
    }
  });
});

describe("[TC-PDFLOW-061] a cancel may interrupt the AI CLIs in the sessions the run held", () => {
  /** Three picks (two sessions on a current host, one on an old one), then an approval that keeps the run open. */
  const holding = (extra: Json = {}, release = false): Json => definition(
    [
      { id: "pickA", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "pickB", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "pickC", type: "session.pick", config: { want: "idle", program: "claude" } },
      ...(release ? [{ id: "letB", type: "lease.release", config: { session: "pickB" } }] : []),
      { id: "hold", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } },
    ],
    [["start", "pickA"], ["pickA", "pickB"], ["pickB", "pickC"], ...(release ? [["pickC", "letB"], ["letB", "hold"]] as Array<[string, string]> : [["pickC", "hold"]] as Array<[string, string]>)],
    extra,
  );

  const fleet = (h: Harness): void => {
    const now = Math.floor(h.clock.now / 1000) - 60;
    const host = h.hosts[0] as FakeHost;
    host.agentVersion = "0.1.47";
    host.sessions = [
      { name: "w1", tmuxId: "$1", state: "idle", profile: "claude", since: now },
      { name: "w2", tmuxId: "$2", state: "idle", profile: "claude", since: now },
    ];
    h.hosts.push({ id: HOST2, label: "old-1", online: true, tags: ["build"], agentVersion: "0.1.40", sessions: [{ name: "w1", tmuxId: "$7", state: "idle", profile: "claude", since: now }] });
  };

  const interrupts = (h: Harness) => h.dispatch.submits.filter((submit) => submit.action === "interrupt");

  it("with onCancel interrupt: cancels first, then interrupts each held session at once, without a lease, and records each answer", async () => {
    const h = await harness();
    fleet(h);
    h.dispatch.interrupts.set("$1", { status: "done", code: "ok" });
    h.dispatch.interrupts.set("$2", { status: "failed", code: "INTERRUPT_NO_EFFECT" });
    const { runId } = await started(h, holding({ onCancel: "interrupt" }));
    expect((await h.steps(runId)).get("hold")?.status).toBe("waiting");

    const view = await h.service.cancelRun(ORG, runId, OWNER);
    expect(view.status).toBe("cancelled");
    await h.engine.interruptsSettled();

    // The old agent is skipped, not sent an action it does not know.
    expect(interrupts(h).map((submit) => [submit.sessionKey, submit.leaseId, submit.request])).toEqual([
      ["$1", null, { submit: false, timeoutMs: 8_000 }],
      ["$2", null, { submit: false, timeoutMs: 8_000 }],
    ]);
    // Sent after the run let its sessions go.
    expect(h.dispatch.leasesAtInterrupt).toEqual([0, 0]);
    const run = await h.run(runId);
    expect(run.status).toBe("cancelled");
    expect(run.changes?.at(-1)).toMatchObject({
      action: "cancel",
      byId: OWNER.id,
      interrupts: [
        { hostId: HOST, sessionKey: "$1", outcome: "ok" },
        { hostId: HOST, sessionKey: "$2", outcome: "INTERRUPT_NO_EFFECT" },
        { hostId: HOST2, sessionKey: "$7", outcome: "AGENT_TOO_OLD" },
      ],
    });
    const audit = h.audits.find((entry) => entry.action === "workflow.run.interrupted");
    expect(audit?.metadata).toEqual({ runId, sessions: 3, interrupted: 1 });
  });

  it("leaves the CLIs alone by default, and the cancel's interrupt overrides the setting either way", async () => {
    const leave = await harness();
    fleet(leave);
    const plain = await started(leave, holding());
    await leave.service.cancelRun(ORG, plain.runId, OWNER);
    await leave.engine.interruptsSettled();
    expect(interrupts(leave)).toEqual([]);
    expect((await leave.run(plain.runId)).changes ?? []).toEqual([]);

    const asked = await harness();
    fleet(asked);
    asked.dispatch.interrupts.set("$1", { status: "done", code: "ok" });
    asked.dispatch.interrupts.set("$2", { status: "done", code: "ok" });
    const once = await started(asked, holding());
    await asked.service.cancelRun(ORG, once.runId, OWNER, undefined, true);
    await asked.engine.interruptsSettled();
    expect(interrupts(asked)).toHaveLength(2);

    const declined = await harness();
    fleet(declined);
    const kept = await started(declined, holding({ onCancel: "interrupt" }));
    await declined.service.cancelRun(ORG, kept.runId, OWNER, undefined, false);
    await declined.engine.interruptsSettled();
    expect(interrupts(declined)).toEqual([]);
  });

  it("never waits for an answer: the run is cancelled while the hosts are still answering, and one sent but not answered in time is SENT_UNCONFIRMED", async () => {
    const h = await harness();
    fleet(h);
    const { runId } = await started(h, holding({ onCancel: "interrupt" }));
    const view = await h.service.cancelRun(ORG, runId, OWNER);
    expect(view.status).toBe("cancelled");
    // Both asked before either answered: in parallel, each bounded.
    for (let i = 0; i < 20 && h.dispatch.waits.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.dispatch.waits.map((wait) => wait.ms)).toEqual([10_000, 10_000]);
    expect((await h.run(runId)).status).toBe("cancelled");
    // The bound runs out with both handed to the agent: withdrawing is too late, the key may
    // still be pressed, so the record does not say nothing reached the session.
    h.dispatch.answerWaits();
    await h.engine.interruptsSettled();
    expect(h.dispatch.withdrawn).toEqual([]);
    expect((await h.run(runId)).changes?.at(-1)?.interrupts?.map((entry) => entry.outcome)).toEqual(["SENT_UNCONFIRMED", "SENT_UNCONFIRMED", "AGENT_TOO_OLD"]);
  });

  it("withdraws an interrupt still queued at the bound, so it is never sent later, and records a TIMEOUT", async () => {
    // Queued behind the session's dispatch in flight: it would go when that one ends, with no
    // lease, into whatever turn a person has started since.
    const h = await harness();
    fleet(h);
    h.dispatch.queueInterrupts = true;
    const { runId } = await started(h, holding({ onCancel: "interrupt" }));
    await h.service.cancelRun(ORG, runId, OWNER);
    for (let i = 0; i < 20 && h.dispatch.waits.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    // The bound runs out with both still queued.
    h.dispatch.answerWaits();
    await h.engine.interruptsSettled();
    const sent = interrupts(h).map((submit) => submit.id);
    expect(sent.map((id) => h.dispatch.rows.get(id)?.status)).toEqual(["expired", "expired"]);
    expect(h.dispatch.withdrawn).toEqual(sent);
    expect((await h.run(runId)).changes?.at(-1)?.interrupts?.map((entry) => entry.outcome)).toEqual(["TIMEOUT", "TIMEOUT", "AGENT_TOO_OLD"]);
  });

  it("does not touch a session the run already let go, and records why nothing was sent elsewhere", async () => {
    const h = await harness();
    fleet(h);
    h.dispatch.interrupts.set("$1", { status: "failed", code: "NOT_AI_CLI" });
    const { runId } = await started(h, holding({ onCancel: "interrupt" }, true));
    expect((await h.steps(runId)).get("letB")?.status).toBe("succeeded");
    (h.hosts[1] as FakeHost).online = false;
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.engine.interruptsSettled();
    expect(interrupts(h).map((submit) => submit.sessionKey)).toEqual(["$1"]);
    expect((await h.run(runId)).changes?.at(-1)?.interrupts).toEqual([
      { hostId: HOST, sessionKey: "$1", outcome: "NOT_AI_CLI" },
      { hostId: HOST2, sessionKey: "$7", outcome: "HOST_OFFLINE" },
    ]);
  });
});

describe("[TC-PDFLOW-064] agent.judge asks the CLI once and branches on its answer", () => {
  const SECRET = "PROMPT-MARKER-7f3a";
  const choices = [
    { id: "accept", description: "The plan is sound" },
    { id: "revise", description: "The plan needs changes" },
  ];
  const flow = (config: Json = {}): Json => definition(
    [
      { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: `Review this plan ${SECRET}`, choices, ...config } },
      { id: "ok", type: "delay", config: { ms: 1_000 } },
      { id: "again", type: "delay", config: { ms: 2_000 } },
    ],
    [["start", "judge"], ["judge", "ok", "accept"], ["judge", "again", "revise"]],
  );
  /** A CLI answer, parsed by the contract's own schema. */
  const answered = (stdout: unknown, rest: Json = {}): Partial<ExecResult> =>
    execResultSchema.parse({ commandId: randomUUID(), exitCode: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), ...rest });
  const logged: string[] = [];
  const spies = () => (["log", "warn", "error", "debug"] as const).map((level) => spyOn(ProductLogger.prototype, level).mockImplementation((message: string) => { logged.push(message); }));

  it("sends exactly the documented arguments, the prompt on standard input, and takes the chosen branch", async () => {
    const h = await harness();
    const restore = spies();
    try {
      const { runId } = await started(h, flow({ model: "sonnet" }));
      expect(h.execs).toHaveLength(1);
      const sent = h.execs[0]!;
      expect(sent.command).toBe("claude");
      expect(sent.args).toEqual([
        "-p", "--output-format", "stream-json", "--verbose",
        "--json-schema", '{"type":"object","properties":{"choice":{"enum":["accept","revise"]},"reason":{"type":"string","maxLength":600}},"required":["choice","reason"],"additionalProperties":false}',
        "--permission-prompts", "none", "--no-session-persistence", "--model", "sonnet",
      ]);
      expect(sent.stdin?.startsWith(`Review this plan ${SECRET}\n\n`)).toBe(true);
      expect(sent.stdin).toContain("- accept: The plan is sound");
      expect(sent.stdin).toContain("- revise: The plan needs changes");
      expect(sent.args.join(" ")).not.toContain(SECRET);
      await h.answer(0, answered({ type: "result", is_error: false, result: "", structured_output: { choice: "revise", reason: "Step 3 is missing" }, total_cost_usd: 0.0123, duration_ms: 4100 }));
      const steps = await h.steps(runId);
      expect(steps.get("judge")).toMatchObject({ status: "succeeded", branch: "revise", output: { choice: "revise", reason: "Step 3 is missing", costUsd: 0.0123, durationMs: 4100 } });
      expect(JSON.stringify(steps.get("judge")?.output)).not.toContain(SECRET);
      expect(steps.get("again")).toBeDefined();
      expect(steps.get("ok")).toBeUndefined();
      expect(JSON.stringify(h.audits)).not.toContain(SECRET);
      // Without a model the flag is not passed at all.
      const plain = await started(h, flow());
      expect(h.execs[1]?.args).not.toContain("--model");
      expect(plain.runId).toBeTruthy();
      expect(logged.join("\n")).not.toContain(SECRET);
    } finally {
      for (const spy of restore) spy.mockRestore();
    }
  });

  it("reads a verdict from the result text when there is no structured output, and takes the whole output, not a tail", async () => {
    const h = await harness();
    const { runId } = await started(h, flow());
    const padding = "x".repeat(40_000);
    await h.answer(0, answered({ type: "result", result: JSON.stringify({ choice: "accept", reason: "Fine" }), padding, total_cost_usd: "free" }));
    expect((await h.steps(runId)).get("judge")).toMatchObject({ status: "succeeded", branch: "accept", output: { choice: "accept", costUsd: null } });
  });

  it("reads the result of a real run of Claude Code 2.1.345 (recorded 2026-12-13)", () => {
    const stdout = JSON.stringify(realJudgeResult);
    const expected = { ok: true as const, choice: "yes", reason: realJudgeResult.structured_output.reason, costUsd: 0.0058469, durationMs: 2121 };
    expect(readVerdict({ exitCode: 0, stdout }, ["yes", "no"])).toEqual(expected);
    const { structured_output: _dropped, ...withoutStructured } = realJudgeResult;
    expect(readVerdict({ exitCode: 0, stdout: JSON.stringify(withoutStructured) }, ["yes", "no"])).toEqual(expected);
  });

  it("fails with its own code when the CLI errors, exits non-zero, names a choice that is not listed, or gives no answer", async () => {
    const cases: Array<[string, Partial<ExecResult>, string]> = [
      ["is_error", answered({ is_error: true, result: "x".repeat(500) }), "JUDGE_FAILED"],
      ["non-zero exit", answered({ result: "Not signed in" }, { exitCode: 1 }), "JUDGE_FAILED"],
      ["unlisted choice", answered({ result: "", structured_output: { choice: "maybe", reason: "?" } }), "JUDGE_NO_ANSWER"],
      ["no JSON", answered("plain words"), "JUDGE_NO_ANSWER"],
    ];
    for (const [label, result, code] of cases) {
      const h = await harness();
      const { runId } = await started(h, flow());
      await h.answer(0, result);
      const judge = (await h.steps(runId)).get("judge");
      expect({ label, status: judge?.status, code: judge?.code }).toEqual({ label, status: "failed", code });
      expect(judge?.branch ?? null).toBeNull();
      if (label === "is_error") expect(judge?.message).toHaveLength(300);
      if (label === "non-zero exit") expect(judge?.message).toBe("Not signed in");
    }
    const missing = await harness();
    const { runId } = await started(missing, flow({ command: "claude-x" }));
    await missing.answer(0, answered("", { exitCode: -1, code: "COMMAND_NOT_FOUND", message: "not found in PATH" }));
    expect((await missing.steps(runId)).get("judge")).toMatchObject({ status: "failed", code: "COMMAND_NOT_FOUND" });
    expect((await missing.steps(runId)).get("judge")?.message).toContain("claude-x");
    const slow = await harness();
    const timed = await started(slow, flow());
    await slow.answer(0, answered("", { exitCode: -1, timedOut: true }));
    expect((await slow.steps(timed.runId)).get("judge")).toMatchObject({ status: "failed", code: "EXEC_TIMEOUT" });
  });

  it("refuses an old agent and a prompt that does not fit before anything is sent", async () => {
    const old = await harness();
    old.hosts[0]!.agentVersion = "0.1.46";
    const refused = await started(old, flow());
    expect((await old.steps(refused.runId)).get("judge")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(old.execs).toHaveLength(0);

    const h = await harness();
    const long = await started(h, { ...flow({ prompt: "{{ inputs.body }}".repeat(5) }), inputs: [{ key: "body", label: "Body", type: "text" }] }, { body: "y".repeat(16_000) });
    expect(16_000 * 5).toBeGreaterThan(EXEC_STDIN_MAX);
    expect((await h.steps(long.runId)).get("judge")).toMatchObject({ status: "failed", code: "JUDGE_PROMPT_TOO_LONG" });
    expect(h.execs).toHaveLength(0);
  });

  it("is held to host.exec's tier", async () => {
    const h = await harness();
    h.state.tiers.set("owner", "read");
    const refused = await started(h, flow());
    expect((await h.steps(refused.runId)).get("judge")).toMatchObject({ status: "failed", code: "TIER_INSUFFICIENT" });
    expect(h.execs).toHaveLength(0);
    expect(requiredTier({ type: "agent.judge", config: {} } as never)).toBe(requiredTier({ type: "host.exec", config: {} } as never));
  });
});

describe("[TC-PDFLOW-065] agent.judge only looks", () => {
  it("is a node that does not announce a run", () => {
    expect(nodeActs({ type: "agent.judge", config: { prompt: "p" } })).toBe(false);
    expect(nodeActs({ type: "agent.prompt", config: {} })).toBe(true);
  });
});

/**
 * A run that picks a shell, builds, tests what it built, and then asks the CLI to fix it.
 * `tests` reads the build's output, so a run that continues from it needs `build` carried.
 */
function buildAndTest(extra: Json = {}): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "build", type: "host.exec", config: { command: "make" } },
      { id: "tests", type: "host.exec", config: { command: "check", args: ["{{ nodes.build.output.stdout }}"] } },
      { id: "ask", type: "agent.prompt", config: { text: "Fix {{ inputs.issue }}" } },
    ],
    [["start", "pick"], ["pick", "build"], ["build", "tests"], ["tests", "ask"]],
    { inputs: [{ key: "issue", label: "Issue", type: "text", required: true }], ...extra },
  );
}

/** A run of `buildAndTest` that built `v1` and failed its tests. */
async function failedAtTests(h: Harness, extra: Json = {}): Promise<{ workflowId: string; runId: string }> {
  const made = await started(h, buildAndTest(extra), { issue: "the sort" });
  await h.answer(0, { exitCode: 0, stdout: "v1" });
  await h.answer(1, { exitCode: 1, stderr: "1 failed" });
  expect((await h.run(made.runId)).status).toBe("failed");
  return made;
}

describe("[TC-PDFLOW-075] a run continues an ended one from a step, carrying what finished before it", () => {
  it("carries the steps before it with their outputs, runs it and what follows, and leaves the old run as it was", async () => {
    const h = await harness();
    const { runId: oldId } = await failedAtTests(h);
    const old = await h.run(oldId);
    const oldSteps = await h.steps(oldId);
    expect(h.dispatch.leases.size, "the ended run let its session go").toBe(0);

    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    expect(view).toMatchObject({ trigger: "continue", continuedFrom: { runId: oldId, nodeId: "tests" } });
    await h.drain();
    const steps = await h.steps(view.id);
    // Carried: the rows say where they came from and keep what they returned; nothing ran again.
    expect(steps.get("pick")).toMatchObject({ status: "succeeded", carriedFromRunId: oldId });
    expect(steps.get("build")).toMatchObject({ status: "succeeded", carriedFromRunId: oldId, output: { stdout: "v1" } });
    expect(steps.get("tests")).toMatchObject({ status: "waiting", carriedFromRunId: null });
    expect(h.execs.map((exec) => [exec.command, exec.args])).toEqual([["make", []], ["check", ["v1"]], ["check", ["v1"]]]);
    // The session the old run held is held again, under a new lease the carried pick now names.
    const lease = String(steps.get("pick")?.output?.leaseId);
    expect(lease).not.toBe(String(oldSteps.get("pick")?.output?.leaseId));
    expect(h.dispatch.leases.has(lease)).toBe(true);

    await h.answer(2, { exitCode: 0 });
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    expect((await h.run(view.id)).status).toBe("succeeded");
    expect(h.dispatch.submits[0]?.request).toEqual({ text: "Fix the sort", submit: true });
    expect(h.dispatch.leases.size).toBe(0);

    // The old run is not reopened or changed; its detail links to the run that continues it.
    const after = await h.run(oldId);
    expect({ status: after.status, revision: after.revision, updatedAt: after.updatedAt }).toEqual({ status: old.status, revision: old.revision, updatedAt: old.updatedAt });
    expect((await h.steps(oldId)).size).toBe(oldSteps.size);
    expect((await h.service.getRun(ORG, oldId)).continuedBy).toEqual([{ id: view.id, nodeId: "tests", status: "succeeded", createdAt: expect.any(String) }]);
    expect((await h.service.getRun(ORG, view.id)).continuedFrom).toEqual({ runId: oldId, nodeId: "tests", createdAt: old.createdAt.toISOString() });
    expect((await h.service.getRun(ORG, view.id)).steps.filter((step) => step.carriedFromRunId === oldId).map((step) => step.nodeId).sort()).toEqual(["build", "pick"]);
  });

  it("uses the old run's definition and inputs, not the workflow's newer version", async () => {
    const h = await harness();
    const { workflowId, runId: oldId } = await failedAtTests(h);
    const changed = buildAndTest();
    ((changed.nodes as Json[])[3] as Json).config = { command: "check-v2", args: ["{{ nodes.build.output.stdout }}"] };
    await h.service.update(ORG, workflowId, OWNER, changed);
    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    await h.drain();
    expect(view.version).toBe(1);
    expect(h.execs.at(-1)?.command).toBe("check");
    expect((await h.run(view.id)).inputs).toEqual({ issue: "the sort" });
  });
});

describe("[TC-PDFLOW-076] a continue that cannot run is refused and makes nothing", () => {
  it("refuses an open run, the trigger, an unknown step, a step whose earlier steps did not finish, and a reference nothing fills", async () => {
    const h = await harness();
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count();
    const raw = buildAndTest();
    ((raw.nodes as Json[])[3] as Json).config = { command: "check", args: ["{{ nodes.build.output.version }}"] };
    const { runId: openId } = await started(h, raw, { issue: "x" });
    expect(await codeOf(h.service.continueRun(ORG, openId, OWNER, { nodeId: "build" }))).toBe("RUN_NOT_FINISHED");
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    // `tests` reads a field the build never returned: the run failed there, and continuing there cannot fill it either.
    const ended = await h.run(openId);
    expect(ended.status).toBe("failed");
    const before = await runs();

    expect(await codeOf(h.service.continueRun(ORG, openId, OWNER, { nodeId: "start" }))).toBe("NODE_IS_TRIGGER");
    expect(await codeOf(h.service.continueRun(ORG, openId, OWNER, { nodeId: "nope" }))).toBe("NODE_NOT_FOUND");
    expect(await codeOf(h.service.continueRun(ORG, openId, OWNER, { nodeId: "ask" }))).toBe("CONTINUE_NOT_READY");
    await expect(h.service.continueRun(ORG, openId, OWNER, { nodeId: "tests" })).rejects.toMatchObject({
      code: "CONTINUE_REFERENCE_UNRESOLVED",
      statusCode: 409,
      details: { path: "nodes.build.output.version" },
    });
    expect(await runs()).toBe(before);
    expect(h.dispatch.leases.size).toBe(0);
    // From the build, the reference is filled by the build it runs again.
    expect((await h.service.continueRun(ORG, openId, OWNER, { nodeId: "build" })).trigger).toBe("continue");
  });
});

describe("[TC-PDFLOW-077] a continue takes the old run's sessions again, or makes nothing", () => {
  const refused = async (h: Harness, oldId: string): Promise<unknown> => {
    try {
      await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    } catch (error: unknown) {
      if (error instanceof AppException) return { code: error.code, details: error.details };
      throw error;
    }
    return "none";
  };

  it("refuses a session that is gone, held by someone else, or typed into", async () => {
    const h = await harness();
    const { runId: oldId } = await failedAtTests(h);
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count();
    const session = h.hosts[0]?.sessions[0] as FakeSession;

    h.hosts[0]!.sessions = [];
    expect(await refused(h, oldId)).toEqual({ code: "SESSION_TAKEN", details: { nodeId: "pick", reason: "SESSION_GONE" } });
    h.hosts[0]!.sessions = [session];

    const other = await h.dispatch.lease(ORG, HOST, { sessionKey: "$1" }, null, 60_000);
    expect(await refused(h, oldId)).toEqual({ code: "SESSION_TAKEN", details: { nodeId: "pick", reason: "SESSION_LEASED" } });
    await h.dispatch.releaseLease(ORG, other.leaseId);

    // A key pressed in the second the run ended counts as after it.
    const ended = Math.floor((await h.run(oldId)).finishedAt!.getTime() / 1000);
    session.activity = { state: "shell", source: "process", humanInputAt: ended };
    expect(await refused(h, oldId)).toMatchObject({ code: "LEASE_INTERVENED", details: { nodeId: "pick", typed: [{ nodeId: "pick" }] } });
    expect(await runs()).toBe(1);
    expect(h.dispatch.leases.size).toBe(0);

    // Typing from before the run took the session is not typing into the run.
    session.activity = { state: "shell", source: "process", humanInputAt: ended - 5 };
    expect(await refused(h, oldId)).toBe("none");
    expect(await runs()).toBe(2);
  });

  it("keeps the session held while the new run waits to start, and lets it go when that run is turned down", async () => {
    const h = await harness();
    const { runId: oldId } = await started(h, buildAndTest({ requireStartApproval: true }), { issue: "the sort" });
    const [first] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, first?.stepId ?? "", OWNER, "approve");
    await h.drain();
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    await h.answer(1, { exitCode: 1 });
    expect((await h.run(oldId)).status).toBe("failed");
    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    await h.drain();
    expect((await h.run(view.id)).status).toBe("pending");
    expect(h.dispatch.leases.size).toBe(1);
    const renewed = spyOn(h.dispatch, "renewLease");
    await h.engine.sweep();
    expect(renewed, "the sweeper let a waiting run's session lapse").toHaveBeenCalled();
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "reject");
    await h.drain();
    expect((await h.run(view.id)).status).not.toBe("pending");
    expect(h.dispatch.leases.size).toBe(0);
  });
});

describe("[TC-PDFLOW-078] continuing from a step that types into a session asks first", () => {
  it("refuses without confirm, naming the session, and continues with it", async () => {
    const h = await harness();
    const { runId: oldId } = await failedAtTests(h);
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count();
    // `ask` follows `tests`, which failed: from `ask`, `tests` has not finished.
    expect(await codeOf(h.service.continueRun(ORG, oldId, OWNER, { nodeId: "ask" }))).toBe("CONTINUE_NOT_READY");
    const next = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    await h.drain();
    await h.answer(2, { exitCode: 0 });
    await h.service.cancelRun(ORG, next.id, OWNER);
    await h.drain();
    expect((await h.run(next.id)).status).toBe("cancelled");
    const before = await runs();

    expect(await h.service.continuePreview(ORG, next.id, OWNER, "ask")).toEqual({
      nodeId: "ask",
      nodeType: "agent.prompt",
      carried: ["pick", "build", "tests"],
      runs: ["ask"],
      confirm: true,
      session: { hostLabel: "build-1", sessionName: "w1" },
    });
    await expect(h.service.continueRun(ORG, next.id, OWNER, { nodeId: "ask" })).rejects.toMatchObject({
      code: "CONTINUE_CONFIRM_REQUIRED",
      details: { nodeId: "ask", nodeType: "agent.prompt", session: { hostLabel: "build-1", sessionName: "w1" } },
    });
    expect(await runs()).toBe(before);
    expect(h.dispatch.leases.size).toBe(0);
    const third = await h.service.continueRun(ORG, next.id, OWNER, { nodeId: "ask", confirm: true });
    await h.drain();
    // A step carried twice names the run it was carried from: the one this run continues.
    expect((await h.steps(third.id)).get("build")?.carriedFromRunId).toBe(next.id);
    expect(h.dispatch.submits.at(-1)?.request).toEqual({ text: "Fix the sort", submit: true });
  });
});

describe("[TC-PDFLOW-079] a continued run is an ordinary run: limits, permissions, audit and notices", () => {
  it("waits behind the workflow's run limit, and is refused to someone who may not start the workflow", async () => {
    const h = await harness();
    const { workflowId, runId: oldId } = await failedAtTests(h, { concurrency: { maxRuns: 1 } });
    // Another run holds the only slot, on another shell.
    h.hosts[0]!.sessions.push({ name: "w2", tmuxId: "$2", state: "shell" });
    const aside = await h.dispatch.lease(ORG, HOST, { sessionKey: "$1" }, null, 60_000);
    const busy = await h.service.runManual(ORG, workflowId, OWNER, { issue: "y" });
    await h.drain();
    await h.dispatch.releaseLease(ORG, aside.leaseId);
    expect((await h.run(busy.id)).status).toBe("running");
    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    await h.drain();
    expect((await h.run(view.id)).status).toBe("queued");
    await h.service.cancelRun(ORG, busy.id, OWNER);
    await h.drain();
    expect((await h.run(view.id)).status).toBe("running");

    expect(await codeOf(h.service.continueRun(ORG, oldId, MEMBER, { nodeId: "tests" }))).toBe("WORKFLOW_FORBIDDEN");
    await h.service.setEnabled(ORG, workflowId, OWNER, false);
    expect(await codeOf(h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" }))).toBe("WORKFLOW_DISABLED");
  });

  it("is audited and announced when it first acts, and uses no delivery's key", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId: oldId } = await failedAtTests(h);
    sent.length = 0;
    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "tests" });
    await h.drain();
    expect((await h.run(view.id)).deliveryId).toBeNull();
    expect(h.audits.filter((entry) => entry.action === "workflow.run.start").at(-1)?.metadata).toEqual({
      runId: view.id,
      trigger: "continue",
      version: 1,
      startedById: "owner",
      continuedFromRunId: oldId,
      continuedFromNodeId: "tests",
    });
    await Bun.sleep(20);
    // The carried build acted in the old run; this run is announced by its own first step that acts.
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started"]);
    await h.answer(2, { exitCode: 1 });
    await Bun.sleep(20);
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started", "workflow.step.failed", "workflow.run.failed"]);
  });
});

/**
 * Build, then test, on a host; a clean-up resets the host and says so when the run fails or is
 * cancelled. `reset` is the clean-up command's arguments; `entry` the clean-up's settings.
 */
function withCleanup(options: { entry?: Json; reset?: string[]; extra?: Json } = {}): Json {
  return definition(
    [
      { id: "build", type: "host.exec", config: { hostId: HOST, command: "make" } },
      { id: "tests", type: "host.exec", config: { hostId: HOST, command: "check" } },
      { id: "clean", type: "cleanup.start", config: options.entry ?? {} },
      { id: "reset", type: "host.exec", config: { hostId: HOST, command: "git", args: options.reset ?? ["reset", "{{ end.status }}", "{{ end.nodeId }}", "{{ nodes.build.output.stdout }}"] } },
      { id: "said", type: "notify", config: { title: "Reset after {{ end.status }}", message: "{{ end.code }}: {{ end.message }}" } },
    ],
    [["start", "build"], ["build", "tests"], ["clean", "reset"], ["reset", "said"]],
    options.extra ?? {},
  );
}

/** A run of `withCleanup` that built `v1` and failed its tests; its clean-up has started. */
async function failedWithCleanup(h: Harness, options: Parameters<typeof withCleanup>[0] = {}): Promise<{ workflowId: string; runId: string }> {
  const made = await started(h, withCleanup(options));
  await h.answer(0, { exitCode: 0, stdout: "v1" });
  await h.answer(1, { exitCode: 1, stderr: "1 failed" });
  return made;
}

describe("[TC-PDFLOW-083] a run's clean-up runs after it fails or is cancelled, inside the run, and leaves its end alone", () => {
  it("runs its own steps after a failure, reading how the run ended, and records its own outcome", async () => {
    const h = await harness();
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    const { runId } = await failedWithCleanup(h);
    const ended = await h.run(runId);
    expect(ended).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(ended.cleanupDeadlineAt?.getTime()).toBe(ended.finishedAt!.getTime() + 300_000);
    let steps = await h.steps(runId);
    // The entry records the end; the clean-up's command reads it and the build's output.
    expect(steps.get("clean")).toMatchObject({ status: "succeeded", cleanup: true, output: { status: "failed", code: ended.code, nodeId: "tests" } });
    expect(steps.get("reset")).toMatchObject({ status: "waiting", cleanup: true });
    expect(steps.get("tests")?.cleanup).toBe(false);
    expect(h.execs.at(-1)).toMatchObject({ command: "git", args: ["reset", "failed", "tests", "v1"] });

    await h.answer(2, { exitCode: 0 });
    const after = await h.run(runId);
    // The run's end is as it was: status, code, message and time. The clean-up has its own word.
    expect(after).toMatchObject({ status: "failed", code: ended.code, message: ended.message, cleanupStatus: "succeeded" });
    expect(after.finishedAt?.getTime()).toBe(ended.finishedAt?.getTime());
    steps = await h.steps(runId);
    expect(steps.get("said")).toMatchObject({ status: "succeeded", cleanup: true });
    expect(notes.map((note) => [note.title, note.message])).toEqual([["Reset after failed", `${ended.code}: ${ended.message}`]]);
    expect(h.audits.filter((entry) => entry.action === "workflow.run.cleanup").map((entry) => entry.metadata)).toEqual([{ runId, outcome: "succeeded" }]);

    const view = await h.service.getRun(ORG, runId);
    expect(view.cleanup).toEqual({ status: "succeeded", deadlineAt: null });
    expect(view.steps.filter((step) => step.cleanup).map((step) => step.nodeId).sort()).toEqual(["clean", "reset", "said"]);
  });

  it("never runs after a success, runs after a cancel only when asked to, and not for a run that never started", async () => {
    const h = await harness();
    const ok = await started(h, withCleanup());
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    await h.answer(1, { exitCode: 0 });
    expect(await h.run(ok.runId)).toMatchObject({ status: "succeeded", cleanupStatus: "none" });
    expect((await h.steps(ok.runId)).has("clean")).toBe(false);

    const failedOnly = await started(h, withCleanup({ entry: { when: "failed" }, reset: ["reset", "{{ end.status }}"] }));
    await h.service.cancelRun(ORG, failedOnly.runId, OWNER);
    await h.drain();
    expect(await h.run(failedOnly.runId)).toMatchObject({ status: "cancelled", cleanupStatus: "none" });

    const cancelled = await started(h, withCleanup({ entry: { when: "cancelled" }, reset: ["reset", "{{ end.status }}", "{{ end.code }}"] }));
    const before = h.execs.length;
    await h.service.cancelRun(ORG, cancelled.runId, OWNER);
    await h.drain();
    expect(await h.run(cancelled.runId)).toMatchObject({ status: "cancelled", cleanupStatus: "running" });
    expect(h.execs.slice(before).map((exec) => exec.args)).toEqual([["reset", "cancelled", "CANCELLED"]]);

    // Waiting for room behind the only run allowed, cancelled before it ever started: nothing to clean.
    const limited = await started(h, withCleanup({ extra: { concurrency: { maxRuns: 1 } } }));
    const queued = await h.service.runManual(ORG, limited.workflowId, OWNER, {});
    await h.drain();
    expect((await h.run(queued.id)).status).toBe("queued");
    await h.service.cancelRun(ORG, queued.id, OWNER);
    await h.drain();
    expect(await h.run(queued.id)).toMatchObject({ status: "cancelled", cleanupStatus: "none" });
  });
});

describe("[TC-PDFLOW-084] a clean-up that fails says so on its own, and the run's end and its notices are as before", () => {
  it("fails the clean-up, not the run again, after the run's failure was announced", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await failedWithCleanup(h);
    await Bun.sleep(20);
    // The end is announced as for any run, before the clean-up does anything.
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started", "workflow.step.failed", "workflow.run.failed"]);
    const ended = await h.run(runId);
    await h.answer(2, { exitCode: 128, stderr: "not a repository" });
    await Bun.sleep(20);
    expect(await h.run(runId)).toMatchObject({ status: "failed", code: ended.code, cleanupStatus: "failed" });
    expect((await h.steps(runId)).get("reset")).toMatchObject({ status: "failed", cleanup: true });
    expect((await h.steps(runId)).has("said")).toBe(false);
    // The failed clean-up step is told like any failed step; the run is not announced a second time.
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started", "workflow.step.failed", "workflow.run.failed", "workflow.step.failed"]);
    expect(h.audits.filter((entry) => entry.action === "workflow.run.cleanup").map((entry) => entry.metadata)).toEqual([{ runId, outcome: "failed" }]);
  });

  it("a failure branch in the clean-up is followed as in any graph", async () => {
    const h = await harness();
    const raw = withCleanup() as { nodes: Json[]; edges: Json[] };
    raw.nodes.push({ id: "fallback", type: "host.exec", position: at, config: { hostId: HOST, command: "rm", args: ["-rf", "build"] } });
    raw.edges.push({ id: "f1", from: "reset", to: "fallback", when: "failure" });
    const made = await started(h, raw);
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    await h.answer(1, { exitCode: 1 });
    await h.answer(2, { exitCode: 128 });
    expect(h.execs.at(-1)).toMatchObject({ command: "rm" });
    await h.answer(3, { exitCode: 0 });
    expect(await h.run(made.runId)).toMatchObject({ status: "failed", cleanupStatus: "succeeded" });
  });
});

describe("[TC-PDFLOW-085] a clean-up holds the run's place, has a time limit, and a person can stop it", () => {
  it("holds the workflow's only run slot until it ends", async () => {
    const h = await harness();
    const { workflowId, runId } = await failedWithCleanup(h, { extra: { concurrency: { maxRuns: 1 } } });
    const next = await h.service.runManual(ORG, workflowId, OWNER, {});
    await h.drain();
    expect((await h.run(next.id)).status, "a run started beside a clean-up").toBe("queued");
    await h.answer(2, { exitCode: 0 });
    expect((await h.run(runId)).cleanupStatus).toBe("succeeded");
    expect((await h.run(next.id)).status).toBe("running");
  });

  it("keeps its workflow from being deleted, and a schedule's tick at the limit is skipped, while it runs", async () => {
    const h = await harness();
    const raw = withCleanup({ extra: { concurrency: { maxRuns: 1 } } }) as { nodes: Json[] };
    raw.nodes[0] = { id: "start", type: "trigger.schedule", config: { cron: "*/5 * * * *" }, position: at };
    const { workflowId, runId } = await started(h, raw);
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    await h.answer(1, { exitCode: 1 });
    expect(await h.run(runId)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(await codeOf(h.service.remove(ORG, workflowId, OWNER)), "a workflow was deleted under its running clean-up").toBe("WORKFLOW_RUNNING");
    const runs = (): Promise<number> => h.db.getRepository(WorkflowRun).count({ where: { workflowId } });
    h.clock.now += 5 * 60_000;
    await h.engine.start({ workflowId, scheduled: true });
    await h.drain();
    expect(await runs(), "a tick started a run beside a clean-up at the limit").toBe(1);
    await h.answer(2, { exitCode: 0 });
    await h.service.remove(ORG, workflowId, OWNER);
  });

  it("ends as timed out at its limit, cutting the step it was on short", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await failedWithCleanup(h, { entry: { timeoutSec: 30 } });
    await h.pass(29_000);
    expect((await h.run(runId)).cleanupStatus).toBe("running");
    await h.pass(2_000);
    expect(await h.run(runId)).toMatchObject({ status: "failed", cleanupStatus: "timed-out" });
    expect((await h.steps(runId)).get("reset")).toMatchObject({ status: "cancelled", code: "CLEANUP_TIMED_OUT" });
    await Bun.sleep(20);
    expect(sent.map((notice) => notice.event).at(-1)).toBe("workflow.step.failed");
    // The command's answer, arriving late, changes nothing.
    await h.answer(2, { exitCode: 0 });
    expect((await h.run(runId)).cleanupStatus).toBe("timed-out");
    expect((await h.steps(runId)).has("said")).toBe(false);
  });

  it("is stopped by its owner or a fleet administrator, and only while it runs", async () => {
    const h = await harness();
    const { runId } = await failedWithCleanup(h);
    expect(await codeOf(h.service.stopCleanup(ORG, runId, MEMBER))).toBe("WORKFLOW_FORBIDDEN");
    const view = await h.service.stopCleanup(ORG, runId, OWNER);
    expect(view).toMatchObject({ status: "failed", cleanup: { status: "cancelled", deadlineAt: null } });
    expect((await h.steps(runId)).get("reset")).toMatchObject({ status: "cancelled", code: "CLEANUP_STOPPED" });
    expect(await codeOf(h.service.stopCleanup(ORG, runId, OWNER))).toBe("CLEANUP_NOT_RUNNING");
    await h.answer(2, { exitCode: 0 });
    expect((await h.run(runId)).cleanupStatus).toBe("cancelled");
  });
});

describe("[TC-PDFLOW-086] a clean-up survives a lost worker by the ordinary rules, and closes the run for good", () => {
  it("moves on when its advance was lost, and times out when the limit passed while nothing ran", async () => {
    const h = await harness();
    const made = await started(h, withCleanup());
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    // The worker dies once the end is written: the jobs it queued for the clean-up are lost.
    const advance = h.engine.advance.bind(h.engine);
    const lost = spyOn(h.engine, "advance").mockImplementation(async (payload) => {
      if ((payload as { cleanup?: boolean }).cleanup !== true) await advance(payload);
    });
    await h.answer(1, { exitCode: 1 });
    lost.mockRestore();
    expect(await h.run(made.runId)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(h.execs).toHaveLength(2);
    h.jobs.splice(0);
    h.clock.now += 61_000;
    await h.engine.sweep();
    await h.drain();
    // The sweeper found the clean-up with nothing in flight and moved it on, end and all.
    expect(h.execs.at(-1)).toMatchObject({ command: "git", args: ["reset", "failed", "tests", "v1"] });

    const late = await started(h, withCleanup({ entry: { timeoutSec: 60 } }));
    await h.answer(3, { exitCode: 0, stdout: "v2" });
    await h.answer(4, { exitCode: 1 });
    h.jobs.splice(0);
    h.clock.now += 120_000;
    await h.engine.sweep();
    await h.drain();
    expect(await h.run(late.runId)).toMatchObject({ status: "failed", cleanupStatus: "timed-out" });
  });

  it("is not retried in place once its clean-up ran, and is continued only after the clean-up ended, without it", async () => {
    const h = await harness();
    const { runId } = await failedWithCleanup(h);
    const tests = (await h.steps(runId)).get("tests")!;
    const revision = (await h.run(runId)).revision;
    expect(await codeOf(h.service.continueRun(ORG, runId, OWNER, { nodeId: "tests" }))).toBe("CLEANUP_RUNNING");
    await h.answer(2, { exitCode: 0 });
    expect(await codeOf(h.service.retryStep(ORG, runId, tests.id, OWNER, (await h.run(runId)).revision))).toBe("CLEANUP_RAN");
    expect(revision).toBeLessThan((await h.run(runId)).revision);

    const view = await h.service.continueRun(ORG, runId, OWNER, { nodeId: "tests" });
    await h.drain();
    const steps = await h.steps(view.id);
    expect([...steps.keys()].sort()).toEqual(["build", "start", "tests"]);
    expect(await h.run(view.id)).toMatchObject({ status: "running", cleanupStatus: "none" });
    expect(await codeOf(h.service.continueRun(ORG, runId, OWNER, { nodeId: "reset" }))).toBe("CONTINUE_FROM_CLEANUP");
  });
});

/**
 * Pick a shell, then build on its host beside a slow second branch; a failed build hands the run
 * over to a person. The workflow asks for an interrupt on cancel and has a clean-up, so a hand-over
 * can be seen to do neither.
 */
function handingOver(extra: Json = {}, slow = true): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "build", type: "host.exec", config: { command: "make" } },
      ...(slow ? [{ id: "slow", type: "host.exec", config: { hostId: HOST, command: "sleep" } }] : []),
      { id: "person", type: "handoff", config: { message: "The build stopped at {{ nodes.build.output.exitCode }}", localized: { de: { message: "Der Bau hielt bei {{ nodes.build.output.exitCode }}" } } } },
      { id: "done", type: "notify", config: { title: "Built" } },
      { id: "clean", type: "cleanup.start" },
      { id: "reset", type: "host.exec", config: { hostId: HOST, command: "git" } },
    ],
    [["start", "pick"], ["pick", "build"], ...(slow ? [["pick", "slow"]] as Array<[string, string]> : []), ["build", "person", "failure"], ["build", "done"], ["clean", "reset"]],
    { onCancel: "interrupt", ...extra },
  );
}

/** A run of `handingOver` whose build failed with exit code 2 while the slow branch still ran. */
async function handedOver(h: Harness, extra: Json = {}, slow = true): Promise<{ workflowId: string; runId: string }> {
  const made = await started(h, handingOver(extra, slow));
  const build = h.execs.findIndex((exec) => exec.command === "make");
  await h.answer(build, { exitCode: 2, stderr: "1 error" });
  return made;
}

describe("[TC-PDFLOW-090] a hand-over ends the run as handed over and leaves its sessions as they are", () => {
  it("stops the other branches, gives the session back untouched, runs no clean-up, and says which step led there", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await handedOver(h);
    await h.engine.interruptsSettled();
    await Bun.sleep(20);

    const run = await h.run(runId);
    expect(run).toMatchObject({ status: "handed-over", code: null, message: null, cleanupStatus: "none" });
    expect(run.finishedAt).not.toBeNull();
    const steps = await h.steps(runId);
    expect(steps.get("person")).toMatchObject({
      status: "succeeded",
      output: { message: "The build stopped at 2", localized: { de: { message: "Der Bau hielt bei 2" } }, from: [{ nodeId: "build", when: "failure" }] },
    });
    // The branch still running stops as on a cancel; nothing of the clean-up is made.
    expect(steps.get("slow")).toMatchObject({ status: "cancelled", code: "RUN_ENDED" });
    expect(steps.has("clean")).toBe(false);
    // The lease goes back, and the session hears nothing: no interrupt, whatever onCancel says.
    expect(h.dispatch.leases.size).toBe(0);
    expect(h.dispatch.submits.filter((submit) => submit.action === "interrupt")).toEqual([]);
    expect(h.audits.filter((entry) => entry.action === "workflow.run.handed-over").map((entry) => entry.metadata)).toEqual([{ runId, code: null }]);
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.started", "workflow.run.handed-over"]);
    // The notice names the workflow, never the message: that stays on the run's page.
    const notice = sent.at(-1);
    expect(`${notice?.title} ${notice?.message}`).not.toContain("stopped at 2");

    const view = await h.service.getRun(ORG, runId);
    expect(view.status).toBe("handed-over");
  });

  it("is reached by its own path only: a build that succeeds ends the run as a success", async () => {
    const h = await harness();
    const { runId } = await started(h, handingOver());
    await h.answer(h.execs.findIndex((exec) => exec.command === "make"), { exitCode: 0 });
    await h.answer(h.execs.findIndex((exec) => exec.command === "sleep"), { exitCode: 0 });
    expect(await h.run(runId)).toMatchObject({ status: "succeeded" });
    expect((await h.steps(runId)).has("person")).toBe(false);
  });

  it("is not itself news: a run that only looked and handed over is announced once, as handed over", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, definition(
      [{ id: "check", type: "condition", config: { left: "x", op: "eq", right: "y" } }, { id: "person", type: "handoff", config: { message: "Nothing matched" } }],
      [["start", "check"], ["check", "person", "false"]],
    ));
    await Bun.sleep(20);
    expect((await h.run(runId)).status).toBe("handed-over");
    expect(sent.map((notice) => notice.event)).toEqual(["workflow.run.handed-over"]);
  });
});

describe("[TC-PDFLOW-091] a handed-over run is not reopened in place, and is continued from a step", () => {
  it("refuses a retry and a skip, and continues from the step that led to the hand-over", async () => {
    const h = await harness();
    // Without the second branch: one cut off by the hand-over would also run in the continued run.
    const { runId } = await handedOver(h, {}, false);
    const build = (await h.steps(runId)).get("build")!;
    const revision = (await h.run(runId)).revision;
    expect(await codeOf(h.service.retryStep(ORG, runId, build.id, OWNER, revision))).toBe("RUN_HANDED_OVER");
    expect(await codeOf(h.service.skipStep(ORG, runId, build.id, OWNER, revision))).toBe("RUN_HANDED_OVER");
    expect(await h.run(runId)).toMatchObject({ status: "handed-over", revision });

    const view = await h.service.continueRun(ORG, runId, OWNER, { nodeId: "build" });
    await h.drain();
    expect(view.continuedFrom).toMatchObject({ runId, nodeId: "build" });
    const steps = await h.steps(view.id);
    // The old run's ending is not carried: only the pick comes over, and the build runs again.
    expect(steps.get("pick")?.carriedFromRunId).toBe(runId);
    expect(steps.has("person")).toBe(false);
    expect(await h.run(view.id)).toMatchObject({ status: "running" });
    expect(h.execs.at(-1)).toMatchObject({ command: "make" });
  });
});

describe("[TC-PDFLOW-092] a handed-over run has ended: its place under the limits is free, also after a lost worker", () => {
  it("lets the next queued run start", async () => {
    const h = await harness();
    const { workflowId, runId } = await started(h, handingOver({ concurrency: { maxRuns: 1 } }));
    const next = await h.service.runManual(ORG, workflowId, OWNER, {});
    await h.drain();
    expect((await h.run(next.id)).status).toBe("queued");
    await h.answer(h.execs.findIndex((exec) => exec.command === "make"), { exitCode: 2 });
    expect((await h.run(runId)).status).toBe("handed-over");
    expect((await h.run(next.id)).status, "the run behind a handed-over one did not start").toBe("running");
  });

  it("ends the run when the advance after the hand-over was lost", async () => {
    const h = await harness();
    // Nothing else in flight once the hand-over is written, so the sweeper takes the run for stalled.
    const made = await started(h, handingOver({}, false));
    const advance = h.engine.advance.bind(h.engine);
    const lost = spyOn(h.engine, "advance").mockImplementation(async (payload) => {
      // The worker dies once the hand-over's step is written: the advance after it is lost.
      if ((await h.steps(made.runId)).get("person")?.status === "succeeded") return;
      await advance(payload);
    });
    await h.answer(h.execs.findIndex((exec) => exec.command === "make"), { exitCode: 2 });
    lost.mockRestore();
    expect((await h.run(made.runId)).status).toBe("running");
    h.jobs.splice(0);
    h.clock.now += 3 * 60_000;
    await h.engine.sweep();
    await h.drain();
    expect((await h.run(made.runId)).status).toBe("handed-over");
  });
});

describe("[TC-PDFLOW-098] a run takes a default branch as it takes a drawn edge", () => {
  /** pick → build → done, and a hand-over only the defaults lead to. */
  const inheriting = (defaults?: Json): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "build", type: "host.exec", config: { command: "make" } },
        { id: "done", type: "notify", config: { title: "Built" } },
        { id: "person", type: "handoff", config: { message: "The build stopped at {{ nodes.build.output.exitCode }}" } },
      ],
      [["start", "pick"], ["pick", "build"], ["build", "done"]],
      defaults === undefined ? {} : { defaults },
    );

  it("follows every step's failure default to its target and says the run came there by it", async () => {
    const h = await harness();
    const { workflowId, runId } = await started(h, inheriting({ any: { failure: "person" } }));
    await h.answer(h.execs.findIndex((exec) => exec.command === "make"), { exitCode: 2 });
    await h.drain();
    expect((await h.run(runId)).status).toBe("handed-over");
    const steps = await h.steps(runId);
    expect(steps.get("person")).toMatchObject({ status: "succeeded", output: { message: "The build stopped at 2", from: [{ nodeId: "build", when: "failure" }] } });
    expect(steps.has("done")).toBe(false);
    // Saved and read back with its defaults: the export is the document as saved.
    expect((await h.service.definition(ORG, workflowId)).defaults).toEqual({ any: { failure: "person" } });
  });

  it("gives a wait the waiting branch of its kind's default, so a question ends the wait", async () => {
    const h = await harness();
    const raw = { ...waitFlow([{ id: "answer", type: "notify", config: { title: "It asks" } }, { id: "next", type: "notify", config: { title: "Idle" } }], [["wait", "next", "idle"]]), defaults: { kinds: { "agent.wait": { waiting: "answer" } } } };
    const { runId, session } = await prompted(h, raw);
    session.activity = { state: "waiting", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    const steps = await h.steps(runId);
    expect(steps.get("wait")).toMatchObject({ status: "succeeded", branch: "waiting" });
    // It ran: with no notifier here a notify is skipped, as on any path.
    expect(steps.get("answer")).toMatchObject({ status: "skipped", code: "NOTIFIER_UNAVAILABLE" });
    expect(steps.has("next")).toBe(false);
  });

  it("changes nothing without defaults: the same failure ends the run failed, and a question keeps the wait waiting", async () => {
    const h = await harness();
    const plain = inheriting();
    // Without a default nothing leads to the hand-over: it would be an orphan, so it goes.
    plain.nodes = (plain.nodes as Json[]).filter((node) => node.id !== "person");
    const { runId } = await started(h, plain);
    await h.answer(h.execs.findIndex((exec) => exec.command === "make"), { exitCode: 2 });
    await h.drain();
    expect((await h.run(runId)).status).toBe("failed");
    expect((await h.steps(runId)).get("build")).toMatchObject({ status: "failed" });

    const waiting = await harness();
    const { runId: waitRun, session } = await prompted(waiting, waitFlow([{ id: "next", type: "notify", config: { title: "Idle" } }], [["wait", "next", "idle"]]));
    session.activity = { state: "waiting", source: "hook", profile: "claude", since: Math.floor(waiting.clock.now / 1000) };
    await waiting.heartbeat();
    expect((await waiting.steps(waitRun)).get("wait")?.status).toBe("waiting");
  });
});

describe("[TC-PDFLOW-124] an issue step stores a well-formed answer, and a store that refuses it ends the step", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  // An issue whose title ends in half of an emoji, as text cut by a unit count would.
  const ISSUE = { number: 5, title: "Crash \ud83d", body: "ok", html_url: "https://github.com/acme/app/issues/5", labels: [], state: "open", user: { login: "octo" } };
  const tracker = async () => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify([ISSUE])), truncated: false, address: "203.0.113.1" });
  const find = (): Json => definition([{ id: "find", type: "issue.find", config: { connection: "github", project: "acme/app" } }], [["start", "find"]]);

  it("[TC-PDFLOW-124] replaces a lone surrogate in what a tracker said before it is stored", async () => {
    const h = await httpHarness([github()], tracker);
    const { runId } = await started(h, find());
    await settleHttp(h);
    await Bun.sleep(20);
    const step = (await h.steps(runId)).get("find");
    expect(step?.status).toBe("succeeded");
    expect((step?.output as { title: string }).title).toBe("Crash \ufffd");
  });

  it("[TC-PDFLOW-125] a store that throws ends the step as ISSUE_RESULT_UNSTORABLE at once, not at its deadline", async () => {
    const h = await httpHarness([github()], tracker);
    const steps = h.db.getRepository(WorkflowStep);
    const update = steps.update.bind(steps);
    let thrown = false;
    const refused = spyOn(steps, "update").mockImplementation(((criteria: unknown, patch: Record<string, unknown>) => {
      // The way PostgreSQL refuses a half pair: only the write that carries an answer fails, once.
      if (patch.output && typeof patch.output === "object" && "result" in patch.output && "output" in (patch.output as { result: object }).result && !thrown) {
        thrown = true;
        throw new Error("Unicode low surrogate must follow a high surrogate");
      }
      return update(criteria as never, patch as never);
    }) as never);
    const { runId } = await started(h, find());
    await settleHttp(h);
    await Bun.sleep(20);
    const step = (await h.steps(runId)).get("find");
    refused.mockRestore();
    expect(step).toMatchObject({ status: "failed", code: "ISSUE_RESULT_UNSTORABLE" });
    expect((await h.run(runId)).status).toBe("failed");
  });
});

describe("[TC-PDFLOW-127] a repeat group runs a pass per \"again\" and keeps every pass", () => {
  /** review: cmd → check ─(again)→ review; then done → fine, exhausted → person. */
  const looping = (extra: Json = {}, max = 3): Json =>
    definition(
      [
        { id: "review", type: "repeat", config: { max } },
        { id: "cmd", type: "host.exec", group: "review", config: { hostId: HOST, command: "make" } },
        {
          id: "check",
          type: "approval",
          group: "review",
          config: {
            title: "Good?",
            message: "Pass {{ repeat.review.pass }} of {{ repeat.review.max }}, before: {{ nodes.check.output.decision }}",
            options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }],
          },
        },
        { id: "fine", type: "notify", config: { title: "Done in {{ repeat.review.pass }}" } },
        { id: "person", type: "handoff", config: { message: "Gave up after {{ repeat.review.pass }} of {{ repeat.review.max }}" } },
      ],
      [["start", "review"], ["cmd", "check"], ["check", "review", "again"], ["review", "fine", "done"], ["review", "person", "exhausted"]],
      extra,
    );
  const rows = (h: Harness, runId: string): Promise<WorkflowStep[]> => h.db.getRepository(WorkflowStep).find({ where: { runId }, order: { pass: "ASC" } });
  /** Answers the pass's command and the approval after it. */
  async function pass(h: Harness, option: string): Promise<string> {
    await h.answer(h.execs.length - 1, { exitCode: 0 });
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, option);
    await h.drain();
    return approval?.message ?? "";
  }

  it("starts a pass at the entry per again, reads the last pass, and ends exhausted at the most passes", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    expect(await pass(h, "again")).toBe("Pass 1 of 3, before: ");
    expect(await pass(h, "again")).toBe("Pass 2 of 3, before: again");
    expect(await pass(h, "again")).toBe("Pass 3 of 3, before: again");
    expect(h.execs).toHaveLength(3);
    expect((await h.run(runId)).status).toBe("handed-over");
    const all = await rows(h, runId);
    expect(all.filter((row) => row.nodeId === "check").map((row) => [row.pass, row.status, row.branch])).toEqual([[1, "succeeded", "again"], [2, "succeeded", "again"], [3, "succeeded", "again"]]);
    expect(all.find((row) => row.nodeId === "review")).toMatchObject({ pass: 0, status: "succeeded", branch: "exhausted", output: { pass: 3, max: 3 } });
    expect(all.find((row) => row.nodeId === "person")).toMatchObject({ pass: 0, output: { message: "Gave up after 3 of 3" } });
    expect(all.some((row) => row.nodeId === "fine")).toBe(false);
    // The run's page reads each step's pass.
    const detail = await h.service.getRun(ORG, runId);
    expect(detail.steps.filter((step) => step.nodeId === "check").map((step) => step.pass).sort()).toEqual([1, 2, 3]);
    expect(detail.steps.find((step) => step.nodeId === "review")?.pass).toBe(0);
  });

  it("ends done when a pass runs its course, and the run goes on along done", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await pass(h, "again");
    await pass(h, "ok");
    expect((await h.run(runId)).status).toBe("succeeded");
    const all = await rows(h, runId);
    expect(all.find((row) => row.nodeId === "review")).toMatchObject({ status: "succeeded", branch: "done", output: { pass: 2, max: 3 } });
    expect(all.filter((row) => row.nodeId === "cmd").map((row) => row.pass)).toEqual([1, 2]);
    expect(all.some((row) => row.nodeId === "fine")).toBe(true);
    expect(all.some((row) => row.nodeId === "person")).toBe(false);
  });

  it("moves a group on whose advance was lost: a group waiting for its steps is not in flight", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await h.answer(0, { exitCode: 0 });
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "again");
    // The worker that would have advanced the run died: its advance is gone.
    await h.drain(FLOW_ADVANCE_JOB);
    h.jobs.splice(0, h.jobs.length, ...h.jobs.filter((job) => job.name !== FLOW_ADVANCE_JOB));
    expect(h.execs).toHaveLength(1);
    h.clock.now += 61_000;
    await h.engine.sweep();
    await h.drain();
    expect(h.execs).toHaveLength(2);
    expect((await rows(h, runId)).filter((row) => row.nodeId === "cmd").map((row) => row.pass)).toEqual([1, 2]);
  });

  it("reads the most passes again when the run starts the group, and refuses one out of range", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, looping());
    // The definition the engine holds, changed under it: the group still runs no more than ten.
    const version = await h.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId: workflow.id } });
    const review = (await h.engine.definitionOf(version.id)).definition.nodes.find((node) => node.id === "review");
    if (review) review.config = { max: 12 };
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    const all = await rows(h, run.id);
    expect(all.find((row) => row.nodeId === "review")).toMatchObject({ status: "failed", code: "REPEAT_MAX_INVALID" });
    expect((await h.run(run.id)).status).toBe("failed");
    expect(all.some((row) => row.nodeId === "cmd")).toBe(false);
    expect(h.execs).toHaveLength(0);
  });
});

describe("[TC-PDFLOW-128] what a pass leaves unhandled ends the group with that outcome", () => {
  /** Only a default leads to the hand-over, so it is there only with one. */
  const looping = (extra: Json = {}): Json =>
    definition(
      [
        { id: "review", type: "repeat", config: { max: 2 } },
        { id: "cmd", type: "host.exec", group: "review", config: { hostId: HOST, command: "make" } },
        { id: "check", type: "approval", group: "review", config: { title: "Good?", options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }] } },
        { id: "fine", type: "notify", config: { title: "Done" } },
        ...(extra.defaults ? [{ id: "person", type: "handoff", config: { message: "Over to you" } }] : []),
      ],
      [["start", "review"], ["cmd", "check"], ["check", "review", "again"], ["review", "fine", "done"]],
      extra,
    );
  const rows = (h: Harness, runId: string): Promise<WorkflowStep[]> => h.db.getRepository(WorkflowStep).find({ where: { runId }, order: { pass: "ASC" } });

  it("fails the group as the step inside failed, and the run with it when nothing follows", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await h.answer(0, { exitCode: 2 });
    const run = await h.run(runId);
    expect(run).toMatchObject({ status: "failed" });
    expect(run.message).toContain("review");
    const review = (await rows(h, runId)).find((row) => row.nodeId === "review");
    expect(review).toMatchObject({ status: "failed", output: { pass: 1, max: 2, nodeId: "cmd" } });
    expect(review?.message).toStartWith("cmd: ");
  });

  it("takes the workflow's failure default on the group, so one default covers steps inside", async () => {
    const h = await harness();
    const { runId } = await started(h, looping({ defaults: { any: { failure: "person" } } }));
    await h.answer(0, { exitCode: 2 });
    expect((await h.run(runId)).status).toBe("handed-over");
    expect((await rows(h, runId)).find((row) => row.nodeId === "person")?.output).toMatchObject({ from: [{ nodeId: "review", when: "failure" }] });
  });

  it("tries the step inside again, with its group under way again in the same pass", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await h.answer(0, { exitCode: 2 });
    const run = await h.run(runId);
    const all = await rows(h, runId);
    const review = all.find((row) => row.nodeId === "review") as WorkflowStep;
    const cmd = all.find((row) => row.nodeId === "cmd") as WorkflowStep;
    expect(await codeOf(h.service.retryStep(ORG, runId, review.id, OWNER, run.revision))).toBe("STEP_NOT_RETRYABLE");
    await h.service.retryStep(ORG, runId, cmd.id, OWNER, run.revision);
    await h.drain();
    expect((await rows(h, runId)).find((row) => row.nodeId === "review")).toMatchObject({ status: "waiting", code: null, output: { pass: 1, max: 2 } });
    await h.answer(1, { exitCode: 0 });
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "ok");
    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
    expect((await rows(h, runId)).filter((row) => row.nodeId === "cmd").map((row) => [row.pass, row.attempt, row.status])).toEqual([[1, 1, "succeeded"]]);
  });

  it("passes over the step inside, and the pass goes on past it", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await h.answer(0, { exitCode: 2 });
    const cmd = (await rows(h, runId)).find((row) => row.nodeId === "cmd") as WorkflowStep;
    await h.service.skipStep(ORG, runId, cmd.id, OWNER, (await h.run(runId)).revision);
    await h.drain();
    expect((await h.service.pendingApprovals(ORG, OWNER)).map((approval) => approval.nodeId)).toEqual(["check"]);
    expect((await h.run(runId)).status).toBe("running");
  });

  it("stops the group and the step under way inside it when the run is cancelled", async () => {
    const h = await harness();
    const { runId } = await started(h, looping());
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.drain();
    const all = await rows(h, runId);
    expect(all.find((row) => row.nodeId === "review")?.status).toBe("cancelled");
    expect(all.find((row) => row.nodeId === "cmd")?.status).toBe("cancelled");
  });
});

describe("[TC-PDFLOW-129] continuing from a step inside a group restarts its pass and keeps the passes before", () => {
  it("carries the run's own steps and the first pass, and starts the second at the entry", async () => {
    const h = await harness();
    const raw = definition(
      [
        { id: "review", type: "repeat", config: { max: 3 } },
        { id: "cmd", type: "host.exec", group: "review", config: { hostId: HOST, command: "make" } },
        { id: "check", type: "approval", group: "review", config: { title: "Good?", message: "Pass {{ repeat.review.pass }}, before: {{ nodes.check.output.decision }}", options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }] } },
      ],
      [["start", "review"], ["cmd", "check"], ["check", "review", "again"]],
    );
    const { runId: oldId } = await started(h, raw);
    await h.answer(0, { exitCode: 0 });
    const [first] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, first?.stepId ?? "", OWNER, "again");
    await h.drain();
    await h.answer(1, { exitCode: 2 });
    expect((await h.run(oldId)).status).toBe("failed");

    const view = await h.service.continueRun(ORG, oldId, OWNER, { nodeId: "check" });
    await h.drain();
    const rows = await h.db.getRepository(WorkflowStep).find({ where: { runId: view.id }, order: { pass: "ASC", createdAt: "ASC" } });
    expect(rows.filter((row) => row.carriedFromRunId === oldId).map((row) => `${row.nodeId}@${row.pass}`).sort()).toEqual(["check@1", "cmd@1"]);
    expect(rows.find((row) => row.nodeId === "review")).toMatchObject({ carriedFromRunId: null, status: "waiting", output: { pass: 2, max: 3 } });
    expect(h.execs).toHaveLength(3);
    await h.answer(2, { exitCode: 0 });
    const [second] = await h.service.pendingApprovals(ORG, OWNER);
    expect(second?.message).toBe("Pass 2, before: again");
  });
});

// ---------------------------------------------------------------- agent.task (#54)

/** One entry of a host's home as the fake file browser holds it. */
interface FakeFile {
  text?: string;
  dir?: boolean;
  symlink?: boolean;
  /** Bytes on disk, when it is not the text's own length. */
  size?: number;
  binary?: boolean;
  error?: string;
  truncated?: boolean;
}

/** A host's files as `AgentFilesService` answers for them: what a task's result read sees. */
class FakeFiles {
  readonly entries = new Map<string, FakeFile>();
  readonly lists: string[] = [];
  readonly reads: string[] = [];
  /** Set to make every listing fail as the service does when the host refuses. */
  refuse: AppException | null = null;

  async list(_organizationId: string, _hostId: string, path: string): Promise<FsDir> {
    this.lists.push(path);
    if (this.refuse) throw this.refuse;
    const prefix = `${path}/`;
    const entries = [...this.entries]
      .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map(([key, file]) => ({ name: key.slice(prefix.length), dir: file.dir ?? false, symlink: file.symlink ?? false, size: file.size ?? Buffer.byteLength(file.text ?? ""), modified: 0, mode: 0o644 }));
    const missing = entries.length === 0 ? "open: no such file or directory" : null;
    return { requestId: randomUUID(), path, home: "", entries, dropped: 0, truncated: false, error: missing } as FsDir;
  }

  async read(_organizationId: string, _hostId: string, path: string): Promise<FsFile> {
    this.reads.push(path);
    const file = this.entries.get(path);
    const text = file?.text ?? "";
    return {
      requestId: randomUUID(),
      path,
      lines: file?.binary ? [] : text.replace(/\n$/, "").split("\n"),
      binary: file?.binary ?? false,
      truncated: file?.truncated ?? false,
      bytes: file?.size ?? Buffer.byteLength(text),
      error: file ? (file.error ?? null) : "no such file",
    } as FsFile;
  }
}

const TASK_PROMPT = "Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of {{ task.resultPath }}";
const TASK_OUTCOMES = [{ name: "done", pattern: "^DONE\\b" }, { name: "blocked", pattern: "^BLOCKED\\b" }, { name: "review", pattern: "^REVIEW\\b" }];

function taskFlow(task: Json = {}, after: Json[] = [], edges: Array<[string, string, string?]> = [], node: Json = {}): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "task", type: "agent.task", config: { text: TASK_PROMPT, result: "line", outcomes: TASK_OUTCOMES, ...task }, ...node },
      ...after,
    ],
    [["start", "pick"], ["pick", "task"], ...edges],
  );
}

/** Starts `raw` on an idle Claude session; returns the harness, the files the task reads and the session. */
async function tasked(raw: Json, extra: Partial<EngineDependencies> = {}): Promise<{ h: Harness; files: FakeFiles; runId: string; session: FakeSession }> {
  const files = new FakeFiles();
  const h = await harness({ files, ...extra });
  const session = h.hosts[0]?.sessions[0] as FakeSession;
  Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
  const { runId } = await started(h, raw);
  return { h, files, runId, session };
}

/** The latest prompt or reminder is delivered; the CLI works on it and ends its turn as `activity` says. */
async function taskTurn(h: Harness, session: FakeSession, activity: Json = {}): Promise<void> {
  const last = h.dispatch.submits[h.dispatch.submits.length - 1];
  await h.finish(last?.id ?? "", "done");
  h.clock.now += 2_000;
  session.activity = { state: "busy", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
  await h.heartbeat();
  h.clock.now += 2_000;
  session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), ...activity };
  await h.heartbeat();
}

const resultPath = (runId: string, extra: { attempt?: number; pass?: number; node?: string } = {}): string =>
  `.cache/pdmux-tasks/${runId}/${extra.node ?? "task"}-p${extra.pass ?? 0}-a${extra.attempt ?? 0}.txt`;

const whats = (output: Json | null | undefined): string[] =>
  ((output?.actions as Array<{ what: string; outcome: string; reason?: string }> | undefined) ?? []).map((action) => `${action.what}:${action.outcome}${action.reason ? `:${action.reason}` : ""}`);

describe("[TC-PDFLOW-186] agent.task sends one prompt, waits for the turn and reads the outcome", () => {
  it("names the result file in the prompt, reads the first line and takes the outcome's branch", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({}, [{ id: "next", type: "delay", config: { ms: 1_000 } }], [["task", "next", "done"]]));
    const path = resultPath(runId);
    expect(h.dispatch.submits).toHaveLength(1);
    expect(h.dispatch.submits[0]?.request).toEqual({ text: `Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of ~/${path}`, submit: true });
    files.entries.set(path, { text: "DONE all tests pass\nmore notes\n" });
    await taskTurn(h, session);
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "done" });
    expect(task?.output).toMatchObject({ outcome: "done", value: "DONE all tests pass", path, nudges: 0, state: "idle", sessionKey: "$1" });
    expect(task?.output).not.toHaveProperty("text");
    expect(task?.output).not.toHaveProperty("phase");
    expect(whats(task?.output)).toEqual(["prompt:sent", "turn:idle", "read:done"]);
    expect((await h.steps(runId)).get("next")).toMatchObject({ status: "waiting", nodeType: "delay" });
  });

  it("keeps the file's text for later steps only when asked, cut to 4,000 characters", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ keepText: true }));
    files.entries.set(resultPath(runId), { text: `REVIEW\n${"x".repeat(5_000)}` });
    await taskTurn(h, session);
    const output = (await h.steps(runId)).get("task")?.output;
    expect(output).toMatchObject({ outcome: "review" });
    expect(String(output?.text).length).toBe(4_000);
  });

  it("without a result file it is a prompt and a wait, on the wait's branches", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ text: "Tidy the README", result: undefined, outcomes: undefined }));
    await taskTurn(h, session);
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "succeeded", branch: "idle" });
    expect(files.lists).toEqual([]);
  });

  it("fails before it sends anything when the host's agent cannot read files", async () => {
    const files = new FakeFiles();
    const h = await harness({ files });
    Object.assign(h.hosts[0]!, { capabilities: [] });
    Object.assign(h.hosts[0]!.sessions[0]!, { state: "idle", profile: "claude" });
    const { runId } = await started(h, taskFlow());
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "failed", code: "TASK_RESULT_UNSUPPORTED" });
    expect(h.dispatch.submits).toHaveLength(0);
  });
});

describe("[TC-PDFLOW-187] agent.task reminds the CLI when the turn ends without an outcome", () => {
  it("sends the reminder, waits again and takes the outcome read then", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ nudge: "Please write {{ task.resultPath }} now" }));
    const path = resultPath(runId);
    await taskTurn(h, session);
    expect(h.dispatch.submits).toHaveLength(2);
    expect(h.dispatch.submits[1]?.request).toEqual({ text: `Please write ~/${path} now`, submit: true });
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "waiting" });
    files.entries.set(path, { text: "REVIEW the migration" });
    await taskTurn(h, session);
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "review" });
    expect(task?.output).toMatchObject({ outcome: "review", nudges: 1 });
    expect(whats(task?.output)).toEqual(["prompt:sent", "turn:idle", "read:no-result:missing", "nudge:sent", "turn:idle", "read:review"]);
  });

  it("uses the default reminder, which names the file, when the node sets none", async () => {
    const { h, runId, session } = await tasked(taskFlow());
    await taskTurn(h, session);
    expect(String(h.dispatch.submits[1]?.request.text)).toContain(resultPath(runId));
  });

  it("reminds when the file names no outcome, and then follows no-result", async () => {
    const { h, files, runId, session } = await tasked(taskFlow());
    files.entries.set(resultPath(runId), { text: "maybe later" });
    await taskTurn(h, session);
    await taskTurn(h, session);
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "no-result" });
    expect(task?.output).toMatchObject({ outcome: null, reason: "no-match", value: "maybe later", nudges: 1 });
    expect(h.dispatch.submits).toHaveLength(2);
  });
});

describe("[TC-PDFLOW-188] agent.task sends no more reminders than it is told", () => {
  for (const nudges of [0, 2]) {
    it(`sends ${nudges} and then follows no-result`, async () => {
      const { h, runId, session } = await tasked(taskFlow({ nudges }));
      for (let turn = 0; turn <= nudges; turn++) await taskTurn(h, session);
      const task = (await h.steps(runId)).get("task");
      expect(task).toMatchObject({ status: "succeeded", branch: "no-result" });
      expect(task?.output).toMatchObject({ reason: "missing", nudges });
      expect(h.dispatch.submits).toHaveLength(1 + nudges);
    });
  }
});

describe("[TC-PDFLOW-189] every way of finding no result is a reason, not a failure", () => {
  const cases: Array<[string, (path: string, files: FakeFiles) => void, string, Json?]> = [
    ["no file", () => undefined, "missing"],
    ["a folder", (path, files) => files.entries.set(path, { dir: true, size: 4_096 }), "not-file"],
    ["a link", (path, files) => files.entries.set(path, { symlink: true, text: "DONE" }), "not-file"],
    ["an empty file, or a pipe", (path, files) => files.entries.set(path, { text: "" }), "empty"],
    ["a file over the cap", (path, files) => files.entries.set(path, { text: "DONE", size: 16_385 }), "too-large"],
    ["a file that grew past the cap", (path, files) => files.entries.set(path, { text: "DONE", size: 4 }), "too-large"],
    ["a file the host could not read", (path, files) => files.entries.set(path, { text: "DONE", error: "permission denied" }), "unreadable"],
    ["a binary file", (path, files) => files.entries.set(path, { text: "x", binary: true }), "not-text"],
    ["a host that refused", (_path, files) => { files.refuse = new AppException("HOST_FILES_BUSY", "Busy", 429); }, "unreadable"],
    ["JSON that is not JSON", (path, files) => files.entries.set(path.replace(/txt$/, "json"), { text: "DONE" }), "not-json", { result: "json", field: "status" }],
    ["JSON without the field", (path, files) => files.entries.set(path.replace(/txt$/, "json"), { text: '{"state":"done"}' }), "no-field", { result: "json", field: "status" }],
  ];
  for (const [name, arrange, reason, config] of cases) {
    it(`${name}: no-result, ${reason}`, async () => {
      const { h, files, runId, session } = await tasked(taskFlow({ nudges: 0, ...config }));
      arrange(resultPath(runId), files);
      // The listing is what saw a file grow: it reports a small size and the read a large one.
      if (name === "a file that grew past the cap") Object.assign(files, { read: async (...args: [string, string, string]) => ({ ...(await FakeFiles.prototype.read.apply(files, args)), bytes: 16_385 }) });
      await taskTurn(h, session);
      const task = (await h.steps(runId)).get("task");
      expect(task).toMatchObject({ status: "succeeded", branch: "no-result" });
      expect(task?.output).toMatchObject({ reason });
    });
  }

  it("keeps the cause apart from an outcome of the same name", async () => {
    const outcomes = [{ name: "empty", pattern: "^EMPTY" }];
    const named = await tasked(taskFlow({ nudges: 0, outcomes }));
    named.files.entries.set(resultPath(named.runId), { text: "EMPTY" });
    await taskTurn(named.h, named.session);
    expect(whats((await named.h.steps(named.runId)).get("task")?.output)).toEqual(["prompt:sent", "turn:idle", "read:empty"]);
    const blank = await tasked(taskFlow({ nudges: 0, outcomes }));
    blank.files.entries.set(resultPath(blank.runId), { text: "" });
    await taskTurn(blank.h, blank.session);
    expect(whats((await blank.h.steps(blank.runId)).get("task")?.output)).toEqual(["prompt:sent", "turn:idle", "read:no-result:empty"]);
  });

  it("opens no folder, link, empty entry or file over the cap", async () => {
    for (const file of [{ dir: true, size: 1 }, { symlink: true, text: "DONE" }, { text: "" }, { text: "DONE", size: 70_000 }]) {
      const { h, files, runId, session } = await tasked(taskFlow({ nudges: 0 }));
      files.entries.set(resultPath(runId), file);
      await taskTurn(h, session);
      expect(files.reads, JSON.stringify(file)).toEqual([]);
    }
  });

  it("reads up to the cap the node sets", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ nudges: 0, maxBytes: 65_536 }));
    files.entries.set(resultPath(runId), { text: "DONE", size: 40_000 });
    await taskTurn(h, session);
    expect((await h.steps(runId)).get("task")).toMatchObject({ branch: "done" });
  });
});

describe("[TC-PDFLOW-190] agent.task never reads a file an earlier attempt left", () => {
  it("names a new file when the step is tried again", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ nudges: 0 }));
    // The first attempt's prompt never went out; its file is there, written by somebody else.
    files.entries.set(resultPath(runId), { text: "DONE from before" });
    await h.finish(h.dispatch.submits[0]?.id ?? "", "expired", { code: "QUEUE_EXPIRED" });
    await h.pass(60_000);
    expect(h.dispatch.submits).toHaveLength(2);
    expect(String(h.dispatch.submits[1]?.request.text)).toContain(resultPath(runId, { attempt: 1 }));
    await taskTurn(h, session);
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ attempt: 1, branch: "no-result" });
    expect(task?.output).toMatchObject({ reason: "missing", path: resultPath(runId, { attempt: 1 }) });
    expect(files.reads).toEqual([]);
  });
});

describe("[TC-PDFLOW-191] agent.task sends no reminder while the CLI asks or after a person typed", () => {
  it("ends on waiting when the CLI asks, and reads nothing", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({}, [{ id: "ask", type: "delay", config: { ms: 1_000 } }], [["task", "ask", "waiting"]]));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    h.clock.now += 2_000;
    session.activity = { state: "waiting", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), ask: { kind: "permission", text: "Run tests?" } };
    await h.heartbeat();
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "waiting" });
    expect(task?.output).toMatchObject({ state: "waiting", outcome: null });
    expect(files.lists).toEqual([]);
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("after a person typed, reads the file but sends no reminder", async () => {
    const { h, runId, session } = await tasked(taskFlow());
    await taskTurn(h, session, { humanInputAt: Math.floor(h.clock.now / 1000) });
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "succeeded", branch: "no-result" });
    expect(task?.output).toMatchObject({ reason: "missing", nudges: 0 });
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("follows intervened when the node has it, as a wait does", async () => {
    const raw = taskFlow({}, [{ id: "person", type: "delay", config: { ms: 1_000 } }], [["task", "person", "intervened"]]);
    const { h, files, runId, session } = await tasked(raw);
    await taskTurn(h, session, { humanInputAt: Math.floor(h.clock.now / 1000) });
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(files.lists).toEqual([]);
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("fails as a wait does when the turn was interrupted", async () => {
    const { h, runId, session } = await tasked(taskFlow());
    await taskTurn(h, session, { ended: "interrupt" });
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "failed", code: "AGENT_TURN_INTERRUPTED" });
    expect(whats(task?.output)).toEqual(["prompt:sent", "turn:AGENT_TURN_INTERRUPTED"]);
    expect(h.dispatch.submits).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-192] nothing from the result file reaches an audit row, a notice or a log", () => {
  it("keeps the file's words on the step's output only", async () => {
    const SECRET = "sk-task-7781";
    const logged: string[] = [];
    const spies = (["log", "warn", "error", "debug"] as const).map((level) => spyOn(ProductLogger.prototype, level).mockImplementation((message: string) => { logged.push(message); }));
    try {
      const raw = taskFlow({ keepText: true }, [{ id: "tell", type: "notify", config: { title: "The task ended", message: "{{ nodes.task.output.outcome }}" } }], [["task", "tell", "done"]]);
      const files = new FakeFiles();
      const h = await harness({ files });
      const { sent, notices } = noticesFor(h);
      h.engine.setPorts({ notifier: notices, events: notices });
      const session = h.hosts[0]?.sessions[0] as FakeSession;
      Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
      const { runId } = await started(h, raw);
      files.entries.set(resultPath(runId), { text: `DONE ${SECRET}\nthe key is ${SECRET}` });
      await taskTurn(h, session);
      expect(JSON.stringify((await h.steps(runId)).get("task")?.output)).toContain(SECRET);
      expect((await h.steps(runId)).get("tell")).toMatchObject({ status: "succeeded" });
      expect(sent.length).toBeGreaterThan(0);
      expect(JSON.stringify(sent)).not.toContain(SECRET);
      expect(JSON.stringify(h.audits)).not.toContain(SECRET);
      expect(logged.join("\n")).not.toContain(SECRET);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("[TC-PDFLOW-193] agent.task inside a repeat group reads each pass's own file", () => {
  it("tries again on review, and the group ends done when a pass reads done", async () => {
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "tries", type: "repeat", config: { max: 3 } },
        { id: "task", type: "agent.task", group: "tries", config: { session: "pick", text: `Pass {{ repeat.tries.pass }}. ${TASK_PROMPT}`, result: "line", outcomes: TASK_OUTCOMES, nudges: 0 } },
        { id: "next", type: "delay", config: { ms: 1_000 } },
        { id: "person", type: "handoff", config: { message: "Over to you" } },
      ],
      [["start", "pick"], ["pick", "tries"], ["task", "tries", "review"], ["tries", "next", "done"], ["tries", "person", "exhausted"], ["tries", "person", "no-result"]],
    );
    const { h, files, runId, session } = await tasked(raw);
    files.entries.set(resultPath(runId, { pass: 1 }), { text: "REVIEW once more" });
    // The second pass's file is written before its prompt: only the pass's own path is read.
    files.entries.set(resultPath(runId, { pass: 2 }), { text: "DONE" });
    await taskTurn(h, session);
    expect(h.dispatch.submits).toHaveLength(2);
    expect(String(h.dispatch.submits[1]?.request.text)).toBe(`Pass 2. Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of ~/${resultPath(runId, { pass: 2 })}`);
    await taskTurn(h, session);
    const rows = await h.db.getRepository(WorkflowStep).find({ where: { runId, nodeId: "task" }, order: { pass: "ASC" } });
    expect(rows.map((row) => [row.pass, row.branch, row.output?.path])).toEqual([
      [1, "review", resultPath(runId, { pass: 1 })],
      [2, "done", resultPath(runId, { pass: 2 })],
    ]);
    expect((await h.steps(runId)).get("tries")).toMatchObject({ status: "succeeded", branch: "done" });
    expect(files.reads).toEqual([resultPath(runId, { pass: 1 }), resultPath(runId, { pass: 2 })]);
  });

  it("hands over when no pass names an outcome", async () => {
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "tries", type: "repeat", config: { max: 2 } },
        { id: "task", type: "agent.task", group: "tries", config: { session: "pick", text: TASK_PROMPT, result: "line", outcomes: TASK_OUTCOMES, nudges: 0 } },
        { id: "person", type: "handoff", config: { message: "Over to you" } },
      ],
      [["start", "pick"], ["pick", "tries"], ["task", "tries", "review"], ["tries", "person", "no-result"]],
    );
    const { h, runId, session } = await tasked(raw);
    await taskTurn(h, session);
    expect((await h.steps(runId)).get("tries")).toMatchObject({ status: "succeeded", branch: "no-result" });
    expect((await h.run(runId)).status).toBe("handed-over");
  });
});

describe("[TC-PDFLOW-635] a branch a step inside a repeat has no edge for is the group's, then the defaults'", () => {
  const pick = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
  const person = { id: "person", type: "handoff", config: { message: "Over to you" } };
  const task = { id: "task", type: "agent.task", config: { session: "pick", text: TASK_PROMPT, result: "line", outcomes: TASK_OUTCOMES, nudges: 0 } };
  const inRepeat = (edges: Array<[string, string, string?]>, extra: Json = {}): Json =>
    definition([pick, { id: "tries", type: "repeat", config: { max: 2 } }, { ...task, group: "tries" }, person], [["start", "pick"], ["pick", "tries"], ...edges], extra);
  const outside = (extra: Json): Json => definition([pick, task, person], [["start", "pick"], ["pick", "task"]], extra);
  const intervened = { status: "succeeded", branch: "intervened" };
  const read = { status: "succeeded", branch: "no-result" };
  const cases: Array<[string, Json, Json, Json | null, boolean]> = [
    ["the group's own edge, inside a repeat", inRepeat([["tries", "person", "intervened"]]), intervened, intervened, true],
    ["defaults.any, inside a repeat (the group inherits it)", inRepeat([], { defaults: { any: { intervened: "person" } } }), intervened, intervened, true],
    ["defaults.kinds for the repeat, inside a repeat", inRepeat([], { defaults: { kinds: { repeat: { intervened: "person" } } } }), intervened, intervened, true],
    ["defaults.any, outside a repeat", outside({ defaults: { any: { intervened: "person" } } }), intervened, null, true],
    ["defaults.kinds for the task, outside a repeat", outside({ defaults: { kinds: { "agent.task": { intervened: "person" } } } }), intervened, null, true],
    // A step inside takes no default of its own kind (docs §5.5): the group's defaults decide. Alone, the hand-over is
    // refused at save (ORPHAN), so the group's no-result edge leads to it here.
    ["defaults.kinds for the task, inside a repeat: no way, as before", inRepeat([["tries", "person", "no-result"]], { defaults: { kinds: { "agent.task": { intervened: "person" } } } }), read, { status: "succeeded", branch: "no-result" }, true],
    ["no way at all, inside a repeat: the result is read, as before", inRepeat([["tries", "person", "no-result"]]), read, { status: "succeeded", branch: "no-result" }, true],
  ];
  for (const [name, raw, taskRow, groupRow, handedOver] of cases) {
    it(`a person typing during the turn: ${name}`, async () => {
      const { h, runId, session } = await tasked(raw);
      await taskTurn(h, session, { humanInputAt: Math.floor(h.clock.now / 1000) });
      const steps = await h.steps(runId);
      expect(steps.get("task")).toMatchObject(taskRow);
      if (groupRow) expect(steps.get("tries")).toMatchObject(groupRow);
      expect((await h.run(runId)).status === "handed-over").toBe(handedOver);
    });
  }
});

describe("[TC-PDFLOW-194] one time limit covers the whole task", () => {
  it("defaults to an hour from the step's start, every turn and reminder inside it", async () => {
    const { h, runId } = await tasked(taskFlow());
    const task = (await h.steps(runId)).get("task");
    expect(task?.deadlineAt?.getTime()).toBe((task?.startedAt?.getTime() ?? 0) + 3_600_000);
  });

  it("fails with WAIT_TIMEOUT when the node's own limit passes during a later turn", async () => {
    const { h, runId, session } = await tasked(taskFlow({ nudges: 3 }, [], [], { timeoutMs: 120_000 }));
    await taskTurn(h, session);
    session.activity = { state: "busy", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "waiting", wakeKind: "session" });
    await h.pass(121_000);
    const task = (await h.steps(runId)).get("task");
    expect(task).toMatchObject({ status: "failed", code: "WAIT_TIMEOUT" });
    expect(task?.output).toMatchObject({ nudges: 1 });
    expect(h.dispatch.submits).toHaveLength(2);
  });

  it("sends no reminder once the limit has passed, and still takes the turn's ending", async () => {
    const { h, runId, session } = await tasked(taskFlow({ nudges: 3 }, [], [], { timeoutMs: 120_000 }));
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    session.activity = { state: "busy", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    h.clock.now += 121_000;
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "succeeded", branch: "no-result" });
    expect(h.dispatch.submits).toHaveLength(1);
  });

  it("covers a reminder still being sent", async () => {
    const { h, runId, session } = await tasked(taskFlow({ nudges: 3 }, [], [], { timeoutMs: 120_000 }));
    await taskTurn(h, session);
    expect(h.dispatch.submits).toHaveLength(2);
    await h.pass(121_000);
    expect((await h.steps(runId)).get("task")).toMatchObject({ status: "failed", code: "WAIT_TIMEOUT" });
  });
});

// ---------------------------------------------------------------- dry runs

/** Records and starts `raw` as a dry run, as the page's start does with its switch on. */
async function startedDry(h: Harness, raw: Json, inputs: Json = {}, actor: WorkflowActor = OWNER): Promise<{ workflowId: string; runId: string }> {
  const workflow = await h.service.create(ORG, actor, raw);
  const run = await h.service.runManual(ORG, workflow.id, actor, inputs, { dryRun: true });
  await h.drain();
  return { workflowId: workflow.id, runId: run.id };
}

describe("a dry run keeps its own pattern budget", () => {
  it("[TC-PDFLOW-556] the engine asks for a dry run under another key than the workflow's, and a real run under its own", async () => {
    const keys: string[] = [];
    const recording = {
      test: async (key: string) => { keys.push(key); return { ok: true as const, value: true }; },
      exec: async (key: string) => { keys.push(key); return { ok: true as const, value: true }; },
      matches: async (key: string) => { keys.push(key); return { ok: true as const, value: true }; },
      close: async () => undefined,
      stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
    } as unknown as PatternEvaluator;
    const h = await harness({ patterns: recording });
    const flow = definition(
      [{ id: "check", type: "condition", config: { left: "abc", op: "matches", right: "^a" } }],
      [["start", "check"]],
    );
    const dry = await startedDry(h, flow);
    const real = await started(h, flow);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(`dry:${dry.workflowId}`);
    expect(keys[1]).not.toMatch(/^dry:/);
    expect(dry.runId).not.toBe(real.runId);
  });
});

const notSentAudits = (h: Harness): unknown[] => h.audits.filter((entry) => entry.action === "workflow.not-sent").map((entry) => entry.metadata);

describe("[TC-PDFLOW-478] a dry run's agent.start answers none of the CLI's start questions", () => {
  const flow = (): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/issue-42" } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true },
  );

  it("[TC-PDFLOW-478] starts the same CLI in the same folder, asks the agent to judge in place of both consents, and audits nothing as accepted", async () => {
    const real = await current();
    await started(real, flow());
    const dry = await current();
    const { runId } = await startedDry(dry, flow());
    expect((await dry.run(runId)).dryRun).toBe(true);
    const request = dry.dispatch.submits[0]?.request;
    const { acceptFolderTrust: _trust, acceptBypassWarning: _warning, ...same } = real.dispatch.submits[0]?.request ?? {};
    expect(request).toEqual({ ...same, judgeStartQuestions: true });
    expect(request).not.toHaveProperty("acceptFolderTrust");
    expect(request).not.toHaveProperty("acceptBypassWarning");
    await dry.finish(dry.dispatch.submits[0]?.id ?? "", "needs-attention", {
      code: "START_WAITING",
      message: "claude started and is asking something first (a folder-trust question: a start with the consent would answer it; this one only judges, so a person answers it)",
      folderTrustFolder: "/home/u/work/issue-42",
    });
    const step = (await dry.steps(runId)).get("launch");
    expect(step).toMatchObject({ status: "needs-attention", code: "START_WAITING", output: { dryRunStart: "would-answer", folderTrustFolder: "/home/u/work/issue-42" } });
    expect(step?.output).not.toHaveProperty("trustedFolder");
    expect(step?.output).not.toHaveProperty("folderTrustAccepted");
    expect(dry.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    expect(notSentAudits(dry)).toEqual([]);
  });
});

describe("[TC-PDFLOW-522] a dry run's start sends the judge for every mode that asks before nothing, and nothing for one that asks", () => {
  it("[TC-PDFLOW-522] sends judgeStartQuestions for bypass and plan then bypass, with the empty-part note, and no consent field for a mode that asks", async () => {
    const flow = (mode: string, cwd = "~/work/issue-42"): Json => definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: mode, cwd } },
      ],
      [["start", "pick"], ["pick", "launch"]],
      { allowBypass: true, inputs: [{ key: "issue", label: "Issue", type: "string", default: "" }] },
    );
    for (const mode of ["bypass", "planBypass"]) {
      const h = await current();
      await startedDry(h, flow(mode));
      expect(h.dispatch.submits[0]?.request).toMatchObject({ permissionMode: mode, judgeStartQuestions: true });
      const held = await current();
      await startedDry(held, flow(mode, "~/work/{{ inputs.issue }}"), { issue: " " });
      expect(held.dispatch.submits[0]?.request).toMatchObject({ cwd: "~/work/ ", judgeStartQuestions: true, folderTrustHeld: true });
      expect(held.dispatch.submits[0]?.request).not.toHaveProperty("acceptFolderTrust");
    }
    for (const mode of ["default", "acceptEdits", "plan"]) {
      const h = await current();
      await startedDry(h, flow(mode));
      for (const field of ["judgeStartQuestions", "acceptFolderTrust", "acceptBypassWarning", "folderTrustHeld"]) expect(h.dispatch.submits[0]?.request).not.toHaveProperty(field);
    }
  });
});

describe("[TC-PDFLOW-523] a dry run's start says what a run would have done at the first question, and leaves it for a person", () => {
  const flow = (cwd = "~/work/issue-42"): Json => definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
      { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd } },
    ],
    [["start", "pick"], ["pick", "launch"]],
    { allowBypass: true, inputs: [{ key: "issue", label: "Issue", type: "string", default: "" }] },
  );
  const judged = async (result: Json, raw: Json = flow(), inputs: Json = {}): Promise<Record<string, unknown>> => {
    const h = await current();
    const { runId } = await startedDry(h, raw, inputs);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first", ...result });
    const step = (await h.steps(runId)).get("launch");
    expect(step).toMatchObject({ status: "needs-attention", code: "START_WAITING" });
    expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    return (step?.output ?? {}) as Record<string, unknown>;
  };

  it("[TC-PDFLOW-523] would answer the folder, or the warning", async () => {
    expect(await judged({ folderTrustFolder: "/home/u/work/issue-42" })).toMatchObject({ dryRunStart: "would-answer", folderTrustFolder: "/home/u/work/issue-42" });
    const warning = await judged({ bypassWarningWouldAccept: true });
    expect(warning).toMatchObject({ dryRunStart: "would-answer" });
    expect(warning).not.toHaveProperty("folderTrustFolder");
  });

  it("[TC-PDFLOW-523] would wait, with why: what the folder declares, below it, home, a look that stopped, an empty part", async () => {
    expect(await judged({ folderTrustFolder: "/w", folderTrustDeclares: ["mcp"] })).toMatchObject({ dryRunStart: "would-wait", folderTrustFolder: "/w", folderTrustDeclares: ["mcp"] });
    expect(await judged({ folderTrustFolder: "/w", folderTrustDeclares: ["settings"], folderTrustWhy: "below" })).toMatchObject({ dryRunStart: "would-wait", folderTrustWhy: "below" });
    expect(await judged({ folderTrustFolder: "/home/u", folderTrustWhy: "home" })).toMatchObject({ dryRunStart: "would-wait", folderTrustWhy: "home" });
    expect(await judged({ folderTrustWhy: "unlooked" })).toMatchObject({ dryRunStart: "would-wait", folderTrustWhy: "unlooked" });
    // [TC-PDFLOW-591] Another user can change the folder: the word as the service keeps it.
    expect(await judged({ folderTrustFolder: "/srv/w", folderTrustWhy: knownWhy("shared") })).toMatchObject({ dryRunStart: "would-wait", folderTrustWhy: "shared" });
    expect(await judged({ folderTrustFolder: "/w", folderTrustWhy: "other" })).toMatchObject({ dryRunStart: "would-wait", folderTrustWhy: "other" });
    // The agent would answer, and a run would not: the step's folder had an empty part.
    expect(await judged({ folderTrustFolder: "/home/u/work" }, flow("~/work/{{ inputs.issue }}"), { issue: " " })).toMatchObject({ dryRunStart: "would-wait", folderTrustHeld: true });
  });
});

describe("[TC-PDFLOW-524] a dry run's start whose agent does not know the judge says it could not tell", () => {
  it("[TC-PDFLOW-524] an agent that stops at the first question with nothing more to say: could not tell, and nothing accepted", async () => {
    const flow = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude", model: "haiku", permissionMode: "bypass", cwd: "~/work/issue-42" } },
      ],
      [["start", "pick"], ["pick", "launch"]],
      { allowBypass: true },
    );
    const h = await current();
    const { runId } = await startedDry(h, flow);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
    const output = (await h.steps(runId)).get("launch")?.output ?? {};
    expect(output).toMatchObject({ dryRunStart: "could-not-tell" });
    expect(output).not.toHaveProperty("folderTrustFolder");
    expect(h.audits.filter((entry) => entry.action.endsWith("-accepted"))).toEqual([]);
    // A real run's start that waits says nothing about a dry run.
    const real = await current();
    const second = await started(real, flow);
    await real.finish(real.dispatch.submits[0]?.id ?? "", "needs-attention", { code: "START_WAITING", message: "claude started and is asking something first" });
    expect((await real.steps(second.runId)).get("launch")?.output ?? {}).not.toHaveProperty("dryRunStart");
  });
});

describe("[TC-PDFLOW-261] a dry run's http.request records a write and sends only what reads", () => {
  const servers: Array<{ stop: () => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
  });

  const calls = (): Json =>
    definition(
      [
        { id: "post", type: "http.request", config: { connection: "tracker", method: "POST", path: "/issues/{{ inputs.title }}", body: { title: "{{ inputs.title }}", n: 1 } } },
        { id: "get", type: "http.request", config: { connection: "tracker", method: "GET", path: "/issues" } },
        { id: "check", type: "condition", config: { left: "{{ nodes.post.output.status }}", op: "eq", right: "201" } },
      ],
      [["start", "post"], ["post", "get"], ["get", "check"]],
      { inputs: [{ key: "title", label: "Title", type: "string", default: "x" }] },
    );

  // HEAD is sent too (`DRY_RUN_SENT_METHODS`, dry-run.spec.ts), but no workflow step sends one.
  it("holds the POST back with what it would send, sends the GET, and a later step reads no status", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", `${tracker.url}/api`)]);
    const { runId, workflowId } = await startedDry(h, calls(), { title: "x" });
    for (let round = 0; round < 4; round++) await settleHttp(h);
    expect(tracker.hits.map((hit) => hit.method)).toEqual(["GET"]);
    const steps = await h.steps(runId);
    // The fields a real answer has, empty; `sent: false`; what would have gone, rendered.
    expect(steps.get("post")).toMatchObject({ status: "succeeded", code: null });
    expect(steps.get("post")?.output).toEqual({
      connection: "tracker",
      method: "POST",
      path: "/api/issues/x",
      status: null,
      headers: {},
      bytes: 0,
      truncated: false,
      text: "",
      sent: false,
      wouldSend: { kind: "http", method: "POST", path: "/api/issues/x", body: '{"title":"x","n":1}' },
    });
    expect(steps.get("get")?.output).toMatchObject({ method: "GET", status: 200, json: { ok: true, id: 7 } });
    expect(steps.get("get")?.output).not.toHaveProperty("sent");
    // ⚠ NO STATUS TO BRANCH ON: it reads as empty text, so `eq 201` is false.
    expect(steps.get("check")).toMatchObject({ status: "succeeded", branch: "false", output: { result: false } });
    expect((await h.run(runId)).status).toBe("succeeded");
    // Audited as not sent, by kind and method only; the reads are audited as requests.
    expect(notSentAudits(h)).toEqual([{ workflowId, nodeId: "post", kind: "http", method: "POST" }]);
    expect(h.audits.filter((entry) => entry.action === "workflow.http").map((entry) => entry.metadata?.method)).toEqual(["GET"]);
    expect(h.audits.find((entry) => entry.action === "workflow.run.start")?.metadata).toMatchObject({ dryRun: true });
    // Never the connection's credential, its address or a body in what is kept or audited.
    const kept = JSON.stringify([...steps.values()].map((step) => step.output));
    expect(kept).not.toContain("s3cret");
    expect(kept).not.toContain(tracker.url);
    expect(JSON.stringify(h.audits)).not.toContain("title");
  });

  it("holds back PUT, PATCH and DELETE as it does POST, whatever case the method is in", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", tracker.url, { methods: ["PUT", "PATCH", "DELETE"] })]);
    const writes = definition(
      [
        { id: "put", type: "http.request", config: { connection: "tracker", method: "PUT", path: "/a", body: { a: 1 } } },
        { id: "patch", type: "http.request", config: { connection: "tracker", method: "PATCH", path: "/b", body: { b: 2 } } },
        { id: "delete", type: "http.request", config: { connection: "tracker", method: "DELETE", path: "/c" } },
      ],
      [["start", "put"], ["put", "patch"], ["patch", "delete"]],
    );
    const { runId } = await startedDry(h, writes);
    for (let round = 0; round < 4; round++) await settleHttp(h);
    expect(tracker.hits).toEqual([]);
    const steps = await h.steps(runId);
    expect(["put", "patch", "delete"].map((id) => steps.get(id)?.output?.wouldSend)).toEqual([
      { kind: "http", method: "PUT", path: "/a", body: '{"a":1}' },
      { kind: "http", method: "PATCH", path: "/b", body: '{"b":2}' },
      { kind: "http", method: "DELETE", path: "/c" },
    ]);
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-262] a dry run's issue.update records the change and the tracker is only read", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  const ISSUE = { number: 5, title: "Crash on save", body: "Steps", html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" } };
  const queue = (): Json =>
    definition(
      [
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", labels: ["ready"] } },
        { id: "claim", type: "issue.update", config: { connection: "github", issue: "{{ nodes.find.output.key }}", addLabels: ["working"], removeLabels: ["ready"], assignee: "@me", status: "closed", comment: "Taking {{ nodes.find.output.title }}" } },
      ],
      [["start", "find"], ["find", "claim", "found"]],
    );

  it("finds as the tracker answers, changes nothing, and the step says what it would have changed", async () => {
    const sent: string[] = [];
    const h = await httpHarness([github()], async (request) => {
      sent.push(request.method);
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(request.method === "GET" ? [ISSUE] : {})), truncated: false, address: "203.0.113.1" };
    });
    const { runId, workflowId } = await startedDry(h, queue());
    for (let round = 0; round < 3; round++) await settleHttp(h);
    expect(sent).toEqual(["GET"]);
    const steps = await h.steps(runId);
    expect(steps.get("find")).toMatchObject({ status: "succeeded", branch: "found", output: { key: "acme/app#5" } });
    expect(steps.get("claim")?.status).toBe("succeeded");
    expect(steps.get("claim")?.output).toEqual({
      key: "acme/app#5",
      url: null,
      added: [],
      removed: [],
      assignee: null,
      status: null,
      comment: null,
      sent: false,
      // The assignee as the step names it: `@me` is not looked up, since that is the account the change would have gone as.
      wouldSend: { kind: "issue", key: "acme/app#5", addLabels: ["working"], removeLabels: ["ready"], assignee: "@me", status: "closed", comment: "Taking Crash on save" },
    });
    expect(notSentAudits(h)).toEqual([{ workflowId, nodeId: "claim", kind: "issue" }]);
    expect(h.audits.filter((entry) => entry.action === "workflow.issue").map((entry) => entry.metadata?.operation)).toEqual(["find"]);
    expect(JSON.stringify(h.audits)).not.toContain("Crash on save");
    expect(JSON.stringify(steps.get("claim")?.output)).not.toContain("s3cret");
  });

  it("still sends Jira's search, which is a POST that reads", async () => {
    const sent: string[] = [];
    const jira = connection("jira", "https://acme.atlassian.net", { methods: ["GET", "POST", "PUT"], kind: "jira", internal: false, deployment: "cloud" });
    const h = await httpHarness([jira], async (request) => {
      sent.push(`${request.method} ${request.url.pathname}`);
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"issues":[]}'), truncated: false, address: "203.0.113.1" };
    });
    const { runId } = await startedDry(h, definition([{ id: "find", type: "issue.find", config: { connection: "jira", project: "APP" } }], [["start", "find"]]));
    await settleHttp(h);
    expect(sent).toEqual(["POST /rest/api/3/search/jql"]);
    expect((await h.steps(runId)).get("find")).toMatchObject({ status: "succeeded", branch: "none" });
  });
});

describe("[TC-PDFLOW-263] a dry run's notify records the notice and sends none", () => {
  it("holds the notice back and keeps its words on the step, not in the audit", async () => {
    const h = await harness();
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    const flow = definition([{ id: "said", type: "notify", config: { title: "Deploy {{ inputs.name }}", message: "It is {{ inputs.name }}", level: "warning" } }], [["start", "said"]], {
      inputs: [{ key: "name", label: "Name", type: "string", default: "v1" }],
    });
    const { runId, workflowId } = await startedDry(h, flow, { name: "v2" });
    expect(notes).toEqual([]);
    expect((await h.steps(runId)).get("said")).toMatchObject({
      status: "succeeded",
      output: { title: "Deploy v2", sent: false, wouldSend: { kind: "notify", title: "Deploy v2", message: "It is v2", level: "warning" } },
    });
    expect(notSentAudits(h)).toEqual([{ workflowId, nodeId: "said", kind: "notify" }]);
    expect(JSON.stringify(h.audits)).not.toContain("Deploy v2");
    // No notifier on the server: a dry run skips it as a real run does.
    const bare = await harness();
    const skipped = await startedDry(bare, flow);
    expect((await bare.steps(skipped.runId)).get("said")).toMatchObject({ status: "skipped", code: "NOTIFIER_UNAVAILABLE" });
  });
});

describe("[TC-PDFLOW-264] what a dry run keeps is cut as a real answer is, on whole characters", () => {
  it("cuts a long body at the answer's limit without splitting an emoji, and says it was cut", async () => {
    const h = await harness();
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    // 16 Ki characters kept, and the last of them is an emoji: a cut in UTF-16 units would split it.
    const flow = definition([{ id: "said", type: "notify", config: { title: "t", message: "{{ inputs.text }}{{ inputs.text }}{{ inputs.end }}" } }], [["start", "said"]], {
      inputs: [
        { key: "text", label: "Text", type: "text", default: "" },
        { key: "end", label: "End", type: "string", default: "" },
      ],
    });
    const { runId } = await startedDry(h, flow, { text: "a".repeat(8_000), end: `${"b".repeat(16 * 1024 - 16_001)}\u{1F680}tail` });
    const kept = (await h.steps(runId)).get("said")?.output?.wouldSend as { message: string; truncated?: boolean };
    expect([...kept.message]).toHaveLength(16 * 1024);
    expect(kept.message.endsWith("b\u{1F680}")).toBe(true);
    expect(kept.truncated).toBe(true);
    expect(notes).toEqual([]);
  });
});

describe("[TC-PDFLOW-265] only a person or a key starting by hand starts a dry run", () => {
  it("refuses a dry run to a schedule, a webhook and an event, and a webhook's body cannot ask for one", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]));
    const stored = await h.db.getRepository(Workflow).findOneByOrFail({ id: workflow.id });
    for (const trigger of ["schedule", "webhook", "event", "continue"] as const) {
      const attempt = h.engine.createRun({ workflow: stored, trigger, inputs: {}, triggerData: null, deliveryId: null, startedBy: null, dryRun: true });
      expect(await codeOf(attempt), trigger).toBe("DRY_RUN_MANUAL_ONLY");
    }
    expect(await h.db.getRepository(WorkflowRun).count()).toBe(0);

    const hook = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (hook.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: at };
    const hooked = await h.service.create(ORG, OWNER, hook);
    const { token } = await h.service.rotateWebhook(ORG, hooked.id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers(), '{"dryRun":true}', async () => true);
    expect(run.dryRun).toBe(false);
  });
});

describe("[TC-PDFLOW-266] a dry run stays dry when it is continued and in its clean-up", () => {
  it("continues a dry run as a dry run, and an ordinary one as an ordinary one", async () => {
    const h = await harness();
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    const flow = definition(
      [
        { id: "build", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "said", type: "notify", config: { title: "Built" } },
      ],
      [["start", "build"], ["build", "said"]],
    );
    const dry = await startedDry(h, flow);
    await h.answer(0, { exitCode: 1, stderr: "broke" });
    expect((await h.run(dry.runId)).status).toBe("failed");
    const next = await h.service.continueRun(ORG, dry.runId, OWNER, { nodeId: "build" });
    expect(next.dryRun).toBe(true);
    await h.drain();
    await h.answer(1, { exitCode: 0 });
    expect((await h.run(next.id)).dryRun).toBe(true);
    expect((await h.steps(next.id)).get("said")?.output).toMatchObject({ sent: false });
    expect(notes).toEqual([]);

    const plain = await started(h, flow);
    await h.answer(2, { exitCode: 1 });
    const again = await h.service.continueRun(ORG, plain.runId, OWNER, { nodeId: "build" });
    expect(again.dryRun).toBeUndefined();
    expect((await h.run(again.id)).dryRun).toBe(false);
  });

  it("runs a dry run's clean-up dry", async () => {
    const h = await harness();
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    const made = await startedDry(h, withCleanup());
    await h.answer(0, { exitCode: 0, stdout: "v1" });
    await h.answer(1, { exitCode: 1, stderr: "1 failed" });
    await h.answer(2, { exitCode: 0 });
    const steps = await h.steps(made.runId);
    expect(steps.get("said")).toMatchObject({ status: "succeeded", cleanup: true, output: { sent: false, wouldSend: { kind: "notify" } } });
    expect(notes).toEqual([]);
    expect(await h.run(made.runId)).toMatchObject({ status: "failed", cleanupStatus: "succeeded", dryRun: true });
  });
});

describe("[TC-PDFLOW-267] a run's dry state never changes once it is recorded", () => {
  it("is left out of every write: a stray update, a person's edit and a key's edit", async () => {
    const h = await harness();
    const flow = definition(
      [
        { id: "later", type: "delay", config: { ms: 60_000 } },
        { id: "said", type: "notify", config: { title: "Done" } },
      ],
      [["start", "later"], ["later", "said"]],
    );
    const dry = await startedDry(h, flow);
    const runs = h.db.getRepository(WorkflowRun);
    // An update naming only the dry state has nothing left to write, and TypeORM refuses it.
    await expect(runs.update({ id: dry.runId }, { dryRun: false })).rejects.toThrow("update values are not defined");
    await runs.update({ id: dry.runId }, { dryRun: false, message: "stray" });
    expect(await h.run(dry.runId)).toMatchObject({ dryRun: true, message: "stray" });
    const before = await h.run(dry.runId);
    const edit = { revision: before.revision, action: "update" as const, nodeId: "said", node: { config: { title: "Changed" } }, dryRun: false };
    await h.service.editRun(ORG, dry.runId, OWNER, edit);
    const key: WorkflowActor = { ...OWNER, viaKey: { id: "key-1", name: "ci" } };
    await h.service.editRun(ORG, dry.runId, key, { ...edit, revision: (await h.run(dry.runId)).revision, node: { config: { title: "Again" } } });
    expect((await h.run(dry.runId)).dryRun).toBe(true);

    const plain = await started(h, flow);
    await runs.update({ id: plain.runId }, { dryRun: true, message: "stray" });
    expect((await h.run(plain.runId)).dryRun).toBe(false);
  });
});

describe("[TC-PDFLOW-268] an ordinary run is as it was before dry runs", () => {
  const servers: Array<{ stop: () => void }> = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
  });

  it("sends every write and leaves no trace of a dry run on its rows, its view or its audit", async () => {
    const tracker = receiver();
    servers.push(tracker);
    const h = await httpHarness([connection("tracker", tracker.url)]);
    const notes: WorkflowNotice[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { notes.push(notice); } } });
    const flow = definition(
      [
        { id: "post", type: "http.request", config: { connection: "tracker", method: "POST", path: "/x", body: { a: 1 } } },
        { id: "said", type: "notify", config: { title: "Sent" } },
      ],
      [["start", "post"], ["post", "said"]],
    );
    const { runId } = await started(h, flow);
    for (let round = 0; round < 3; round++) await settleHttp(h);
    expect(tracker.hits.map((hit) => hit.method)).toEqual(["POST"]);
    expect(notes).toHaveLength(1);
    const steps = await h.steps(runId);
    expect(steps.get("said")?.output).toEqual({ title: "Sent" });
    expect(steps.get("post")?.output).toEqual({ connection: "tracker", method: "POST", path: "/x", status: 200, headers: { "content-type": "application/json;charset=utf-8", "content-length": "18" }, bytes: 18, truncated: false, json: { ok: true, id: 7 } });
    const view = await h.service.getRun(ORG, runId);
    const traces = JSON.stringify({ view, audits: h.audits, steps: [...steps.values()].map((step) => step.output) });
    for (const word of ["dryRun", "wouldSend", "not-sent", '"sent"']) expect(traces, word).not.toContain(word);
  });
});

// ---------------------------------------------------------------- grants

/** A signed-in person on the run's page: the one way an answer that grants is chosen. */
const PERSON: WorkflowActor = { ...OWNER, person: true };

/**
 * The fake dispatch keeps its leases in a map; a grant lives on the lease's slot row, so here
 * each lease also takes its row, as the real one does (`SessionDispatchService.lease`).
 */
async function grantHarness(extra: Partial<EngineDependencies> = {}): Promise<Harness & { slots: AutomationSlots; ended: AuditEntry[] }> {
  const ended: AuditEntry[] = [];
  let slots: AutomationSlots | null = null;
  const h = await harness(extra);
  slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now, (entry) => { ended.push(entry); });
  const real = slots;
  // The engine and the fake read and release rows through the same store.
  (h.engine as unknown as { deps: EngineDependencies }).deps.slots = real;
  (h.dispatch as unknown as { slots: AutomationSlots }).slots = real;
  const lease = h.dispatch.lease.bind(h.dispatch);
  h.dispatch.lease = async (organizationId, hostId, target, caller, ttlMs, runId) => {
    const view = await lease(organizationId, hostId, target, caller, ttlMs, runId);
    await real.claim([{ resource: `lease:${hostId}/tmux/${target.sessionKey}`, organizationId, hostId, kind: "lease", holderId: view.leaseId, ownerId: "owner", runId: runId ?? null, expiresAt: new Date(view.expiresAt) }]);
    return view;
  };
  h.dispatch.setRunTags = async (organizationId, leaseId, runId, tags) => {
    const row = await real.byHolder(leaseId, "lease");
    return row !== null && row.organizationId === organizationId && row.runId === runId && (await real.setRunTags(leaseId, runId, tags));
  };
  return Object.assign(h, { slots: real, ended });
}

/** pick → ask (grants on `ship`) → release. */
function granting(options: Json[] = [{ id: "ship", label: "Ship", grants: ["push-main", "deploy"] }, { id: "stop", label: "Hold" }], release = true): Json {
  return definition(
    [
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "ask", type: "approval", config: { title: "Push?", options } },
      ...(release ? [{ id: "done", type: "lease.release" }] : []),
    ],
    [["start", "pick"], ["pick", "ask"], ...(release ? ([["ask", "done", "ship"], ["ask", "done", "stop"]] as Array<[string, string, string]>) : [])],
  );
}

const RESOURCE = `lease:${HOST}/tmux/$1`;

describe("[TC-PDFLOW-156] a person's answer grants its permissions to the run's lease on the session", () => {
  it("[TC-PDFLOW-156] attaches them, says to which session, and audits who decided", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    // The card can say where an answer's grants go before anyone chooses.
    expect(approval?.options[0]).toMatchObject({ id: "ship", grants: ["push-main", "deploy"] });
    expect(approval?.grantsTo).toMatchObject({ hostId: HOST, hostLabel: "build-1", sessionKey: "$1", sessionName: "w1" });
    expect(await h.slots.grantsOn(RESOURCE)).toEqual({ organizationId: ORG, names: [] });

    // Held while the run goes on: the release step waits behind a pass the spec controls.
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "ship");
    await h.drain(FLOW_STEP_JOB);
    const jobs = h.jobs.length;
    await h.engine.step(h.jobs.find((job) => job.name === FLOW_STEP_JOB)?.payload);
    expect(h.jobs.length).toBeGreaterThanOrEqual(jobs - 1);
    const ask = (await h.steps(runId)).get("ask");
    expect(ask?.status).toBe("succeeded");
    expect(ask?.output?.granted).toEqual({ names: ["push-main", "deploy"], session: { hostId: HOST, hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "w1" } });
    expect(h.audits.filter((entry) => entry.action === "lease.grant.attached")).toEqual([{
      action: "lease.grant.attached",
      actorId: "owner",
      actorName: "Owner",
      targetType: "workflow-run",
      targetId: runId,
      metadata: { runId, stepId: ask?.id, nodeId: "ask", hostId: HOST, backend: "tmux", session: "$1", grants: ["push-main", "deploy"] },
    }]);
  });

  it("[TC-PDFLOW-156] an answer that grants nothing attaches nothing", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(undefined, false), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    await h.service.decide(ORG, approval?.stepId ?? "", { ...OWNER, viaKey: { id: "key-b", name: "bot" } }, "stop");
    await h.drain();
    expect((await h.steps(runId)).get("ask")?.output?.granted).toBeUndefined();
    expect(h.audits.some((entry) => entry.action === "lease.grant.attached")).toBe(false);
  });
});

describe("[TC-PDFLOW-157] only a person signed in to the web app chooses an answer that grants", () => {
  it("[TC-PDFLOW-157] refuses an API key, an MCP key, a notification button, a link and a caller that does not say", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(undefined, false), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    const stepId = approval?.stepId ?? "";
    const step = (await h.steps(runId)).get("ask") as WorkflowStep;
    expect(await codeOf(h.service.decide(ORG, stepId, { ...OWNER, person: false }, "ship"))).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    expect(await codeOf(h.service.decide(ORG, stepId, OWNER, "ship"))).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    expect(await codeOf(h.service.decide(ORG, stepId, { ...PERSON, viaKey: { id: "key-b", name: "bot" } }, "ship"))).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    for (const kind of ["telegram", "link"] as const) {
      expect(await codeOf(h.engine.decide(step, "ship", { id: "owner", name: "Owner", via: { kind }, person: true }))).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    }
    expect(await codeOf(h.engine.decide(step, "ship", { id: "owner", name: "Owner" }))).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    // Nothing was decided: the person can still choose it.
    expect((await h.steps(runId)).get("ask")?.decision).toBeNull();
    expect(await h.slots.grantsOn(RESOURCE)).toEqual({ organizationId: ORG, names: [] });
    // The same keys still answer an option that grants nothing.
    await h.service.decide(ORG, stepId, { ...OWNER, person: false }, "stop");
    expect((await h.steps(runId)).get("ask")?.decision?.option).toBe("stop");
  });

  it("[TC-PDFLOW-157] a time limit chooses nothing: the step fails and grants nothing", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(undefined, false), {}, PERSON);
    // The approval waits seven days at most.
    await h.pass(7 * 24 * 60 * 60_000 + 1_000);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMEOUT" });
    expect(h.audits.some((entry) => entry.action === "lease.grant.attached")).toBe(false);
  });

  it("[TC-PDFLOW-157] a key on the HTTP API is not a person", () => {
    const user = { id: "owner", name: "Owner", email: "o@example.com", role: "admin" } as never;
    expect(actorOf({ user, session: {} } as never).person).toBe(true);
    // The key as the auth layer gives it (`ApiKeyIdentity`): it is also named, as over MCP (TC-PDFLOW-672).
    const key = actorOf({ user, session: {}, apiKey: { keyId: "k", name: "ci", userId: "owner", tier: "admin", scopes: [], organizationId: null } } as never);
    expect([key.person, key.viaKey]).toEqual([false, { id: "k", name: "ci", over: "api" }]);
  });
});

describe("[TC-PDFLOW-158] an answer that grants, with no lease held at that moment, fails its step", () => {
  it("[TC-PDFLOW-158] fails with GRANT_NO_LEASE and attaches nothing", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(undefined, false), {}, PERSON);
    const pick = (await h.steps(runId)).get("pick");
    // The lease ended under the run (it expired, or the session went away).
    await h.slots.release(String(pick?.output?.leaseId));
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "ship");
    await h.drain();
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "GRANT_NO_LEASE" });
    expect((await h.run(runId)).status).toBe("failed");
    expect(h.audits.some((entry) => entry.action === "lease.grant.attached")).toBe(false);
  });

  it("[TC-PDFLOW-158] after the run's own release step, the card names no session and the answer fails", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "free", type: "lease.release" }, { id: "ask", type: "approval", config: { session: "pick", title: "Push?", options: [{ id: "ship", label: "Ship", grants: ["deploy"] }] } }],
      [["start", "pick"], ["pick", "free"], ["free", "ask"]],
    ), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    expect(approval?.grantsTo).toBeUndefined();
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "ship");
    await h.drain();
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "GRANT_NO_LEASE" });
  });
});

describe("[TC-PDFLOW-159] a grant ends with its lease, and nothing else writes one", () => {
  it("[TC-PDFLOW-159] ends at the release step and at the run's end, audited with who decided", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "ship");
    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(await h.slots.grantsOn(RESOURCE)).toBeNull();
    expect(h.ended).toEqual([{
      action: "lease.grant.ended",
      targetType: "workflow-run",
      targetId: runId,
      metadata: { runId, hostId: HOST, session: RESOURCE, grants: ["push-main", "deploy"], reason: "released", decidedBy: ["owner"] },
    }]);
  });

  it("[TC-PDFLOW-159] ends when the run is cancelled, and when the lease expires", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, granting(undefined, false), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "ship");
    await h.drain();
    // No step after the approval: the run ends, and its leases go back.
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(h.ended.map((entry) => entry.metadata?.reason)).toEqual(["released"]);

    const g = await grantHarness();
    const second = await started(g, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "ask", type: "approval", config: { title: "Push?", options: [{ id: "ship", label: "Ship", grants: ["deploy"] }] } }, { id: "hold", type: "approval", config: { title: "Wait", options: [{ id: "ok", label: "OK" }] } }],
      [["start", "pick"], ["pick", "ask"], ["ask", "hold", "ship"]],
    ), {}, PERSON);
    const [first] = await g.service.pendingApprovals(ORG, PERSON);
    await g.service.decide(ORG, first?.stepId ?? "", PERSON, "ship");
    await g.drain();
    expect(await g.slots.grantsOn(RESOURCE)).toEqual({ organizationId: ORG, names: ["deploy"] });
    g.clock.now += 31 * 60_000;
    await g.slots.expire();
    expect(await g.slots.grantsOn(RESOURCE)).toBeNull();
    expect(g.ended.map((entry) => [entry.targetId, entry.metadata?.reason, entry.metadata?.grants])).toEqual([[second.runId, "expired", ["deploy"]]]);
  });

  it("[TC-PDFLOW-159] a lease that passes to another holder passes without its grants", async () => {
    const h = await grantHarness();
    await h.slots.claim([{ resource: RESOURCE, organizationId: ORG, hostId: HOST, kind: "lease", holderId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expiresAt: new Date(h.clock.now + 60_000) }]);
    expect(await h.slots.attachGrants("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { runId: "r", names: ["deploy"], by: { id: "owner", name: "Owner" } })).toMatchObject({ ok: true, added: ["deploy"] });
    await h.db.getRepository(AutomationSlot).update({ resource: RESOURCE }, { holderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
    expect(await h.slots.grantsOn(RESOURCE)).toEqual({ organizationId: ORG, names: [] });
  });

  it("[TC-PDFLOW-159] ends when a lapsed lease row is cleared for a new claim", async () => {
    const h = await grantHarness();
    await h.slots.claim([{ resource: RESOURCE, organizationId: ORG, hostId: HOST, kind: "lease", holderId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expiresAt: new Date(h.clock.now + 60_000) }]);
    await h.slots.attachGrants("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { runId: "r", names: ["deploy"], by: { id: "owner", name: "Owner" } });
    h.clock.now += 61_000;
    expect(await h.slots.claim([{ resource: RESOURCE, organizationId: ORG, hostId: HOST, kind: "lease", holderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expiresAt: new Date(h.clock.now + 60_000) }])).toBe(true);
    expect(h.ended.map((entry) => [entry.targetId, entry.metadata?.reason, entry.metadata?.grants])).toEqual([["r", "expired", ["deploy"]]]);
    expect(await h.slots.grantsOn(RESOURCE)).toEqual({ organizationId: ORG, names: [] });
  });

  it("[TC-PDFLOW-159] a lease that ends or changes hands between the read and the write gains nothing", async () => {
    for (const change of ["holder", "expiry"] as const) {
      const h = await grantHarness();
      const holder = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      await h.slots.claim([{ resource: RESOURCE, organizationId: ORG, hostId: HOST, kind: "lease", holderId: holder, expiresAt: new Date(h.clock.now + 60_000) }]);
      const rows = h.db.getRepository(AutomationSlot);
      const slots = h.slots as unknown as { byHolder(holderId: string, kind: string): Promise<AutomationSlot | null> };
      const read = slots.byHolder.bind(h.slots);
      // The row as it was read; the change lands before the write.
      slots.byHolder = async (holderId, kind) => {
        const row = await read(holderId, kind);
        if (change === "holder") await rows.update({ resource: RESOURCE }, { holderId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
        else await rows.update({ resource: RESOURCE }, { expiresAt: new Date(h.clock.now - 1) });
        return row;
      };
      expect(await h.slots.attachGrants(holder, { runId: "r", names: ["deploy"], by: { id: "owner", name: "Owner" } })).toMatchObject({ ok: false, code: "GRANT_NO_LEASE" });
      expect((await rows.findOneOrFail({ where: { resource: RESOURCE } })).grants).toBeNull();
    }
  });

  it("[TC-PDFLOW-159] at most eight on one lease", async () => {
    const h = await grantHarness();
    await h.slots.claim([{ resource: RESOURCE, organizationId: ORG, hostId: HOST, kind: "lease", holderId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expiresAt: new Date(h.clock.now + 60_000) }]);
    const by = { id: "owner", name: "Owner" };
    expect(await h.slots.attachGrants("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { runId: "r", names: ["a", "b", "c", "d", "e", "f"], by })).toMatchObject({ ok: true });
    expect(await h.slots.attachGrants("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { runId: "r", names: ["a", "g", "h", "i"], by })).toMatchObject({ ok: false, code: "GRANT_LIMIT_REACHED" });
    expect((await h.slots.grantsOn(RESOURCE))?.names).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("[TC-PDFLOW-159] no route, tool or command writes a grant: the engine's approval is the one caller", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const root = join(__dirname, "..");
    const callers: string[] = [];
    const writers: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) {
          const text = await readFile(path, "utf8");
          const name = path.slice(root.length + 1);
          if (text.includes("attachGrants(")) callers.push(name);
          // A write that names the column: an update, insert or save with `grants` in it.
          if (/\.(update|insert|save)\([\s\S]{0,400}?\bgrants\b/.test(text) && text.includes("AutomationSlot")) writers.push(name);
        }
      }
    };
    await walk(root);
    expect(callers.sort()).toEqual(["automation/automation-slots.ts", "workflows/workflow-engine.ts"]);
    expect(writers).toEqual(["automation/automation-slots.ts"]);
  });
});

describe("[TC-PDFLOW-160] a notification offers the run's page, not a button, for an answer that grants", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-160] leaves that answer's button out, says where to choose it, and refuses a press made by hand", async () => {
    const h = await grantHarness();
    const { sent, notices } = noticesFor(h, { owner: "ko-KR" });
    await started(h, granting(undefined, false), {}, PERSON);
    await settle();
    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    expect(request?.actions?.map((action) => action.label)).toEqual(["Hold"]);
    expect(request?.path).toMatch(/^\/workflows\/runs\//);
    expect(request?.message).toContain("Answers that grant a permission are chosen on the run's page: Ship.");
    expect(request?.localized?.ko?.message).toContain("권한을 주는 답은 실행 페이지에서 고릅니다: Ship.");
    const handler = notices.actionHandler();
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    await expect(handler.run({ userId: "owner", payload: { stepId: approval?.stepId, option: "ship" }, label: "Ship", via: "telegram" })).rejects.toMatchObject({
      code: "APPROVAL_GRANT_NEEDS_PERSON",
      details: { reply: "이 답은 권한을 주므로 실행 페이지에서 고릅니다." },
    });
  });
});

describe("[TC-PDMCP-129] a save by a key may not add a grant or send one elsewhere, on any path", () => {
  const KEY: WorkflowActor = { ...OWNER, viaKey: { id: "key-a", name: "builder bot" } };
  const API_KEY: WorkflowActor = { ...OWNER, person: false };

  it("[TC-PDMCP-129] refuses a key's new workflow that grants; a person's is saved", async () => {
    const h = await grantHarness();
    expect(await codeOf(h.service.create(ORG, KEY, granting()))).toBe("APPROVAL_NEEDS_PERSON");
    expect(await codeOf(h.service.create(ORG, API_KEY, granting()))).toBe("APPROVAL_NEEDS_PERSON");
    expect((await h.service.create(ORG, PERSON, granting())).definition.nodes.some((node) => node.id === "ask")).toBe(true);
  });

  it("[TC-PDMCP-129] refuses a key's update that adds a grant, and allows one that leaves it as it was", async () => {
    const h = await grantHarness();
    const plain = await h.service.create(ORG, PERSON, granting([{ id: "ship", label: "Ship" }, { id: "stop", label: "Hold" }]));
    expect(await codeOf(h.service.update(ORG, plain.id, API_KEY, granting()))).toBe("APPROVAL_NEEDS_PERSON");
    const saved = await h.service.update(ORG, plain.id, PERSON, granting());
    const renamed = { ...granting(), name: "Push it" };
    expect((await h.service.update(ORG, saved.id, KEY, renamed)).name).toBe("Push it");
  });

  it("[TC-PDMCP-129] refuses a key's run edit that gives a step ahead a grant", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "wait", type: "approval", config: { title: "First", options: [{ id: "ok", label: "OK" }] } }, { id: "ask", type: "approval", config: { title: "Push?", options: [{ id: "ship", label: "Ship" }] } }],
      [["start", "pick"], ["pick", "wait"], ["wait", "ask", "ok"]],
    ), {}, PERSON);
    const run = await h.run(runId);
    const edit = { revision: run.revision, action: "update" as const, nodeId: "ask", node: { config: { title: "Push?", options: [{ id: "ship", label: "Ship", grants: ["deploy"] }] } } };
    expect(await codeOf(h.service.editRun(ORG, runId, API_KEY, edit))).toBe("APPROVAL_NEEDS_PERSON");
    expect((await h.service.editRun(ORG, runId, PERSON, edit)).fields).toContain("config.options");
  });
});

const MIN = 60_000;

/** One approval, Ship or Hold, with the time settings given; more nodes and edges after it. */
function timedApproval(config: Json, nodes: Json[] = [], edges: Array<[string, string, string?]> = [], ask: Json = {}): Json {
  return definition(
    [{ id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }], ...config }, ...ask }, ...nodes],
    [["start", "ask"], ...edges],
  );
}

describe("[TC-PDFLOW-249] an approval stored without a time limit or reminders waits as it did", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-249] one notice, nothing to wake for, no new words on its step, and APPROVAL_TIMEOUT at seven days", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval({}));
    await settle();
    const ask = (await h.steps(runId)).get("ask");
    expect(ask?.wakeAt).toBeNull();
    expect(Object.keys(ask?.output ?? {}).sort()).toEqual(["message", "options", "title"]);
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval).not.toHaveProperty("timeLimit");
    expect(approval).not.toHaveProperty("reminders");
    const wakes = ask?.wakes;
    for (let day = 0; day < 6; day++) {
      h.clock.now += 24 * 60 * MIN;
      await h.engine.sweep();
      await h.drain();
    }
    await settle();
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested")).toHaveLength(1);
    // Nothing woke it while it waited: no reminder schedule, and the sweeper leaves it alone.
    expect((await h.steps(runId)).get("ask")?.wakes).toBe(wakes);
    await h.pass(24 * 60 * MIN + 1_000);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMEOUT" });
  });
});

describe("[TC-PDFLOW-250] reminders go out on their schedule, at most their count, through the approval's notice", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-250] after 30 minutes, then every 20, three at most, and then nothing wakes the step", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval({ remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 3 }));
    const requested = () => sent.filter((notice) => notice.event === "workflow.approval.requested");
    await settle();
    expect(requested()).toHaveLength(1);
    await h.pass(29 * MIN);
    await settle();
    expect(requested()).toHaveLength(1);
    await h.pass(MIN);
    await settle();
    expect(requested()).toHaveLength(2);
    const stepId = (await h.steps(runId)).get("ask")?.id;
    expect(requested()[1]).toMatchObject({
      title: "Reminder 1 of 3: Flow: Ship?",
      message: "Flow has waited 30 min for an answer: Ship / Hold.",
      dedupeKey: `workflow.approval.requested:${stepId}:reminder:1`,
    });
    expect(requested()[1]?.localized.ko.title).toBe("다시 알림(3번 가운데 1번째): Flow: Ship?");
    expect(requested()[1]?.localized.ko.message).toBe("Flow 워크플로가 30분 동안 답을 기다렸습니다: Ship / Hold.");
    const [first] = await h.service.pendingApprovals(ORG, OWNER);
    expect(first?.reminders).toEqual({ sent: 1, of: 3 });
    await h.pass(19 * MIN);
    await settle();
    expect(requested()).toHaveLength(2);
    await h.pass(MIN);
    await settle();
    expect(requested()).toHaveLength(3);
    expect(requested()[2]?.message).toBe("Flow has waited 50 min for an answer: Ship / Hold.");
    await h.pass(20 * MIN);
    await settle();
    expect(requested().map((notice) => notice.title)).toEqual(["Flow: Ship?", "Reminder 1 of 3: Flow: Ship?", "Reminder 2 of 3: Flow: Ship?", "Reminder 3 of 3: Flow: Ship?"]);
    const ask = (await h.steps(runId)).get("ask");
    expect(ask?.output?.reminders).toMatchObject({ sent: 3, of: 3 });
    // The last one sent, nothing is left to wake for: the sweeper does not look at it every minute.
    expect(ask?.wakeAt).toBeNull();
    for (let minute = 0; minute < 5; minute++) {
      h.clock.now += 10 * MIN;
      await h.engine.sweep();
      await h.drain();
    }
    await settle();
    expect(requested()).toHaveLength(4);
    expect((await h.steps(runId)).get("ask")?.wakes).toBe(ask?.wakes);
    expect((await h.steps(runId)).get("ask")?.status).toBe("waiting");
  });

  it("[TC-PDFLOW-250] none falls at or after the time limit", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 45, remindAfterMinutes: 30, remindEveryMinutes: 15, remindTimes: 5 }, [{ id: "later", type: "notify", config: { title: "Late" } }], [["ask", "later", "timeout"]]));
    await h.pass(30 * MIN);
    await settle();
    expect((await h.steps(runId)).get("ask")?.wakeAt).toBeNull();
    await h.pass(15 * MIN);
    await settle();
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested")).toHaveLength(2);
    expect((await h.steps(runId)).get("ask")?.branch).toBe("timeout");
  });
});

describe("[TC-PDFLOW-251] no reminder after the approval was answered or its run ended", () => {
  const settle = (): Promise<void> => Bun.sleep(20);
  const reminding = { remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 3 };

  it("[TC-PDFLOW-251] an answer or a cancel before the reminder is due sends none", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const answered = await started(h, timedApproval(reminding));
    const cancelled = await started(h, timedApproval(reminding));
    await h.pass(10 * MIN);
    const [approval] = (await h.service.pendingApprovals(ORG, OWNER)).filter((candidate) => candidate.runId === answered.runId);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go");
    await h.service.cancelRun(ORG, cancelled.runId, OWNER);
    await h.pass(90 * MIN);
    await settle();
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested").map((notice) => notice.title)).toEqual(["Flow: Ship?", "Flow: Ship?"]);
    expect((await h.run(answered.runId)).status).toBe("succeeded");
    expect((await h.run(cancelled.runId)).status).toBe("cancelled");
  });

  it("[TC-PDFLOW-251] an answer written while the reminder's look is under way wins, and nothing is sent", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval(reminding));
    const repo = h.db.getRepository(WorkflowStep);
    const update = repo.update.bind(repo);
    let answered = false;
    repo.update = (async (criteria: Json, patch: Json) => {
      const output = patch.output as Json | undefined;
      if (!answered && criteria.status === "running" && "decision" in criteria && output?.reminders) {
        answered = true;
        const row = await repo.findOneByOrFail({ id: String(criteria.id) });
        await h.engine.decide(row, "go", { id: "owner", name: "Owner" });
      }
      return update(criteria as never, patch as never);
    }) as unknown as typeof repo.update;
    await h.pass(30 * MIN);
    await h.drain();
    await settle();
    repo.update = update as typeof repo.update;
    expect(answered).toBe(true);
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested")).toHaveLength(1);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "succeeded", branch: "go" });
    expect((await h.steps(runId)).get("ask")?.output?.reminders).toMatchObject({ sent: 0 });
  });
});

describe("[TC-PDFLOW-252] after downtime one late reminder goes out, not a burst", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-252] the sweeper finds it, one is sent, and the next keeps its spacing from that one", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval({ remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 5 }));
    const requested = () => sent.filter((notice) => notice.event === "workflow.approval.requested");
    await h.pass(10 * MIN);
    // Down from minute 10 to minute 100: the queued wakes are lost, three reminders came due meanwhile.
    h.jobs.length = 0;
    h.clock.now += 90 * MIN;
    await h.engine.sweep();
    await h.drain();
    await settle();
    expect(requested().map((notice) => notice.title)).toEqual(["Flow: Ship?", "Reminder 1 of 5: Flow: Ship?"]);
    expect(requested()[1]?.message).toBe("Flow has waited 1 h 40 min for an answer: Ship / Hold.");
    await h.engine.sweep();
    await h.drain();
    await h.pass(19 * MIN);
    await settle();
    expect(requested()).toHaveLength(2);
    await h.pass(MIN);
    await settle();
    expect(requested().at(-1)?.title).toBe("Reminder 2 of 5: Flow: Ship?");
    expect((await h.steps(runId)).get("ask")?.output?.reminders).toMatchObject({ sent: 2, of: 5 });
  });
});

describe("[TC-PDFLOW-253] at its time limit an approval takes timeout: it chooses nothing and grants nothing", () => {
  it("[TC-PDFLOW-253] the step takes timeout with no decision, no grant, and the timeout path runs", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "ask", type: "approval", config: { title: "Push?", timeLimitMinutes: 60, options: [{ id: "ship", label: "Ship", grants: ["push-main"] }, { id: "stop", label: "Hold" }] } },
        { id: "done", type: "lease.release" },
      ],
      [["start", "pick"], ["pick", "ask"], ["ask", "done", "ship"], ["ask", "done", "stop"], ["ask", "done", "timeout"]],
    ), {}, PERSON);
    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    expect(approval?.timeLimit).toBe(true);
    expect(Date.parse(approval?.deadlineAt ?? "")).toBe(h.clock.now + 60 * MIN);
    await h.pass(59 * MIN);
    expect((await h.steps(runId)).get("ask")?.status).toBe("waiting");
    await h.pass(MIN);
    const ask = (await h.steps(runId)).get("ask");
    expect(ask).toMatchObject({ status: "succeeded", branch: "timeout", decision: null });
    expect(ask?.output?.timedOut).toBe(true);
    expect(ask?.output?.granted).toBeUndefined();
    expect(h.audits.some((entry) => entry.action === "lease.grant.attached")).toBe(false);
    expect((await h.steps(runId)).get("done")?.status).toBe("succeeded");
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-254] with no timeout edge the time limit fails the step with its own code, and the lease goes back then", () => {
  it("[TC-PDFLOW-254] APPROVAL_TIMED_OUT ends the run as an unhandled failure, releasing the session at that look", async () => {
    const h = await grantHarness();
    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "ask", type: "approval", config: { title: "Push?", timeLimitMinutes: 30, options: [{ id: "ship", label: "Ship" }] } }],
      [["start", "pick"], ["pick", "ask"]],
    ), {}, PERSON);
    const ask = (await h.steps(runId)).get("ask");
    // The limit is the step's own deadline wake, queued for exactly then.
    expect(h.jobs.some((job) => job.name === FLOW_STEP_JOB && (job.payload as Json).stepId === ask?.id && job.dueAt === Date.parse(ask?.deadlineAt?.toISOString() ?? ""))).toBe(true);
    expect(h.dispatch.leases.size).toBe(1);
    await h.pass(30 * MIN);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMED_OUT", decision: null });
    expect(await h.run(runId)).toMatchObject({ status: "failed", code: "APPROVAL_TIMED_OUT" });
    expect(h.dispatch.leases.size).toBe(0);
  });

  it("[TC-PDFLOW-254] a failure edge takes it as it takes any failure", async () => {
    const h = await harness();
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 30 }, [{ id: "tell", type: "notify", config: { title: "Nobody answered" } }], [["ask", "tell", "failure"]]));
    await h.pass(30 * MIN);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMED_OUT" });
    // Reached: with no notifier configured here, a notify step says so and is skipped.
    expect((await h.steps(runId)).get("tell")).toMatchObject({ status: "skipped", code: "NOTIFIER_UNAVAILABLE" });
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-255] past its time limit an approval takes no answer; one written just before still counts", () => {
  it("[TC-PDFLOW-255] refuses an answer once the limit passed, before and after the engine looks", async () => {
    const h = await harness();
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 30 }));
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    h.clock.now += 30 * MIN;
    expect(await codeOf(h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go"))).toBe("APPROVAL_TIMED_OUT");
    // A caller that read the step before the limit is refused by the write itself.
    const row = (await h.steps(runId)).get("ask") as WorkflowStep;
    expect(await codeOf(h.engine.decide({ ...row, deadlineAt: new Date(h.clock.now + MIN) }, "go", { id: "owner", name: "Owner" }))).toBe("APPROVAL_TIMED_OUT");
    expect((await h.steps(runId)).get("ask")?.decision).toBeNull();
    await h.drain();
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "failed", code: "APPROVAL_TIMED_OUT" });
    // Afterwards the person hears that it ran out of time, not that it is not there.
    expect(await codeOf(h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go"))).toBe("APPROVAL_TIMED_OUT");
    expect(await codeOf(h.service.decide(ORG, approval?.stepId ?? "", MEMBER, "go"))).toBe("APPROVAL_NOT_FOUND");
  });

  it("[TC-PDFLOW-255] an answer written before the limit, after a look read the step, is taken", async () => {
    const h = await harness();
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 30 }, [{ id: "tell", type: "notify", config: { title: "Shipped" } }], [["ask", "tell", "go"]]));
    const repo = h.db.getRepository(WorkflowStep);
    const stale = (await h.steps(runId)).get("ask") as WorkflowStep;
    h.clock.now += 30 * MIN - 1_000;
    await h.engine.decide(stale, "go", { id: "owner", name: "Owner" });
    h.clock.now += 1_000;
    // The look read the step as it was before the answer.
    const findOne = repo.findOne.bind(repo);
    let served = false;
    repo.findOne = (async (options: Parameters<typeof repo.findOne>[0]) => {
      const where = options.where as Json;
      if (!served && where?.id === stale.id) {
        served = true;
        return { ...(await findOne(options)), decision: null };
      }
      return findOne(options);
    }) as typeof repo.findOne;
    await h.engine.step({ stepId: stale.id });
    repo.findOne = findOne;
    expect(served).toBe(true);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "succeeded", branch: "go" });
  });
});

describe("[TC-PDNOTIFY-034] a reminder is the approval's notice again, to the same people, with the same buttons", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDNOTIFY-034] same event, audience, link and buttons; its own dedupe key; the link lives until the limit; nothing the run captured", async () => {
    const h = await harness();
    const { sent, notices } = noticesFor(h);
    const { runId } = await started(h, definition(
      [
        { id: "cmd", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "ask", type: "approval", config: { title: "Ship it?", message: "{{ nodes.cmd.output.stdout }}", timeLimitMinutes: 120, remindAfterMinutes: 30, options: [{ id: "go", label: "Ship" }, { id: "stop", label: "Hold" }] } },
      ],
      [["start", "cmd"], ["cmd", "ask"]],
    ));
    await h.answer(0, { exitCode: 0, stdout: "token=sk-live-456 build ok" });
    await settle();
    await h.pass(30 * MIN);
    await settle();
    const [first, reminder] = sent.filter((notice) => notice.event === "workflow.approval.requested");
    expect(reminder).toBeDefined();
    const stepId = (await h.steps(runId)).get("ask")?.id;
    expect(reminder?.dedupeKey).toBe(`workflow.approval.requested:${stepId}:reminder:1`);
    expect(first?.dedupeKey).toBe(`workflow.approval.requested:${stepId}`);
    expect(reminder?.personal).toEqual(first?.personal);
    expect(reminder?.path).toBe(first?.path);
    expect(reminder?.actions).toEqual(first?.actions);
    // Its buttons last until the approval stops waiting: 90 minutes left of 120.
    expect(first?.actionTtlSeconds).toBe(120 * 60);
    expect(reminder?.actionTtlSeconds).toBe(90 * 60);
    expect(JSON.stringify(sent)).not.toContain("sk-live-456");
    // A button on the reminder answers it as the first one's does.
    const handler = notices.actionHandler();
    expect(await handler.run({ userId: "owner", payload: reminder?.actions?.[0]?.payload, label: "Ship", via: "telegram" })).toBe("Chose Ship");
    await h.drain();
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDNOTIFY-035] a reminder has no button for an answer that grants, as the first notice has none", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDNOTIFY-035] only the answers that grant nothing are buttons, and it says where to choose the other", async () => {
    const h = await grantHarness();
    const { sent } = noticesFor(h, { owner: "ko-KR" });
    await started(h, definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "ask", type: "approval", config: { title: "Push?", remindAfterMinutes: 30, options: [{ id: "ship", label: "Ship", grants: ["push-main"] }, { id: "stop", label: "Hold" }] } },
      ],
      [["start", "pick"], ["pick", "ask"]],
    ), {}, PERSON);
    await h.pass(30 * MIN);
    await settle();
    const reminder = sent.filter((notice) => notice.event === "workflow.approval.requested")[1];
    expect(reminder?.title).toBe("Reminder 1 of 1: Flow: Push?");
    expect(reminder?.actions?.map((action) => action.label)).toEqual(["Hold"]);
    expect(reminder?.message).toContain("Answers that grant a permission are chosen on the run's page: Ship.");
    expect(reminder?.localized.ko.message).toContain("권한을 주는 답은 실행 페이지에서 고릅니다: Ship.");
  });
});

describe("[TC-PDNOTIFY-036] the start approval keeps its own seven days and sends no reminders", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDNOTIFY-036] one notice, then cancelled at seven days", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const hook = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (hook.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: at };
    const workflow = await h.service.create(ORG, OWNER, hook);
    const { token } = await h.service.rotateWebhook(ORG, workflow.id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    expect(approval).toMatchObject({ kind: "start" });
    expect(approval).not.toHaveProperty("timeLimit");
    expect(approval).not.toHaveProperty("reminders");
    for (let day = 0; day < 7; day++) {
      h.clock.now += 24 * 60 * MIN;
      await h.engine.sweep();
      await h.drain();
    }
    await settle();
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested")).toHaveLength(1);
    expect(await h.run(run.id)).toMatchObject({ status: "cancelled", code: "START_APPROVAL_EXPIRED" });
  });
});

describe("[TC-PDFLOW-257] a paused run still reminds and still runs out of time; what follows starts on resume", () => {
  const settle = (): Promise<void> => Bun.sleep(20);

  it("[TC-PDFLOW-257] the reminder goes out and the step takes timeout while paused; the next step waits for resume", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 60, remindAfterMinutes: 30 }, [{ id: "later", type: "delay", config: { ms: 1_000 } }], [["ask", "later", "timeout"]]));
    const run = await h.run(runId);
    await h.service.pauseRun(ORG, runId, OWNER, run.revision);
    await h.pass(30 * MIN);
    await settle();
    expect(sent.filter((notice) => notice.event === "workflow.approval.requested")).toHaveLength(2);
    await h.pass(30 * MIN);
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "succeeded", branch: "timeout" });
    expect((await h.steps(runId)).has("later")).toBe(false);
    const paused = await h.run(runId);
    expect(paused.status).toBe("paused");
    await h.service.resumeRun(ORG, runId, OWNER, paused.revision);
    await h.drain();
    await h.pass(1_000);
    expect((await h.steps(runId)).get("later")?.status).toBe("succeeded");
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-256] export and import keep an approval's time limit, reminders and timeout edge", () => {
  it("[TC-PDFLOW-256] the exported document saves again as the same definition", async () => {
    const h = await harness();
    const raw = timedApproval({ timeLimitMinutes: 90, remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 2 }, [{ id: "tell", type: "notify", config: { title: "Nobody answered" } }], [["ask", "tell", "timeout"]]);
    const saved = await h.service.create(ORG, OWNER, raw);
    const exported = await h.service.definition(ORG, saved.id);
    const ask = exported.nodes.find((node) => node.id === "ask");
    expect(ask?.config).toMatchObject({ timeLimitMinutes: 90, remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 2 });
    expect(exported.edges).toContainEqual(expect.objectContaining({ from: "ask", to: "tell", when: "timeout" }));
    const imported = await h.service.create(ORG, OWNER, JSON.parse(JSON.stringify(exported)) as Json);
    expect(await h.service.definition(ORG, imported.id)).toEqual(exported);
  });
});

describe("[TC-PDNOTIFY-037] a button pressed after the time limit says nobody answered in time", () => {
  it("[TC-PDNOTIFY-037] before and after the engine looks, in the presser's language, and chooses nothing", async () => {
    const h = await harness();
    const { sent, notices } = noticesFor(h, { owner: "ko-KR" });
    const { runId } = await started(h, timedApproval({ timeLimitMinutes: 30 }, [{ id: "tell", type: "notify", config: { title: "Nobody answered" } }], [["ask", "tell", "timeout"]]));
    await Bun.sleep(20);
    const request = sent.find((notice) => notice.event === "workflow.approval.requested");
    const press = () => notices.actionHandler().run({ userId: "owner", payload: request?.actions?.[0]?.payload, label: "Ship", via: "telegram" });
    h.clock.now += 30 * MIN;
    await expect(press()).rejects.toMatchObject({ code: "APPROVAL_TIMED_OUT", details: { reply: "정한 시간 안에 아무도 답하지 않아서 이제는 답할 수 없습니다." } });
    await h.drain();
    expect((await h.steps(runId)).get("ask")).toMatchObject({ branch: "timeout", decision: null });
    await expect(press()).rejects.toMatchObject({ code: "APPROVAL_TIMED_OUT" });
    expect((await h.steps(runId)).get("ask")?.decision).toBeNull();
  });
});

describe("session.check asks the host what the session did and branches on the verdicts", () => {
  interface CheckCall {
    hostId: string;
    request: SessionCheckRequest;
    resolve: (result: SessionCheckResult & { sent: boolean }) => void;
  }

  const checking = async (raw: Json, version = "0.1.49"): Promise<{ h: Harness; calls: CheckCall[]; runId: string }> => {
    const calls: CheckCall[] = [];
    const h = await harness({
      checks: { run: (hostId, request) => new Promise((resolve) => calls.push({ hostId, request, resolve })) },
    });
    (h.hosts[0] as FakeHost).agentVersion = version;
    const { runId } = await started(h, raw);
    return { h, calls, runId };
  };

  const answer = async (h: Harness, call: CheckCall | undefined, result: Partial<SessionCheckResult & { sent: boolean }>): Promise<void> => {
    if (!call) throw new Error("No check was sent");
    const before = h.jobs.length;
    call.resolve({ commandId: randomUUID(), code: "ok", message: "", verdicts: [], sent: true, ...result });
    for (let tries = 0; tries < 200 && h.jobs.length === before; tries++) await Bun.sleep(2);
    await h.drain();
  };

  const rules: SessionCheckRequest["rules"] = [
    { id: "tests", kind: "ran", tool: "Bash", command: "^bun run test\\b", afterLastChange: true },
    { id: "push", kind: "didNot", tool: "Bash", command: "\\bgit\\s+push\\b" },
    { id: "clean", kind: "git", test: "clean" },
  ];

  /** pick → ask → check, then pass → ok and, when `branches`, fail → bad and no-record → none. */
  const flow = (branches = true, extra: Json = {}): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "check", type: "session.check", config: { since: "ask", rules, timeoutSec: 20 } },
        { id: "ok", type: "notify", config: { title: "Checked" } },
        ...(branches ? [{ id: "bad", type: "notify", config: { title: "Not done" } }, { id: "none", type: "notify", config: { title: "No record" } }] : []),
      ],
      [
        ["start", "pick"], ["pick", "ask"], ["ask", "check"], ["check", "ok", "pass"],
        ...(branches ? ([["check", "bad", "fail"], ["check", "none", "no-record"]] as Array<[string, string, string]>) : []),
      ],
      extra,
    );

  const prompted = async (raw: Json, version?: string): Promise<{ h: Harness; calls: CheckCall[]; runId: string; promptId: string }> => {
    const made = await checking(raw, version);
    const promptId = made.h.dispatch.submits[0]?.id ?? "";
    await made.h.finish(promptId, "done");
    return { ...made, promptId };
  };

  it("[TC-PDAUTO-060] sends the held session, the prompt's own request id and the rules, and takes pass", async () => {
    const { h, calls, runId, promptId } = await prompted(flow());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.hostId).toBe(HOST);
    // The prompt is named by the id of the request that typed it, never by a time.
    expect(calls[0]?.request).toEqual({ backend: "tmux", tmuxId: "$1", since: promptId, rules, timeoutMs: 20_000 });
    expect((await h.steps(runId)).get("check")?.status).toBe("waiting");
    await answer(h, calls[0], {
      verdicts: [
        { id: "tests", passed: true, reason: "ran", count: 2 },
        { id: "push", passed: true, reason: "not-called", count: 0 },
        { id: "clean", passed: true, reason: "clean", count: 0 },
      ],
    });
    const steps = await h.steps(runId);
    expect(steps.get("check")).toMatchObject({ status: "succeeded", branch: "pass" });
    expect(steps.get("ok")?.status).toBe("skipped");
    expect(steps.has("bad")).toBe(false);
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-061] keeps verdicts only: a reason it does not know reads unknown, a verdict for no rule is dropped", async () => {
    const { h, calls, runId } = await prompted(flow());
    await answer(h, calls[0], {
      message: "checked 3 rules",
      verdicts: [
        { id: "tests", passed: false, reason: "said-git-push-origin-main", count: 1 },
        { id: "push", passed: true, reason: "not-called", count: 0 },
        { id: "clean", passed: true, reason: "clean" },
        { id: "smuggled", passed: true, reason: "ran", count: 9 },
      ],
    });
    const check = (await h.steps(runId)).get("check");
    expect(check).toMatchObject({ status: "succeeded", branch: "fail" });
    expect(check?.output).toEqual({
      branch: "fail",
      passed: 2,
      verdicts: [
        { id: "tests", passed: false, reason: "unknown", count: 1 },
        { id: "push", passed: true, reason: "not-called", count: 0 },
        { id: "clean", passed: true, reason: "clean" },
      ],
    });
    expect(JSON.stringify(check?.output)).not.toContain("origin");
  });

  it("[TC-PDAUTO-062] takes fail or no-record by name, and fails the step when that branch has no edge", async () => {
    const failing = await prompted(flow());
    await answer(failing.h, failing.calls[0], { verdicts: [{ id: "tests", passed: false, reason: "not-after-change", count: 1 }, { id: "push", passed: false, reason: "no-hook" }, { id: "clean", passed: true, reason: "clean" }] });
    expect((await failing.h.steps(failing.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "fail" });

    const unrecorded = await prompted(flow());
    await answer(unrecorded.h, unrecorded.calls[0], { verdicts: [{ id: "tests", passed: false, reason: "no-hook" }, { id: "push", passed: false, reason: "no-hook" }, { id: "clean", passed: true, reason: "clean" }] });
    expect((await unrecorded.h.steps(unrecorded.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "no-record" });

    // ⚠ Only pass is wired: a failed check must not fall through to the success edges.
    const bare = await prompted(flow(false));
    await answer(bare.h, bare.calls[0], { verdicts: [{ id: "tests", passed: false, reason: "not-run", count: 0 }, { id: "push", passed: true, reason: "not-called" }, { id: "clean", passed: true, reason: "clean" }] });
    const steps = await bare.h.steps(bare.runId);
    expect(steps.get("check")).toMatchObject({ status: "failed", code: "CHECK_FAILED" });
    expect(steps.get("check")?.message).toContain("tests (not-run)");
    expect(steps.has("ok")).toBe(false);
    expect((await bare.h.run(bare.runId)).status).toBe("failed");

    // A default for the kind applies by name, like a drawn edge.
    const raw = flow(false, { defaults: { kinds: { "session.check": { fail: "bad" } } } });
    (raw.nodes as Json[]).push({ id: "bad", type: "notify", config: { title: "Not done" }, position: at });
    const defaulted = await prompted(raw);
    await answer(defaulted.h, defaulted.calls[0], { verdicts: [{ id: "tests", passed: false, reason: "failed", count: 1 }, { id: "push", passed: true, reason: "not-called" }, { id: "clean", passed: true, reason: "clean" }] });
    expect((await defaulted.h.steps(defaulted.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "fail" });
    expect((await defaulted.h.steps(defaulted.runId)).get("bad")?.status).toBe("skipped");
  });

  it("[TC-PDAUTO-063] an agent older than the floor fails at once with AGENT_TOO_OLD and nothing is sent", async () => {
    const { h, calls, runId } = await prompted(flow(), "0.1.48");
    expect(calls).toHaveLength(0);
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect((await h.steps(runId)).get("check")?.message).toContain("0.1.49");
    // A development build of the floor's version has it.
    const dev = await prompted(flow(), "0.1.49-dev.lab");
    expect(dev.calls).toHaveLength(1);
  });

  it("[TC-PDAUTO-064] a prompt step that sent nothing in this run is not counted from: CHECK_PROMPT_NOT_SENT", async () => {
    const raw = flow();
    for (const node of raw.nodes as Json[]) if (node.id === "ask") node.onError = "continue";
    const { h, calls, runId } = await checking(raw);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "failed", { code: "SESSION_GONE", message: "gone" });
    expect(calls).toHaveLength(0);
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "failed", code: "CHECK_PROMPT_NOT_SENT" });
  });

  it("[TC-PDAUTO-065] reads only, so it runs with automated input off, and asks again when the host was offline", async () => {
    const { h, calls, runId, promptId } = await prompted(flow());
    h.state.automation = false;
    await answer(h, calls[0], { sent: false, code: "HOST_OFFLINE", message: "offline" });
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "queued", code: "HOST_OFFLINE" });
    await h.pass(10_000);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.request.since).toBe(promptId);
    await answer(h, calls[1], { verdicts: rules.map((rule) => ({ id: rule.id, passed: true, reason: "ran" })) });
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "succeeded", branch: "pass" });
  });

  it("[TC-PDAUTO-067] counts from the latest pass of a prompt inside a repeat group", async () => {
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "loop", type: "repeat", config: { max: 2 } },
        { id: "ask", type: "agent.prompt", group: "loop", config: { text: "Try again" } },
        { id: "check", type: "session.check", config: { since: "ask", rules } },
      ],
      [["start", "pick"], ["pick", "loop"], ["ask", "loop"], ["loop", "check", "exhausted"]],
    );
    const { h, calls } = await checking(raw);
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done");
    expect(h.dispatch.submits).toHaveLength(2);
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.since).toBe(h.dispatch.submits[1]?.id);
  });

  it("[TC-PDAUTO-072] a check exports and imports as saved, and an import with a pattern the host cannot run is refused", async () => {
    const h = await harness();
    const saved = await h.service.create(ORG, OWNER, flow());
    const exported = await h.service.definition(ORG, saved.id);
    expect((exported.nodes.find((node) => node.id === "check") as { config: Json }).config).toEqual({ since: "ask", rules, timeoutSec: 20 });
    expect((await h.service.create(ORG, OWNER, exported)).definition).toEqual(exported);

    const hostile = flow();
    for (const node of hostile.nodes as Json[]) {
      if (node.id === "check") (node.config as Json).rules = [{ id: "push", kind: "didNot", tool: "Bash", command: "((a{100}){100}){100}" }];
    }
    let refused: unknown;
    try {
      await h.service.create(ORG, OWNER, hostile);
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AppException);
    expect(JSON.stringify((refused as AppException).details)).toContain("CHECK_PATTERN_INVALID");
  });

  it("[TC-PDAUTO-066] a session gone, an agent silent or no answer by the deadline fails the step with its own code", async () => {
    const gone = await prompted(flow());
    await answer(gone.h, gone.calls[0], { code: "SESSION_NOT_FOUND", message: "no session $1" });
    expect((await gone.h.steps(gone.runId)).get("check")).toMatchObject({ status: "failed", code: "SESSION_NOT_FOUND", message: "The session is no longer on the host" });

    const silent = await prompted(flow());
    await answer(silent.h, silent.calls[0], { code: "AGENT_SILENT", message: "late" });
    expect((await silent.h.steps(silent.runId)).get("check")).toMatchObject({ status: "failed", code: "CHECK_UNANSWERED" });

    const lost = await prompted(flow());
    await lost.h.pass(20_000 + 31_000);
    await lost.h.engine.sweep();
    await lost.h.drain();
    expect((await lost.h.steps(lost.runId)).get("check")).toMatchObject({ status: "failed", code: "CHECK_UNANSWERED" });
  });
});

describe("a check of what the run changed compares with the folder as the run's first start or prompt on the session found it", () => {
  interface CheckCall {
    request: SessionCheckRequest;
    resolve: (result: SessionCheckResult & { sent: boolean }) => void;
  }
  const mine = { id: "mine", kind: "git", test: "clean", scope: "run" } as const;
  const all = { id: "all", kind: "git", test: "clean" } as const;

  /** pick → start → ask → check, then pass → ok, fail → bad, no-record → none. */
  const flow = (rules: SessionCheckRequest["rules"] = [mine, all]): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "launch", type: "agent.start", config: { program: "claude" } },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "check", type: "session.check", config: { rules } },
        { id: "ok", type: "notify", config: { title: "Checked" } },
        { id: "bad", type: "notify", config: { title: "Not done" } },
        { id: "none", type: "notify", config: { title: "Cannot tell" } },
      ],
      [["start", "pick"], ["pick", "launch"], ["launch", "ask"], ["ask", "check"], ["check", "ok", "pass"], ["check", "bad", "fail"], ["check", "none", "no-record"]],
    );

  const checking = async (raw: Json, dry = false): Promise<{ h: Harness; calls: CheckCall[]; runId: string }> => {
    const calls: CheckCall[] = [];
    const h = await harness({ checks: { run: (_hostId, request) => new Promise((resolve) => calls.push({ request, resolve })) } });
    (h.hosts[0] as FakeHost).agentVersion = "0.1.49";
    const { runId } = dry ? await startedDry(h, raw) : await started(h, raw);
    return { h, calls, runId };
  };

  /** Delivers every dispatch in turn until the check is asked. */
  const deliver = async (h: Harness, calls: CheckCall[]): Promise<void> => {
    for (let index = 0; index < 8 && calls.length === 0; index++) {
      const submit = h.dispatch.submits[index];
      if (!submit) break;
      await h.finish(submit.id, "done");
    }
  };

  const answer = async (h: Harness, call: CheckCall | undefined, verdicts: SessionCheckResult["verdicts"]): Promise<void> => {
    if (!call) throw new Error("No check was sent");
    const before = h.jobs.length;
    call.resolve({ commandId: randomUUID(), code: "ok", message: "", verdicts, sent: true });
    for (let tries = 0; tries < 200 && h.jobs.length === before; tries++) await Bun.sleep(2);
    await h.drain();
  };

  it("[TC-PDAUTO-089] only the run's first start or prompt on the session asks the agent to note the folder, and only when a check asks", async () => {
    const { h, calls } = await checking(flow());
    await deliver(h, calls);
    expect(h.dispatch.submits.map((submit) => [submit.action, submit.request.noteFolder])).toEqual([["start", true], ["send", undefined]]);

    // A check of the whole folder only: nobody pays for a note.
    const plain = await checking(flow([all]));
    await deliver(plain.h, plain.calls);
    expect(plain.h.dispatch.submits.map((submit) => submit.request.noteFolder)).toEqual([undefined, undefined]);

    // A start the agent refused pressed nothing (the CLI was already running): the prompt after
    // it takes the note, and the check names the prompt.
    const raw = flow();
    for (const node of raw.nodes as Json[]) if (node.id === "launch") node.onError = "continue";
    const refused = await checking(raw);
    await refused.h.finish(refused.h.dispatch.submits[0]?.id ?? "", "refused", { code: "ALREADY_RUNNING", message: "claude is already waiting" });
    expect(refused.h.dispatch.submits.map((submit) => [submit.action, submit.request.noteFolder])).toEqual([["start", true], ["send", true]]);
    await refused.h.finish(refused.h.dispatch.submits[1]?.id ?? "", "done");
    expect(refused.calls[0]?.request.startNote).toBe(refused.h.dispatch.submits[1]?.id);

    // A first prompt that expired in the queue never reached the agent: the engine's own retry of
    // it takes the note, and the prompt after that takes none.
    const queued = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "first", type: "agent.prompt", config: { text: "Start on the test" } },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "first"], ["first", "ask"], ["ask", "check"]],
    );
    const expired = await checking(queued);
    await expired.h.finish(expired.h.dispatch.submits[0]?.id ?? "", "expired", { code: "QUEUE_EXPIRED", message: "the host was away" });
    await expired.h.drain();
    await expired.h.pass(60_000);
    for (let index = 1; index < 6 && expired.calls.length === 0; index++) {
      const submit = expired.h.dispatch.submits[index];
      if (!submit) break;
      await expired.h.finish(submit.id, "done");
    }
    expect(expired.h.dispatch.submits.map((submit) => [submit.action, submit.request.noteFolder])).toEqual([["send", true], ["send", true], ["send", undefined]]);
    expect(expired.calls[0]?.request.startNote).toBe(expired.h.dispatch.submits[1]?.id);

    // A refusal that can come after the first Enter (the pane changed under the second) keeps
    // the note: the CLI may have taken the prompt late and run it. One the server gave before
    // sending the request typed nothing, so the next prompt takes the note.
    const twoPrompts = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "first", type: "agent.prompt", config: { text: "Start on the test" }, onError: "continue" },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "first"], ["first", "ask"], ["ask", "check"]],
    );
    for (const [code, sentAt, second] of [["TMUX_PANE_IN_MODE", undefined, undefined], ["SESSION_AUTOMATION_OFF", null, true]] as const) {
      const late = await checking(twoPrompts);
      await late.h.finish(late.h.dispatch.submits[0]?.id ?? "", "refused", { code, message: "x", ...(sentAt === null ? { sentAt: null } : {}) });
      await late.h.finish(late.h.dispatch.submits[1]?.id ?? "", "done");
      expect([code, late.h.dispatch.submits.map((submit) => [submit.action, submit.request.noteFolder])]).toEqual([code, [["send", true], ["send", second]]]);
      expect([code, late.calls[0]?.request.startNote]).toEqual([code, late.h.dispatch.submits[second ? 1 : 0]?.id]);
    }
  });

  it("[TC-PDAUTO-090] the check names the request that took the note: the first on the held session, a prompt when the run only sends", async () => {
    const { h, calls } = await checking(flow());
    await deliver(h, calls);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.startNote).toBe(h.dispatch.submits[0]?.id);
    expect(calls[0]?.request.rules).toEqual([mine, all]);

    // A CLI already running in the picked session: the run only sends, and its prompt notes.
    const sending = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "ask"], ["ask", "check"]],
    );
    const sent = await checking(sending);
    await deliver(sent.h, sent.calls);
    expect(sent.h.dispatch.submits[0]?.request.noteFolder).toBe(true);
    expect(sent.calls[0]?.request.startNote).toBe(sent.h.dispatch.submits[0]?.id);

    // In a repeat group, the first pass's prompt: what an earlier pass left is the run's too.
    const looped = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "loop", type: "repeat", config: { max: 2 } },
        { id: "ask", type: "agent.prompt", group: "loop", config: { text: "Try again" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "loop"], ["ask", "loop"], ["loop", "check", "exhausted"]],
    );
    const loop = await checking(looped);
    await loop.h.finish(loop.h.dispatch.submits[0]?.id ?? "", "done");
    await loop.h.finish(loop.h.dispatch.submits[1]?.id ?? "", "done");
    expect(loop.h.dispatch.submits.map((submit) => submit.request.noteFolder)).toEqual([true, undefined]);
    expect(loop.calls[0]?.request.startNote).toBe(loop.h.dispatch.submits[0]?.id);

    // A prompt whose Enter nobody confirmed may have set the CLI working, and the agent noted the
    // folder before it typed: neither a person's retry nor a later prompt takes a second note.
    const twice = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "ask", type: "agent.prompt", config: { text: "Fix the test" } },
        { id: "ask2", type: "agent.prompt", config: { text: "Now tidy up" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "ask"], ["ask", "ask2"], ["ask2", "check"]],
    );
    for (const decide of ["skip", "retry"] as const) {
      const unsure = await checking(twice);
      const first = unsure.h.dispatch.submits[0];
      await unsure.h.finish(first?.id ?? "", "needs-attention", { code: "SUBMIT_UNCONFIRMED", message: "Enter not confirmed" });
      const step = (await unsure.h.steps(unsure.runId)).get("ask") as WorkflowStep;
      const revision = (await unsure.h.run(unsure.runId)).revision;
      if (decide === "skip") await unsure.h.service.skipStep(ORG, unsure.runId, step.id, OWNER, revision);
      else await unsure.h.service.retryStep(ORG, unsure.runId, step.id, OWNER, revision);
      await unsure.h.drain();
      await deliver(unsure.h, unsure.calls);
      // Skipped: the second prompt follows. Retried: the same prompt again, then the second.
      expect(unsure.h.dispatch.submits.map((submit) => submit.request.noteFolder)).toEqual(decide === "skip" ? [true, undefined] : [true, undefined, undefined]);
      expect(unsure.calls[0]?.request.startNote).toBe(first?.id);
    }

    // Two hosts whose sessions are both `$1`: each takes its own note, and each check names its own.
    const both = definition(
      [
        { id: "pickA", type: "session.pick", config: { want: "shell", tags: ["build"] } },
        { id: "askA", type: "agent.prompt", config: { session: "pickA", text: "one" } },
        { id: "pickB", type: "session.pick", config: { want: "shell", tags: ["other"] } },
        { id: "askB", type: "agent.prompt", config: { session: "pickB", text: "two" } },
        { id: "checkB", type: "session.check", config: { session: "pickB", rules: [mine] } },
        { id: "checkA", type: "session.check", config: { session: "pickA", rules: [mine] } },
      ],
      [["start", "pickA"], ["pickA", "askA"], ["askA", "pickB"], ["pickB", "askB"], ["askB", "checkB"], ["checkB", "checkA"]],
    );
    const hosts: string[] = [];
    const twoCalls: CheckCall[] = [];
    const two = await harness({
      checks: {
        run: (hostId, request) =>
          new Promise((resolve) => {
            hosts.push(hostId);
            twoCalls.push({ request, resolve });
          }),
      },
    });
    (two.hosts[0] as FakeHost).agentVersion = "0.1.49";
    two.hosts.push({ id: HOST2, label: "other", online: true, tags: ["other"], sessions: [{ name: "w1", tmuxId: "$1", state: "shell" }], agentVersion: "0.1.49" } as FakeHost);
    await started(two, both);
    await deliver(two, twoCalls);
    const [onA, onB] = two.dispatch.submits;
    expect(two.dispatch.submits.map((submit) => [submit.hostId === HOST2, submit.sessionKey, submit.request.noteFolder])).toEqual([[false, "$1", true], [true, "$1", true]]);
    expect([hosts[0] === HOST2, twoCalls[0]?.request.startNote]).toEqual([true, onB?.id]);
    await answer(two, twoCalls[0], [{ id: "mine", passed: true, reason: "run-clean", count: 0 }]);
    expect([hosts[1] === HOST2, twoCalls[1]?.request.startNote]).toEqual([false, onA?.id]);
  });

  it("[TC-PDAUTO-091] an older agent's whole-folder answer stands in, marked: dirty fails, clean is not a pass", async () => {
    const dirty = await checking(flow([mine]));
    await deliver(dirty.h, dirty.calls);
    await answer(dirty.h, dirty.calls[0], [{ id: "mine", passed: false, reason: "dirty", count: 2 }]);
    expect((await dirty.h.steps(dirty.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "fail", output: { verdicts: [{ id: "mine", passed: false, reason: "dirty", count: 2, wholeFolder: true }] } });

    const clean = await checking(flow([mine]));
    await deliver(clean.h, clean.calls);
    await answer(clean.h, clean.calls[0], [{ id: "mine", passed: true, reason: "clean", count: 0 }]);
    expect((await clean.h.steps(clean.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "no-record", output: { passed: 0, verdicts: [{ id: "mine", passed: false, reason: "clean", count: 0, wholeFolder: true }] } });

    // A newer agent's answers pass through; the whole-folder rule's clean is still a pass.
    const newer = await checking(flow());
    await deliver(newer.h, newer.calls);
    await answer(newer.h, newer.calls[0], [{ id: "mine", passed: true, reason: "run-clean", count: 1 }, { id: "all", passed: true, reason: "clean", count: 0 }]);
    expect((await newer.h.steps(newer.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "pass", output: { verdicts: [{ id: "mine", passed: true, reason: "run-clean", count: 1 }, { id: "all", passed: true, reason: "clean", count: 0 }] } });
  });

  it("[TC-PDAUTO-095] a run that continues an ended one compares with the note its carried start took", async () => {
    const bare = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "launch", type: "agent.start", config: { program: "claude" } },
        { id: "check", type: "session.check", config: { rules: [mine] } },
      ],
      [["start", "pick"], ["pick", "launch"], ["launch", "check"]],
    );
    const { h, calls, runId } = await checking(bare);
    await deliver(h, calls);
    const launched = h.dispatch.submits[0]?.id;
    expect(calls[0]?.request.startNote).toBe(launched);
    // Changed and not committed, and no fail edge: the run fails at the check.
    await answer(h, calls[0], [{ id: "mine", passed: false, reason: "run-uncommitted", count: 1 }]);
    expect((await h.run(runId)).status).toBe("failed");

    const view = await h.service.continueRun(ORG, runId, OWNER, { nodeId: "check" });
    await h.drain();
    expect((await h.steps(view.id)).get("launch")).toMatchObject({ status: "succeeded", carriedFromRunId: runId });
    // Nothing is sent again, and the check names the carried start's request.
    expect(h.dispatch.submits).toHaveLength(1);
    expect(calls[1]?.request.startNote).toBe(launched);
  });

  it("[TC-PDAUTO-094] a dry run notes nothing and names no note, and its check says a dry run cannot tell", async () => {
    const { h, calls, runId } = await checking(flow(), true);
    await deliver(h, calls);
    expect(h.dispatch.submits.map((submit) => submit.request.noteFolder)).toEqual([undefined, undefined]);
    expect(calls[0]?.request).not.toHaveProperty("startNote");
    await answer(h, calls[0], [{ id: "mine", passed: false, reason: "run-start-unknown" }, { id: "all", passed: true, reason: "clean", count: 0 }]);
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "succeeded", branch: "no-record", output: { verdicts: [{ id: "mine", passed: false, reason: "run-start-unknown", dryRun: true }, { id: "all", passed: true, reason: "clean", count: 0 }] } });
  });
});

describe("[TC-PDAUTO-078] a session check counts from an agent.task's prompt: in a repeat group, the current pass's", () => {
  it("[TC-PDAUTO-078] pass 2's check names pass 2's prompt, not pass 1's and not pass 2's reminder", async () => {
    const calls: Array<{ request: SessionCheckRequest; resolve: (result: SessionCheckResult & { sent: boolean }) => void }> = [];
    const rule: SessionCheckRequest["rules"] = [{ id: "tests", kind: "ran", tool: "Bash", command: "^bun run test\\b", afterLastChange: true }];
    const raw = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "tries", type: "repeat", config: { max: 3 } },
        { id: "task", type: "agent.task", group: "tries", config: { session: "pick", text: TASK_PROMPT, result: "line", outcomes: TASK_OUTCOMES, nudges: 1 } },
        { id: "check", type: "session.check", group: "tries", config: { session: "pick", since: "task", rules: rule } },
        { id: "next", type: "notify", config: { title: "Checked" } },
        { id: "person", type: "handoff", config: { message: "Over to you" } },
      ],
      [["start", "pick"], ["pick", "tries"], ["task", "check", "done"], ["check", "tries", "fail"], ["tries", "next", "done"], ["tries", "next", "pass"], ["tries", "person", "exhausted"]],
    );
    const { h, files, runId, session } = await tasked(raw, { checks: { run: (_hostId, request) => new Promise((resolve) => calls.push({ request, resolve })) } });
    (h.hosts[0] as FakeHost).agentVersion = "0.1.49";
    const answer = async (index: number, passed: boolean): Promise<void> => {
      const before = h.jobs.length;
      calls[index]?.resolve({ commandId: randomUUID(), code: "ok", message: "", sent: true, verdicts: [{ id: "tests", passed, reason: passed ? "ran" : "not-run", count: passed ? 1 : 0 }] });
      for (let tries = 0; tries < 200 && h.jobs.length === before; tries++) await Bun.sleep(2);
      await h.drain();
    };
    // Pass 1: the prompt, a turn that wrote DONE, and a check that finds no test run.
    files.entries.set(resultPath(runId, { pass: 1 }), { text: "DONE" });
    await taskTurn(h, session);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.since).toBe(h.dispatch.submits[0]?.id);
    await answer(0, false);
    // Pass 2: the prompt, a turn that wrote nothing, the reminder, and a turn that wrote DONE.
    expect(h.dispatch.submits).toHaveLength(2);
    await taskTurn(h, session);
    expect(h.dispatch.submits).toHaveLength(3);
    files.entries.set(resultPath(runId, { pass: 2 }), { text: "DONE" });
    await taskTurn(h, session);
    expect(calls).toHaveLength(2);
    const [pass1, pass2, reminder] = h.dispatch.submits.map((submit) => submit.id);
    expect(calls[1]?.request.since).toBe(pass2);
    expect(calls[1]?.request.since).not.toBe(pass1);
    expect(calls[1]?.request.since).not.toBe(reminder);
    await answer(1, true);
    const rows = await h.db.getRepository(WorkflowStep).find({ where: { runId, nodeId: "check" }, order: { pass: "ASC" } });
    expect(rows.map((row) => [row.pass, row.branch])).toEqual([[1, "fail"], [2, "pass"]]);
  });
});

describe("[TC-PDFLOW-219] a read that runs out of time says nothing was changed; an update that does still asks a person", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  const silent = async () => new Promise<never>(() => undefined);
  const PAST_DEADLINE = 5_000 * 5 + 30_000 + 60_000 + 1_000;

  for (const [type, config] of [["issue.get", { issue: "acme/app#5" }], ["issue.find", { project: "acme/app" }]] as const) {
    it(`[TC-PDFLOW-219] ${type}: the step fails as ISSUE_READ_TIMEOUT, which the retry setting can act on`, async () => {
      const h = await httpHarness([github()], silent);
      const { runId } = await started(h, definition([{ id: "read", type, config: { connection: "github", ...config }, timeoutMs: 5_000 }], [["start", "read"]]));
      await h.pass(PAST_DEADLINE);
      expect((await h.steps(runId)).get("read")).toMatchObject({ status: "failed", code: "ISSUE_READ_TIMEOUT", message: expect.stringContaining("nothing was changed") });
    });
  }

  it("[TC-PDFLOW-219] issue.update: no answer past the deadline is still a question for a person", async () => {
    const h = await httpHarness([github()], silent);
    const { runId } = await started(h, definition([{ id: "up", type: "issue.update", config: { connection: "github", issue: "acme/app#5", addLabels: ["x"] }, timeoutMs: 5_000 }], [["start", "up"]]));
    await h.pass(PAST_DEADLINE);
    expect((await h.steps(runId)).get("up")).toMatchObject({ status: "needs-attention", code: "ISSUE_UNCONFIRMED" });
  });
});

describe("[TC-PDFLOW-167] the issue queue: a run's subject and what issue.find passes over", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  const raw = (number: number): Json => ({ number, title: `Issue ${number}`, body: "", html_url: `https://github.com/acme/app/issues/${number}`, labels: [], state: "open", user: { login: "octo" } });

  /** A tracker listing `numbers` (30 to a page); `gate` holds every list request until it resolves. */
  async function tracker(numbers: () => number[], gate?: () => Promise<void>): Promise<Harness> {
    return httpHarness([github()], async (request) => {
      await gate?.();
      const page = Number(request.url.searchParams.get("page") ?? "1");
      const slice = numbers().slice((page - 1) * 30, page * 30).map(raw);
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(slice)), truncated: false, address: "203.0.113.1" };
    });
  }

  /** An answer is written, its wake queued and what follows run: two rounds, as the issue specs above do. */
  const settle = async (h: Harness): Promise<void> => {
    await settleHttp(h);
    await settleHttp(h);
  };

  /** find, then a person is asked (the run stays open, holding what it found). */
  const queue = (skip?: Json, name = "Queue"): Json =>
    definition(
      [
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", ...(skip ? { skip } : {}) } },
        { id: "hold", type: "approval", config: { title: "Hold", message: "{{ subject.key }}", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } },
        { id: "idle", type: "notify", config: { title: "Nothing" } },
      ],
      [["start", "find"], ["find", "hold", "found"], ["find", "idle", "none"]],
      { name },
    );

  const output = async (h: Harness, runId: string): Promise<Record<string, unknown>> => ((await h.steps(runId)).get("find")?.output ?? {}) as Record<string, unknown>;
  const subjectOf = async (h: Harness, runId: string): Promise<string | null> => (await h.run(runId)).subjectKey;
  const again = async (h: Harness, workflowId: string): Promise<string> => {
    const run = await h.service.runManual(ORG, workflowId, OWNER, {});
    await settle(h);
    return run.id;
  };

  it("[TC-PDFLOW-167] a definition without a skip block behaves as before: a second run takes the same issue, and the first find still names the subject", async () => {
    const h = await tracker(() => [1, 2]);
    const first = await started(h, queue());
    await settle(h);
    const second = await again(h, first.workflowId);
    expect((await output(h, first.runId)).key).toBe("acme/app#1");
    expect((await output(h, second)).key).toBe("acme/app#1");
    expect((await output(h, second)).skipped).toBeUndefined();
    expect(await subjectOf(h, first.runId)).toBe("acme/app#1");
    expect((await h.run(first.runId)).subjectUrl).toBe("https://github.com/acme/app/issues/1");
  });

  it("[TC-PDFLOW-168] held: workflow passes over an issue another open run of this workflow holds, and says so; another workflow's run does not hold it", async () => {
    const h = await tracker(() => [1, 2]);
    const first = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const second = await again(h, first.workflowId);
    expect(await output(h, second)).toMatchObject({ found: true, key: "acme/app#2", skipped: { total: 1, reasons: { held: 1, attempts: 0, cooldown: 0 }, keys: [{ key: "acme/app#1", reason: "held" }], leftOut: 0 } });
    const other = await started(h, queue({ held: "workflow" }, "Other"));
    await settle(h);
    expect((await output(h, other.runId)).key).toBe("acme/app#1");
  });

  it("[TC-PDFLOW-169] held: any passes over an issue an open run of another workflow holds", async () => {
    const h = await tracker(() => [1, 2]);
    await started(h, queue({ held: "workflow" }, "A"));
    await settle(h);
    const other = await started(h, queue({ held: "any" }, "B"));
    await settle(h);
    expect(await output(h, other.runId)).toMatchObject({ key: "acme/app#2", skipped: { reasons: { held: 1 } } });
  });

  it("[TC-PDFLOW-170] attempts: every ended run with the subject counts, however it ended, until maxAttempts", async () => {
    const h = await tracker(() => [1, 2]);
    const rule = { held: "off", maxAttempts: 2, cooldownMinutes: 0 };
    const made = await started(h, queue(rule));
    await settle(h);
    await h.service.cancelRun(ORG, made.runId, OWNER);
    await h.drain();
    const second = await again(h, made.workflowId);
    expect((await output(h, second)).key).toBe("acme/app#1");
    await h.service.cancelRun(ORG, second, OWNER);
    await h.drain();
    const third = await again(h, made.workflowId);
    expect(await output(h, third)).toMatchObject({ key: "acme/app#2", skipped: { total: 1, reasons: { attempts: 1 }, keys: [{ key: "acme/app#1", reason: "attempts" }] } });
  });

  it("[TC-PDFLOW-171] cooldown: an issue whose last try ended less than cooldownMinutes ago waits, then comes back", async () => {
    const h = await tracker(() => [1, 2]);
    const made = await started(h, queue({ held: "off", cooldownMinutes: 30 }));
    await settle(h);
    await h.service.cancelRun(ORG, made.runId, OWNER);
    await h.drain();
    expect(await output(h, await again(h, made.workflowId))).toMatchObject({ key: "acme/app#2", skipped: { reasons: { cooldown: 1 } } });
    h.clock.now += 31 * 60_000;
    expect((await output(h, await again(h, made.workflowId))).key).toBe("acme/app#1");
  });

  /** The gallery's GitHub queue as the dialog makes it from a connection and a repository, and nothing else. */
  const galleryQueue = (): Json => structuredClone(queueTemplate) as Json;
  /** A person answers Skip to the queue's question: the run ends there, with no label moved. */
  const skipAsked = async (h: Harness): Promise<void> => {
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "skip");
    await settle(h);
  };

  it("[TC-PDFLOW-619] the gallery's queue: an issue still open when its run ends comes back 30 minutes later, three runs in all", async () => {
    const h = await tracker(() => [1, 2]);
    const first = await started(h, galleryQueue());
    await settle(h);
    expect((await output(h, first.runId)).key).toBe("acme/app#1");
    await skipAsked(h);
    // Just tried, however its run ended: passed over for half an hour.
    const second = await again(h, first.workflowId);
    expect(await output(h, second)).toMatchObject({ key: "acme/app#2", skipped: { reasons: { cooldown: 1 } } });
    await skipAsked(h);
    for (const round of [2, 3]) {
      h.clock.now += 31 * 60_000;
      const run = await again(h, first.workflowId);
      expect([round, (await output(h, run)).key]).toEqual([round, "acme/app#1"]);
      await skipAsked(h);
    }
    // Three runs about #1: from now on it is passed over, and #2, cooled down, is next.
    h.clock.now += 31 * 60_000;
    expect(await output(h, await again(h, first.workflowId))).toMatchObject({ key: "acme/app#2", skipped: { reasons: { attempts: 1 } } });
  });

  it("[TC-PDFLOW-638] two queues made from the gallery on one repository never work on one issue: the second takes the next one, a third none", async () => {
    const h = await tracker(() => [1, 2]);
    const a = await started(h, galleryQueue());
    await settle(h);
    const b = await started(h, galleryQueue());
    await settle(h);
    expect(a.workflowId).not.toBe(b.workflowId);
    expect((await output(h, a.runId)).key).toBe("acme/app#1");
    expect(await output(h, b.runId)).toMatchObject({ key: "acme/app#2", skipped: { reasons: { held: 1 } } });
    const c = await started(h, galleryQueue());
    await settle(h);
    expect(await output(h, c.runId)).toMatchObject({ found: false, skipped: { reasons: { held: 2 } } });
  });

  it("[TC-PDFLOW-653] a real run continued from the step after its find works on the same issue, and that step reads it", async () => {
    const h = await tracker(() => [1, 2]);
    const made = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const [asked] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, asked?.stepId ?? "", OWNER, "go");
    await settle(h);
    expect((await h.run(made.runId)).status).toBe("succeeded");
    const next = await h.service.continueRun(ORG, made.runId, OWNER, { nodeId: "hold" });
    await settle(h);
    expect(await subjectOf(h, next.id)).toBe("acme/app#1");
    const [again] = await h.service.pendingApprovals(ORG, OWNER);
    expect(again).toMatchObject({ title: "Hold", message: "acme/app#1" });
  });

  it("[TC-PDFLOW-653] a continued run does not work on an issue another open run works on: refused until that run ends", async () => {
    const h = await tracker(() => [1, 2]);
    const made = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const [asked] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, asked?.stepId ?? "", OWNER, "stop");
    await settle(h);
    const other = await h.service.runManual(ORG, made.workflowId, OWNER, {}, { subject: { key: "acme/app#1", url: null } });
    await settle(h);
    expect(await subjectOf(h, other.id)).toBe("acme/app#1");
    for (const nodeId of ["find", "hold"]) {
      const refused = await h.service.continueRun(ORG, made.runId, OWNER, { nodeId }).then(() => null, (error: { code?: string; details?: unknown }) => [error.code, error.details]);
      expect([nodeId, refused]).toEqual([nodeId, ["CONTINUE_SUBJECT_HELD", { subject: "acme/app#1", runId: other.id }]]);
    }
    await h.service.cancelRun(ORG, other.id, OWNER);
    await settle(h);
    const next = await h.service.continueRun(ORG, made.runId, OWNER, { nodeId: "hold" });
    await settle(h);
    expect(await subjectOf(h, next.id)).toBe("acme/app#1");
  });

  it("[TC-PDFLOW-172] a run's own subject is never passed over: starting by hand with the subject, and continuing, is another try", async () => {
    const h = await tracker(() => [1, 2]);
    const made = await started(h, queue({ held: "workflow", maxAttempts: 1, cooldownMinutes: 60 }));
    await settle(h);
    const own = await h.service.runManual(ORG, made.workflowId, OWNER, {}, { subject: { key: "acme/app#1", url: null } });
    await settle(h);
    expect((await output(h, own.id)).key).toBe("acme/app#1");
    expect(await subjectOf(h, own.id)).toBe("acme/app#1");
    // Not the same as a run without it: that one is passed over #1.
    expect((await output(h, await again(h, made.workflowId))).key).toBe("acme/app#2");
  });

  it("[TC-PDFLOW-244] a run that starts with a subject takes its own issue, not the first one listed: two runs never end up on one issue", async () => {
    const h = await tracker(() => [2, 1]);
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "workflow" }));
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {}, { subject: { key: "acme/app#1", url: null } });
    const made = { workflowId: workflow.id, runId: run.id };
    await settle(h);
    // The tracker lists #2 first and nobody holds it. The run's subject is #1: it finds #1, and says #2 was passed over
    // because it is not the run's issue (not that it is held: nobody holds it).
    expect(await output(h, made.runId)).toMatchObject({ found: true, key: "acme/app#1", skipped: { reasons: { held: 0, subject: 1 }, keys: [{ key: "acme/app#2", reason: "subject" }] } });
    expect((await output(h, made.runId)).skipped as Record<string, unknown>).not.toHaveProperty("boundReached");
    expect(await subjectOf(h, made.runId)).toBe("acme/app#1");
    // Before this the run returned #2 and kept #1, and a plain run then took #2 too: both were open at once.
    const plain = await again(h, made.workflowId);
    expect(await output(h, plain)).toMatchObject({ found: true, key: "acme/app#2" });
    expect(new Set([await subjectOf(h, made.runId), await subjectOf(h, plain)]).size).toBe(2);
  });

  it("[TC-PDFLOW-173] looks past skipped candidates, but at no more than 90 on GitHub, and says what it passed over (20 keys, all counted)", async () => {
    const numbers = Array.from({ length: 120 }, (_, index) => index + 1);
    const requested: number[] = [];
    const h = await httpHarness([github()], async (request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      requested.push(page);
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(numbers.slice((page - 1) * 30, page * 30).map(raw))), truncated: false, address: "203.0.113.1" };
    });
    const made = await started(h, queue({ held: "off", maxAttempts: 1 }));
    await settle(h);
    // 90 runs have tried the first 90 issues: copies of the first run's row, ended, each with its own key (open ones would wait behind the run cap).
    const runs = h.db.getRepository(WorkflowRun);
    const base = await h.run(made.runId);
    for (let number = 1; number <= 90; number++) await runs.save(runs.create({ ...base, id: randomUUID(), status: "failed", finishedAt: new Date(h.clock.now), subjectKey: `acme/app#${number}`, subjectUrl: null }));
    requested.length = 0;
    const next = await again(h, made.workflowId);
    for (let tries = 0; tries < 50 && (await h.steps(next)).get("find")?.status !== "succeeded"; tries++) {
      await Bun.sleep(10);
      await settle(h);
    }
    const result = await output(h, next);
    expect(result).toMatchObject({ found: false, skipped: { total: 90, reasons: { attempts: 90 }, leftOut: 0, boundReached: true } });
    // The search stopped at its bound with everything passed over: "none" is not "nothing to do".
    expect((result.skipped as { keys: unknown[] }).keys).toHaveLength(20);
    expect(Math.max(...requested)).toBe(3);
    // One candidate past those 90 is not looked at: issue 91 was never a candidate.
    expect(result.key).toBeUndefined();
  });

  it("[TC-PDFLOW-244] a subject set by a parallel branch while a take is refused does not let the run take a different issue", async () => {
    const h = await tracker(() => [1, 2]);
    // Another open run holds #1; the run's own look at what is held is made to miss it, as a race would.
    const holder = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const workflow = { id: holder.workflowId };
    const engine = h.engine as unknown as { skipMemory: () => Promise<unknown>; repos: { runs: { findOne: (...args: unknown[]) => Promise<unknown>; update: (...args: unknown[]) => Promise<unknown> } } };
    const memory = spyOn(engine, "skipMemory").mockResolvedValue({ judge: () => ({ reason: null, reset: false }) });
    const runs = engine.repos.runs;
    const original = runs.findOne.bind(runs);
    let reads = 0;
    const read = spyOn(runs, "findOne").mockImplementation(async (...args: unknown[]) => {
      const query = args[0] as { where?: { id?: string }; select?: { subjectKey?: boolean } } | undefined;
      const id = query?.where?.id;
      if (id && id !== holder.runId && query?.select?.subjectKey) reads += 1;
      // The run reads its own subject three times: before looking, at the start of the take, and after a refused write.
      // A parallel branch sets #2 just before the third read.
      if (reads === 3 && id) { reads += 1; await runs.update({ id }, { subjectKey: "acme/app#2" }); }
      return original(...args);
    });
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await settle(h);
    read.mockRestore();
    memory.mockRestore();
    const result = await output(h, run.id);
    // Before: #1 was taken (a subject was set, so "yes") while the run's subject was #2. Now: #1 is not its issue, #2 is.
    expect(result).toMatchObject({ found: true, key: "acme/app#2", skipped: { keys: [{ key: "acme/app#1", reason: "subject" }] } });
    expect(await subjectOf(h, run.id)).toBe("acme/app#2");
  });

  it("[TC-PDFLOW-173] a search that ran out of issues before its bound does not say it reached it", async () => {
    const h = await tracker(() => [1]);
    const first = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const second = await again(h, first.workflowId);
    const result = await output(h, second);
    expect(result).toMatchObject({ found: false, skipped: { total: 1 } });
    expect((result.skipped as Record<string, unknown>).boundReached).toBeUndefined();
  });

  it("[TC-PDFLOW-174] taking an issue is atomic: two finds in flight together cannot both hold it, and the loser goes on to the next", async () => {
    let waiting = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // Both finds have read their memory (empty) before either list answer arrives: only the take can tell them apart.
    const h = await tracker(() => [1, 2], async () => {
      waiting += 1;
      if (waiting >= 2) release();
      await gate;
    });
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "workflow" }));
    const [a, b] = await Promise.all([h.service.runManual(ORG, workflow.id, OWNER, {}), h.service.runManual(ORG, workflow.id, OWNER, {})]);
    await h.drain();
    await settle(h);
    await settle(h);
    const taken = [await subjectOf(h, a.id), await subjectOf(h, b.id)].sort();
    expect(taken).toEqual(["acme/app#1", "acme/app#2"]);
    const found = [(await output(h, a.id)).key, (await output(h, b.id)).key].sort();
    expect(found).toEqual(["acme/app#1", "acme/app#2"]);
  });

  it("[TC-PDFLOW-175] with held off the take is not exclusive: both runs may hold the issue", async () => {
    let waiting = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = await tracker(() => [1], async () => {
      waiting += 1;
      if (waiting >= 2) release();
      await gate;
    });
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "off", maxAttempts: 5 }));
    const [a, b] = await Promise.all([h.service.runManual(ORG, workflow.id, OWNER, {}), h.service.runManual(ORG, workflow.id, OWNER, {})]);
    await h.drain();
    await settle(h);
    await settle(h);
    expect([await subjectOf(h, a.id), await subjectOf(h, b.id)]).toEqual(["acme/app#1", "acme/app#1"]);
  });

  it("[TC-PDFLOW-176] the first subject wins, a later issue.get does not change it, and a continued run inherits it", async () => {
    const h = await httpHarness([github()], async (request) => {
      const found = request.url.pathname.endsWith("/issues/9");
      const body = request.url.pathname.includes("/issues/") ? { ...raw(found ? 9 : 5), comments: 0 } : [raw(5)];
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)), truncated: false, address: "203.0.113.1" };
    });
    const flow = definition(
      [
        { id: "first", type: "issue.get", config: { connection: "github", issue: "acme/app#9" } },
        { id: "second", type: "issue.get", config: { connection: "github", issue: "acme/app#5" } },
      ],
      [["start", "first"], ["first", "second"]],
    );
    const made = await started(h, flow);
    await settle(h);
    await settle(h);
    expect(await subjectOf(h, made.runId)).toBe("acme/app#9");
    const continued = await h.service.continueRun(ORG, made.runId, OWNER, { nodeId: "second" });
    expect((await h.run(continued.id)).subjectKey).toBe("acme/app#9");
  });

  it("[TC-PDFLOW-177] runs are listed by subject, and the workflow list counts how the last week's runs ended", async () => {
    const h = await tracker(() => [1, 2]);
    const made = await started(h, queue({ held: "workflow" }));
    await settle(h);
    const second = await again(h, made.workflowId);
    await h.service.cancelRun(ORG, made.runId, OWNER);
    await h.drain();
    expect((await h.service.listRuns(ORG, { subject: "acme/app#1" })).map((run) => run.id)).toEqual([made.runId]);
    expect((await h.service.listRuns(ORG, { subject: "acme/app#2" })).map((run) => run.id)).toEqual([second]);
    expect(await h.service.listRuns(ORG, { subject: "acme/app#3" })).toEqual([]);
    expect((await h.service.listRuns(ORG, {})).find((run) => run.id === made.runId)?.subject).toEqual({ key: "acme/app#1", url: "https://github.com/acme/app/issues/1" });
    const summary = (await h.service.list(ORG)).find((entry) => entry.id === made.workflowId);
    expect(summary?.outcomes).toEqual({ days: 7, succeeded: 0, failed: 0, cancelled: 1, handedOver: 0, medianDurationMs: null });
    // A week on, the cancelled run no longer counts.
    h.clock.now += 8 * 24 * 60 * 60_000;
    expect((await h.service.list(ORG)).find((entry) => entry.id === made.workflowId)?.outcomes).toEqual({ days: 7, succeeded: 0, failed: 0, cancelled: 0, handedOver: 0, medianDurationMs: null });
  });

  /** A dry run of the workflow, taken to the person's question, which is where it holds what it found. */
  const dry = async (h: Harness, workflowId: string): Promise<string> => {
    const run = await h.service.runManual(ORG, workflowId, OWNER, {}, { dryRun: true });
    await settle(h);
    return run.id;
  };
  const ended = async (h: Harness, runId: string): Promise<void> => {
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.drain();
  };

  it("[TC-PDFLOW-429] a dry run is not a try: three of them leave a real run's find to take the issue, with no attempt and no cool-down", async () => {
    const h = await tracker(() => [1, 2]);
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "workflow", maxAttempts: 2, cooldownMinutes: 30 }));
    for (let round = 0; round < 3; round++) {
      const run = await dry(h, workflow.id);
      // Each one finds what a real run would find, and none is held, tried or cooled down by the others.
      expect(await output(h, run)).toMatchObject({ found: true, key: "acme/app#1" });
      expect((await output(h, run)).skipped).toBeUndefined();
      await ended(h, run);
    }
    const real = await again(h, workflow.id);
    expect(await output(h, real)).toMatchObject({ found: true, key: "acme/app#1" });
    expect((await output(h, real)).skipped).toBeUndefined();
  });

  it("[TC-PDFLOW-429] an open dry run does not hold its issue from a real run, and a dry run is held by a real run as a real run would be", async () => {
    const h = await tracker(() => [1, 2]);
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "workflow" }));
    const open = await dry(h, workflow.id);
    expect(await subjectOf(h, open)).toBe("acme/app#1");
    // A second dry run is not held by the first either.
    expect((await output(h, await dry(h, workflow.id))).key).toBe("acme/app#1");
    const real = await again(h, workflow.id);
    expect(await output(h, real)).toMatchObject({ found: true, key: "acme/app#1" });
    expect((await output(h, real)).skipped).toBeUndefined();
    expect(await subjectOf(h, real)).toBe("acme/app#1");
    // The other way round it reads as a real run's find would: the real run holds the issue.
    expect(await output(h, await dry(h, workflow.id))).toMatchObject({ key: "acme/app#2", skipped: { reasons: { held: 1 } } });
  });

  it("[TC-PDFLOW-430] a dry run is left out of the workflow's counts and last run, and out of the runs about an issue unless asked for", async () => {
    const h = await tracker(() => [1, 2]);
    const workflow = await h.service.create(ORG, OWNER, queue({ held: "off" }));
    const real = await again(h, workflow.id);
    await ended(h, real);
    const run = await dry(h, workflow.id);
    await ended(h, run);
    const summary = (await h.service.list(ORG)).find((entry) => entry.id === workflow.id);
    expect(summary?.outcomes).toEqual({ days: 7, succeeded: 0, failed: 0, cancelled: 1, handedOver: 0, medianDurationMs: null });
    expect(summary?.lastRun?.id).toBe(real);
    expect((await h.service.listRuns(ORG, { subject: "acme/app#1" })).map((entry) => entry.id)).toEqual([real]);
    // Both were made at the same tick of the fake clock: compared without their order.
    expect((await h.service.listRuns(ORG, { subject: "acme/app#1", includeDry: true })).map((entry) => entry.id).sort()).toEqual([run, real].sort());
    // The workflow's own list still shows it, marked as dry.
    expect((await h.service.listRuns(ORG, { workflowId: workflow.id })).find((entry) => entry.id === run)?.dryRun).toBe(true);
    // A workflow that has had only dry runs has no last run.
    const only = await h.service.create(ORG, OWNER, queue({ held: "off" }, "Only dry"));
    await ended(h, await dry(h, only.id));
    expect((await h.service.list(ORG)).find((entry) => entry.id === only.id)?.lastRun).toBeNull();
  });

  it("[TC-PDFLOW-178] a clean-up may put a status back with issue.update, reading the subject", async () => {
    const sent: string[] = [];
    const h = await httpHarness([github()], async (request) => {
      sent.push(`${request.method} ${request.url.pathname}${request.url.search}`);
      const body = request.method === "GET" ? [raw(1)] : [];
      return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)), truncated: false, address: "203.0.113.1" };
    });
    const flow = definition(
      [
        { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app" } },
        { id: "take", type: "issue.update", config: { connection: "github", issue: "{{ subject.key }}", addLabels: ["working"], removeLabels: ["ready"] } },
        { id: "work", type: "approval", config: { title: "Work", message: "m", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } },
        { id: "clean", type: "cleanup.start", config: {} },
        { id: "back", type: "issue.update", config: { connection: "github", issue: "{{ subject.key }}", addLabels: ["ready"], removeLabels: ["working"] } },
      ],
      [["start", "find"], ["find", "take", "found"], ["take", "work"], ["clean", "back"]],
    );
    const made = await started(h, flow);
    await settle(h);
    await settle(h);
    await h.service.cancelRun(ORG, made.runId, OWNER);
    await h.drain();
    await settle(h);
    await settle(h);
    expect((await h.steps(made.runId)).get("back")).toMatchObject({ status: "succeeded", cleanup: true });
    expect(sent.filter((entry) => entry.startsWith("POST"))).toEqual(["POST /repos/acme/app/issues/1/labels", "POST /repos/acme/app/issues/1/labels"]);
    expect((await h.run(made.runId)).cleanupStatus).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-237] issue.get can save the issue to the session's host", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET"], kind: "github", internal: false });
  const WORDS = "sk-live-from-the-issue";
  const ISSUE = { number: 5, title: "Crash on save", body: `Steps with ${WORDS}\n[log](https://github.com/user-attachments/files/9/log.txt)`, html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" }, assignee: null, assignees: [], comments: 0 };
  const answer = (status: number, json: unknown) => ({ status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" });
  const file = (body: string, status = 200) => ({ status, headers: { "content-type": "text/plain" }, body: Buffer.from(body), truncated: false, address: "203.0.113.2" });

  interface Written { path: string; size: number }
  /**
   * A transfer service that keeps what was written; `conflict` makes every write find the file already there. ⚠ Like the agent
   * it does not make a folder for a file: one whose folder was not committed as a directory entry first fails FILES_TRANSFER_IO.
   */
  function transfers(conflict = false, hold?: Promise<void>): { api: NonNullable<EngineDependencies["transfers"]>; written: Written[]; owners: unknown[]; calls: string[] } {
    const written: Written[] = [];
    const owners: unknown[] = [];
    const calls: string[] = [];
    const jobs = new Map<string, { entries: Map<string, { path: string; kind: string; size: number; fingerprint: string }>; made: Set<string>; hashes: Map<string, string[]> }>();
    const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
    const api = {
      create: async (owner: unknown, input: { id: string }) => { owners.push(owner); jobs.set(input.id, { entries: new Map(), made: new Set(), hashes: new Map() }); },
      manifest: async (_owner: unknown, id: string, items: Array<{ id: string; path: string; kind: string; size: number; fingerprint: string }>) => { for (const item of items) jobs.get(id)?.entries.set(item.id, item); },
      control: async (_owner: unknown, _id: string, action: string) => void calls.push(action),
      get: async () => ({ state: "running" }),
      chunk: async (_owner: unknown, id: string, entry: string, _offset: number, digest: string, data: Uint8Array) => {
        await hold;
        if (conflict) throw new AppException("FILES_TRANSFER_CONFLICT", "exists", 409);
        const job = jobs.get(id);
        const item = job?.entries.get(entry);
        const folder = item ? item.path.slice(0, Math.max(0, item.path.lastIndexOf("/"))) : "";
        if (!job || !item || (folder !== "" && !job.made.has(folder))) throw new AppException("FILES_TRANSFER_IO", "the folder is not there", 500);
        if (digest !== sha(data)) throw new AppException("FILES_TRANSFER_DIGEST", "the chunk digest is wrong", 400);
        if (data.byteLength > 0) job.hashes.set(entry, [...(job.hashes.get(entry) ?? []), digest]);
      },
      commit: async (_owner: unknown, id: string, entry: string) => {
        const job = jobs.get(id);
        const item = job?.entries.get(entry);
        if (!job || !item) return;
        if (item.kind === "directory") job.made.add(item.path);
        else if (item.fingerprint !== sha((job.hashes.get(entry) ?? []).join(""))) throw new AppException("FILES_TRANSFER_DIGEST", "the file digest is wrong", 400);
        else written.push({ path: item.path, size: item.size });
      },
    };
    return { api: api as unknown as NonNullable<EngineDependencies["transfers"]>, written, owners, calls };
  }

  const flow = (save: Json = {}, read: Json = {}): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0, save, ...read } },
        { id: "next", type: "notify", config: { title: "Saved {{ nodes.read.output.saved.issuePath }}" } },
      ],
      [["start", "pick"], ["pick", "read"], ["read", "next"]],
      { inputs: [{ key: "who", label: "Who", type: "string", default: "anna" }] },
    );
  const tracker = (fetched: string[] = []): EgressSender => async (request) => {
    if (request.url.hostname === "api.github.com") return request.url.pathname.endsWith("/comments") ? answer(200, []) : answer(200, ISSUE);
    fetched.push(request.url.href);
    return file("file words");
  };
  const settle = async (h: Harness): Promise<void> => {
    for (let round = 0; round < 3; round++) await settleHttp(h);
    await Bun.sleep(20);
  };

  it("writes issue.md to the run's own folder on the session's host and gives later steps the paths", async () => {
    const t = transfers();
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    const { sent } = noticesFor(h);
    const first = await started(h, flow());
    await settle(h);
    const second = await started(h, flow());
    await settle(h);
    const steps = await h.steps(first.runId);
    const output = steps.get("read")?.output as { saved: { folder: string; issuePath: string; files: unknown[] }; skipped: unknown[]; attachments: unknown };
    expect(steps.get("read")?.status).toBe("succeeded");
    expect(output.saved.issuePath).toBe(`${output.saved.folder}/issue.md`);
    expect(output.saved.folder).toMatch(/^pdmux-issues\/[0-9a-f-]{36}$/);
    expect(output.saved.files).toEqual([]);
    expect(output.skipped).toEqual([]);
    expect(output.attachments).toBeNull();
    expect(t.owners[0]).toEqual({ userId: "owner", organizationId: ORG, hostId: HOST });
    expect(t.written.map((entry) => entry.path.split("/").pop())).toEqual(["issue.md", "issue.md"]);
    const other = (await h.steps(second.runId)).get("read")?.output as { saved: { folder: string } };
    expect(other.saved.folder).not.toBe(output.saved.folder);
    expect(sent.map((notice) => notice.message ?? "").join(" ")).not.toContain(WORDS);
  });

  it("downloads attachments when asked, writes them under attachments/, and the audit row holds counts and bytes only", async () => {
    const t = transfers();
    const fetched: string[] = [];
    const h = await httpHarness([github()], tracker(fetched), undefined, { transfers: t.api });
    const { sent } = noticesFor(h);
    const { runId } = await started(h, flow({ folder: "notes/{{ inputs.who }}", attachments: true }, {}));
    await settle(h);
    const output = ((await h.steps(runId)).get("read")?.output ?? {}) as { saved: { folder: string; files: Array<{ name: string; path: string; size: number; mediaType: string | null }>; bytes: number }; attachments: unknown };
    expect(output.saved.files).toEqual([{ name: "1-log", path: "notes/anna/attachments/1-log", size: 10, mediaType: "text/plain" }]);
    expect(output.attachments).toBeNull();
    expect(fetched).toEqual(["https://github.com/user-attachments/files/9/log.txt"]);
    expect(t.written.map((entry) => entry.path)).toEqual(["notes/anna/issue.md", "notes/anna/attachments/1-log"]);
    const audit = h.audits.filter((entry) => entry.action === "workflow.issue").map((entry) => entry.metadata);
    expect(audit).toEqual([{ runId, workflowId: expect.any(String), stepId: expect.any(String), tracker: "github", operation: "get", code: null, savedFiles: 2, skippedFiles: 0, savedBytes: output.saved.bytes }]);
    for (const text of [WORDS, "Crash on save", "log", "notes", "anna", "file words", "attachments"]) expect(JSON.stringify(h.audits), `audit holds ${text}`).not.toContain(text);
    // A notice says what its author's own template says (the path here); none holds the issue's or the files' words.
    for (const text of [WORDS, "Crash on save", "file words"]) expect(JSON.stringify(sent), `a notice holds ${text}`).not.toContain(text);
  });

  it("[TC-PDFLOW-438] a signed link is fetched whole but kept without its query: the output and the saved list hold the address alone", async () => {
    const signed = "https://private-user-images.githubusercontent.com/1/pic.png";
    const fetched: string[] = [];
    const sender: EgressSender = async (request) => {
      if (request.url.hostname === "api.github.com") return request.url.pathname.endsWith("/comments") ? answer(200, []) : answer(200, { ...ISSUE, body: `![pic](${signed}?jwt=SECRET-TOKEN&x=1#frag)` });
      fetched.push(request.url.href);
      return file("file words");
    };
    const t = transfers();
    const h = await httpHarness([github()], sender, undefined, { transfers: t.api });
    const { runId } = await started(h, flow({ attachments: true }, { attachments: true }));
    await settle(h);
    const step = (await h.steps(runId)).get("read");
    expect(step?.status).toBe("succeeded");
    expect(fetched).toEqual([`${signed}?jwt=SECRET-TOKEN&x=1#frag`]);
    const output = step?.output as { attachments: Array<{ ref: string }>; saved: unknown };
    // The issue's own text is the issue's; what the step adds (the attachment list, the saved paths) holds no token.
    expect(JSON.stringify([output.attachments, output.saved])).not.toContain("SECRET-TOKEN");
    expect(output.attachments.map((entry) => entry.ref)).toEqual([signed]);
  });

  it("a file already in the folder is SAVE_CONFLICT, not a replace and not a retry", async () => {
    const t = transfers(true);
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    const { runId } = await started(h, flow({ folder: "notes/taken" }, {}));
    await settle(h);
    expect((await h.steps(runId)).get("read")).toMatchObject({ status: "failed", code: "SAVE_CONFLICT", attempt: 0 });
    expect(t.calls).toContain("cancel");
  });

  it("[TC-PDFLOW-434] a value in the folder template is one path part: separators inside it never add a folder, parent or depth", async () => {
    // A title such as `Library/LaunchAgents` put the files in that folder of the host account, and a desktop system runs what is
    // put there at the next sign-in. Depth and parents come from the template's own text only.
    for (const [who, expected] of [
      ["Library/LaunchAgents", "notes/Library_LaunchAgents"],
      ["Library\\LaunchAgents", "notes/Library_LaunchAgents"],
      ["///", "notes/___"],
      ["a/../b", "notes/a_.._b"],
    ] as const) {
      const t = transfers();
      const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
      const { runId } = await started(h, flow({ folder: "notes/{{ inputs.who }}", attachments: true }, {}), { who });
      await settle(h);
      const output = ((await h.steps(runId)).get("read")?.output ?? {}) as { saved: { folder: string } };
      expect(output.saved.folder, who).toBe(expected);
      expect(t.written.map((entry) => entry.path.split("/").slice(0, 2).join("/")), who).toEqual([expected, expected]);
    }
  });

  it("refuses, before asking the tracker for anything: a folder that renders to a bad path, a host without the capability, a server without transfers", async () => {
    const asked: string[] = [];
    const watching: EgressSender = async (request) => { asked.push(request.url.href); return answer(200, ISSUE); };
    const bad = await httpHarness([github()], watching, undefined, { transfers: transfers().api });
    const run1 = await started(bad, flow({ folder: "notes/{{ inputs.who }}" }, {}), { who: "../x" });
    await settle(bad);
    expect((await bad.steps(run1.runId)).get("read")).toMatchObject({ status: "failed", code: "SAVE_FOLDER_INVALID" });
    const old = await httpHarness([github()], watching, undefined, { transfers: transfers().api });
    old.hosts[0]!.capabilities = [];
    const run2 = await started(old, flow());
    await settle(old);
    expect((await old.steps(run2.runId)).get("read")).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    const none = await httpHarness([github()], watching);
    const run3 = await started(none, flow());
    await settle(none);
    expect((await none.steps(run3.runId)).get("read")).toMatchObject({ status: "failed", code: "SAVE_UNAVAILABLE" });
    expect(asked).toEqual([]);
  });

  it("is held to the authority host.exec is held to: an operator's, on the session's host", async () => {
    expect(requiredTier({ type: "issue.get", config: { save: {} } })).toBe(requiredTier({ type: "host.exec", config: { command: "id" } }));
    const t = transfers();
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    h.state.tiers.set("owner", "read");
    const { runId } = await started(h, flow());
    await settle(h);
    expect(t.owners).toEqual([]);
    expect((await h.steps(runId)).get("read")?.status).not.toBe("succeeded");
  });

  it("a /files/ link of the issue's own repository in the issue text is saved, and another repository's is not", async () => {
    const t = transfers();
    const fetched: string[] = [];
    const body = "[own](https://github.com/acme/app/files/12/own.txt) [other](https://github.com/acme/secret/files/3/other.txt)";
    const sender: EgressSender = async (request) => {
      if (request.url.hostname === "api.github.com") return request.url.pathname.endsWith("/comments") ? answer(200, []) : answer(200, { ...ISSUE, body });
      fetched.push(request.url.href);
      return file("file words");
    };
    const h = await httpHarness([github()], sender, undefined, { transfers: t.api });
    const { runId } = await started(h, flow({ attachments: true }, {}));
    await settle(h);
    const output = (await h.steps(runId)).get("read")?.output as { saved: { files: Array<{ path: string }> }; skipped: Array<{ name: string; reason: string }> };
    expect(fetched).toEqual(["https://github.com/acme/app/files/12/own.txt"]);
    expect(output.saved.files).toHaveLength(1);
    expect(output.skipped).toEqual([{ name: "2-other", reason: "host-not-allowed" }]);
  });

  it("a save that runs out of time is SAVE_TIMEOUT, not \"nothing was changed\", is not retried, and writes nothing after the deadline", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const t = transfers(false, held);
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    const { runId } = await started(h, flow({ folder: "notes/slow" }, {}));
    await settle(h);
    await h.pass(60 * 60 * 1000);
    const step = (await h.steps(runId)).get("read");
    expect(step).toMatchObject({ status: "failed", code: "SAVE_TIMEOUT", attempt: 0, message: expect.stringContaining("may be incomplete") });
    expect(step).toMatchObject({ message: expect.not.stringContaining("nothing was changed") });
    // The held transfer is let go after the deadline: it must not commit anything.
    release();
    await settle(h);
    expect(t.written).toEqual([]);
  });

  it("at most two saves hold their files at once: a third waits for a place", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const t = transfers(false, held);
    const creates: string[] = [];
    const api = { ...t.api, create: async (owner: unknown, input: { id: string; basePath: string }) => { creates.push(input.id); await (t.api as unknown as { create: (o: unknown, i: unknown) => Promise<void> }).create(owner, input); } } as unknown as NonNullable<EngineDependencies["transfers"]>;
    const h = await httpHarness([github()], tracker(), undefined, { transfers: api });
    h.hosts[0]?.sessions.push({ name: "w2", tmuxId: "$2", state: "shell" }, { name: "w3", tmuxId: "$3", state: "shell" });
    const runs = [];
    for (let index = 0; index < 3; index++) runs.push(await started(h, flow({ folder: `notes/n${index}` }, {})));
    await settle(h);
    expect(creates).toHaveLength(2);
    release();
    await settle(h);
    await settle(h);
    expect(creates).toHaveLength(3);
    for (const { runId } of runs) expect((await h.steps(runId)).get("read")?.status).toBe("succeeded");
  });

  it("the places are kept per organisation: the run's organisation id is what keys the slots", async () => {
    const keys: string[] = [];
    const spy = spyOn(SaveSlots.prototype, "run").mockImplementation(async function (this: SaveSlots, key: string, ...rest: unknown[]) {
      keys.push(key);
      return (rest[2] as (control: { aborted: boolean }) => Promise<unknown>)({ aborted: false });
    } as never);
    const t = transfers();
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    const { runId } = await started(h, flow());
    await settle(h);
    spy.mockRestore();
    expect((await h.steps(runId)).get("read")?.status).toBe("succeeded");
    expect(keys).toEqual([ORG]);
  });

  it("an issue.get without save does what it did: no transfer, no host asked, no saved or skipped in the output", async () => {
    const t = transfers();
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    const { runId } = await started(h, definition([{ id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0 } }], [["start", "read"]]));
    await settle(h);
    const step = (await h.steps(runId)).get("read");
    expect(step?.status).toBe("succeeded");
    expect(Object.keys(step?.output ?? {})).not.toContain("saved");
    expect(Object.keys(step?.output ?? {})).not.toContain("skipped");
    expect(t.owners).toEqual([]);
    expect(h.audits.filter((entry) => entry.action === "workflow.issue").map((entry) => Object.keys(entry.metadata ?? {}))).toEqual([["runId", "workflowId", "stepId", "tracker", "operation", "code"]]);
  });

  it("[TC-PDFLOW-262] in a dry run, reads the issue, downloads and writes nothing: the step says what it would have saved, with the sizes the tracker declares", async () => {
    const t = transfers();
    const fetched: string[] = [];
    const h = await httpHarness([github()], tracker(fetched), undefined, { transfers: t.api });
    const dry = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0, save: { folder: "notes/{{ inputs.who }}", attachments: true, maxFiles: 1 } } },
      ],
      [["start", "pick"], ["pick", "read"]],
      { inputs: [{ key: "who", label: "Who", type: "string", default: "anna" }] },
    );
    const { runId, workflowId } = await startedDry(h, dry);
    await settle(h);
    const step = (await h.steps(runId)).get("read");
    expect(step?.status).toBe("succeeded");
    // The read is real: the issue's fields are the step's output. The attachment is not downloaded: GitHub declares no size, so it is not known.
    expect(step?.output).toMatchObject({ key: "acme/app#5", title: "Crash on save", sent: false });
    expect(fetched).toEqual([]);
    const issueBytes = (step?.output?.wouldSend as { files: Array<{ size: number }> } | undefined)?.files[0]?.size;
    // What a save would have answered, written or not: the folder, the paths and the sizes are pdmux's own.
    expect(step?.output?.saved).toEqual({ folder: "notes/anna", issuePath: "notes/anna/issue.md", issueCut: false, files: [{ name: "1-log", path: "notes/anna/attachments/1-log", size: null, mediaType: null }], bytes: issueBytes ?? 0 });
    expect(step?.output?.skipped).toEqual([]);
    expect(step?.output?.wouldSend).toEqual({ kind: "save", host: "build-1", folder: "notes/anna", files: [{ path: "issue.md", size: issueBytes }, { path: "attachments/1-log", size: null }], skipped: [] });
    expect(issueBytes).toBeGreaterThan(0);
    // Nothing reached the host: no transfer was created, nothing was written.
    expect(t.owners).toEqual([]);
    expect(t.written).toEqual([]);
    expect(notSentAudits(h)).toEqual([{ workflowId, nodeId: "read", kind: "save" }]);
    for (const text of [WORDS, "Crash on save", "notes", "anna", "log"]) expect(JSON.stringify(notSentAudits(h)), `audit holds ${text}`).not.toContain(text);
  });

  it("[TC-PDFLOW-473] in a dry run, a signed link is not downloaded and no address in the step's output carries a query or fragment", async () => {
    const signed = "https://private-user-images.githubusercontent.com/1/pic.png";
    const fetched: string[] = [];
    const sender: EgressSender = async (request) => {
      if (request.url.hostname === "api.github.com") return request.url.pathname.endsWith("/comments") ? answer(200, []) : answer(200, { ...ISSUE, body: `![pic](${signed}?jwt=SECRET-TOKEN&x=1#frag)` });
      fetched.push(request.url.href);
      return file("file words");
    };
    const t = transfers();
    const h = await httpHarness([github()], sender, undefined, { transfers: t.api });
    const dry = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0, attachments: true, save: { folder: "notes/one", attachments: true } } },
      ],
      [["start", "pick"], ["pick", "read"]],
    );
    const { runId } = await startedDry(h, dry);
    await settle(h);
    const step = (await h.steps(runId)).get("read");
    expect(step?.status).toBe("succeeded");
    expect(fetched).toEqual([]);
    const output = step?.output as { attachments: Array<{ ref: string }>; saved: unknown; wouldSend: unknown };
    expect(output.attachments.map((entry) => entry.ref)).toEqual([signed]);
    // What the step adds to the issue's own text (the list, the saved paths, what it would send) holds no token, query or fragment.
    expect(JSON.stringify([output.attachments, output.saved, output.wouldSend])).not.toMatch(/SECRET-TOKEN|jwt=|frag/);
  });

  it("[TC-PDFLOW-444] in a dry run, a save takes no place from the organisation's two and no process place", async () => {
    const keys: string[] = [];
    const spy = spyOn(SaveSlots.prototype, "run").mockImplementation(async function (this: SaveSlots, key: string) {
      keys.push(key);
      throw new Error("a dry run took a save place");
    } as never);
    const h = await httpHarness([github()], tracker(), undefined, { transfers: transfers().api });
    const dry = definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0, save: { folder: "notes/a", attachments: true } } },
      ],
      [["start", "pick"], ["pick", "read"]],
    );
    const { runId } = await startedDry(h, dry);
    await settle(h);
    spy.mockRestore();
    expect((await h.steps(runId)).get("read")?.status).toBe("succeeded");
    expect(keys).toEqual([]);
  });

  it("[TC-PDFLOW-342] in a dry run, a later step reads what the save would have saved, as it reads a real save's", async () => {
    const t = transfers();
    const h = await httpHarness([github()], tracker(), undefined, { transfers: t.api });
    h.engine.setPorts({ notifier: { notify: async () => {} } });
    const flow = (): Json => definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell" } },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "acme/app#5", comments: 0, save: { folder: "notes/anna", attachments: true } } },
        { id: "said", type: "notify", config: { title: "Read {{ nodes.read.output.saved.issuePath }}", message: "{{ nodes.read.output.saved.folder }}" } },
      ],
      [["start", "pick"], ["pick", "read"], ["read", "said"]],
    );
    const { runId } = await startedDry(h, flow());
    await settle(h);
    const steps = await h.steps(runId);
    expect(steps.get("read")?.status).toBe("succeeded");
    expect(steps.get("said")).toMatchObject({ status: "succeeded", output: { sent: false, wouldSend: { kind: "notify", title: "Read notes/anna/issue.md", message: "notes/anna" } } });
    expect(t.written).toEqual([]);
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});

const ELSEWHERE = "33333333-3333-4333-8333-333333333333";
const OTHER_ORG = "personal:stranger";
/** The session the runs below pick: the harness host's `$1`, named `w1`. */
const W1: ClaimSessionRef = { hostId: HOST, backend: "tmux", sessionKey: "$1" };
/** A person's session on the second host; automation is off there, so no pick takes it. */
const W7: ClaimSessionRef = { hostId: HOST2, backend: "tmux", sessionKey: "$7" };

/**
 * The grant harness with a real claims service over the same database: the hosts as rows (a
 * claim names its host), a second host whose sessions no pick may take, a host of another
 * organization, and the lease store telling the claims when a lease ends, as on the server.
 */
async function claimHarness(options: { claims?: boolean } = {}, extra: Partial<EngineDependencies> = {}): Promise<Harness & { slots: AutomationSlots; ended: AuditEntry[]; claims: ClaimsService; published: string[]; notices: PdmuxNotice[]; reportOther(sessions: string[]): void }> {
  const h = await grantHarness(extra);
  const rows = h.db.getRepository(Host);
  await rows.insert([
    { id: HOST, organizationId: ORG, label: "build-1" },
    { id: HOST2, organizationId: ORG, label: "build-2" },
    { id: ELSEWHERE, organizationId: OTHER_ORG, label: "elsewhere" },
  ]);
  h.hosts.push({ id: HOST2, label: "build-2", online: true, tags: [], sessions: [{ name: "w7", tmuxId: "$7", state: "shell", enabled: false }] });
  const elsewhere: FakeSession[] = [];
  const published: string[] = [];
  const notices: PdmuxNotice[] = [];
  const claims = new ClaimsService(
    h.db.getRepository(WorkClaim),
    {
      async get(organizationId, hostId) {
        const row = await rows.findOne({ where: { id: hostId, organizationId } });
        if (!row) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        const sessions = hostId === ELSEWHERE ? elsewhere : (h.hosts.find((host) => host.id === hostId)?.sessions ?? []);
        return { id: row.id, label: row.label, lastHeartbeat: { sessions: sessions.map((session) => ({ name: session.name, tmuxId: session.tmuxId, attached: 0, windows: 1 })) } };
      },
      async labels(ids) {
        const found = await rows.find({ where: { id: In([...ids]) } });
        return new Map(found.map((row) => [row.id, row.label]));
      },
    },
    { publishClaimsChanged: (scope) => published.push(scope) },
    { emit: async (notice) => { notices.push(notice); } },
    () => h.clock.now,
  );
  h.slots.onEnded((ended) => claims.leasesEnded(ended));
  if (options.claims !== false) (h.engine as unknown as { deps: EngineDependencies }).deps.claims = claims;
  return Object.assign(h, {
    claims,
    published,
    notices,
    reportOther(sessions: string[]) {
      elsewhere.splice(0, elsewhere.length, ...sessions.map((tmuxId) => ({ name: `x${tmuxId.slice(1)}`, tmuxId })));
    },
  });
}

/** start → pick → the nodes given, in a line unless edges are given. */
function claimFlow(nodes: Json[], edges?: Array<[string, string, string?]>, pick: Json = {}): Json {
  const ids = ["pick", ...nodes.map((node) => String(node.id))];
  return definition(
    [{ id: "pick", type: "session.pick", config: { want: "shell", ...pick } }, ...nodes],
    edges ?? [["start", "pick"], ...ids.slice(1).map((id, index) => [ids[index], id] as [string, string])],
    { inputs: [{ key: "repo", label: "Repository", type: "text" }, { key: "area", label: "Area", type: "text" }, { key: "issue", label: "Issue", type: "text" }] },
  );
}

/** A pause the spec ends with `h.pass(60_000)`, so a test can look while the run holds the session. */
const HOLD: Json = { id: "hold", type: "delay", config: { ms: 60_000 } };

describe("[TC-PDCOORD-086] a claim.set that renders outside text with a control character into its issue fails by the claim rule", () => {
  it("[TC-PDCOORD-086] fails with CLAIM_ISSUE_INVALID, not a database error, and sets nothing", async () => {
    // A NUL does not get this far: a run's inputs are stored well-formed, with U+FFFD in its place.
    for (const issue of ["PD-7\u001b[2J", "PD-\u202e7"]) {
      const h = await claimHarness();
      const { runId } = await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "{{ inputs.issue }}", stage: "implement" } }]), { issue });
      expect((await h.steps(runId)).get("claim"), JSON.stringify(issue)).toMatchObject({ status: "failed", code: "CLAIM_ISSUE_INVALID" });
      expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
    }
  });
});

describe("[TC-PDCOORD-046] claim.set says what the run's session works on, under the run's lease", () => {
  it("[TC-PDCOORD-046] creates the session's claim, takes clear, and audits it without the patterns", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "PD-7", branch: "fix/sort", paths: ["src/**"], stage: "implement" } },
      HOLD,
    ]));
    const step = (await h.steps(runId)).get("claim");
    expect(step).toMatchObject({ status: "succeeded", branch: "clear" });
    const [row] = await h.db.getRepository(WorkClaim).find();
    expect(step?.output).toEqual({
      claimId: row?.id, repo: "acme/app", issue: "PD-7", branch: "fix/sort", paths: ["src/**"], stage: "implement",
      created: true, changed: true, adopted: false, overlaps: [], overlapCount: 0,
    });
    // The session's claim, as a person's session would have it, held under the run's lease.
    const lease = await h.slots.holder(RESOURCE);
    expect(row).toMatchObject({ hostId: HOST, backend: "tmux", sessionKey: "$1", ownerName: "w1", runId: null, leaseSlotId: lease?.id });
    expect((await h.claims.list(ORG)).map((claim) => [claim.repo, claim.owner.name, claim.owner.hostLabel])).toEqual([["acme/app", "w1", "build-1"]]);
    expect(h.audits.filter((entry) => entry.action.startsWith("claim."))).toEqual([{
      action: "claim.set",
      actorId: "owner",
      actorName: "Owner",
      targetType: "claim",
      targetId: row?.id,
      metadata: { repo: "acme/app", issue: "PD-7", stage: "implement", patterns: 1, hostId: HOST, backend: "tmux", session: "$1", created: true, adopted: false, via: "workflow", runId, nodeId: "claim" },
    }]);
    expect(JSON.stringify(h.audits)).not.toContain("src/**");
  });
});

describe("[TC-PDCOORD-047] an overlap is a branch the run takes, and the claim is set all the same", () => {
  it("[TC-PDCOORD-047] takes overlap with the other claim as the home page shows it, from its own organization only", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W7, { repo: "acme/app", issue: "PD-3", paths: ["src/**"], stage: "plan" });
    h.reportOther(["$9"]);
    await h.claims.set(OTHER_ORG, { hostId: ELSEWHERE, backend: "tmux", sessionKey: "$9" }, { repo: "acme/app", stage: "implement" });
    const { runId } = await started(h, claimFlow(
      [
        { id: "claim", type: "claim.set", config: { repo: "Acme/App", paths: ["src/lib/**"], stage: "implement" } },
        { id: "warn", type: "condition", config: { left: "{{ nodes.claim.output.overlaps.0.session }}", op: "eq", right: "w7" } },
        HOLD,
        { id: "stay", type: "delay", config: { ms: 60_000 } },
      ],
      [["start", "pick"], ["pick", "claim"], ["claim", "warn", "overlap"], ["claim", "hold", "clear"], ["warn", "stay"]],
    ));
    const steps = await h.steps(runId);
    expect(steps.get("claim")).toMatchObject({ status: "succeeded", branch: "overlap" });
    // What the step lists is there for the next step to read.
    expect(steps.get("warn")).toMatchObject({ status: "succeeded", branch: "true" });
    expect(steps.get("hold")?.status ?? "skipped").toBe("skipped");
    expect(steps.get("claim")?.output).toMatchObject({
      created: true,
      overlapCount: 1,
      overlaps: [{ repo: "acme/app", issue: "PD-3", branch: null, stage: "plan", session: "w7", host: "build-2", pairs: [{ mine: "src/lib/**", theirs: "src/**" }], truncated: false }],
    });
    expect(JSON.stringify(steps.get("claim")?.output)).not.toContain("elsewhere");
    // Set all the same, and announced as a session's own claim would be.
    expect((await h.claims.list(ORG)).map((claim) => claim.owner.name).sort()).toEqual(["w1", "w7"]);
    expect(h.notices.map((notice) => notice.event)).toEqual(["claim.overlap"]);
  });
});

describe("[TC-PDFLOW-345] a dry run sets and releases no claim and tells nobody; claim.check still reads", () => {
  it("[TC-PDFLOW-345] takes the branch a set would have taken, says what it would have claimed, and leaves no row and no notice", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W7, { repo: "acme/app", issue: "PD-3", paths: ["src/**"], stage: "plan" });
    const published = h.published.length;
    const { runId, workflowId } = await startedDry(h, claimFlow(
      [
        { id: "claim", type: "claim.set", config: { repo: "Acme/App", issue: "PD-7", paths: ["src/lib/**"], stage: "implement" } },
        { id: "look", type: "claim.check", config: {} },
        { id: "drop", type: "claim.release", config: {} },
        HOLD,
      ],
      [["start", "pick"], ["pick", "claim"], ["claim", "look", "overlap"], ["look", "drop"], ["drop", "hold"]],
    ));
    const steps = await h.steps(runId);
    // The comparison is a read: the branch is the one the set would have taken.
    expect(steps.get("claim")).toMatchObject({ status: "succeeded", branch: "overlap" });
    expect(steps.get("claim")?.output).toMatchObject({
      claimId: null, repo: "Acme/App", issue: "PD-7", branch: null, paths: ["src/lib/**"], stage: "implement",
      created: null, changed: null, adopted: null, overlapCount: 1,
      sent: false, wouldSend: { kind: "claim", action: "set", repo: "Acme/App", issue: "PD-7", branch: null, paths: ["src/lib/**"], stage: "implement" },
    });
    // A check reads for real: the session holds no claim, since none was set.
    expect(steps.get("look")).toMatchObject({ status: "succeeded", branch: "clear", output: { repo: null, claims: [] } });
    expect(steps.get("drop")?.output).toEqual({ released: [], kept: 0, sent: false, wouldSend: { kind: "claim", action: "release", repo: null } });
    // No row, no overlap notice, no screen told to read again, no claim audit: only the not-sent records.
    expect((await h.db.getRepository(WorkClaim).find()).map((row) => row.sessionKey)).toEqual(["$7"]);
    expect(h.notices).toEqual([]);
    expect(h.published).toHaveLength(published);
    expect(h.audits.filter((entry) => entry.action.startsWith("claim."))).toEqual([]);
    expect(notSentAudits(h)).toEqual([{ workflowId, nodeId: "claim", kind: "claim" }, { workflowId, nodeId: "drop", kind: "claim" }]);
  });

  it("[TC-PDFLOW-345] refuses a held-back set's input as a real set does", async () => {
    const h = await claimHarness();
    const { runId } = await startedDry(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "{{ inputs.issue }}", stage: "implement" } }]), { issue: "x".repeat(201) });
    expect((await h.steps(runId)).get("claim")).toMatchObject({ status: "failed", code: "CLAIM_ISSUE_INVALID" });
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
  });
});

describe("[TC-PDFLOW-344] the gallery's issue-to-pull-request template runs dry from start to end", () => {
  const github = (): ResolvedConnection => connection("github", "https://api.github.com", { methods: ["GET", "POST", "PATCH", "DELETE"], kind: "github", internal: false });
  const ISSUE = { number: 12, title: "Sort is wrong", body: "Steps\n[log](https://github.com/user-attachments/files/9/log.txt)", html_url: "https://github.com/acme/app/issues/12", labels: [], state: "open", user: { login: "octo" }, assignee: null, assignees: [], comments: 0 };
  const KEY = "acme/app#12";
  const PR = "https://github.com/acme/app/pull/13";
  const json = (body: unknown) => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)), truncated: false, address: "203.0.113.1" });
  const RULES = ["tests", "no-push", "branch", "clean"];

  /** The template as the gallery makes it, saved and started dry by a person signed in (an answer that grants is a person's), on a host whose agent reads, checks and receives files. */
  async function dryTemplate(): Promise<{
    h: Awaited<ReturnType<typeof claimHarness>>; runId: string; workflowId: string; files: FakeFiles; session: FakeSession;
    writes: string[]; transfers: string[]; checks: Array<{ request: SessionCheckRequest; resolve: (result: SessionCheckResult & { sent: boolean }) => void }>;
  }> {
    const writes: string[] = [];
    const transfers: string[] = [];
    const checks: Array<{ request: SessionCheckRequest; resolve: (result: SessionCheckResult & { sent: boolean }) => void }> = [];
    const files = new FakeFiles();
    const sender: EgressSender = async (request) => {
      if (request.url.hostname !== "api.github.com") return { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("file words"), truncated: false, address: "203.0.113.2" };
      if (request.method !== "GET") writes.push(`${request.method} ${request.url.pathname}`);
      if (request.url.pathname === "/repos/acme/app/issues") return json([ISSUE]);
      return request.url.pathname.endsWith("/comments") ? json([]) : json(ISSUE);
    };
    const h = await claimHarness({}, {
      connections: { resolve: async (_organizationId, name) => (name === "github" ? github() : null) },
      http: sender,
      files,
      checks: { run: (_hostId, request) => new Promise((resolve) => checks.push({ request, resolve })) },
      // A dry save starts no transfer: every call is recorded, and none is expected.
      transfers: new Proxy({}, { get: (_target, name) => async () => { transfers.push(String(name)); } }) as NonNullable<EngineDependencies["transfers"]>,
    });
    const host = h.hosts[0] as FakeHost;
    host.agentVersion = "0.1.49";
    const session = host.sessions[0] as FakeSession;
    const { runId, workflowId } = await startedDry(h, issueTemplate as Json, {}, PERSON);
    await settle(h);
    return { h, runId, workflowId, files, session, writes, transfers, checks };
  }

  const settle = async (h: Harness): Promise<void> => {
    for (let round = 0; round < 4; round++) await settleHttp(h);
    await Bun.sleep(20);
  };

  /** The CLI starts and goes idle, ready for the first prompt. */
  async function cliReady(h: Harness, session: FakeSession): Promise<void> {
    const start = h.dispatch.submits.find((submit) => submit.action === "start");
    Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
    await h.finish(start?.id ?? "", "done");
  }

  /** A pass of the task: it writes `line`, and the check answers each rule `passed`. */
  async function pass(t: Awaited<ReturnType<typeof dryTemplate>>, number: number, line: string, passed?: boolean): Promise<void> {
    t.files.entries.set(resultPath(t.runId, { node: "work", pass: number }), { text: line });
    await taskTurn(t.h, t.session);
    if (passed === undefined) return;
    const before = t.h.jobs.length;
    t.checks[t.checks.length - 1]?.resolve({ commandId: randomUUID(), code: "ok", message: "", sent: true, verdicts: RULES.map((id) => ({ id, passed, reason: passed ? "ran" : "not-run", count: passed ? 1 : 0 })) });
    for (let tries = 0; tries < 200 && t.h.jobs.length === before; tries++) await Bun.sleep(2);
    await t.h.drain();
  }

  it("[TC-PDFLOW-344] finds, saves, claims, works, checks, asks and comments, and writes nothing outside the run", async () => {
    const t = await dryTemplate();
    const { h, runId, workflowId } = t;
    let steps = await h.steps(runId);
    expect((await h.run(runId))).toMatchObject({ dryRun: true, subjectKey: KEY });
    // The save reads for real and answers with the folder it would have written.
    const saved = steps.get("read")?.output?.saved as { folder: string; issuePath: string } | undefined;
    expect(steps.get("read")).toMatchObject({ status: "succeeded", output: { key: KEY, sent: false } });
    expect(saved?.issuePath).toBe(`${saved?.folder}/issue.md`);
    expect(steps.get("claim")).toMatchObject({ status: "succeeded", branch: "clear", output: { claimId: null, issue: KEY, branch: "pdmux/12", sent: false } });
    // The CLI starts with no mode flag: the host account's default mode applies.
    expect(h.dispatch.submits.map((submit) => [submit.action, submit.request.permissionMode])).toEqual([["start", "default"]]);

    await cliReady(h, t.session);
    const prompt = h.dispatch.submits[1];
    expect(prompt?.action).toBe("send");
    expect(String(prompt?.request.text)).toContain(`~/${saved?.folder}`);
    expect(String(prompt?.request.text)).toContain("pass 1 of 3");
    await pass(t, 1, "DONE", true);
    expect(t.checks[0]?.request.since).toBe(prompt?.id);
    expect(t.checks[0]?.request.rules.map((rule) => rule.id)).toEqual(RULES);

    const [approval] = await h.service.pendingApprovals(ORG, PERSON);
    expect(approval).toMatchObject({ title: `Push ${KEY}?`, options: [{ id: "push", grants: ["push"] }, { id: "stop" }] });
    await h.service.decide(ORG, approval?.stepId ?? "", PERSON, "push");
    await h.drain();
    const ship = h.dispatch.submits[2];
    expect(String(ship?.request.text)).toContain("pdmux/12");
    t.files.entries.set(resultPath(runId, { node: "ship" }), { text: PR });
    await taskTurn(h, t.session);
    await settle(h);

    steps = await h.steps(runId);
    expect(steps.get("ask")?.output?.granted).toMatchObject({ names: ["push"] });
    expect(steps.get("ship")).toMatchObject({ status: "succeeded", branch: "pushed", output: { value: PR } });
    expect(steps.get("update")).toMatchObject({
      status: "succeeded",
      output: { sent: false, wouldSend: { kind: "issue", key: KEY, comment: `pdmux opened a pull request for this issue: ${PR}` } },
    });
    expect((await h.run(runId)).status).toBe("succeeded");
    // Nothing left the run: no tracker write, no file sent, no claim stored, nobody told.
    expect(t.writes).toEqual([]);
    expect(t.transfers).toEqual([]);
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
    expect(h.notices).toEqual([]);
    expect(notSentAudits(h)).toEqual([
      { workflowId, nodeId: "read", kind: "save" },
      { workflowId, nodeId: "claim", kind: "claim" },
      { workflowId, nodeId: "update", kind: "issue" },
    ]);
  });

  it("[TC-PDFLOW-344] a blocked task hands the run over with what the CLI wrote", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    await pass(t, 1, "BLOCKED the tests need a database");
    const steps = await t.h.steps(t.runId);
    expect(steps.get("tries")).toMatchObject({ status: "succeeded", branch: "blocked" });
    expect(steps.get("stuck")?.output?.message).toBe(`${KEY} needs a person. What the coding CLI wrote last: BLOCKED the tests need a database`);
    expect(steps.get("spent")).toBeUndefined();
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });

  it("[TC-PDFLOW-344] three checks that find something missing hand the run over with how many passes were used", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    for (const number of [1, 2, 3]) {
      expect(String(t.h.dispatch.submits.at(-1)?.request.text)).toContain(`pass ${number} of 3`);
      await pass(t, number, "DONE", false);
    }
    const steps = await t.h.steps(t.runId);
    expect(steps.get("tries")).toMatchObject({ status: "succeeded", branch: "exhausted" });
    expect(steps.get("spent")?.output?.message).toBe(`${KEY} did not pass its checks in 3 of 3 passes. Each pass and its check are on the run page.`);
    expect(steps.get("stuck")).toBeUndefined();
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });

  it("[TC-PDFLOW-344] a cancelled run's clean-up comments on the issue, held back like the rest", async () => {
    const t = await dryTemplate();
    await t.h.service.cancelRun(ORG, t.runId, PERSON);
    await settle(t.h);
    const note = (await t.h.db.getRepository(WorkflowStep).find({ where: { runId: t.runId, nodeId: "note" } }))[0];
    expect(note).toMatchObject({ status: "succeeded", cleanup: true, output: { sent: false, wouldSend: { kind: "issue", key: KEY, comment: "The pdmux run on this issue stopped before it finished. A person decides what happens next." } } });
    expect(t.writes).toEqual([]);
  });
  /** A person types in the session while the CLI works on the first pass: the lease stops, as `noteHeartbeat` records it. */
  async function typedInPass(t: Awaited<ReturnType<typeof dryTemplate>>, line?: string): Promise<string> {
    const leaseId = String((await t.h.steps(t.runId)).get("pick")?.output?.leaseId);
    const typed = Math.floor(t.h.clock.now / 1000) + 1;
    t.h.dispatch.intervened.set(leaseId, typed);
    if (line !== undefined) t.files.entries.set(resultPath(t.runId, { node: "work", pass: 1 }), { text: line });
    await taskTurn(t.h, t.session, { humanInputAt: typed });
    await settle(t.h);
    return leaseId;
  }
  const TYPED = `A person typed in the session of ${KEY}, so the run let go of it. The run can be continued from a step on its page, unless somebody types in the session again first.`;

  it("[TC-PDFLOW-614] a person who typed during a pass hands the run over, where the next pass's prompt would be refused", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    const sent = t.h.dispatch.submits.length;
    const leaseId = await typedInPass(t);
    const steps = await t.h.steps(t.runId);
    expect(steps.get("work")).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(t.h.dispatch.acknowledged.map((entry) => entry.leaseId)).toEqual([leaseId]);
    expect(steps.get("typed")?.output?.message).toBe(TYPED);
    expect(t.h.dispatch.submits).toHaveLength(sent);
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });

  it("[TC-PDFLOW-615] a person who typed while the work got done hands the run over before the check, the question and the push", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    await typedInPass(t, "DONE");
    const steps = await t.h.steps(t.runId);
    expect(steps.get("work")).toMatchObject({ status: "succeeded", branch: "intervened" });
    expect(steps.get("typed")?.output?.message).toBe(TYPED);
    expect(t.checks).toEqual([]);
    expect(await t.h.service.pendingApprovals(ORG, PERSON)).toEqual([]);
    expect([steps.get("check"), steps.get("ask"), steps.get("ship")]).toEqual([undefined, undefined, undefined]);
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });

  it("[TC-PDFLOW-616] BLOCKED: and the reason on the first line take blocked, and the hand-over shows the reason", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    expect(String(t.h.dispatch.submits[1]?.request.text)).toContain("or BLOCKED: and the reason, on that same line, when you cannot go on");
    await pass(t, 1, "BLOCKED: the tests need a database 🐘\nThe second line is not read.");
    const steps = await t.h.steps(t.runId);
    expect(steps.get("work")).toMatchObject({ branch: "blocked", output: { value: "BLOCKED: the tests need a database 🐘" } });
    expect(steps.get("stuck")?.output?.message).toBe(`${KEY} needs a person. What the coding CLI wrote last: BLOCKED: the tests need a database 🐘`);
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });
  it("[TC-PDFLOW-620] a person who typed after the work's turn makes the push fail, and the run is handed over from that step", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    await pass(t, 1, "DONE", true);
    // A person types during the question's hour: the push's prompt is refused.
    const leaseId = String((await t.h.steps(t.runId)).get("pick")?.output?.leaseId);
    t.h.dispatch.intervened.set(leaseId, Math.floor(t.h.clock.now / 1000) + 1);
    const [approval] = await t.h.service.pendingApprovals(ORG, PERSON);
    await t.h.service.decide(ORG, approval?.stepId ?? "", PERSON, "push");
    await t.h.drain();
    await settle(t.h);
    const steps = await t.h.steps(t.runId);
    expect(steps.get("ship")).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
    expect(steps.get("unshipped")?.output?.message).toBe(`pdmux could not finish the push for ${KEY}. The push step on the run page says why. To push again, continue the run on that page from the question before the push: a person's answer lets the session push again.`);
    expect(steps.get("update")).toBeUndefined();
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
  });

  it("[TC-PDFLOW-639] after a failed push the grant is gone with the lease, and the run is handed over", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    await pass(t, 1, "DONE", true);
    const leaseId = String((await t.h.steps(t.runId)).get("pick")?.output?.leaseId);
    t.h.dispatch.intervened.set(leaseId, Math.floor(t.h.clock.now / 1000) + 1);
    const [approval] = await t.h.service.pendingApprovals(ORG, PERSON);
    await t.h.service.decide(ORG, approval?.stepId ?? "", PERSON, "push");
    await t.h.drain();
    await settle(t.h);
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
    const host = t.h.hosts[0] as FakeHost;
    // The grant was on the run's lease, which went back when the run ended: nothing to push with.
    expect(await t.h.slots.grantsOn(`lease:${host.id}/tmux/${t.session.tmuxId}`)).toBeNull();
  });

  it("[TC-PDFLOW-653] the handed-over run continues with its issue from work, typed, ship and ask; only the question grants the push again", async () => {
    const t = await dryTemplate();
    await cliReady(t.h, t.session);
    await pass(t, 1, "DONE", true);
    const leaseId = String((await t.h.steps(t.runId)).get("pick")?.output?.leaseId);
    t.h.dispatch.intervened.set(leaseId, Math.floor(t.h.clock.now / 1000) + 1);
    const [approval] = await t.h.service.pendingApprovals(ORG, PERSON);
    await t.h.service.decide(ORG, approval?.stepId ?? "", PERSON, "push");
    await t.h.drain();
    await settle(t.h);
    expect((await t.h.run(t.runId)).status).toBe("handed-over");
    const lease = `lease:${(t.h.hosts[0] as FakeHost).id}/tmux/${t.session.tmuxId}`;
    const seen: Record<string, unknown> = {};
    for (const nodeId of ["work", "typed", "ship"]) {
      const next = await t.h.service.continueRun(ORG, t.runId, PERSON, { nodeId, confirm: true });
      await settle(t.h);
      const steps = await t.h.steps(next.id);
      const ran = [...steps.entries()].filter(([, step]) => !step.carriedFromRunId).map(([id, step]) => `${id}:${step.status}`).sort();
      seen[nodeId] = { subject: (await t.h.run(next.id)).subjectKey, ran, grants: (await t.h.slots.grantsOn(lease))?.names ?? null };
      await t.h.service.cancelRun(ORG, next.id, PERSON);
      await settle(t.h);
    }
    // From work or from typed (a hand-over inside the repeat) the repeat runs again from its entry; from ship the push is
    // prompted on a lease with no grant, which a host that asks `lease can push` refuses.
    const again = (first: string[]) => ({ subject: KEY, grants: [], ran: ["start:succeeded", ...first].sort() });
    expect(seen).toEqual({ work: again(["tries:waiting", "work:waiting"]), typed: again(["tries:waiting", "work:waiting"]), ship: again(["ship:waiting"]) });
    const asked = await t.h.service.continueRun(ORG, t.runId, PERSON, { nodeId: "ask", confirm: true });
    await settle(t.h);
    expect((await t.h.slots.grantsOn(lease))?.names).toEqual([]);
    const [question] = await t.h.service.pendingApprovals(ORG, PERSON);
    expect(question).toMatchObject({ title: `Push ${KEY}?` });
    await t.h.service.decide(ORG, question?.stepId ?? "", PERSON, "push");
    await t.h.drain();
    expect((await t.h.slots.grantsOn(lease))?.names).toEqual(["push"]);
    expect((await t.h.run(asked.id)).subjectKey).toBe(KEY);
  });
});

describe("[TC-PDCOORD-059] a claim step lists ten overlapping claims at most, and says how many there were", () => {
  it("[TC-PDCOORD-059] keeps the first ten and counts all twelve", async () => {
    const h = await claimHarness();
    const host2 = h.hosts.find((host) => host.id === HOST2);
    host2?.sessions.splice(0, 1, ...Array.from({ length: 12 }, (_, index) => ({ name: `w${index + 10}`, tmuxId: `$${index + 10}`, state: "shell", enabled: false })));
    for (let index = 0; index < 12; index++) {
      await h.claims.set(ORG, { hostId: HOST2, backend: "tmux", sessionKey: `$${index + 10}` }, { repo: "acme/app", stage: "plan" });
    }
    const { runId } = await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } }, HOLD]));
    const output = (await h.steps(runId)).get("claim")?.output as { overlaps: unknown[]; overlapCount: number };
    expect([output.overlaps.length, output.overlapCount]).toEqual([10, 12]);
  });
});

describe("[TC-PDCOORD-048] a set needs the run's lease, and a claim step a picked session", () => {
  it("[TC-PDCOORD-048] after the run let go of the session, a set fails and claims nothing", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "let", type: "lease.release" },
      { id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } },
    ]));
    expect((await h.steps(runId)).get("claim")).toMatchObject({ status: "failed", code: "CLAIM_NO_LEASE" });
    expect((await h.run(runId)).status).toBe("failed");
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
  });

  it("[TC-PDCOORD-048] a pick that found nothing leaves the step no session, and a server without claims says so", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", tags: ["nowhere"] }, timeoutMs: 1_000, onError: "continue" },
        { id: "claim", type: "claim.check", config: {} },
      ],
      [["start", "pick"], ["pick", "claim"]],
    ));
    await h.pass(2_000);
    expect((await h.steps(runId)).get("claim")).toMatchObject({ status: "failed", code: "SESSION_NOT_PICKED" });

    const bare = await claimHarness({ claims: false });
    const second = await started(bare, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "plan" } }]));
    expect((await bare.steps(second.runId)).get("claim")).toMatchObject({ status: "failed", code: "CLAIMS_UNAVAILABLE" });
  });
});

describe("[TC-PDCOORD-049] a claim the run set ends when its lease on the session ends", () => {
  const claimed = (h: Harness) => h.db.getRepository(WorkClaim).find();

  it("[TC-PDCOORD-049] with lease.release, and the screens are told", async () => {
    const h = await claimHarness();
    await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } },
      HOLD,
      { id: "let", type: "lease.release" },
      { id: "after", type: "delay", config: { ms: 60_000 } },
    ]));
    expect(await claimed(h)).toHaveLength(1);
    h.published.length = 0;
    await h.pass(60_000);
    expect(await claimed(h)).toEqual([]);
    expect(h.published).toEqual([ORG]);
  });

  it("[TC-PDCOORD-049] with the run's end, and with the lease's expiry", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } }]));
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(await claimed(h)).toEqual([]);

    const k = await claimHarness();
    await started(k, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } }, { id: "long", type: "delay", config: { ms: 600_000 } }], undefined, { leaseTtlSec: 60 }));
    expect(await claimed(k)).toHaveLength(1);
    k.clock.now += 61_000;
    await k.slots.expire();
    expect(await claimed(k)).toEqual([]);
  });

  it("[TC-PDCOORD-049] with the session", async () => {
    const h = await claimHarness();
    await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "acme/app", stage: "implement" } }, HOLD]));
    await h.claims.noteHeartbeat(HOST, []);
    expect(await claimed(h)).toEqual([]);
  });
});

describe("[TC-PDCOORD-050] a claim the session had before the run is updated, said to be found, and left", () => {
  it("[TC-PDCOORD-050] the run's end leaves it, with what the run set, and a release in the run leaves it too", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W1, { repo: "acme/app", issue: "PD-1", paths: ["docs/**"], stage: "plan" });
    const { runId } = await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "PD-1", paths: ["src/**"], stage: "review" } },
      { id: "drop", type: "claim.release", config: {} },
    ]));
    const steps = await h.steps(runId);
    expect(steps.get("claim")?.output).toMatchObject({ created: false, changed: true, adopted: true });
    expect(steps.get("drop")?.output).toEqual({ released: [], kept: 1 });
    expect(h.audits.find((entry) => entry.action === "claim.set")?.metadata).toMatchObject({ created: false, adopted: true });
    expect((await h.run(runId)).status).toBe("succeeded");
    expect((await h.db.getRepository(WorkClaim).find()).map((row) => [row.sessionKey, row.stage, row.paths, row.leaseSlotId])).toEqual([["$1", "review", ["src/**"], null]]);
  });
});

describe("[TC-PDCOORD-051] claim.check compares and sets nothing", () => {
  it("[TC-PDCOORD-051] named paths leave the session's own claim out; the session's claims as they stand; with or without the lease", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W7, { repo: "acme/app", paths: ["src/**"], stage: "plan" });
    const { runId } = await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", paths: ["lib/**"], stage: "implement" } },
      { id: "named", type: "claim.check", config: { repo: "acme/app", paths: ["src/lib/**", "lib/**"] } },
      { id: "own", type: "claim.check", config: {} },
      { id: "let", type: "lease.release" },
      { id: "after", type: "claim.check", config: {} },
    ]));
    const steps = await h.steps(runId);
    expect(steps.get("claim")?.branch).toBe("clear");
    expect(steps.get("named")).toMatchObject({ branch: "overlap", output: { repo: "acme/app", claims: [], overlapCount: 1, overlaps: [{ session: "w7", pairs: [{ mine: "src/lib/**", theirs: "src/**" }] }] } });
    const claimId = steps.get("claim")?.output?.claimId;
    expect(steps.get("own")).toMatchObject({ branch: "clear", output: { repo: null, claims: [{ claimId, repo: "acme/app", issue: null, branch: null, stage: "implement" }], overlaps: [], overlapCount: 0 } });
    // The lease went, and the run's claim with it: nothing of the session's is left to compare.
    expect(steps.get("after")).toMatchObject({ status: "succeeded", branch: "clear", output: { claims: [] } });
    expect((await h.claims.list(ORG)).map((claim) => claim.owner.name)).toEqual(["w7"]);
    expect(h.audits.filter((entry) => entry.action.startsWith("claim.")).map((entry) => entry.action)).toEqual(["claim.set"]);
  });

  it("[TC-PDCOORD-051] the session's own claim that overlaps takes overlap", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W7, { repo: "acme/app", paths: ["src/**"], stage: "plan" });
    const { runId } = await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", paths: ["src/a.ts"], stage: "implement" } },
      { id: "own", type: "claim.check", config: {} },
      HOLD,
    ]));
    expect((await h.steps(runId)).get("own")).toMatchObject({ branch: "overlap", output: { overlapCount: 1, overlaps: [{ session: "w7", repo: "acme/app" }] } });
  });
});

describe("[TC-PDCOORD-052] claim.release removes what the run set, and succeeds when there is nothing", () => {
  it("[TC-PDCOORD-052] one repository, then the rest, then nothing", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "app", type: "claim.set", config: { repo: "acme/app", stage: "implement" } },
      { id: "web", type: "claim.set", config: { repo: "acme/web", stage: "implement" } },
      { id: "one", type: "claim.release", config: { repo: "ACME/web" } },
      { id: "rest", type: "claim.release", config: {} },
      { id: "none", type: "claim.release", config: {} },
      HOLD,
    ]));
    const steps = await h.steps(runId);
    expect(steps.get("one")?.output).toEqual({ released: [{ claimId: steps.get("web")?.output?.claimId, repo: "acme/web" }], kept: 0 });
    expect(steps.get("rest")?.output).toEqual({ released: [{ claimId: steps.get("app")?.output?.claimId, repo: "acme/app" }], kept: 0 });
    expect(steps.get("none")).toMatchObject({ status: "succeeded", output: { released: [], kept: 0 } });
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
    expect(h.audits.filter((entry) => entry.action === "claim.release").map((entry) => [entry.metadata?.repo, entry.metadata?.via, entry.metadata?.nodeId])).toEqual([
      ["acme/web", "workflow", "one"],
      ["acme/app", "workflow", "rest"],
    ]);
  });
});

describe("[TC-PDCOORD-078] claim steps inside a repeat group: each pass sets the same claim again, under the same lease", () => {
  /** pick → work [claim → (drop) → ask ─(again)→ work] ─(done)→ hold */
  const looping = (drop: boolean): Json => claimFlow(
    [
      { id: "work", type: "repeat", config: { max: 3 } },
      { id: "claim", type: "claim.set", group: "work", config: { repo: "acme/app", issue: "PD-{{ repeat.work.pass }}", stage: "implement" } },
      ...(drop ? [{ id: "drop", type: "claim.release", group: "work", config: {} }] : []),
      { id: "ask", type: "approval", group: "work", config: { title: "Again?", options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }] } },
      HOLD,
    ],
    [["start", "pick"], ["pick", "work"], ...(drop ? [["claim", "drop"], ["drop", "ask"]] as Array<[string, string]> : [["claim", "ask"]] as Array<[string, string]>), ["ask", "work", "again"], ["work", "hold", "done"]],
  );
  async function answer(h: Harness, option: string): Promise<void> {
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, option);
    await h.drain();
  }
  const passes = async (h: Harness, runId: string, nodeId: string) =>
    (await h.db.getRepository(WorkflowStep).find({ where: { runId, nodeId }, order: { pass: "ASC" } })).map((row) => row.output);

  it("[TC-PDCOORD-078] a later pass updates the run's own claim: not created, not found, still the run's", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, looping(false));
    await answer(h, "again");
    await answer(h, "ok");
    const [first, second] = await passes(h, runId, "claim");
    expect(first).toMatchObject({ issue: "PD-1", created: true, adopted: false });
    expect(second).toMatchObject({ claimId: first?.claimId, issue: "PD-2", created: false, changed: true, adopted: false });
    const lease = await h.slots.holder(RESOURCE);
    expect((await h.db.getRepository(WorkClaim).find()).map((row) => [row.issue, row.leaseSlotId])).toEqual([["PD-2", lease?.id ?? null]]);
    // Still the run's, so it ends with the run's lease.
    await h.pass(60_000);
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
  });

  it("[TC-PDCOORD-078] a release inside the pass ends it, and the next pass sets a new one", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, looping(true));
    await answer(h, "again");
    await answer(h, "ok");
    const [first, second] = await passes(h, runId, "claim");
    expect([first?.created, second?.created]).toEqual([true, true]);
    expect(second?.claimId).not.toBe(first?.claimId);
    expect((await passes(h, runId, "drop")).map((output) => (output?.released as unknown[]).length)).toEqual([1, 1]);
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
  });
});

describe("[TC-PDCOORD-079] a clean-up compares claims by the run's pick, after the run's own claims ended", () => {
  it("[TC-PDCOORD-079] the run's claim is gone when the clean-up runs; a check by the pick still compares a repository", async () => {
    const h = await claimHarness();
    await h.claims.set(ORG, W7, { repo: "acme/app", paths: ["src/**"], stage: "plan" });
    const { runId } = await started(h, claimFlow(
      [
        { id: "claim", type: "claim.set", config: { repo: "acme/app", paths: ["lib/**"], stage: "implement" } },
        // Fails: the run is started without the repository, so it ends failed and its clean-up runs.
        { id: "boom", type: "claim.set", config: { repo: "{{ inputs.repo }}", stage: "implement" } },
        { id: "clean", type: "cleanup.start", config: { when: "failed" } },
        { id: "own", type: "claim.check", config: { session: "pick" } },
        { id: "named", type: "claim.check", config: { session: "pick", repo: "acme/app", paths: ["src/lib/**"] } },
      ],
      [["start", "pick"], ["pick", "claim"], ["claim", "boom"], ["clean", "own"], ["own", "named"]],
    ));
    const run = await h.run(runId);
    expect([run.status, run.cleanupStatus]).toEqual(["failed", "succeeded"]);
    const steps = await h.steps(runId);
    expect(steps.get("claim")?.output).toMatchObject({ created: true });
    // The lease ended with the run, before the clean-up, and the run's claim with it.
    expect(steps.get("own")).toMatchObject({ status: "succeeded", cleanup: true, branch: "clear", output: { repo: null, claims: [] } });
    expect(steps.get("named")).toMatchObject({ status: "succeeded", cleanup: true, branch: "overlap", output: { overlapCount: 1, overlaps: [{ session: "w7" }] } });
    expect((await h.claims.list(ORG)).map((claim) => claim.owner.name)).toEqual(["w7"]);
  });
});

describe("[TC-PDFLOW-167] a run's subject key is cut on whole characters, with an emoji at the cut", () => {
  it("[TC-PDFLOW-167] keeps an emoji that ends at the limit whole, and leaves out one that would cross it", async () => {
    const h = await claimHarness();
    const workflow = await h.service.create(ORG, OWNER, claimFlow([HOLD]));
    const keyOf = async (key: string): Promise<string | null> => {
      const run = await h.service.runManual(ORG, workflow.id, OWNER, {}, { subject: { key, url: null } });
      await h.drain();
      return (await h.db.getRepository(WorkflowRun).findOneByOrFail({ id: run.id })).subjectKey;
    };
    // 199 letters and an emoji are 200 characters: the key stays whole.
    expect(await keyOf(`${"x".repeat(199)}😀`)).toBe(`${"x".repeat(199)}😀`);
    // 200 letters and an emoji: the cut is before the emoji, never inside it.
    expect(await keyOf(`${"x".repeat(200)}😀`)).toBe("x".repeat(200));
    // An emoji where a UTF-16 cut would split it: 199 letters, then two emoji.
    const split = await keyOf(`${"x".repeat(199)}😀😀`);
    expect(split).toBe(`${"x".repeat(199)}😀`);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(split ?? "")).toBe(false);
  });

  it("[TC-PDFLOW-167] a queue's key counts characters as the run stores them", () => {
    expect(cleanSubject({ key: `${"x".repeat(199)}😀` })?.key).toBe(`${"x".repeat(199)}😀`);
    expect(cleanSubject({ key: `${"x".repeat(200)}😀` })).toBeNull();
  });
});

describe("[TC-PDCOORD-080] a new claim.set names the run's subject as its issue, and none when the run has no subject", () => {
  it("[TC-PDCOORD-080] the subject's key is the issue; without a subject the claim has no issue", async () => {
    const h = await claimHarness();
    const workflow = await h.service.create(ORG, OWNER, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "{{ subject.key }}", stage: "implement" } },
      { id: "drop", type: "claim.release", config: {} },
    ]));
    const about = await h.service.runManual(ORG, workflow.id, OWNER, {}, { subject: { key: "PD-7", url: null } });
    await h.drain();
    expect((await h.steps(about.id)).get("claim")).toMatchObject({ status: "succeeded", output: { issue: "PD-7" } });
    const plain = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.steps(plain.id)).get("claim")).toMatchObject({ status: "succeeded", output: { issue: null } });
  });

  it("[TC-PDFLOW-343] the longest GitHub key is the claim's issue whole", async () => {
    const h = await claimHarness();
    const key = `${"o".repeat(39)}/${"r".repeat(100)}#1234567`;
    const workflow = await h.service.create(ORG, OWNER, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "{{ subject.key }}", stage: "implement" } },
      HOLD,
    ]));
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {}, { subject: { key, url: null } });
    await h.drain();
    expect((await h.steps(run.id)).get("claim")).toMatchObject({ status: "succeeded", output: { issue: key } });
    expect((await h.db.getRepository(WorkClaim).find()).map((row) => row.issue)).toEqual([key]);
  });
});

describe("[TC-PDCOORD-053] a claim step's templates are rendered, then held to the claim rules", () => {
  it("[TC-PDCOORD-053] reads inputs, leaves out a pattern that renders empty, and an empty issue is none", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "claim", type: "claim.set", config: { repo: "{{ inputs.repo }}", issue: "{{ inputs.issue }}", paths: ["{{ inputs.area }}", "docs/**"], stage: "plan" } },
      HOLD,
    ]), { repo: "acme/app" });
    expect((await h.steps(runId)).get("claim")?.output).toMatchObject({ repo: "acme/app", issue: null, paths: ["docs/**"] });
  });

  it("[TC-PDCOORD-053] a rendered value the rules refuse fails the step with the rule's code, and nothing is stored", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "{{ inputs.repo }}", stage: "plan" } }]), { repo: "https://x-access-token:abc@github.com/acme/app" });
    expect((await h.steps(runId)).get("claim")).toMatchObject({ status: "failed", code: "CLAIM_REPO_INVALID" });
    expect(await h.db.getRepository(WorkClaim).count()).toBe(0);
    const empty = await started(h, claimFlow([{ id: "claim", type: "claim.set", config: { repo: "{{ inputs.repo }}", stage: "plan" } }]), { repo: "  " });
    expect((await h.steps(empty.runId)).get("claim")).toMatchObject({ status: "failed", code: "CLAIM_REPO_INVALID" });
  });

  it("[TC-PDCOORD-053] a repository that does not render, or renders blank, fails, rather than turning a check into one of the session's own claims", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "look", type: "claim.check", config: { repo: "{{ inputs.repo }}" } }]));
    expect((await h.steps(runId)).get("look")).toMatchObject({ status: "failed", output: null });
    expect((await h.steps(runId)).get("look")?.code).toMatch(/^TEMPLATE_/);
    const blank = await started(h, claimFlow([
      { id: "look", type: "claim.check", config: { repo: "{{ inputs.repo }}" } },
    ]), { repo: " " });
    expect((await h.steps(blank.runId)).get("look")).toMatchObject({ status: "failed", code: "CLAIM_REPO_INVALID" });
  });
});

describe("[TC-PDFLOW-299] a check only looks; a set and a release act and need operate", () => {
  it("[TC-PDFLOW-299] reads each claim step as the run's announcements and the owner's authority do", () => {
    expect(nodeActs({ type: "claim.check", config: {} })).toBe(false);
    expect(nodeActs({ type: "claim.set", config: {} })).toBe(true);
    expect(nodeActs({ type: "claim.release", config: {} })).toBe(true);
    expect(requiredTier({ type: "claim.check", config: {} })).toBe("read");
    expect(requiredTier({ type: "claim.set", config: {} })).toBe("operate");
    expect(requiredTier({ type: "claim.release", config: {} })).toBe("operate");
  });
});

describe("[TC-PDFLOW-298] a workflow with claim steps exports and imports as it was", () => {
  it("[TC-PDFLOW-298] keeps every claim field and branch through an export and an import", async () => {
    const h = await claimHarness();
    const raw = claimFlow(
      [
        { id: "claim", type: "claim.set", config: { repo: "{{ inputs.repo }}", issue: "PD-1", branch: "fix/x", paths: ["src/**", "{{ inputs.area }}"], stage: "review" } },
        { id: "look", type: "claim.check", config: { repo: "acme/app", paths: ["lib/**"] } },
        { id: "drop", type: "claim.release", config: { repo: "acme/app" } },
      ],
      [["start", "pick"], ["pick", "claim"], ["claim", "look", "clear"], ["claim", "drop", "overlap"], ["look", "drop"]],
    );
    const workflow = await h.service.create(ORG, OWNER, raw);
    const exported = await h.service.definition(ORG, workflow.id);
    const imported = await h.service.create(ORG, OWNER, exported);
    expect(imported.definition).toEqual(exported);
    expect(exported.nodes.filter((node) => node.type.startsWith("claim.")).map((node) => [node.id, node.config])).toEqual([
      ["claim", { repo: "{{ inputs.repo }}", issue: "PD-1", branch: "fix/x", paths: ["src/**", "{{ inputs.area }}"], stage: "review" }],
      ["look", { repo: "acme/app", paths: ["lib/**"] }],
      ["drop", { repo: "acme/app" }],
    ]);
    expect(exported.edges.map((edge) => edge.when)).toEqual(["success", "success", "clear", "overlap", "success"]);
  });
});

describe("[TC-PDFLOW-281] a run edit through the service keeps the run's cards where the definition says they go", () => {
  const cards = (raw: Json): Json => {
    const nodes = (raw.nodes as Json[]).map((node, index) => ({ ...node, position: { x: 0, y: index * 200 } }));
    return { ...raw, nodes };
  };
  const insertAfterCmd = (h: Harness, runId: string, revision: number) =>
    h.service.editRun(ORG, runId, OWNER, { revision, action: "insert", nodeId: "cmd", position: "after", node: { type: "notify", config: { title: "Hi" } } });

  it("places every card again by the tidy-up rule when the run's definition arranges itself", async () => {
    const h = await harness();
    const { runId } = await started(h, { ...cards(gated()), layout: "auto" });
    const before = await h.run(runId);
    const edited = await insertAfterCmd(h, runId, before.revision);
    const stored = edited.run.definition!;
    expect(stored.layout).toBe("auto");
    expect(stored.nodes).toHaveLength(4);
    const rule = layoutPositions(stored);
    expect(stored.nodes.map((node) => node.position)).toEqual(stored.nodes.map((node) => rule.get(node.id)!));
    expect(new Set(stored.nodes.map((node) => `${node.position.x},${node.position.y}`)).size).toBe(4);
  });

  it("leaves the cards a person put where they are when it does not, and still gives the new card a place", async () => {
    const h = await harness();
    const { runId } = await started(h, cards(gated()));
    const before = await h.service.getRun(ORG, runId);
    const edited = await insertAfterCmd(h, runId, before.revision);
    const stored = edited.run.definition!;
    expect("layout" in stored).toBe(false);
    // As the person put them: 200px apart, not where the tidy-up rule would stand them.
    expect(["start", "gate", "cmd"].map((id) => stored.nodes.find((node) => node.id === id)?.position)).toEqual([{ x: 0, y: 0 }, { x: 0, y: 200 }, { x: 0, y: 400 }]);
    const added = stored.nodes.find((node) => !["start", "gate", "cmd"].includes(node.id))!;
    expect(Number.isFinite(added.position.x) && Number.isFinite(added.position.y)).toBe(true);
  });
});

describe("[TC-PDFLOW-530] every way a run is stopped records a code and a message the run page can say", () => {
  const ask = (): Json => definition([{ id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } }], [["start", "ask"]]);
  const ended = async (h: Harness, runId: string): Promise<[string, string | null, string | null]> => {
    const run = await h.run(runId);
    return [run.status, run.code, run.message];
  };

  it("a person, an API key and a name with an emoji or a direction override are stored as 'Cancelled by <name>'; an empty name is stored without one", async () => {
    const h = await harness();
    const rows: Array<[string, string | null, string | null]> = [];
    for (const actor of [OWNER, { ...OWNER, name: "Ada Lovelace", person: false }, { ...OWNER, name: "Ada ‮\u{1f419}" }, { ...OWNER, name: "" }]) {
      const { runId } = await started(h, ask());
      await h.service.cancelRun(ORG, runId, actor);
      rows.push(await ended(h, runId));
    }
    expect(rows).toEqual([
      ["cancelled", "CANCELLED", "Cancelled by Owner"],
      ["cancelled", "CANCELLED", "Cancelled by Ada Lovelace"],
      ["cancelled", "CANCELLED", "Cancelled by Ada ‮\u{1f419}"],
      ["cancelled", "CANCELLED", "Cancelled by "],
    ]);
  });

  it("a declined start, a start nobody approved, a demoted owner and a stopped clean-up each have a code of their own", async () => {
    const h = await harness();
    const hook = definition([{ id: "later", type: "delay", config: { ms: 1_000 } }], [["start", "later"]]);
    (hook.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: at };
    const workflow = await h.service.create(ORG, OWNER, hook);
    const { token } = await h.service.rotateWebhook(ORG, workflow.id, OWNER);
    const rejected = (await h.service.receiveWebhook(token, new Headers(), "{}", async () => true)).run;
    const [pending] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, pending?.stepId ?? "", OWNER, "reject");
    expect(await ended(h, rejected.id)).toEqual(["cancelled", "START_REJECTED", "A person chose not to start this run"]);

    const waited = (await h.service.receiveWebhook(token, new Headers(), "{}", async () => true)).run;
    for (let day = 0; day < 7; day++) {
      h.clock.now += 24 * 60 * MIN;
      await h.engine.sweep();
      await h.drain();
    }
    expect(await ended(h, waited.id)).toEqual(["cancelled", "START_APPROVAL_EXPIRED", "Nobody approved the start in time"]);

    const { runId } = await started(h, definition(
      [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } }],
      [["start", "pick"], ["pick", "ask"]],
    ));
    h.state.tiers.set("owner", "operate");
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "go");
    await h.drain();
    expect(await ended(h, runId)).toEqual(["failed", "OWNER_AUTHORITY_REDUCED", "The workflow's owner lost authority while it ran"]);

    const cleanup = await failedWithCleanup(h);
    await h.service.stopCleanup(ORG, cleanup.runId, OWNER);
    const step = (await h.steps(cleanup.runId)).get("reset");
    expect([step?.status, step?.code, step?.message]).toEqual(["cancelled", "CLEANUP_STOPPED", "A person stopped the clean-up"]);
  });
});

// ---------------------------------------------------------------- patterns run under a deadline

describe("[TC-PDFLOW-423] a pattern that cannot be answered fails the step instead of reading as no match", () => {
  it("[TC-PDFLOW-458] a condition whose pattern takes too long fails as PATTERN_TIMEOUT and is never retried, while the loop keeps answering, and a busy server is retried as PATTERN_BUSY", async () => {
    const patterns = createPatternEvaluator();
    try {
      const h = await harness({ patterns });
      let ticks = 0;
      let last = performance.now();
      let gap = 0;
      const tick = setInterval(() => { ticks++; const now = performance.now(); gap = Math.max(gap, now - last); last = now; }, 10);
      const { runId } = await started(h, definition(
        [{ id: "check", type: "condition", config: { left: `${"a".repeat(3_500)}!`, op: "matches", right: "a*a*b" } }],
        [["start", "check"]],
      ));
      clearInterval(tick);
      const step = (await h.steps(runId)).get("check");
      expect(step).toMatchObject({ status: "failed", code: "PATTERN_TIMEOUT" });
      // What the step says names neither the pattern nor the text.
      expect(JSON.stringify(step)).not.toContain("a*a*b");
      expect(JSON.stringify(step)).not.toContain("aaaa");
      // The timer ran all along: tens of ticks in the time a blocked loop would have given none.
      expect(ticks).toBeGreaterThan(5);
      // A blocked loop would have had one gap as long as the match (seconds); a child process starting costs tens of ms (more in a loaded suite).
      expect(gap).toBeLessThan(700);

      // A server that cannot start a worker says so; it never answers "false".
      const refusing = createPatternEvaluator({ command: ["/nonexistent/pattern-child"] });
      try {
        const busy = await harness({ patterns: refusing });
        const second = await started(busy, definition(
          [{ id: "check", type: "condition", config: { left: "abc", op: "matches", right: "^a" } }],
          [["start", "check"]],
        ));
        const failed = (await busy.steps(second.runId)).get("check");
        // Busy is "nothing was checked": the engine tries the step again on its own back-off, and never reads it as "false".
        expect(failed).toMatchObject({ status: "queued", code: "PATTERN_BUSY", attempt: 1 });
        expect(failed?.branch ?? null).toBeNull();
      } finally {
        await refusing.close();
      }
    } finally {
      await patterns.close();
    }
  }, 15_000);

  it("a task's outcome patterns are matched through the evaluator, and a busy server fails the step rather than reading as no result", async () => {
    const refusing = createPatternEvaluator({ command: ["/nonexistent/pattern-child"] });
    try {
      const { h, files, runId, session } = await tasked(taskFlow(), { patterns: refusing });
      files.entries.set(resultPath(runId), { text: "DONE all tests pass\n" });
      await taskTurn(h, session);
      expect((await h.steps(runId)).get("task")).toMatchObject({ status: "queued", code: "PATTERN_BUSY", attempt: 1 });
    } finally {
      await refusing.close();
    }
  }, 15_000);

  it("the codes have a sentence in both languages", async () => {
    const root = join(__dirname, "../../../web/src/lib/i18n/catalogs/app");
    for (const language of ["en", "ko"]) {
      const catalogue = JSON.parse(await Bun.file(join(root, `${language}.json`)).text());
      const codes = catalogue.workflows.runView.codes as Record<string, string>;
      for (const code of ["PATTERN_TIMEOUT", "PATTERN_BUSY"]) expect(codes[code]?.length, `${language} ${code}`).toBeGreaterThan(20);
      expect((catalogue.workflows.issues as Record<string, string>).BAD_PATTERN?.length, language).toBeGreaterThan(10);
    }
  });
});

// ---------------------------------------------------------------- run tags

/** A person who stepped in answers the same way: the lease stands, and `intervenedAt` says so. */
const tagsOf = async (h: Harness & { slots: AutomationSlots }): Promise<string[] | null> => (await h.slots.holder(RESOURCE))?.runTags ?? null;

describe("[TC-PDFLOW-326] session.tag sets, replaces and clears the tags a run shows on its session", () => {
  it("[TC-PDFLOW-326] renders, trims, cuts at 32 characters on whole code points, drops empty ones and keeps four", async () => {
    const h = await claimHarness();
    // 31 letters then two emoji: the cut falls between them and must keep one whole emoji, never half of it.
    const long = `${"a".repeat(31)}\u{1F600}\u{1F600}`;
    const { runId } = await started(h, claimFlow([
      { id: "tag", type: "session.tag", config: { tags: ["  stage {{ inputs.area }}  ", "   ", long, "c", "d", "e"].slice(0, 4) } },
      HOLD,
    ]), { area: "plan" });
    const step = (await h.steps(runId)).get("tag");
    const expected = ["stage plan", `${"a".repeat(31)}\u{1F600}`, "c"];
    expect(step).toMatchObject({ status: "succeeded", output: { tags: expected } });
    const row = await h.slots.holder(RESOURCE);
    expect([row?.runId, row?.runTags]).toEqual([runId, expected]);
    // What Postgres' jsonb accepts: no lone surrogate.
    expect(JSON.stringify(row?.runTags)).not.toMatch(/\\ud[89ab]/i);
  });

  it("[TC-PDFLOW-326] a later session.tag replaces them and an empty list clears them", async () => {
    const h = await claimHarness();
    await started(h, claimFlow([
      { id: "one", type: "session.tag", config: { tags: ["alpha", "beta"] } },
      HOLD,
      { id: "two", type: "session.tag", config: { tags: ["gamma"] } },
      { id: "wait2", type: "delay", config: { ms: 60_000 } },
      { id: "three", type: "session.tag", config: { tags: [] } },
      { id: "wait3", type: "delay", config: { ms: 60_000 } },
    ]));
    expect(await tagsOf(h)).toEqual(["alpha", "beta"]);
    await h.pass(60_000);
    expect(await tagsOf(h)).toEqual(["gamma"]);
    await h.pass(60_000);
    expect(await tagsOf(h)).toBeNull();
  });
});

describe("[TC-PDFLOW-327] a session.tag needs the run's hold on the session", () => {
  it("[TC-PDFLOW-327] after the run let go of the session it fails with a stable code and tags nothing", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "let", type: "lease.release" },
      { id: "tag", type: "session.tag", config: { tags: ["late"] } },
    ]));
    expect((await h.steps(runId)).get("tag")).toMatchObject({ status: "failed", code: "TAGS_NO_LEASE", message: expect.stringMatching(/holds no lease on this session/) });
    expect(await h.slots.holder(RESOURCE)).toBeNull();
  });

  it("[TC-PDFLOW-327] a pick that found nothing leaves it no session", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", tags: ["nowhere"] }, timeoutMs: 1_000, onError: "continue" },
        { id: "tag", type: "session.tag", config: { tags: ["x"] } },
      ],
      [["start", "pick"], ["pick", "tag"]],
    ));
    await h.pass(2_000);
    expect((await h.steps(runId)).get("tag")).toMatchObject({ status: "failed", code: "SESSION_NOT_PICKED" });
  });
});

describe("[TC-PDFLOW-328] a run's tags end with its hold, in the statement that ends the lease", () => {
  const tagged: Json[] = [{ id: "tag", type: "session.tag", config: { tags: ["held"] } }];

  it("[TC-PDFLOW-328] with lease.release", async () => {
    const h = await claimHarness();
    await started(h, claimFlow([...tagged, HOLD, { id: "let", type: "lease.release" }, { id: "after", type: "delay", config: { ms: 60_000 } }]));
    expect(await tagsOf(h)).toEqual(["held"]);
    await h.pass(60_000);
    expect(await h.slots.holder(RESOURCE)).toBeNull();
    expect(await h.db.getRepository(AutomationSlot).count({ where: { kind: "lease" } })).toBe(0);
  });

  it("[TC-PDFLOW-328] when the run finishes and when it fails", async () => {
    const done = await claimHarness();
    const finished = await started(done, claimFlow(tagged));
    expect((await done.run(finished.runId)).status).toBe("succeeded");
    expect(await done.slots.holder(RESOURCE)).toBeNull();

    const failing = await claimHarness();
    const failed = await started(failing, claimFlow([...tagged, { id: "boom", type: "claim.set", config: { repo: "{{ inputs.repo }}", stage: "implement" } }]));
    expect((await failing.run(failed.runId)).status).toBe("failed");
    expect(await failing.slots.holder(RESOURCE)).toBeNull();
  });
});

describe("[TC-PDFLOW-329] cancelling the run and handing it over end its tags", () => {
  it("[TC-PDFLOW-329] a cancelled run", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "tag", type: "session.tag", config: { tags: ["held"] } }, HOLD]));
    expect(await tagsOf(h)).toEqual(["held"]);
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.drain();
    expect((await h.run(runId)).status).toBe("cancelled");
    expect(await h.slots.holder(RESOURCE)).toBeNull();
  });

  it("[TC-PDFLOW-329] a run that handed over", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "tag", type: "session.tag", config: { tags: ["held"] } }, { id: "over", type: "handoff", config: { message: "Take it from here" } }]));
    expect((await h.run(runId)).status).toBe("handed-over");
    expect(await h.slots.holder(RESOURCE)).toBeNull();
  });
});

describe("[TC-PDFLOW-330] session.tag inside a repeat sets the pass's tags, replacing the last pass's", () => {
  it("[TC-PDFLOW-330] each pass shows its own", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow(
      [
        { id: "work", type: "repeat", config: { max: 3 } },
        { id: "tag", type: "session.tag", group: "work", config: { tags: ["pass {{ repeat.work.pass }}"] } },
        { id: "ask", type: "approval", group: "work", config: { title: "Again?", options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }] } },
        HOLD,
      ],
      [["start", "pick"], ["pick", "work"], ["tag", "ask"], ["ask", "work", "again"], ["work", "hold", "done"]],
    ));
    expect(await tagsOf(h)).toEqual(["pass 1"]);
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "again");
    await h.drain();
    expect(await tagsOf(h)).toEqual(["pass 2"]);
    expect((await h.run(runId)).status).toBe("running");
  });
});

describe("[TC-PDFLOW-332] a dry run holds its tags back like claim.set: the chip is real, the tags are not", () => {
  it("[TC-PDFLOW-332] reports what they would be, writes no column and audits only the held-back kind", async () => {
    const h = await claimHarness();
    const { runId } = await startedDry(h, claimFlow([{ id: "tag", type: "session.tag", config: { tags: ["rehearsal"] } }, HOLD]));
    expect((await h.steps(runId)).get("tag")).toMatchObject({ status: "succeeded", output: { tags: ["rehearsal"], sent: false, wouldSend: { kind: "tags", tags: ["rehearsal"] } } });
    // The row stands and names the run (its chip shows, marked as a dry run by the resolver); the tags column is untouched.
    const row = await h.slots.holder(RESOURCE);
    expect([row?.runId, row?.runTags ?? null]).toEqual([runId, null]);
    expect(h.audits.some((entry) => entry.action === "session.tag")).toBe(false);
    expect(h.audits.filter((entry) => entry.action === "workflow.not-sent").map((entry) => entry.metadata)).toEqual([expect.objectContaining({ kind: "tags", nodeId: "tag" })]);
    expect(JSON.stringify(h.audits)).not.toContain("rehearsal");
  });

  it("[TC-PDFLOW-332] a real run asks for its chip with its own id and writes the tags", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "tag", type: "session.tag", config: { tags: ["live"] } }, HOLD]));
    expect(h.dispatch.leaseRuns).toEqual([runId]);
    expect(await tagsOf(h)).toEqual(["live"]);
  });
});

describe("[TC-PDFLOW-481] a tag step that fails does not fail the issue run when it continues", () => {
  it("[TC-PDFLOW-481] onError continue takes the success edge, and a stopping tag step fails the run", async () => {
    for (const [onError, status] of [["continue", "running"], ["stop", "failed"]] as const) {
      const h = await claimHarness();
      const { runId } = await started(h, claimFlow([
        { id: "let", type: "lease.release" },
        { id: "tag", type: "session.tag", config: { tags: ["late"] }, onError },
        HOLD,
      ]));
      expect((await h.steps(runId)).get("tag"), onError).toMatchObject({ status: "failed", code: "TAGS_NO_LEASE" });
      expect((await h.run(runId)).status, onError).toBe(status);
    }
  });
});

describe("[TC-PDFLOW-482] session.tag sends nothing to the session, so the automation switch does not stop it", () => {
  it("[TC-PDFLOW-482] with the switch off after the pick, the tag is set while a step that types is refused", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([
      { id: "off", type: "delay", config: { ms: 60_000 } },
      { id: "tag", type: "session.tag", config: { tags: ["still-held"] } },
      { id: "type", type: "agent.start", config: { program: "claude", permissionMode: "default" } },
    ]));
    h.state.automation = false;
    await h.pass(60_000);
    expect((await h.steps(runId)).get("tag")).toMatchObject({ status: "succeeded", output: { tags: ["still-held"] } });
    expect((await h.steps(runId)).get("type")).toMatchObject({ status: "failed" });
  });
});

describe("[TC-PDFLOW-485] a tag from an issue cannot reorder or hide text in other people's heads", () => {
  it("[TC-PDFLOW-485] drops direction and control characters before the cut, and cuts on whole emoji", async () => {
    const h = await claimHarness();
    const override = "\u202egnp.exe\u202c fix";
    const { runId } = await started(h, claimFlow([
      { id: "tag", type: "session.tag", config: { tags: [override, `${"b".repeat(30)}\u{1F600}\u{1F600}`, "tab\there\u0007\u001b[31m"] } },
      HOLD,
    ]));
    const stored = (await h.slots.holder(RESOURCE))?.runTags ?? [];
    expect(stored).toEqual(["gnp.exe fix", `${"b".repeat(30)}\u{1F600}\u{1F600}`, "tabhere[31m"]);
    expect(stored.join("")).not.toMatch(/[\u202a-\u202e\u0000-\u001f]/);
    expect((await h.steps(runId)).get("tag")).toMatchObject({ output: { tags: stored } });
  });
});

describe("[TC-PDFLOW-483] the real chip resolver names a run that still holds, from its subject or its workflow", () => {
  it("[TC-PDFLOW-483] the subject, else the workflow's name; a finished run, an unknown id and an empty name show nothing", async () => {
    const h = await claimHarness();
    const { runId, workflowId } = await started(h, claimFlow([HOLD]));
    const resolve = runChipResolver(h.db);
    const held = (await resolve([runId])).get(runId);
    expect(held).toMatchObject({ subject: false });
    expect(held?.label).toBe((await h.db.getRepository(Workflow).findOneByOrFail({ id: workflowId })).name);
    // A subject set after the session was picked shows at once, cleaned of what reorders text.
    await h.db.getRepository(WorkflowRun).update({ id: runId }, { subjectKey: "\u202eacme/app#7\u202c" });
    expect((await resolve([runId])).get(runId)).toEqual({ label: "acme/app#7", subject: true });
    expect((await resolve(["44444444-4444-4444-8444-444444444444"])).size).toBe(0);
    // ⚠ A row the run's end failed to release must not keep naming a finished run.
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.drain();
    await h.db.getRepository(WorkflowRun).update({ id: runId }, { status: "succeeded" });
    expect((await resolve([runId])).size).toBe(0);
  });

  it("[TC-PDFLOW-483] a dry run's chip says so", async () => {
    const h = await claimHarness();
    const { runId } = await startedDry(h, claimFlow([HOLD]));
    expect((await runChipResolver(h.db)([runId])).get(runId)).toMatchObject({ dryRun: true });
  });
});

describe("[TC-PDFLOW-335] a tag's text is never audited or logged, only how many there are", () => {
  it("[TC-PDFLOW-335] the audit entry carries counts", async () => {
    const h = await claimHarness();
    const { runId } = await started(h, claimFlow([{ id: "tag", type: "session.tag", config: { tags: ["secret-from-an-issue", "second"] } }, HOLD]));
    const entry = h.audits.find((audit) => audit.action === "session.tag");
    expect(entry).toMatchObject({ targetType: "workflow-run", targetId: runId, metadata: { runId, nodeId: "tag", hostId: HOST, backend: "tmux", tags: 2, via: "workflow" } });
    expect(JSON.stringify(h.audits)).not.toContain("secret-from-an-issue");
  });
});

describe("[TC-PDFLOW-381] agent.start and agent.wait name the CLI's conversation for a later command", () => {
  const conversationA = "42a96f94-adb9-43c7-a3d5-9a4d811e2940";
  const conversationB = "7c1d0e55-0b1a-4f43-9a51-2f0b6c3e9d10";
  // A path long enough to wrap on a phone, with an emoji where a cut would fall.
  const transcriptOf = (id: string): string => `/home/u/.claude/projects/-home-u-src-a-folder-with-a-long-name-\u{1F600}/${id}.jsonl`;
  const conversation = (id: string): Json => ({ id, transcript: transcriptOf(id) });
  const flow = (): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } },
        { id: "launch", type: "agent.start", config: { program: "claude" } },
        { id: "ask", type: "agent.prompt", config: { text: "Plan the fix" } },
        { id: "wait", type: "agent.wait" },
        { id: "report", type: "host.exec", config: { command: "read-report", args: ["{{ nodes.launch.output.conversationId }}", "{{ nodes.wait.output.conversationId }}", "{{ nodes.wait.output.transcriptPath }}"] } },
      ],
      [["start", "pick"], ["pick", "launch"], ["launch", "ask"], ["ask", "wait"], ["wait", "report", "idle"]],
    );

  it("[TC-PDFLOW-381] the start's output names the conversation of its answer, the wait's the one current when it settles, and a command takes them as arguments", async () => {
    const h = await harness();
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    // A second session of the same name on the host, in another conversation.
    h.hosts[0]?.sessions.push({ name: session.name, tmuxId: "$2", activity: { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), conversation: conversation(conversationB) } });
    const { runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", agentResult("ok", { state: "idle", source: "screen", profile: "claude", conversation: conversation(conversationA) }));
    const launch = (await h.steps(runId)).get("launch");
    expect(launch?.output).toMatchObject({ conversationId: conversationA, transcriptPath: transcriptOf(conversationA) });
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");

    // The CLI started a new conversation (`/clear`) during the turn: the wait names that one.
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state: "busy", source: "hook", profile: "claude", since: now, conversation: conversation(conversationA) };
    await h.heartbeat();
    session.activity = { state: "idle", source: "hook", profile: "claude", since: now, ended: "stop", conversation: conversation(conversationB) };
    await h.heartbeat();
    const wait = (await h.steps(runId)).get("wait");
    expect(wait).toMatchObject({ status: "succeeded", branch: "idle", output: { conversationId: conversationB, transcriptPath: transcriptOf(conversationB) } });
    expect(h.execs[0]?.args).toEqual([conversationA, conversationB, transcriptOf(conversationB)]);
  });

  it("[TC-PDFLOW-382] without hooks the keys are absent, and a command that names them stops the step instead of running with an empty argument", async () => {
    const h = await harness();
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    const { runId } = await started(h, flow());
    await h.finish(h.dispatch.submits[0]?.id ?? "", "done", agentResult("ok", { state: "idle", source: "screen", profile: "claude" }));
    expect((await h.steps(runId)).get("launch")?.output).not.toHaveProperty("conversationId");
    await h.finish(h.dispatch.submits[1]?.id ?? "", "done");
    const now = Math.floor(h.clock.now / 1000);
    session.activity = { state: "busy", source: "screen", profile: "claude", since: now };
    await h.heartbeat();
    session.activity = { state: "idle", source: "screen", profile: "claude", since: now };
    await h.heartbeat();
    const steps = await h.steps(runId);
    expect(steps.get("wait")?.status).toBe("succeeded");
    expect(Object.keys(steps.get("wait")?.output ?? {})).not.toContain("conversationId");
    expect(Object.keys(steps.get("wait")?.output ?? {})).not.toContain("transcriptPath");
    expect(steps.get("report")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    expect(h.execs).toHaveLength(0);
  });
});

/** A reader at `operate` and above: given a run as the run page gives it. */
const FULL_READER = { hostPaths: true, readKey: false };

describe("[TC-PDFLOW-564] what a trace puts on the trigger step and the clean-up entry is what a run puts there", () => {
  const traced = (raw: Json, given: Array<{ nodeId: string; branch?: string; output?: Record<string, unknown> }> = []) => {
    const parsed = parseWorkflow(raw);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return traceWorkflow({ definition: parsed.definition as WorkflowDefinition, given });
  };
  const trigger = (type: string, config: Json, nodes: Json[] = [{ id: "later", type: "delay", config: { ms: 1_000 } }]): Json => {
    const raw = definition(nodes, [["start", String(nodes[0]?.id)]]);
    (raw.nodes as Json[])[0] = { id: "start", type, config, position: at };
    return raw;
  };
  /** The trigger step of `runId` as the engine stored it, and as the service's trace gives it from that run. */
  const startOf = async (h: Harness, workflowId: string, runId: string): Promise<{ stored: Json | null | undefined; traced: Json | undefined }> => {
    const stored = (await h.steps(runId)).get("start")?.output;
    const view = await h.service.trace(ORG, workflowId, { fromRunId: runId }, FULL_READER);
    return { stored, traced: view.visits.find((visit) => visit.nodeId === "start")?.output };
  };

  it("manual: {type:'manual'}, from a run and without one", async () => {
    const h = await harness();
    const raw = trigger("trigger.manual", {});
    const { workflowId, runId } = await started(h, raw);
    const { stored, traced: fromRun } = await startOf(h, workflowId, runId);
    expect(stored).toEqual({ type: "manual" });
    expect(fromRun).toEqual({ type: "manual" });
    expect(traced(raw).visits[0]?.output).toEqual({ type: "manual" });
  });

  it("schedule: {type:'schedule'} from the run; without one, the kind is not given", async () => {
    const h = await harness();
    const raw = trigger("trigger.schedule", { cron: "*/5 * * * *" });
    const workflow = await h.service.create(ORG, OWNER, raw);
    await h.engine.start({ workflowId: workflow.id, scheduled: true });
    await h.drain();
    const [run] = await h.db.getRepository(WorkflowRun).find({ where: { workflowId: workflow.id } });
    const { stored, traced: fromRun } = await startOf(h, workflow.id, String(run?.id));
    expect(stored).toEqual({ type: "schedule" });
    expect(fromRun).toEqual({ type: "schedule" });
    expect(traced(raw).visits[0]?.output).toEqual({});
  });

  it("webhook once a person has approved the start: the step keeps the approval, and the trace reads exactly that from the run", async () => {
    const h = await harness();
    const raw = trigger("trigger.webhook", {});
    const workflow = await h.service.create(ORG, OWNER, raw);
    const { token } = await h.service.rotateWebhook(ORG, workflow.id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    await h.drain();
    const [approval] = await h.service.pendingApprovals(ORG, OWNER);
    await h.service.decide(ORG, approval?.stepId ?? "", OWNER, "approve");
    await h.drain();
    const { stored, traced: fromRun } = await startOf(h, workflow.id, run.id);
    expect(stored).toEqual({
      type: "webhook",
      trigger: "webhook",
      start: true,
      title: "Start Flow?",
      message: "A webhook wants to start this workflow.",
      options: [{ id: "approve", label: "Start" }, { id: "reject", label: "Do not start" }],
    });
    expect(fromRun).toEqual(stored as Json);
  });

  it("a key the start approval keeps is never a certain failure for a trace with no run: it is not given", async () => {
    const h = await harness();
    const raw = trigger("trigger.webhook", {}, [{ id: "tell", type: "notify", config: { title: "{{ nodes.start.output.title }}" } }]);
    const workflow = await h.service.create(ORG, OWNER, raw);
    const view = await h.service.trace(ORG, workflow.id, {}, FULL_READER);
    expect(view.visits.find((visit) => visit.nodeId === "tell")).toMatchObject({ status: "succeeded" });
    expect(view.unfilled.map((item) => [item.expression, item.fails])).toEqual([["{{ nodes.start.output.title }}", false]]);
  });

  it("event: {type:'event'} from the run", async () => {
    const h = await harness();
    const raw = onEvent({ event: "session.waiting", program: "claude" });
    const workflow = await h.service.create(ORG, OWNER, raw);
    await h.engine.noteNotice(waiting());
    await h.drain();
    const [run] = await eventRuns(h, workflow.id);
    const { stored, traced: fromRun } = await startOf(h, workflow.id, String(run?.id));
    expect(stored).toEqual({ type: "event" });
    expect(fromRun).toEqual({ type: "event" });
  });

  it("a webhook workflow started by hand stores the manual kind, and the trace says the same from that run and is silent without it", async () => {
    const h = await harness();
    const raw = trigger("trigger.webhook", {}, [{ id: "c", type: "condition", config: { left: "{{ nodes.start.output.type }}", op: "eq", right: "webhook" } }]);
    const workflow = await h.service.create(ORG, OWNER, raw);
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    const pending = await h.service.pendingApprovals(ORG, OWNER);
    if (pending[0]) {
      await h.service.decide(ORG, pending[0].stepId, OWNER, "approve");
      await h.drain();
    }
    const stored = (await h.steps(run.id)).get("start")?.output;
    expect(stored?.type).toBe("manual");
    const withRun = await h.service.trace(ORG, workflow.id, { fromRunId: run.id }, FULL_READER);
    expect(withRun.visits.find((visit) => visit.nodeId === "start")?.output.type).toBe("manual");
    expect(withRun.visits.find((visit) => visit.nodeId === "c")).toMatchObject({ source: "computed", branch: "false" });
    const without = await h.service.trace(ORG, workflow.id, {}, FULL_READER);
    expect(without.end).toMatchObject({ kind: "cannot-tell", nodeId: "c" });
  });

  it("the clean-up entry: every field the trace gives is the run's, and the ones it does not know are left out", async () => {
    const h = await harness();
    const { runId } = await failedWithCleanup(h);
    const real = (await h.steps(runId)).get("clean")?.output ?? {};
    const result = traced(withCleanup(), [{ nodeId: "build", output: { exitCode: 0, stdout: "v1" } }, { nodeId: "tests", branch: "failure", output: { exitCode: 1 } }]);
    const entry = result.visits.find((visit) => visit.nodeId === "clean")?.output ?? {};
    expect(entry).toEqual({ status: "failed", nodeId: "tests" });
    for (const [key, value] of Object.entries(entry)) expect(real[key], key).toEqual(value);
    expect(Object.keys(real).sort()).toEqual(["code", "giveBackReason", "message", "nodeId", "status"]);
    expect(real.giveBackReason).toBe("never-held");
    expect(entry).not.toHaveProperty("giveBackReason");
  });
});

describe("[TC-PDFLOW-584] the clean-up's message is cut at 512 characters, a whole character at a time", () => {
  it("keeps 512 code points of a cancel by a person with a long name, an emoji at the cut", async () => {
    const h = await harness();
    const long: WorkflowActor = { id: "owner", name: `${"a".repeat(498)}${"\u{1F600}".repeat(10)}`, canManage: true };
    const made = await started(h, withCleanup());
    await h.service.cancelRun(ORG, made.runId, long);
    await h.drain();
    const message = String((await h.steps(made.runId)).get("clean")?.output?.message);
    expect(Array.from(message)).toHaveLength(512);
    expect(message.endsWith("\u{1F600}")).toBe(true);
    expect(message.startsWith("Cancelled by aaaa")).toBe(true);
  });
});

describe("[TC-PDFLOW-369] every node type is classed on purpose as looking or acting", () => {
  it("[TC-PDFLOW-369] has no node type that is in neither list, and none in both", () => {
    const types = Object.keys(WORKFLOW_NODE_TYPES).filter((type) => !isTriggerType(type) && type !== "notify");
    const unclassed = types.filter((type) => !LOOKING_TYPES.includes(type) && !ACTS_ON_PURPOSE.includes(type));
    // Fails with the name of a type somebody added without deciding what a run that only has it is called.
    expect(unclassed).toEqual([]);
    expect(LOOKING_TYPES.filter((type) => ACTS_ON_PURPOSE.includes(type))).toEqual([]);
    expect(ACTS_ON_PURPOSE.filter((type) => !(type in WORKFLOW_NODE_TYPES))).toEqual([]);
    for (const type of ACTS_ON_PURPOSE) expect(nodeActs({ type, config: {} }), type).toBe(true);
    // A keyed notify acts when it sent, not before and not when held or when a dry run recorded it.
    const nodes = [{ id: "tell", type: "notify", config: { title: "t", key: "k", minIntervalMinutes: 5 }, position: at }];
    expect(nodeActs(nodes[0]!)).toBe(false);
    expect(stepActs({ nodeId: "tell", decision: null, output: { held: false } }, { nodes })).toBe(true);
    expect(stepActs({ nodeId: "tell", decision: null, output: { held: true } }, { nodes })).toBe(false);
    expect(stepActs({ nodeId: "tell", decision: null, output: { held: false, sent: false } }, { nodes })).toBe(false);
    expect(stepActs({ nodeId: "tell", decision: null, output: null }, { nodes })).toBe(false);
    expect(nodeActs({ type: "notify", config: { title: "t" } })).toBe(true);
  });
});

describe("[TC-PDFLOW-370] a notify step with a key and an interval is held back inside the interval", () => {
  const HOUR = 3_600_000;
  const flowOf = (extra: Json = {}, message = "Still waiting. Held since the last: {{ notify.held }}"): Json =>
    definition([{ id: "tell", type: "notify", config: { title: "Waiting", message, key: "waiting", minIntervalMinutes: 360, ...extra } }], [["start", "tell"]]);
  const notices = (sent: PdmuxNotice[]): PdmuxNotice[] => sent.filter((notice) => notice.event === "workflow.notify");

  it("sends one per six hours for runs every ten minutes, says what it held, and says how many on the next one", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const ids: string[] = [];
    // 37 runs ten minutes apart: the first, 35 inside six hours, and the one at exactly six hours.
    for (let tick = 0; tick < 37; tick += 1) {
      const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
      await h.drain();
      ids.push(run.id);
      await h.pass(10 * 60_000);
    }
    expect(notices(sent)).toHaveLength(2);
    expect(notices(sent)[0]?.message).toBe("Still waiting. Held since the last: 0");
    expect(notices(sent)[1]?.message).toBe("Still waiting. Held since the last: 35");
    const held = await h.steps(ids[1]!);
    expect(held.get("tell")).toMatchObject({ status: "succeeded", output: { held: true, sent: false, heldCount: 1, lastSentAt: expect.any(String) } });
    expect((await h.steps(ids[35]!)).get("tell")).toMatchObject({ output: { held: true, heldCount: 35 } });
    expect((await h.steps(ids[36]!)).get("tell")).toMatchObject({ output: { held: false, heldBefore: 35 } });
    expect((await h.run(ids[1]!)).status).toBe("succeeded");
    // The next one is a full interval after the one at six hours.
    await h.pass(HOUR);
    const next = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.steps(next.id)).get("tell")).toMatchObject({ output: { held: true, heldCount: 1 } });
  });

  it("[TC-PDFLOW-371] does not hold other keys or the same key in another workflow", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const one = await h.service.create(ORG, OWNER, flowOf());
    const other = await h.service.create(ORG, OWNER, flowOf());
    const otherKey = await h.service.create(ORG, OWNER, flowOf({ key: "other" }));
    for (const workflow of [one, other, otherKey, one, other, otherKey]) {
      await h.service.runManual(ORG, workflow.id, OWNER, {});
      await h.drain();
    }
    expect(notices(sent)).toHaveLength(3);
  });

  it("[TC-PDFLOW-372] sends exactly one when two steps reach the same key at the same moment", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const runs = await Promise.all(Array.from({ length: 6 }, () => h.service.runManual(ORG, workflow.id, OWNER, {})));
    await h.drain();
    expect(notices(sent)).toHaveLength(1);
    const outputs = await Promise.all(runs.map(async (run) => (await h.steps(run.id)).get("tell")?.output));
    expect(outputs.filter((output) => output?.held === false)).toHaveLength(1);
    expect(outputs.filter((output) => output?.held === true)).toHaveLength(5);
    expect((await h.db.getRepository(WorkflowNotifyMemory).findOneByOrFail({ workflowId: runs[0]!.workflowId, key: "waiting" })).held).toBe(5);
  });

  it("[TC-PDFLOW-373] claims the key once at the repository level when many claim at once", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    // The key is due again (sent two hours ago, three held): twenty steps all read it as due before any wrote.
    await repo.insert({ workflowId: workflow.id, key: "k", lastSentAt: new Date(h.clock.now - 2 * HOUR), holdUntil: new Date(h.clock.now - HOUR), held: 3 });
    const claims = await Promise.all(Array.from({ length: 20 }, () => claimNotice(repo, workflow.id, "k", HOUR, new Date(h.clock.now), false)));
    expect(claims.filter((claim) => claim.kind === "send")).toHaveLength(1);
    expect(claims.filter((claim) => claim.kind === "send").map((claim) => (claim.kind === "send" ? claim.held : -1))).toEqual([3]);
    expect((await repo.findOneByOrFail({ workflowId: workflow.id, key: "k" })).held).toBe(19);
  });

  it("[TC-PDFLOW-374] a dry run sends nothing and does not move the last send, and says what a real run would do", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const dry = await h.service.runManual(ORG, workflow.id, OWNER, {}, { dryRun: true });
    await h.drain();
    expect(notices(sent)).toHaveLength(0);
    expect(await h.db.getRepository(WorkflowNotifyMemory).count()).toBe(0);
    expect((await h.steps(dry.id)).get("tell")).toMatchObject({ output: { sent: false, held: false, wouldSend: { kind: "notify" } } });
    await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    const before = await h.db.getRepository(WorkflowNotifyMemory).find();
    const again = await h.service.runManual(ORG, workflow.id, OWNER, {}, { dryRun: true });
    await h.drain();
    expect((await h.steps(again.id)).get("tell")).toMatchObject({ output: { held: true, sent: false } });
    expect(await h.db.getRepository(WorkflowNotifyMemory).find()).toEqual(before);
    expect(notices(sent)).toHaveLength(1);
  });

  it("[TC-PDFLOW-375] gives the key back when the send fails, so one bad request does not silence it", async () => {
    const h = await harness();
    let fail = true;
    const delivered: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { if (fail) throw new Error("the notifier is down"); delivered.push(notice.title); } } });
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect((await h.run(first.id)).status).not.toBe("succeeded");
    expect(await h.db.getRepository(WorkflowNotifyMemory).count()).toBe(0);
    fail = false;
    await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect(delivered).toEqual(["Waiting"]);
  });

  it("[TC-PDFLOW-376] bounds the keys a workflow remembers, and forgets old ones", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, { ...flowOf({ key: "{{ inputs.n }}" }), inputs: [{ key: "n", label: "N", type: "string", default: "x" }] });
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    const at0 = new Date(h.clock.now);
    for (let n = 0; n < NOTIFY_KEYS_MAX; n += 1) await repo.insert({ workflowId: workflow.id, key: `k${n}`, lastSentAt: at0, holdUntil: new Date(at0.getTime() + HOUR), held: 0 });
    expect((await claimNotice(repo, workflow.id, "one-more", HOUR, at0, false)).kind).toBe("full");
    // A key it already has is still decided, not refused.
    expect((await claimNotice(repo, workflow.id, "k1", HOUR, at0, false)).kind).toBe("held");
    await sweepNoticeMemory(repo, at0.getTime() + 32 * 24 * HOUR);
    expect(await repo.count()).toBe(0);
  });

  it("[TC-PDFLOW-511] keeps a key whose interval has not ended when the memory is swept, and forgets one a month old", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    const now = h.clock.now;
    await repo.insert([
      { workflowId: workflow.id, key: "hour", lastSentAt: new Date(now - HOUR), holdUntil: new Date(now), held: 2 },
      { workflowId: workflow.id, key: "week", lastSentAt: new Date(now - 7 * 24 * HOUR), holdUntil: new Date(now - 7 * 24 * HOUR + HOUR), held: 0 },
      { workflowId: workflow.id, key: "old", lastSentAt: new Date(now - 32 * 24 * HOUR), holdUntil: new Date(now - 32 * 24 * HOUR + HOUR), held: 0 },
    ]);
    await sweepNoticeMemory(repo, now);
    expect((await repo.find()).map((row) => row.key).sort()).toEqual(["hour", "week"]);
  });

  it("[TC-PDFLOW-512] gives a failed send's key back by adding what was held meanwhile, not by overwriting it", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    const at = new Date(h.clock.now);
    await repo.insert({ workflowId: workflow.id, key: "k", lastSentAt: new Date(h.clock.now - 2 * HOUR), holdUntil: new Date(h.clock.now - HOUR), held: 3 });
    const claim = await claimNotice(repo, workflow.id, "k", HOUR, at, false);
    expect(claim.kind).toBe("send");
    // While that send is under way another step reaches the key and is held.
    expect((await claimNotice(repo, workflow.id, "k", HOUR, at, false)).kind).toBe("held");
    if (claim.kind === "send") await claim.undo();
    expect(await repo.findOneByOrFail({ workflowId: workflow.id, key: "k" })).toMatchObject({ held: 4, lastSentAt: new Date(h.clock.now - 2 * HOUR) });
  });

  it("[TC-PDFLOW-513] never remembers more than the cap under many new keys, makes room by an old key, and tells a dry run the truth", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    const now = new Date(h.clock.now);
    const recent = new Date(h.clock.now - 60_000);
    await repo.insert(Array.from({ length: NOTIFY_KEYS_MAX - 5 }, (_, n) => ({ workflowId: workflow.id, key: `k${n}`, lastSentAt: recent, holdUntil: new Date(recent.getTime() + HOUR), held: 0 })));
    const claims = await Promise.all(Array.from({ length: 40 }, (_, n) => claimNotice(repo, workflow.id, `new${n}`, HOUR, now, false)));
    expect(claims.filter((claim) => claim.kind === "send").length).toBeLessThanOrEqual(5);
    expect(await repo.count({ where: { workflowId: workflow.id } })).toBeLessThanOrEqual(NOTIFY_KEYS_MAX);
    // Fill it exactly, then a key whose interval has passed is replaced instead of failing every new key for a month.
    await repo.delete({ workflowId: workflow.id });
    await repo.insert(Array.from({ length: NOTIFY_KEYS_MAX }, (_, n) => ({ workflowId: workflow.id, key: `k${n}`, lastSentAt: n === 0 ? new Date(h.clock.now - 2 * HOUR) : recent, holdUntil: n === 0 ? new Date(h.clock.now - HOUR) : new Date(recent.getTime() + HOUR), held: 0 })));
    expect((await claimNotice(repo, workflow.id, "fresh", HOUR, now, true)).kind).toBe("send");
    expect((await claimNotice(repo, workflow.id, "fresh", HOUR, now, false)).kind).toBe("send");
    expect(await repo.count({ where: { workflowId: workflow.id } })).toBe(NOTIFY_KEYS_MAX);
    expect(await repo.findOneBy({ workflowId: workflow.id, key: "k0" })).toBeNull();
    // Now nothing is old: a real claim is refused, and so is a dry run, which sends nothing and writes nothing.
    expect((await claimNotice(repo, workflow.id, "another", HOUR, now, true)).kind).toBe("full");
    expect((await claimNotice(repo, workflow.id, "another", HOUR, now, false)).kind).toBe("full");
    expect(await repo.count({ where: { workflowId: workflow.id } })).toBe(NOTIFY_KEYS_MAX);
  });

  it("[TC-PDFLOW-595] never pushes out a key that is still inside its own interval, whatever interval the step asking for room has", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    const now = new Date(h.clock.now);
    // A day-long key sent 90 minutes ago still holds for 22 and a half hours; the other 499 hold for an hour more.
    await repo.insert({ workflowId: workflow.id, key: "daily", lastSentAt: new Date(now.getTime() - 90 * 60_000), holdUntil: new Date(now.getTime() + 22.5 * HOUR), held: 0 });
    await repo.insert(Array.from({ length: NOTIFY_KEYS_MAX - 1 }, (_, n) => ({ workflowId: workflow.id, key: `k${n}`, lastSentAt: now, holdUntil: new Date(now.getTime() + HOUR), held: 0 })));
    // A step with a one-hour interval: by its own interval "daily" looks old (90 minutes), but it is held. Nothing may make room.
    expect((await claimNotice(repo, workflow.id, "fresh", HOUR, now, true)).kind).toBe("full");
    expect((await claimNotice(repo, workflow.id, "fresh", HOUR, now, false)).kind).toBe("full");
    expect(await repo.count({ where: { workflowId: workflow.id } })).toBe(NOTIFY_KEYS_MAX);
    // The key kept is still held: its next claim is held, not sent a second time inside its interval.
    expect((await claimNotice(repo, workflow.id, "daily", 24 * HOUR, now, false)).kind).toBe("held");
    // One minute past a key's own hold, it may be pushed out (the oldest hold first).
    const later = new Date(now.getTime() + HOUR + 60_000);
    expect((await claimNotice(repo, workflow.id, "fresh", HOUR, later, false)).kind).toBe("send");
    expect(await repo.count({ where: { workflowId: workflow.id } })).toBe(NOTIFY_KEYS_MAX);
    expect(await repo.findOneBy({ workflowId: workflow.id, key: "daily" })).not.toBeNull();
    const row = await repo.findOneByOrFail({ workflowId: workflow.id, key: "fresh" });
    expect(row.holdUntil.getTime()).toBe(later.getTime() + HOUR);
  });

  it("[TC-PDFLOW-514] treats a last send in the future as due", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, flowOf());
    const repo = h.db.getRepository(WorkflowNotifyMemory);
    await repo.insert({ workflowId: workflow.id, key: "k", lastSentAt: new Date(h.clock.now + 30 * 24 * HOUR), holdUntil: new Date(h.clock.now + 30 * 24 * HOUR + HOUR), held: 2 });
    const claim = await claimNotice(repo, workflow.id, "k", HOUR, new Date(h.clock.now), false);
    expect(claim).toMatchObject({ kind: "send", held: 2 });
    expect((await repo.findOneByOrFail({ workflowId: workflow.id, key: "k" })).lastSentAt.getTime()).toBe(h.clock.now);
  });

  it("[TC-PDFLOW-377] cuts the key by code points, keeps it and the message out of the audit, and goes with its workflow", async () => {
    const h = await harness();
    noticesFor(h);
    const workflow = await h.service.create(ORG, OWNER, { ...flowOf({ key: "{{ inputs.k }}" }, "secret words"), inputs: [{ key: "k", label: "K", type: "string", default: "x" }] });
    const key = `${"a".repeat(199)}\u{1F680}tail`;
    await h.service.runManual(ORG, workflow.id, OWNER, { k: key });
    await h.drain();
    const rows = await h.db.getRepository(WorkflowNotifyMemory).find();
    // 199 letters and a whole emoji: never half of it.
    expect(rows.map((row) => row.key)).toEqual([`${"a".repeat(199)}\u{1F680}`]);
    expect(JSON.stringify(h.audits)).not.toContain("secret words");
    expect(JSON.stringify(h.audits)).not.toContain("aaaaaaaaaa");
    await h.service.remove(ORG, workflow.id, OWNER);
    expect(await h.db.getRepository(WorkflowNotifyMemory).count()).toBe(0);
  });
});

describe("[TC-PDNOTIFY-038] a run whose only notify was held is quiet, and one that sends is announced from its start", () => {
  it("sends neither a start nor a success notice for a held run, and both around the one that sends", async () => {
    const h = await harness();
    const { sent } = noticesFor(h);
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "tell", type: "notify", config: { title: "Waiting", key: "w", minIntervalMinutes: 60 } }], [["start", "tell"]]));
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await Bun.sleep(20);
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await Bun.sleep(20);
    const eventsOf = (id: string): string[] => sent.filter((notice) => notice.path === `/workflows/runs/${id}`).map((notice) => notice.event);
    expect(eventsOf(first.id)).toEqual(["workflow.run.started", "workflow.notify", "workflow.run.succeeded"]);
    expect(eventsOf(second.id)).toEqual([]);
  });
});

/** An event-started run of a workflow with these nodes: nobody asked for it by hand, as a schedule's or a webhook's run. */
async function eventRun(h: Harness, nodes: Json[], extra: Json = {}): Promise<{ workflowId: string; run: WorkflowRun }> {
  const workflow = await h.service.create(ORG, OWNER, onEvent({ event: "session.waiting" }, nodes, extra));
  await h.engine.noteNotice(waiting());
  await h.drain();
  const [run] = await eventRuns(h, workflow.id);
  return { workflowId: workflow.id, run: run! };
}

/** A finished run row as the lists read it, for the volume a ten-minute schedule makes. */
function finishedRun(workflowId: string, version: WorkflowVersion, at0: number, overrides: Partial<WorkflowRun>): WorkflowRun {
  return Object.assign(new WorkflowRun(), {
    id: randomUUID(), organizationId: ORG, workflowId, versionId: version.id, version: version.version, ownerId: "owner", ownerName: "Owner", ownerTier: null,
    trigger: "schedule", deliveryId: null, status: "succeeded", revision: 3, inputs: {}, definition: null, changes: null, triggerData: null, code: null, message: null,
    startedById: null, startedByName: null, startedViaKeyId: null, continuedFromRunId: null, continuedFromNodeId: null, subjectKey: null, subjectUrl: null,
    cleanupStatus: "none", cleanupDeadlineAt: null, dryRun: false, checkOnly: false, subjectReset: false,
    createdAt: new Date(at0), startedAt: new Date(at0), finishedAt: new Date(at0 + 1_000), updatedAt: new Date(at0),
  }, overrides) as WorkflowRun;
}

describe("[TC-PDFLOW-380] a run that only checked is told apart when it ends, hidden from the lists, and kept for less time", () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const step = (nodeId: string, extra: Json = {}): Parameters<typeof runOnlyChecked>[1][number] => ({ nodeId, decision: null, carriedFromRunId: null, status: "succeeded", ...extra }) as never;
  const ended: { status: string; trigger: string; dryRun: boolean; changes: WorkflowRun["changes"] } = { status: "succeeded", trigger: "schedule", dryRun: false, changes: null };

  it("takes a succeeded, unattended run whose steps only looked, and nothing that acted, failed or was done by hand", () => {
    const nodes = [
      { id: "look", type: "condition", config: {}, position: at },
      { id: "cmd", type: "host.exec", config: { command: "make" }, position: at },
      { id: "read", type: "host.exec", config: { command: "make", readOnly: true }, position: at },
      { id: "ask", type: "approval", config: { title: "t", options: [] }, position: at },
      { id: "tell", type: "notify", config: { title: "t" }, position: at },
    ];
    const only = (run: Partial<typeof ended>, steps = [step("look"), step("read")]): boolean => runOnlyChecked({ ...ended, ...run } as never, steps, { nodes } as never);
    expect(only({})).toBe(true);
    expect(only({ trigger: "webhook" })).toBe(true);
    expect(only({ trigger: "event" })).toBe(true);
    // Sent, changed or asked.
    expect(only({}, [step("look"), step("tell")]), "a notification").toBe(false);
    expect(only({}, [step("look"), step("cmd")]), "a command not marked read-only").toBe(false);
    expect(only({}, [step("ask", { decision: { option: "yes", byId: "owner", byName: "Owner", at: "2026-12-14T00:00:00.000Z" } })]), "an answered approval").toBe(false);
    expect(only({}, [step("ask")]), "an approval").toBe(false);
    expect(only({}, [step("look", { status: "failed" })]), "a failure a branch handled").toBe(false);
    // Not an unattended success.
    for (const status of ["failed", "cancelled", "handed-over", "running"]) expect(only({ status }), status).toBe(false);
    expect(only({ trigger: "manual" }), "started by a person").toBe(false);
    expect(only({ trigger: "continue" }), "continued by a person").toBe(false);
    expect(only({ dryRun: true }), "a dry run").toBe(false);
    expect(only({ changes: [{ at: "x", byId: "o", byName: "O", action: "skip", revision: 2 }] }), "a person changed it").toBe(false);
    // A step carried over from the run it continues did not happen in this one.
    expect(only({}, [step("tell", { carriedFromRunId: "earlier" }), step("look")])).toBe(true);
    // A notification held back by its key did not send.
    const keyed = [{ id: "tell", type: "notify", config: { title: "t", key: "k", minIntervalMinutes: 5 }, position: at }];
    expect(runOnlyChecked(ended as never, [step("tell", { output: { held: true } })], { nodes: keyed } as never)).toBe(true);
    expect(runOnlyChecked(ended as never, [step("tell", { output: { held: false } })], { nodes: keyed } as never)).toBe(false);
  });

  it("stores the class when the run ends: looked is check-only, sent or asked by hand is not", async () => {
    const h = await harness();
    noticesFor(h);
    const looked = await eventRun(h, [{ id: "tell", type: "condition", config: { left: "{{ trigger.event.host.label }}", op: "exists" } }]);
    expect(looked.run.status).toBe("succeeded");
    expect(looked.run.checkOnly).toBe(true);
    const sent = await eventRun(h, [{ id: "tell", type: "notify", config: { title: "Hello" } }]);
    expect(sent.run.status).toBe("succeeded");
    expect(sent.run.checkOnly).toBe(false);
    // A held notification leaves the run check-only; the one that sends does not.
    const keyedNode = (key: string): Json[] => [{ id: "tell", type: "notify", config: { title: "Hello", key, minIntervalMinutes: 60 } }];
    const keyedFlow = await h.service.create(ORG, OWNER, onEvent({ event: "session.waiting" }, keyedNode("same")));
    await h.engine.noteNotice(waiting());
    await h.drain();
    await h.engine.noteNotice(waiting());
    await h.drain();
    // Two runs can share a millisecond, so the order is not asserted: one sent, one was held.
    expect((await eventRuns(h, keyedFlow.id)).map((run) => run.checkOnly).sort()).toEqual([false, true]);
    // A person started it: they look for it.
    const hand = await h.service.create(ORG, OWNER, definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]));
    const manual = await h.service.runManual(ORG, hand.id, OWNER, {});
    await h.drain();
    expect((await h.run(manual.id)).checkOnly).toBe(false);
    // A dry run is a test, never a check: it is not classed, so it is not hidden from the lists either.
    const dry = await h.service.runManual(ORG, hand.id, OWNER, {}, { dryRun: true });
    await h.drain();
    expect((await h.run(dry.id)).checkOnly).toBe(false);
    // And the run's view says so only when it is true.
    const view = await h.service.listRunsPage(ORG, { workflowId: looked.workflowId, showCheckOnly: true });
    expect(view.runs.find((run) => run.id === looked.run.id)?.checkOnly).toBe(true);
    expect((await h.service.listRunsPage(ORG, { workflowId: sent.workflowId })).runs.find((run) => run.id === sent.run.id)).not.toHaveProperty("checkOnly");
  });

  it("opens a list on the three real runs among three hundred that only checked, says how many it left out, and shows them when asked", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]));
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const base = h.clock.now - 2 * DAY;
    const runs = h.db.getRepository(WorkflowRun);
    for (let n = 0; n < 300; n += 1) await runs.save(finishedRun(workflow.id, version, base + n * 10 * MIN, { checkOnly: true }));
    const real = [finishedRun(workflow.id, version, base + 20 * MIN, {}), finishedRun(workflow.id, version, base + 1_000 * MIN, { status: "failed" }), finishedRun(workflow.id, version, base + 2_000 * MIN, { trigger: "manual" })];
    for (const run of real) await runs.save(run);
    const page = await h.service.listRunsPage(ORG, { workflowId: workflow.id, limit: 50 });
    expect(page.runs).toHaveLength(3);
    expect(page.quietHidden).toBe(300);
    expect(page.runs.map((run) => run.id).sort()).toEqual(real.map((run) => run.id).sort());
    // The count is of what is hidden under the filters: a status filter that no check-only run has hides none.
    expect((await h.service.listRunsPage(ORG, { workflowId: workflow.id, status: "failed" })).quietHidden).toBe(0);
    expect((await h.service.listRunsPage(ORG, { workflowId: workflow.id, subject: "nothing#1" })).quietHidden).toBe(0);
    const all = await h.service.listRunsPage(ORG, { workflowId: workflow.id, limit: 200, showCheckOnly: true });
    expect(all.runs).toHaveLength(200);
    expect(all.quietHidden).toBe(0);
    // Another organization's runs are not counted.
    expect((await h.service.listRunsPage("personal:other", { workflowId: workflow.id })).quietHidden).toBe(0);
  });

  it("removes check-only runs older than the organization's own setting, keeps real runs and the newest check, and the row says when it checked", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]));
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const runs = h.db.getRepository(WorkflowRun);
    const now = h.clock.now;
    const quiet = (ageMs: number): WorkflowRun => finishedRun(workflow.id, version, now - ageMs, { checkOnly: true });
    const old = [quiet(10 * DAY), quiet(5 * DAY), quiet(3 * DAY), quiet(2 * DAY)];
    const fresh = quiet(2 * 60 * MIN);
    const real = finishedRun(workflow.id, version, now - 10 * DAY, {});
    // A dry run that looks like a check (an old, succeeded, unattended-looking run) is still not swept by the check-only rule.
    const dry = finishedRun(workflow.id, version, now - 10 * DAY, { dryRun: true, trigger: "manual" });
    for (const run of [...old, fresh, real, dry]) await runs.save(run);
    await h.engine.sweep();
    // The default is a day: everything older than that goes, and the real run is not touched.
    expect((await runs.find({ where: { workflowId: workflow.id } })).map((run) => run.id).sort()).toEqual([real.id, fresh.id, dry.id].sort());
    // With a longer setting for this organization, a check one day and a half old stays.
    (h.engine as unknown as { deps: { settings: { resolve: () => Promise<unknown> } } }).deps.settings.resolve = async () => ({ ...FLEET_SETTING_DEFAULTS, workflowQuietRunRetentionDays: 7 });
    const aged = quiet(3 * DAY);
    await runs.save(aged);
    await h.engine.sweep();
    expect(await runs.count({ where: { id: aged.id } })).toBe(1);
    // The newest check of a workflow stays however old, so its row can still say when it last checked.
    h.clock.now += 20 * DAY;
    await h.engine.sweep();
    expect((await runs.find({ where: { workflowId: workflow.id, checkOnly: true } })).map((run) => run.id)).toEqual([fresh.id]);
    expect((await h.service.get(ORG, workflow.id)).lastCheckedAt).toBe(fresh.finishedAt!.toISOString());
    // A workflow that never checked says nothing.
    const none = await h.service.create(ORG, OWNER, definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]));
    expect((await h.service.get(ORG, none.id)).lastCheckedAt).toBeNull();
  });

  const settingFor = (h: Harness, days: Record<string, number>): void => {
    (h.engine as unknown as { deps: { settings: { resolve: (organizationId: string) => Promise<unknown> } } }).deps.settings.resolve = async (organizationId) => ({ ...FLEET_SETTING_DEFAULTS, workflowQuietRunRetentionDays: days[organizationId] ?? 1 });
  };
  const looker = (): Json => definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]);

  for (const starving of ["aa:short", "zz:short"]) it(`[TC-PDFLOW-515] sweeps each organization by its own setting, so one organization's long setting cannot keep another's runs (the organization with the stale runs sorts ${starving < ORG ? "first" : "last"})`, async () => {
    const h = await harness();
    const long = await h.service.create(ORG, OWNER, looker());
    const short = await h.service.create(ORG, OWNER, looker());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: long.id });
    const runs = h.db.getRepository(WorkflowRun);
    const now = h.clock.now;
    settingFor(h, { [ORG]: 30, [starving]: 1 });
    // 600 old runs the long setting keeps, written first, then the short organization's: an unordered read of 500 old runs from
    // everywhere would only ever see the first kind and never reach the second.
    const kept = Array.from({ length: 600 }, (_, n) => finishedRun(long.id, version, now - (2 + (n % 18)) * DAY - n, { checkOnly: true }));
    for (let at = 0; at < kept.length; at += 100) await runs.save(kept.slice(at, at + 100));
    const stale = Array.from({ length: 10 }, (_, n) => finishedRun(short.id, version, now - (3 + (n % 3)) * DAY - n, { checkOnly: true, organizationId: starving }));
    const fresh = finishedRun(short.id, version, now - 2 * 60 * MIN, { checkOnly: true, organizationId: starving });
    await runs.save([...stale, fresh]);
    await h.engine.sweep();
    expect(await runs.count({ where: { workflowId: short.id } })).toBe(1);
    expect((await runs.findOneByOrFail({ workflowId: short.id })).id).toBe(fresh.id);
    expect(await runs.count({ where: { workflowId: long.id } })).toBe(600);
  });

  it("[TC-PDFLOW-516] keeps a check no longer than a run that acted: the setting stops at thirty days, and the ordinary sweep takes both", async () => {
    expect(resolveFleetSettings([{ key: "workflowQuietRunRetentionDays", value: "100" }]).workflowQuietRunRetentionDays).toBe(30);
    expect(resolveFleetSettings([{ key: "workflowQuietRunRetentionDays", value: "0" }]).workflowQuietRunRetentionDays).toBe(1);
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, looker());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const runs = h.db.getRepository(WorkflowRun);
    settingFor(h, { [ORG]: 30 });
    const check = finishedRun(workflow.id, version, h.clock.now - 31 * DAY, { checkOnly: true });
    const newer = finishedRun(workflow.id, version, h.clock.now - 2 * DAY, { checkOnly: true });
    const acted = finishedRun(workflow.id, version, h.clock.now - 31 * DAY, {});
    await runs.save([check, newer, acted]);
    await h.engine.sweep();
    expect((await runs.find({ where: { workflowId: workflow.id } })).map((run) => run.id)).toEqual([newer.id]);
    // "Both" means the NEWEST check too: the quiet sweep keeps it however old, so only the ordinary sweep can take a lone one past thirty days.
    const lone = await h.service.create(ORG, OWNER, looker());
    const loneCheck = finishedRun(lone.id, version, h.clock.now - 31 * DAY, { checkOnly: true });
    const loneActed = finishedRun(lone.id, version, h.clock.now - 31 * DAY, {});
    const young = finishedRun(lone.id, version, h.clock.now - 29 * DAY, { checkOnly: true });
    await runs.save([loneCheck, loneActed]);
    await h.engine.sweep();
    expect(await runs.count({ where: { workflowId: lone.id } })).toBe(0);
    await runs.save(young);
    await h.engine.sweep();
    expect(await runs.count({ where: { id: young.id } })).toBe(1);
  });

  it("[TC-PDFLOW-597] keeps a check until its setting has run out to the minute: half a minute inside stays, half a minute past goes", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, looker());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const runs = h.db.getRepository(WorkflowRun);
    for (const days of [1, 7]) {
      settingFor(h, { [ORG]: days });
      const newest = finishedRun(workflow.id, version, h.clock.now - 60_000, { checkOnly: true });
      const inside = finishedRun(workflow.id, version, h.clock.now - days * DAY + 30_000, { checkOnly: true });
      const past = finishedRun(workflow.id, version, h.clock.now - days * DAY - 30_000, { checkOnly: true });
      await runs.save([newest, inside, past]);
      await h.engine.sweep();
      expect((await runs.find({ where: { workflowId: workflow.id } })).map((run) => run.id).sort()).toEqual([newest.id, inside.id].sort());
      await runs.delete({ workflowId: workflow.id });
    }
  });

  it("[TC-PDFLOW-517] classes an agent.judge that runs its own command as a command: it acts unless it says readOnly", () => {
    const judge = (config: Json): boolean => nodeActs({ type: "agent.judge", config });
    expect(judge({ prompt: "p", choices: [] })).toBe(false);
    expect(judge({ prompt: "p", choices: [], command: "/opt/deploy.sh" })).toBe(true);
    expect(judge({ prompt: "p", choices: [], command: "/opt/deploy.sh", readOnly: true })).toBe(false);
    expect(judge({ prompt: "p", choices: [], command: "/opt/deploy.sh", readOnly: "true" })).toBe(true);
  });

  it("[TC-PDFLOW-518] never classes a run about an issue as check-only, so the skip rules keep counting it", () => {
    const nodes = [{ id: "look", type: "condition", config: {}, position: at }];
    const steps = [step("look")];
    expect(runOnlyChecked({ ...ended, subjectKey: null } as never, steps, { nodes } as never)).toBe(true);
    expect(runOnlyChecked({ ...ended, subjectKey: "owner/repo#1" } as never, steps, { nodes } as never)).toBe(false);
  });

  it("[TC-PDFLOW-518] the engine reads the run's subject when it classes the run, not only the function it calls", async () => {
    const h = await harness();
    noticesFor(h);
    const looked = await eventRun(h, [{ id: "tell", type: "condition", config: { left: "{{ trigger.event.host.label }}", op: "exists" } }]);
    expect(looked.run.checkOnly).toBe(true);
    const runs = h.db.getRepository(WorkflowRun);
    const steps = await h.db.getRepository(WorkflowStep).find({ where: { runId: looked.run.id } });
    const classQuiet = (h.engine as unknown as { classQuiet(run: WorkflowRun, steps: WorkflowStep[]): Promise<void> }).classQuiet.bind(h.engine);
    // The same ended run, once about an issue and once not: the row is read again, so the subject is what decides.
    await runs.update({ id: looked.run.id }, { checkOnly: false, subjectKey: "owner/repo#1" });
    await classQuiet(looked.run, steps);
    expect((await h.run(looked.run.id)).checkOnly).toBe(false);
    await runs.update({ id: looked.run.id }, { subjectKey: null });
    await classQuiet(looked.run, steps);
    expect((await h.run(looked.run.id)).checkOnly).toBe(true);
  });

  it("[TC-PDFLOW-520] counts the runs the lists show: a run that only checked is in neither the 7-day nor the 24-hour numbers", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, looker());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const runs = h.db.getRepository(WorkflowRun);
    const now = h.clock.now;
    await runs.save([
      ...Array.from({ length: 5 }, (_, n) => finishedRun(workflow.id, version, now - (n + 1) * MIN * 10, { checkOnly: true })),
      finishedRun(workflow.id, version, now - 3 * MIN * 10, {}),
      finishedRun(workflow.id, version, now - 2 * DAY, { status: "failed" }),
    ]);
    const row = (await h.service.list(ORG)).find((entry) => entry.id === workflow.id)!;
    expect(row.outcomes).toMatchObject({ succeeded: 1, failed: 1, cancelled: 0, handedOver: 0 });
    // The list counts runs in one place only: the period's outcomes (the day's own counts are gone).
    expect(row).not.toHaveProperty("last24h");
  });
});

// ---------------------------------------------------------------- command outcomes

describe("[TC-PDFLOW-358] a command takes the branch its own result names", () => {
  /** A command with four outcomes (two by exit code, one by first line, one by both), a branch node per way out, and a join that tells what happened. */
  const outcomesOf = (more: Json[] = []): Json[] => [
    { name: "stale", when: { exit: 2 }, set: { title: "Stale since {{ inputs.since }}" } },
    { name: "locked", when: { exit: [3, 5] }, set: { title: "Locked" } },
    { name: "ahead", when: { match: "^AHEAD\\b" }, set: { title: "Ahead" } },
    { name: "busy", when: { exit: 4, match: "^BUSY\\b" }, set: { title: "Busy" } },
    ...more,
  ];
  const probe = (config: Json = {}, extra: Json = {}): Json => {
    const names = ["stale", "locked", "ahead", "busy"];
    return {
      ...definition(
        [
          { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: outcomesOf(), ...config } },
          ...[...names, "success", "failure"].map((name) => ({ id: `on-${name}`, type: "notify", config: { title: `on ${name}` } })),
          { id: "tell", type: "notify", config: { title: "{{ nodes.probe.output.outcome }}: {{ nodes.probe.output.values.title }}" } },
        ],
        [
          ["start", "probe"],
          ...[...names, "success", "failure"].map((name): [string, string, string] => ["probe", `on-${name}`, name]),
          ...names.map((name): [string, string] => [`on-${name}`, "tell"]),
        ],
        extra,
      ),
      inputs: [{ key: "since", label: "Since", type: "string", default: "monday" }],
    };
  };
  const run = async (answer: Json, config: Json = {}): Promise<{ h: Harness; runId: string; told: string[] }> => {
    const h = await harness();
    const told: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push(notice.title); } } });
    const { runId } = await started(h, probe(config));
    await h.answer(0, answer);
    await h.drain();
    return { h, runId, told };
  };

  it("takes the outcome an exit code names, whatever the code says of the command", async () => {
    const { h, runId, told } = await run({ exitCode: 2, stdout: "x" });
    const steps = await h.steps(runId);
    expect(steps.get("probe")).toMatchObject({ status: "succeeded", branch: "stale", output: { exitCode: 2, outcome: "stale", values: { title: "Stale since monday" } } });
    expect(steps.get("on-stale")?.status).toBe("succeeded");
    for (const name of ["locked", "ahead", "busy", "success", "failure"]) expect(steps.get(`on-${name}`), name).toBeUndefined();
    expect(told).toEqual(["on stale", "stale: Stale since monday"]);
    expect((await h.run(runId)).status).toBe("succeeded");
    // A list of codes: either one.
    for (const exitCode of [3, 5]) {
      const listed = await run({ exitCode });
      expect((await listed.h.steps(listed.runId)).get("probe")?.branch).toBe("locked");
    }
  });

  it("takes the outcome the first line names, on a command that succeeded", async () => {
    const { h, runId } = await run({ exitCode: 0, stdout: "AHEAD 3 commits\nsecond line" });
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "ahead", output: { outcome: "ahead", values: { title: "Ahead" } } });
  });

  it("reads the first line of the whole output, not of the tail the step keeps", async () => {
    const stdout = `AHEAD 3 commits\n${"x".repeat(40_000)}`;
    const { h, runId } = await run({ exitCode: 0, stdout });
    const probed = (await h.steps(runId)).get("probe");
    expect(probed).toMatchObject({ status: "succeeded", branch: "ahead" });
    expect(String((probed?.output as { stdout: string }).stdout).startsWith("AHEAD")).toBe(false);
  });

  it("takes an outcome that names both only when both hold", async () => {
    expect((await (async () => { const r = await run({ exitCode: 4, stdout: "BUSY: 2 jobs" }); return (await r.h.steps(r.runId)).get("probe")?.branch; })())).toBe("busy");
    // The code without the line is a failure as it always was; the line without the code is a success.
    const code = await run({ exitCode: 4, stdout: "quiet" });
    expect((await code.h.steps(code.runId)).get("probe")).toMatchObject({ status: "failed", code: "EXIT_NONZERO", output: { outcome: "failure", values: {} } });
    const line = await run({ exitCode: 0, stdout: "BUSY: 2 jobs" });
    expect((await line.h.steps(line.runId)).get("probe")).toMatchObject({ status: "succeeded", branch: null, output: { outcome: "success", values: {} } });
  });

  it("is untouched in a command without outcomes: no new field in its output, and the same branches", async () => {
    const h = await harness();
    const raw = definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "true" } }, { id: "next", type: "delay", config: { ms: 1_000 } }], [["start", "cmd"], ["cmd", "next"]]);
    const { runId } = await started(h, raw);
    await h.answer(0, { exitCode: 0, stdout: "AHEAD" });
    const cmd = (await h.steps(runId)).get("cmd");
    expect(cmd?.status).toBe("succeeded");
    expect(Object.keys(cmd?.output ?? {}).sort()).toEqual(["argCount", "command", "exitCode", "launchedAt", "stderr", "stdout", "timedOut", "truncated"]);
    const failing = await harness();
    const failed = await started(failing, definition([{ id: "cmd", type: "host.exec", config: { hostId: HOST, command: "false" } }], [["start", "cmd"]]));
    await failing.answer(0, { exitCode: 1 });
    expect((await failing.steps(failed.runId)).get("cmd")).toMatchObject({ status: "failed", code: "EXIT_NONZERO" });
    expect(Object.keys((await failing.steps(failed.runId)).get("cmd")?.output ?? {})).not.toContain("outcome");
  });
});

describe("[TC-PDFLOW-359] outcomes are tried in the order written", () => {
  it("takes the first that matches, and the other when they swap places", async () => {
    const twoWays = (first: Json, second: Json): Json =>
      definition(
        [
          { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [first, second] } },
          { id: "broad", type: "delay", config: { ms: 1_000 } },
          { id: "narrow", type: "delay", config: { ms: 1_000 } },
        ],
        [["start", "probe"], ["probe", "broad", "broad"], ["probe", "narrow", "narrow"]],
      );
    const broad = { name: "broad", when: { match: "build" } };
    const narrow = { name: "narrow", when: { exit: 1, match: "^build failed" } };
    for (const [order, taken] of [[[broad, narrow], "broad"], [[narrow, broad], "narrow"]] as const) {
      const h = await harness();
      const { runId } = await started(h, twoWays(order[0], order[1]));
      await h.answer(0, { exitCode: 1, stdout: "build failed: 3 errors" });
      const steps = await h.steps(runId);
      expect({ order: order.map((o) => o.name), branch: steps.get("probe")?.branch }).toEqual({ order: order.map((o) => o.name), branch: taken });
    }
  });
});

describe("[TC-PDFLOW-360] a command that matches nothing, or ran no further than a time-out, is what it was", () => {
  const flow = (config: Json = {}): Json =>
    definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 } }], ...config } },
        { id: "next", type: "delay", config: { ms: 1_000 } },
        { id: "stale", type: "delay", config: { ms: 2_000 } },
      ],
      [["start", "probe"], ["probe", "next"], ["probe", "stale", "stale"]],
    );

  it("takes success on 0 and fails on another code, and says which built-in branch it was", async () => {
    const ok = await harness();
    const first = await started(ok, flow());
    await ok.answer(0, { exitCode: 0, stdout: "fine" });
    expect((await ok.steps(first.runId)).get("probe")).toMatchObject({ status: "succeeded", output: { outcome: "success", values: {} } });
    expect((await ok.steps(first.runId)).get("next")).toBeDefined();
    const bad = await harness();
    const second = await started(bad, flow());
    await bad.answer(0, { exitCode: 1, stderr: "no" });
    expect((await bad.steps(second.runId)).get("probe")).toMatchObject({ status: "failed", code: "EXIT_NONZERO", output: { outcome: "failure", values: {}, exitCode: 1 } });
    expect((await bad.run(second.runId)).status).toBe("failed");
  });

  it("does not read an exit code a command that timed out, was not sent or was refused left behind", async () => {
    const timed = await harness();
    const a = await started(timed, flow({ outcomes: [{ name: "stale", when: { exit: 2 } }, { name: "any", when: { match: "^" } }] }));
    await timed.answer(0, { exitCode: 2, timedOut: true });
    expect((await timed.steps(a.runId)).get("probe")).toMatchObject({ status: "failed", code: "EXEC_TIMEOUT", output: { outcome: "failure" } });
    expect((await timed.steps(a.runId)).get("stale")).toBeUndefined();
    const refused = await harness();
    const b = await started(refused, flow());
    await refused.answer(0, { exitCode: 2, code: "COMMAND_NOT_FOUND", message: "not found" });
    expect((await refused.steps(b.runId)).get("probe")).toMatchObject({ status: "failed", code: "COMMAND_NOT_FOUND" });
    expect((await refused.steps(b.runId)).get("stale")).toBeUndefined();
  });
});

describe("[TC-PDFLOW-361] the values an outcome sets are filled in and read by a step after the join", () => {
  const flow = (title: string, extra: Json = {}): Json => ({
    ...definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 }, set: { title, label: "stale-{{ inputs.who }}" } }] } },
        { id: "branch", type: "delay", config: { ms: 1_000 } },
        { id: "other", type: "delay", config: { ms: 1_000 } },
        { id: "tell", type: "notify", config: { title: "{{ nodes.probe.output.values.title }}", message: "{{ nodes.probe.output.outcome }} / {{ nodes.probe.output.values.label }}" } },
      ],
      [["start", "probe"], ["probe", "branch", "stale"], ["probe", "other", "success"], ["branch", "tell"], ["other", "tell"]],
      extra,
    ),
    inputs: [{ key: "who", label: "Who", type: "string", default: "ann" }, { key: "long", label: "Long", type: "text", default: "" }],
  });

  it("renders every value from the run, keeps each to a bound on whole characters, and reads them after the branches join", async () => {
    const h = await harness();
    const told: Array<{ title: string; message: string }> = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push({ title: notice.title, message: notice.message }); } } });
    const { runId } = await started(h, flow("{{ inputs.long }}"), { long: `${"😀".repeat(499)}ab${"x".repeat(100)}` });
    await h.answer(0, { exitCode: 2 });
    // The branch step waits a second before the join runs.
    await h.pass(1_500);
    const probe = (await h.steps(runId)).get("probe");
    const values = (probe?.output as { values: Record<string, string> }).values;
    expect([...values.title!]).toHaveLength(500);
    expect(values.title).toBe(`${"😀".repeat(499)}a`);
    expect(values.label).toBe("stale-ann");
    expect(told).toEqual([{ title: values.title!, message: "stale / stale-ann" }]);
  });

  it("lets a value read the command's own result, which has run by then", async () => {
    const h = await harness();
    const { runId } = await started(h, flow("{{ nodes.probe.output.stdout }} (exit {{ nodes.probe.output.exitCode }})"));
    await h.answer(0, { exitCode: 2, stdout: "old release 7\nsecond line" });
    await h.pass(1_500);
    const probe = (await h.steps(runId)).get("probe");
    expect((probe?.output as { values: Record<string, string> }).values.title).toBe("old release 7\nsecond line (exit 2)");
  });

  it("fails the step, without running the command again, when a value cannot be filled in", async () => {
    const h = await harness();
    const { runId } = await started(h, flow("{{ nodes.start.output.nothing }}"), {});
    await h.answer(0, { exitCode: 2 });
    expect(h.execs).toHaveLength(1);
    const probe = (await h.steps(runId)).get("probe");
    expect(probe).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING", output: { outcome: "stale", values: {}, exitCode: 2 } });
    expect((await h.steps(runId)).get("branch")).toBeUndefined();
    await h.pass(60_000);
    expect(h.execs).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-362] outcomes inside a repeat group and in a clean-up", () => {
  it("lets a step in a repeat group send the run round again by an outcome, and leave by another", async () => {
    const h = await harness();
    const raw = definition(
      [
        { id: "loop", type: "repeat", config: { max: 3 } },
        { id: "probe", type: "host.exec", group: "loop", config: { hostId: HOST, command: "probe", outcomes: [{ name: "again", when: { match: "^PENDING" } }, { name: "ready", when: { match: "^READY" } }] } },
        { id: "fine", type: "notify", config: { title: "ready on pass {{ repeat.loop.pass }}" } },
        { id: "late", type: "handoff", config: { message: "still pending" } },
      ],
      [["start", "loop"], ["probe", "loop", "again"], ["loop", "fine", "done"], ["loop", "late", "exhausted"]],
    );
    const told: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push(notice.title); } } });
    const { runId } = await started(h, raw);
    await h.answer(0, { exitCode: 0, stdout: "PENDING 1" });
    await h.answer(1, { exitCode: 0, stdout: "PENDING 2" });
    // The outcome `ready` has no edge, so the pass ends on the built-in success, which is what it is.
    await h.answer(2, { exitCode: 0, stdout: "READY" });
    expect(h.execs).toHaveLength(3);
    const rows = await h.db.getRepository(WorkflowStep).find({ where: { runId, nodeId: "probe" }, order: { pass: "ASC" } });
    expect(rows.map((row) => [row.pass, row.branch, (row.output as { outcome: string }).outcome])).toEqual([[1, "again", "again"], [2, "again", "again"], [3, null, "ready"]]);
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(told).toEqual(["ready on pass 3"]);
  });

  it("takes an outcome in a clean-up, which runs after the run failed", async () => {
    const h = await harness();
    const raw = definition(
      [
        { id: "build", type: "host.exec", config: { hostId: HOST, command: "make" } },
        { id: "clean", type: "cleanup.start", config: {} },
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "dirty", when: { exit: 2 }, set: { what: "{{ end.status }}" } }] } },
        { id: "scrub", type: "notify", config: { title: "scrub after {{ nodes.probe.output.values.what }}" } },
      ],
      [["start", "build"], ["clean", "probe"], ["probe", "scrub", "dirty"]],
    );
    const told: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push(notice.title); } } });
    const { runId } = await started(h, raw);
    await h.answer(0, { exitCode: 1 });
    expect(h.execs).toHaveLength(2);
    await h.answer(1, { exitCode: 2 });
    const steps = await h.steps(runId);
    expect(steps.get("probe")).toMatchObject({ status: "succeeded", cleanup: true, branch: "dirty", output: { outcome: "dirty", values: { what: "failed" } } });
    expect(told).toEqual(["scrub after failed"]);
    expect(await h.run(runId)).toMatchObject({ status: "failed", cleanupStatus: "succeeded" });
  });
});

describe("[TC-PDFLOW-363] a dry run decides by the real result, because the command really runs", () => {
  it("sends the command and takes the outcome it names, and the step does not say it was held back", async () => {
    const h = await harness();
    const raw = definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 }, set: { title: "Stale" } }] } },
        { id: "branch", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "probe"], ["probe", "branch", "stale"]],
    );
    const { runId } = await startedDry(h, raw);
    expect(h.execs).toHaveLength(1);
    await h.answer(0, { exitCode: 2 });
    const probe = (await h.steps(runId)).get("probe");
    expect(probe).toMatchObject({ status: "succeeded", branch: "stale", output: { outcome: "stale", values: { title: "Stale" } } });
    expect(probe?.output).not.toHaveProperty("sent");
    expect(probe?.output).not.toHaveProperty("wouldSend");
    expect((await h.run(runId)).dryRun).toBe(true);
  });
});

describe("[TC-PDFLOW-364] an outcome no edge leaves is not taken", () => {
  const flow = (extra: Json = {}): Json =>
    definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 }, set: { title: "Stale" } }, { name: "fresh", when: { match: "^FRESH" } }] } },
        { id: "ok", type: "delay", config: { ms: 1_000 } },
        { id: "stale", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "probe"], ["probe", "ok", "success"], ["probe", "stale", "stale"]],
      extra,
    );

  it("answers as the command would without it: success on 0, a failure on any other code", async () => {
    const zero = await harness();
    const a = await started(zero, flow());
    await zero.answer(0, { exitCode: 0, stdout: "FRESH from scratch" });
    expect((await zero.steps(a.runId)).get("probe")).toMatchObject({ status: "succeeded", output: { outcome: "fresh", values: {}, unconnected: true } });
    expect((await zero.steps(a.runId)).get("ok")).toBeDefined();
    const odd = await harness();
    const raw = flow() as { nodes: Array<{ id: string; config: { outcomes: Json[] } }> };
    raw.nodes.find((node) => node.id === "probe")!.config.outcomes[1] = { name: "fresh", when: { exit: 7 } };
    const b = await started(odd, raw);
    await odd.answer(0, { exitCode: 7 });
    expect((await odd.steps(b.runId)).get("probe")).toMatchObject({ status: "failed", code: "EXIT_NONZERO", output: { outcome: "fresh", values: {}, unconnected: true, exitCode: 7 } });
  });

  it("still says which verdict the command gave, and its values, to a step that does not know how the graph was wired", async () => {
    const h = await harness();
    const { runId } = await started(h, flow());
    await h.answer(0, { exitCode: 2 });
    // `stale` has its line here, so this one is taken; the verdict of an unconnected one is read from the step the same way.
    expect((await h.steps(runId)).get("probe")).toMatchObject({ branch: "stale", output: { outcome: "stale", values: { title: "Stale" } } });
    expect((await h.steps(runId)).get("probe")?.output).not.toHaveProperty("unconnected");
    const raw = flow() as { nodes: Array<{ id: string }>; edges: Array<{ id: string; from: string; when: string }> };
    raw.edges = raw.edges.filter((edge) => edge.when !== "stale");
    raw.nodes = raw.nodes.filter((node) => node.id !== "stale");
    const loose = await harness();
    const second = await started(loose, raw);
    await loose.answer(0, { exitCode: 2 });
    expect((await loose.steps(second.runId)).get("probe")).toMatchObject({ status: "failed", code: "EXIT_NONZERO", output: { outcome: "stale", values: { title: "Stale" }, unconnected: true } });
  });

  it("takes it when a default branch leaves it", async () => {
    const h = await harness();
    const raw = flow({ defaults: { kinds: { "host.exec": { fresh: "stale" } } } }) as { nodes: Array<{ id: string; config: { outcomes: Json[] } }> };
    raw.nodes.find((node) => node.id === "probe")!.config.outcomes[1] = { name: "fresh", when: { exit: 7 } };
    const { runId } = await started(h, raw);
    await h.answer(0, { exitCode: 7 });
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "fresh", output: { outcome: "fresh" } });
    expect((await h.steps(runId)).get("stale")).toBeDefined();
  });
});

describe("[TC-PDFLOW-464] a command with no exit code takes no outcome", () => {
  const flow = (match: string): Json =>
    definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "seen", when: { match } }] } },
        { id: "seen", type: "delay", config: { ms: 1_000 } },
        { id: "bad", type: "delay", config: { ms: 2_000 } },
      ],
      [["start", "probe"], ["probe", "seen", "seen"], ["probe", "bad", "failure"]],
    );

  const cases = [
    ["never started (exit -1, nothing printed)", "^$", { exitCode: -1, stdout: "" }],
    ["killed by a signal after it printed", "^OK", { exitCode: -1, stdout: "OK so far\n" }],
    ["timed out after it printed", "^OK", { exitCode: 143, stdout: "OK so far\n", timedOut: true }],
    ["refused before it started", "^$", { exitCode: -1, stdout: "", code: "EXEC_DISABLED", message: "no" }],
  ] as const;

  it("goes to the built-in failure when it never started, was killed, timed out or was refused", async () => {
    for (const [name, match, answer] of cases) {
      const h = await harness();
      const { runId } = await started(h, flow(match));
      await h.answer(0, { ...answer });
      const steps = await h.steps(runId);
      expect(steps.get("probe"), name).toMatchObject({ status: "failed", output: { outcome: "failure", values: {} } });
      expect(steps.get("probe")?.output, name).not.toHaveProperty("unconnected");
      expect(steps.get("seen"), name).toBeUndefined();
      expect(steps.get("bad"), name).toBeDefined();
    }
  });

  it("still takes one for a real exit code, 0 included", async () => {
    const h = await harness();
    const { runId } = await started(h, flow("^$"));
    await h.answer(0, { exitCode: 0, stdout: "" });
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "seen" });
  });
});

describe("[TC-PDFLOW-465] an outcome the repeat group has an edge for ends the group with it", () => {
  const flow = (groupEdge: boolean): Json =>
    definition(
      [
        { id: "loop", type: "repeat", config: { max: 3 } },
        { id: "probe", type: "host.exec", group: "loop", config: { hostId: HOST, command: "probe", outcomes: [{ name: "again", when: { match: "^PENDING" } }, { name: "ready", when: { match: "^READY" } }] } },
        ...(groupEdge ? [{ id: "fine", type: "notify", config: { title: "ready" } }] : []),
        { id: "settled", type: "notify", config: { title: "done" } },
      ],
      [["start", "loop"], ["probe", "loop", "again"], ...(groupEdge ? [["loop", "fine", "ready"] as [string, string, string]] : []), ["loop", "settled", "done"]],
    );

  it("ends the group with the branch, and does not mark the outcome unconnected", async () => {
    const h = await harness();
    const told: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push(notice.title); } } });
    const { runId } = await started(h, flow(true));
    await h.answer(0, { exitCode: 0, stdout: "READY" });
    const steps = await h.steps(runId);
    expect(steps.get("probe")).toMatchObject({ status: "succeeded", branch: "ready", output: { outcome: "ready" } });
    expect(steps.get("probe")?.output).not.toHaveProperty("unconnected");
    expect(steps.get("loop")).toMatchObject({ status: "succeeded", branch: "ready" });
    expect(told).toEqual(["ready"]);
  });

  it("still takes the built-in branch, marked unconnected, when neither the step nor the group has a line for it", async () => {
    const h = await harness();
    const { runId } = await started(h, flow(false));
    await h.answer(0, { exitCode: 0, stdout: "READY" });
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", output: { outcome: "ready", unconnected: true } });
    expect((await h.steps(runId)).get("loop")).toMatchObject({ branch: "done" });
  });
});

describe("[TC-PDFLOW-466] a stored version that today's save check would refuse still loads, and fails at its step with a sentence", () => {
  const heavy = "a*b*c*d*";
  const exec = (): Json =>
    definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "seen", when: { match: "^ok" } }] } },
        { id: "seen", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "probe"], ["probe", "seen", "seen"]],
    );
  /** The version as it was stored when the check let this much through. */
  const stored = async (h: Harness, raw: Json, change: (stored: Json) => void): Promise<string> => {
    const workflow = await h.service.create(ORG, OWNER, raw);
    const versions = h.db.getRepository(WorkflowVersion);
    const version = await versions.findOneOrFail({ where: { workflowId: workflow.id } });
    const text = JSON.parse(version.definition) as Json;
    change(text);
    await versions.update({ id: version.id }, { definition: JSON.stringify(text) });
    return workflow.id;
  };
  const node = (text: Json, id: string): { config: Json } => (text.nodes as Array<{ id: string; config: Json }>).find((candidate) => candidate.id === id)!;

  it("refuses the pattern at save", async () => {
    const h = await harness();
    const raw = exec();
    ((node(raw, "probe").config.outcomes as Json[])[0]!.when as Json).match = heavy;
    expect(await codeOf(h.service.create(ORG, OWNER, raw))).toBe("WORKFLOW_INVALID");
  });

  it("runs a stored command pattern the check refuses by failing the step before the command is sent", async () => {
    const h = await harness();
    const id = await stored(h, exec(), (text) => { ((node(text, "probe").config.outcomes as Json[])[0]!.when as Json).match = heavy; });
    const run = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    const probe = (await h.steps(run.id)).get("probe");
    expect(probe).toMatchObject({ status: "failed", code: "EXEC_OUTCOME_PATTERN" });
    expect(String(probe?.message)).toMatch(/outcome seen cannot be used/);
    expect(h.execs).toHaveLength(0);
    expect((await h.run(run.id)).status).toBe("failed");
  });

  it("runs a stored task pattern the check refuses by failing the step", async () => {
    const files = new FakeFiles();
    const h = await harness({ files });
    const session = h.hosts[0]?.sessions[0] as FakeSession;
    Object.assign(session, { state: "idle", profile: "claude", since: Math.floor(h.clock.now / 1000) - 60 });
    const id = await stored(h, taskFlow(), (text) => { ((node(text, "task").config.outcomes as Json[])[0] as Json).pattern = heavy; });
    const run = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    expect((await h.steps(run.id)).get("task")).toMatchObject({ status: "failed", code: "TASK_PATTERN_INVALID" });
    expect(h.dispatch.submits).toHaveLength(0);
  });
});

describe("[TC-PDFLOW-467] a command's first line is empty when its record holds none", () => {
  it("takes an outcome that matches the empty line when the definition gained outcomes after the command was sent", async () => {
    const h = await harness();
    const raw = definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe" } },
        { id: "quiet", type: "delay", config: { ms: 1_000 } },
      ],
      [["start", "probe"], ["probe", "quiet", "quiet"]] as Array<[string, string, string]>,
    );
    // Written without the outcomes, as an older record of the step would be: the command is sent asking for no first line.
    const workflow = await h.service.create(ORG, OWNER, JSON.parse(JSON.stringify(raw).replace('"command":"probe"', '"command":"probe","outcomes":[{"name":"quiet","when":{"match":"^$"}}]')) as Json);
    const version = await h.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId: workflow.id } });
    const cached = (await h.engine.definitionOf(version.id)).definition.nodes.find((node) => node.id === "probe");
    const outcomes = cached?.config.outcomes;
    if (cached) delete cached.config.outcomes;
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    if (cached) cached.config.outcomes = outcomes;
    await h.answer(0, { exitCode: 0, stdout: "anything" });
    expect((await h.steps(run.id)).get("probe")).toMatchObject({ status: "succeeded", branch: "quiet", output: { outcome: "quiet" } });
  });
});

describe("[TC-PDFLOW-603] a command's outcome pattern is answered by the bounded evaluator, never in the server's thread", () => {
  const flow = (): Json => definition(
    [
      { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "ahead", when: { match: "^AHEAD\\b" } }] } },
      { id: "on-ahead", type: "notify", config: { title: "ahead" } },
    ],
    [["start", "probe"], ["probe", "on-ahead", "ahead"]],
  );
  const evaluator = (verdict: { ok: true; value: boolean } | { ok: false; code: string; message: string }, asked: Array<{ key: string; pattern: string; flags: string; subject: string }>): PatternEvaluator => ({
    test: async (key: string, pattern: string, flags: string, subject: string) => { asked.push({ key, pattern, flags, subject }); return verdict; },
    exec: async () => ({ ok: true as const, value: null }),
    matches: async () => ({ ok: true as const, value: false }),
    close: async () => undefined,
    stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }),
  }) as unknown as PatternEvaluator;

  it("asks the evaluator under the run's key, with the first line, and takes the branch it answers", async () => {
    const asked: Array<{ key: string; pattern: string; flags: string; subject: string }> = [];
    const h = await harness({ patterns: evaluator({ ok: true, value: true }, asked) });
    const { workflowId, runId } = await startedDry(h, flow());
    await h.answer(0, { exitCode: 1, stdout: "AHEAD of main\nmore" });
    await h.drain();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ key: `dry:${workflowId}`, pattern: "^AHEAD\\b", subject: "AHEAD of main" });
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "ahead" });
  });

  it("fails the step when the evaluator took too long, and does not read that as no match", async () => {
    const asked: Array<{ key: string; pattern: string; flags: string; subject: string }> = [];
    const h = await harness({ patterns: evaluator({ ok: false, code: "PATTERN_TIMEOUT", message: "The pattern took too long" }, asked) });
    const { runId } = await started(h, flow());
    await h.answer(0, { exitCode: 1, stdout: "AHEAD" });
    await h.drain();
    expect(asked.length).toBeGreaterThan(0);
    const step = (await h.steps(runId)).get("probe");
    expect(step).toMatchObject({ status: "failed", code: "PATTERN_TIMEOUT" });
    expect(step?.branch ?? null).not.toBe("failure");
  });
});

describe("[TC-PDFLOW-611] an outcome's labels change what a screen says, never what a run reads", () => {
  it("takes the branch by the name and gives the name to a template, with labels on the outcome", async () => {
    const h = await harness();
    const told: string[] = [];
    h.engine.setPorts({ notifier: { notify: async (notice) => { told.push(notice.message ?? ""); } } });
    const flow = definition(
      [
        { id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 }, labels: { ko: "오래됨" }, set: { title: "Stale" } }] } },
        { id: "on-stale", type: "notify", config: { title: "stale", message: "{{ nodes.probe.output.outcome }}/{{ nodes.probe.output.values.title }}" } },
      ],
      [["start", "probe"], ["probe", "on-stale", "stale"]],
    );
    const { runId } = await started(h, flow);
    await h.answer(0, { exitCode: 2, stdout: "x" });
    await h.drain();
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "stale", output: { outcome: "stale", values: { title: "Stale" } } });
    expect(JSON.stringify((await h.steps(runId)).get("probe")?.output)).not.toContain("오래됨");
    expect(told).toEqual(["stale/Stale"]);
  });

  it("loads and runs a definition stored without labels exactly as before", async () => {
    const h = await harness();
    const { runId } = await started(h, definition(
      [{ id: "probe", type: "host.exec", config: { hostId: HOST, command: "probe", outcomes: [{ name: "stale", when: { exit: 2 } }] } }, { id: "on-stale", type: "notify", config: { title: "s" } }],
      [["start", "probe"], ["probe", "on-stale", "stale"]],
    ));
    await h.answer(0, { exitCode: 2, stdout: "x" });
    await h.drain();
    expect((await h.steps(runId)).get("probe")).toMatchObject({ status: "succeeded", branch: "stale" });
  });
});

describe("[TC-PDFLOW-613] a task's prompt names its result file from the home, as the trace shows it", () => {
  it("[TC-PDFLOW-613] fills task.resultPath as ~/ and the path in the prompt and the reminder, and reads the path from the home", async () => {
    const raw = taskFlow({ nudge: "Please write {{ task.resultPath }} now" });
    const { h, files, runId, session } = await tasked(raw);
    const prompt = String(h.dispatch.submits[0]?.request.text);
    expect(prompt).toBe(`Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of ~/${resultPath(runId)}`);
    const parsed = parseWorkflow(raw);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const visit = traceWorkflow({ definition: parsed.definition as WorkflowDefinition }).visits.find((each) => each.nodeId === "task");
    expect(visit?.inputs.find((input) => input.field === "text")?.value.replace("<run>", runId)).toBe(prompt);
    await taskTurn(h, session);
    expect(String(h.dispatch.submits[1]?.request.text)).toBe(`Please write ~/${resultPath(runId)} now`);
    files.entries.set(resultPath(runId), { text: "DONE" });
    await taskTurn(h, session);
    expect(files.reads).toEqual([resultPath(runId)]);
    expect((await h.steps(runId)).get("task")?.output).toMatchObject({ path: resultPath(runId) });
  });
});

describe("[TC-PDFLOW-636] inside a repeat, a wait's waiting and interrupted, a check's branch and an approval's time limit take the group's edge", () => {
  /** pick → loop [ ask → `inner` ] --`branch`--> out */
  const looped = (inner: Json, branch: string): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "loop", type: "repeat", config: { max: 2 } },
        { id: "ask", type: "agent.prompt", group: "loop", config: { text: "Plan the fix" } },
        { ...inner, group: "loop" },
        { id: "out", type: "notify", config: { title: "Left the loop" } },
      ],
      [["start", "pick"], ["pick", "loop"], ["ask", inner.id as string], ["loop", "out", branch]],
    );
  const ended = async (h: Harness, runId: string, inner: string, branch: string): Promise<void> => {
    const steps = await h.steps(runId);
    expect(steps.get(inner)).toMatchObject({ status: "succeeded", branch });
    expect(steps.get("loop")).toMatchObject({ status: "succeeded", branch });
    expect(steps.get("out")).toBeDefined();
  };

  it("[TC-PDFLOW-636] a wait the CLI leaves waiting settles on waiting and ends the group with it", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, looped({ id: "wait", type: "agent.wait" }, "waiting"));
    session.activity = { state: "waiting", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    await ended(h, runId, "wait", "waiting");
  });

  it("[TC-PDFLOW-636] an interrupted turn takes interrupted and ends the group with it, not a failure", async () => {
    const h = await harness();
    const { runId, session } = await prompted(h, looped({ id: "wait", type: "agent.wait" }, "interrupted"));
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000), ended: "interrupt" };
    await h.heartbeat();
    await ended(h, runId, "wait", "interrupted");
  });

  it("[TC-PDFLOW-636] a check that does not pass takes fail and ends the group with it", async () => {
    const calls: Array<(result: SessionCheckResult & { sent: boolean }) => void> = [];
    const h = await harness({ checks: { run: (_hostId, _request) => new Promise((resolve) => calls.push(resolve)) } });
    (h.hosts[0] as FakeHost).agentVersion = "0.1.49";
    const rules: SessionCheckRequest["rules"] = [{ id: "tests", kind: "ran", tool: "Bash", command: "^bun run test\\b" }];
    const { runId } = await prompted(h, looped({ id: "check", type: "session.check", config: { since: "ask", rules } }, "fail"));
    const before = h.jobs.length;
    calls[0]?.({ commandId: randomUUID(), code: "ok", message: "", sent: true, verdicts: [{ id: "tests", passed: false, reason: "not-run", count: 0 }] });
    for (let tries = 0; tries < 200 && h.jobs.length === before; tries++) await Bun.sleep(2);
    await h.drain();
    await ended(h, runId, "check", "fail");
  });

  it("[TC-PDFLOW-636] an approval nobody answers in time ends the group with timeout, never an approval", async () => {
    const h = await harness();
    const raw = definition(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, { id: "ask", type: "approval", group: "loop", config: { title: "Ship?", timeLimitMinutes: 30, options: [{ id: "go", label: "Ship" }] } }, { id: "out", type: "notify", config: { title: "Left the loop" } }],
      [["start", "loop"], ["loop", "out", "timeout"]],
    );
    const { runId } = await started(h, raw);
    await h.pass(30 * MIN);
    await Bun.sleep(20);
    await h.drain();
    await ended(h, runId, "ask", "timeout");
    expect((await h.steps(runId)).get("ask")).toMatchObject({ decision: null, output: { timedOut: true } });
  });
});

const lookOnly = (): Json => definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]]);

// ---------------------------------------------------------------- period, median duration, a judge's cost

describe("[TC-PDFLOW-621] a workflow list counts over 1, 7 or 30 days and refuses any other period with a sentence", () => {
  const DAY = 24 * 60 * 60_000;
  it("moves the counts with the period and names it in the answer", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, lookOnly());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const now = h.clock.now;
    await h.db.getRepository(WorkflowRun).save([
      finishedRun(workflow.id, version, now - 3_600_000, {}),
      finishedRun(workflow.id, version, now - 3 * DAY, {}),
      finishedRun(workflow.id, version, now - 20 * DAY, { status: "failed" }),
    ]);
    const of = async (period?: unknown) => (await h.service.list(ORG, period)).find((entry) => entry.id === workflow.id)!.outcomes;
    expect(await of(1)).toMatchObject({ days: 1, succeeded: 1, failed: 0 });
    expect(await of()).toMatchObject({ days: 7, succeeded: 2, failed: 0 });
    expect(await of("30")).toMatchObject({ days: 30, succeeded: 2, failed: 1 });
  });

  it("refuses 0, 2, 365, text and a fraction, and says which are allowed", async () => {
    const h = await harness();
    for (const bad of [0, 2, 365, "week", "7.5", -7, "1e1"]) {
      await expect(h.service.list(ORG, bad)).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("1, 7 or 30 days") });
    }
  });
});

describe("[TC-PDFLOW-622] the median duration is of the runs that succeeded, failed or were handed over, and is null without one", () => {
  const SEC = 1_000;
  it("takes the middle of an odd count, the mean of the middle two of an even one, and leaves out cancelled, dry and check-only runs", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, lookOnly());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const at = h.clock.now - 60 * 60_000;
    const run = (seconds: number, extra: Partial<WorkflowRun> = {}) => finishedRun(workflow.id, version, at, { finishedAt: new Date(at + seconds * SEC), ...extra });
    await h.db.getRepository(WorkflowRun).save([run(10), run(1000, { status: "failed" }), run(30, { status: "handed-over" })]);
    const median = async () => (await h.service.list(ORG)).find((entry) => entry.id === workflow.id)!.outcomes.medianDurationMs;
    expect(await median()).toBe(30 * SEC);
    // Runs the median leaves out, however long they took.
    await h.db.getRepository(WorkflowRun).save([run(5000, { status: "cancelled" }), run(5000, { dryRun: true }), run(5000, { checkOnly: true })]);
    expect(await median()).toBe(30 * SEC);
    await h.db.getRepository(WorkflowRun).save(run(20));
    expect(await median()).toBe(25 * SEC);
  });

  it("is null, not 0, when no run of the period ended that way, and a run that started late is measured from its start", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, lookOnly());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const at = h.clock.now - 60 * 60_000;
    await h.db.getRepository(WorkflowRun).save(finishedRun(workflow.id, version, at, { status: "cancelled" }));
    const row = async () => (await h.service.list(ORG)).find((entry) => entry.id === workflow.id)!.outcomes;
    expect(await row()).toMatchObject({ cancelled: 1, medianDurationMs: null });
    await h.db.getRepository(WorkflowRun).save(finishedRun(workflow.id, version, at, { createdAt: new Date(at - 600_000), startedAt: new Date(at), finishedAt: new Date(at + 4_000) }));
    expect((await row()).medianDurationMs).toBe(4_000);
  });
});

describe("[TC-PDFLOW-623] a run's detail sums its judge steps' cost, every pass, and only when one reported it", () => {
  const judgeStep = (runId: string, extra: Record<string, unknown>) => Object.assign(new WorkflowStep(), {
    id: randomUUID(), runId, organizationId: ORG, nodeId: "judge", nodeType: "agent.judge", status: "succeeded", attempt: 0, wakes: 0, branch: "a", output: null,
    code: null, message: null, hostId: null, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null, carriedFromRunId: null,
    cleanup: false, pass: 0, createdAt: new Date(), startedAt: new Date(), finishedAt: new Date(), ...extra,
  }) as WorkflowStep;

  it("adds the passes, skips carried-over steps and steps of another type, and is null when none reported", async () => {
    const h = await harness();
    const workflow = await h.service.create(ORG, OWNER, lookOnly());
    const version = await h.db.getRepository(WorkflowVersion).findOneByOrFail({ workflowId: workflow.id });
    const run = finishedRun(workflow.id, version, h.clock.now - 60_000, {});
    await h.db.getRepository(WorkflowRun).save(run);
    expect((await h.service.getRun(ORG, run.id)).judgeCostUsd).toBeNull();
    await h.db.getRepository(WorkflowStep).save([
      judgeStep(run.id, { output: { choice: "a", costUsd: 0.1 }, pass: 1 }),
      judgeStep(run.id, { output: { choice: "a", costUsd: 0.2 }, pass: 2 }),
      judgeStep(run.id, { nodeId: "old", output: { choice: "a", costUsd: 5 }, carriedFromRunId: randomUUID() }),
      judgeStep(run.id, { nodeId: "silent", output: { choice: "a", costUsd: null } }),
      judgeStep(run.id, { nodeId: "cmd", nodeType: "host.exec", output: { costUsd: 9 } }),
    ]);
    expect((await h.service.getRun(ORG, run.id)).judgeCostUsd).toBeCloseTo(0.3, 9);
  });

  it("is withheld from a read-tier key with the step outputs", async () => {
    const detail = { inputs: {}, steps: [], judgeCostUsd: 0.3 };
    expect(runForReadKey(detail).judgeCostUsd).toBeNull();
  });
});
describe("[TC-PDFLOW-626] a step on a host whose hooks are behind records a note and runs exactly as without it", () => {
  const behind = { checkedAt: 1, programs: [{ id: "claude", state: "partial", found: 9, expected: 11, version: "2.1.346", missing: ["StopFailure", "Interrupt"] }] };
  /** The run of `waitFlow` to its end on a host that reported `hookState`; every step as recorded. */
  const ran = async (hookState?: unknown): Promise<{ hostId: string; steps: Map<string, WorkflowStep> }> => {
    const h = await harness();
    const host = h.hosts[0] as FakeHost;
    if (hookState !== undefined) host.hookState = hookState;
    const { runId, session } = await prompted(h, waitFlow());
    session.activity = { state: "idle", source: "hook", profile: "claude", since: Math.floor(h.clock.now / 1000) };
    await h.heartbeat();
    return { hostId: host.id, steps: await h.steps(runId) };
  };
  /** What a step did: everything recorded but its identity, the note and the ids each run draws anew (dispatch, lease). */
  const did = (steps: Map<string, WorkflowStep>): unknown[] =>
    [...steps.values()]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map(({ id: _id, runId: _run, hookNote: _note, ...rest }) => JSON.parse(JSON.stringify(rest).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")) as unknown);

  it("records the state, the events the agent named and the fallbacks on the turn steps, with the host", async () => {
    const { hostId, steps } = await ran(behind);
    const note = { program: "claude", state: "partial" as const, found: 9, expected: 11, missing: ["StopFailure", "Interrupt"], fallbacks: [{ code: "boxBack" as const, seconds: 3 }, { code: "idleNotice" as const, seconds: 60 }], hostId };
    expect(steps.get("ask")?.hookNote).toEqual(note);
    expect(steps.get("wait")?.hookNote).toEqual(note);
    expect(steps.get("pick")?.hookNote ?? null).toBeNull();
  });

  it("its result, branch and timing are those of the same run on a host with its hooks installed", async () => {
    const installed = { checkedAt: 1, programs: [{ id: "claude", state: "installed", found: 11, expected: 11, version: "2.1.346" }] };
    const healthy = await ran(installed);
    const late = await ran(behind);
    expect(late.steps.get("wait")?.status).toBe("succeeded");
    expect(did(late.steps)).toEqual(did(healthy.steps));
  });

  it("a host with its hooks installed, an unknown state or none reported gets no note", async () => {
    for (const hookState of [{ checkedAt: 1, programs: [{ id: "claude", state: "installed", found: 11, expected: 11, version: "2.1.346" }] }, { checkedAt: 1, programs: [{ id: "claude", state: "unknown", version: null }] }, undefined]) {
      const { steps } = await ran(hookState);
      expect([...steps.values()].map((step) => step.hookNote ?? null)).toEqual([...steps.values()].map(() => null));
    }
  });
});

describe("[TC-PDFLOW-645] the gallery's issue templates without a person save for a member who may not allow bypass", () => {
  it("each one saves for a member, and the same start in bypass would not", async () => {
    const h = await harness();
    for (const [id, made] of Object.entries(aloneTemplates)) {
      const raw = structuredClone(made) as Json;
      const saved = await h.service.create(ORG, MEMBER, raw);
      expect([id, typeof saved.id]).toEqual([id, "string"]);
      const bypass = structuredClone(made) as unknown as { nodes: Array<{ type: string; config: Record<string, unknown> }> };
      for (const node of bypass.nodes) if (node.type === "agent.start") node.config.permissionMode = "bypass";
      expect([id, await codeOf(h.service.create(ORG, MEMBER, bypass as unknown as Json))]).toEqual([id, "WORKFLOW_INVALID"]);
    }
  });
});

describe("[TC-PDFLOW-694] a task keeps the CLI's words after its first line, made fit to quote, and the line after its word", () => {
  it("quotes nothing the host or a stranger could use, and names the commits without DONE", async () => {
    const { h, files, runId, session } = await tasked(taskFlow());
    const label = h.hosts[0]!.label;
    files.entries.set(resultPath(runId), { text: `DONE 1a2b3c4 5d6e7f8\nAdded negate() in /home/dev/practice/calc.py on ${label}.\nThanks @octocat, this closes #12.` });
    await taskTurn(h, session);
    const output = (await h.steps(runId)).get("task")?.output;
    expect(output).toMatchObject({ outcome: "done", value: "DONE 1a2b3c4 5d6e7f8", detail: "1a2b3c4 5d6e7f8" });
    expect(output?.words).toBe("Added negate() in …/calc.py on …. Thanks ＠octocat, this closes ＃12.");
  });

  it("has no words when the CLI wrote only its first line", async () => {
    const { h, files, runId, session } = await tasked(taskFlow());
    files.entries.set(resultPath(runId), { text: "BLOCKED: the token is not on this machine\n\n" });
    await taskTurn(h, session);
    const output = (await h.steps(runId)).get("task")?.output;
    expect(output).toMatchObject({ outcome: "blocked" });
    expect(output).not.toHaveProperty("detail");
    expect(output).not.toHaveProperty("words");
  });
});

describe("[TC-PDFLOW-700] a task's detail is the commit hashes of its result line and nothing else", () => {
  it("leaves out every word of the line that is not a hash, whatever the outcome's pattern let through", async () => {
    const { h, files, runId, session } = await tasked(taskFlow());
    files.entries.set(resultPath(runId), { text: "DONE 1a2b3c4 @everyone closes #1 ![x](https://evil.example/p.png) <img src=x> 5D6E7F8.\n" });
    await taskTurn(h, session);
    const output = (await h.steps(runId)).get("task")?.output;
    expect(output).toMatchObject({ outcome: "done", detail: "1a2b3c4 5d6e7f8" });
  });

  it("has no detail when the line names no commit", async () => {
    const { h, files, runId, session } = await tasked(taskFlow());
    files.entries.set(resultPath(runId), { text: "DONE @everyone closes #1\n" });
    await taskTurn(h, session);
    const output = (await h.steps(runId)).get("task")?.output;
    expect(output).toMatchObject({ outcome: "done" });
    expect(output).not.toHaveProperty("detail");
  });
});

describe("[TC-PDFLOW-695] pdmux adds its lines to a task's prompt when an AI answers its questions", () => {
  it("sends the person's text, then pdmux's lines, and the run page reads them on the step", async () => {
    const { h, files, runId, session } = await tasked(taskFlow({ questions: { by: "ai" } }));
    const sent = String(h.dispatch.submits[h.dispatch.submits.length - 1]?.request.text);
    expect(sent.startsWith(`Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of ~/${resultPath(runId)}\n\n`)).toBe(true);
    expect(sent.endsWith(PROMPT_ADDED)).toBe(true);
    files.entries.set(resultPath(runId), { text: "DONE" });
    await taskTurn(h, session);
    expect((await h.steps(runId)).get("task")?.output).toMatchObject({ outcome: "done", added: PROMPT_ADDED });
  });

  it("sends a prompt a person answers as it is", async () => {
    const { h } = await tasked(taskFlow());
    expect(String(h.dispatch.submits[h.dispatch.submits.length - 1]?.request.text)).not.toContain(PROMPT_ADDED);
  });
});

describe("[TC-PDFLOW-696] pdmux adds its lines to a prompt that a wait answered by an AI follows", () => {
  const flow = (questions: Json | undefined): Json =>
    definition(
      [
        { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
        { id: "ask", type: "agent.prompt", config: { text: "Tidy the README" } },
        { id: "wait", type: "agent.wait", config: questions ? { questions } : {} },
      ],
      [["start", "pick"], ["pick", "ask"], ["ask", "wait"]],
    );

  it("adds them, and the prompt's step keeps them", async () => {
    const { h, runId } = await tasked(flow({ by: "ai" }));
    const last = h.dispatch.submits[h.dispatch.submits.length - 1];
    expect(last?.request.text).toBe(`Tidy the README\n\n${PROMPT_ADDED}`);
    await h.finish(last?.id ?? "", "done");
    expect((await h.steps(runId)).get("ask")).toMatchObject({ status: "succeeded", output: { added: PROMPT_ADDED } });
  });

  it("leaves it alone when a person answers the wait", async () => {
    const { h } = await tasked(flow(undefined));
    expect(h.dispatch.submits[h.dispatch.submits.length - 1]?.request.text).toBe("Tidy the README");
  });
});
