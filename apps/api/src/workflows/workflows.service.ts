import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { factsOf, namedApproversOf, type WorkflowMembers } from "./approval-named";
import { And, type EntityManager, In, IsNull, Like, MoreThan, Not, type Repository } from "typeorm";

import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";
import { agentStartIssues, aiNamings, aiWarnings, type AiWarning, applyRunEdit, execRouteWarnings, type ExecRouteWarning, approvalApprovers, approvalGrants, type ApprovalFact, cutText, givenBranchProblem, parseWorkflow, REPEAT_TYPE, resolveInputs, RUN_SUBJECT_KEY_MAX, startAsksNothing, stepHasStarted, traceWorkflow, triggerOf, WORKFLOW_JSON_DEPTH, type ProgramCaps, type RunEdit, type RunEditNode, type TraceGiven, type TracePastStep, type TraceRequest, type TraceResult, type WorkflowDefinition, type WorkflowIssue } from "@pdmux/core";
import { assertStorable, type StorableWalk } from "../common/text-cut";

import type { HeldPermission, KeyPermission, PermissionRefusal } from "../key-permissions/key-permissions.service";
import { AppException } from "../common/app-exception";
import { rowLock } from "../database/row-lock";
import type { AiDirectory } from "./pick-ai";
import { savedGraph } from "./saved-graph";
import { assertTraceCaller, checkedSubjectState, nodeRunMeter, type TraceMeter } from "./trace-input";
import { checkIssueKey, IssueLedger, type Forgotten, type ForgetIssue, type IssueFilter, type IssuesPage } from "./issue-ledger";
import { giveBackView, type GiveBackView } from "./issue-give-back";
import { WorkflowIssueRecord } from "./workflow.entity";
import { firstStartedAt, launchedAt, withoutTranscripts } from "./exec-attempts";
import { pendingView, type PendingView } from "./exec-pending";
import { ANSWERING_STEPS, answersCost, attemptCosts } from "./judge-attempts";
import type { JudgeApiKey } from "./judge-login";
import { agentRunCost, commandCost, judgeApiKey } from "./run-costs";
import type { DryRunFiles } from "./dry-run-files";
import { assertFilled, assertNodeRunPerson, NODE_RUN_NEEDS_PERSON, onlyNode, putIn, readsOfPast, type NodeRunInput } from "./node-run";
import { tracedInputs } from "./trace-inputs";
import { traceWithPatterns } from "./trace-patterns";
import { runForReadKey, traceForReadKey, withoutStateValues, type Unsaid } from "./run-redaction";
import { unsaidRuns } from "./unsaid-runs";
import type { SeenTyping, StoppedLease, TypedSinceEnd } from "./run-leases";
import { DEFAULT_OUTCOME_PERIOD, emptyOutcomes, outcomePeriod, workflowOutcomes, type OutcomePeriod, type WorkflowOutcomes } from "./workflow-outcomes";
import { OPEN_RUNS, runsWhere, type RunStatusFilter } from "./open-runs";
import { RunGroupViews, rowGroup, type LockGroupView, type RunGroupView } from "./run-group-views";
import { approvalTimedOut, type ApprovalReminderRecord, type ContinuePreview, type QueueReason, type WorkflowEngine } from "./workflow-engine";
import { enabledAtAfter, switchedOnAt } from "./workflow-enabled";
import { heldBack, heldRuns, pausedOf, switchOff, switchOn, type PausedView } from "./workflow-pause";
import { Workflow, WorkflowVersion, type WorkflowCleanupStatus, type WorkflowRun, type WorkflowRunChange, type WorkflowRunStatus, type WorkflowStep } from "./workflow.entity";
import { grantRefused, mayAnswerApproval, runNotFinished, startedThroughShare } from "./approval-access";
import { assertNodeRunKeepsGate } from "../mcp/approval-doors";
import { approvalWeakening, assertGrantsKept, NO_WORKFLOW, settledAnswer, skipsAround, startNotGiven, type Asked } from "../mcp/approval-gate";
import { APPROVAL, approvalsIn } from "../mcp/approval-groups";

/** The largest webhook body a run keeps; the web proxy refuses more before it gets here. */
export const WEBHOOK_BODY_MAX = 64 * 1024;
/** Headers a sender may name its delivery by, first match wins. */
const DELIVERY_HEADERS = ["x-pdmux-delivery", "x-github-delivery", "x-gitea-delivery", "x-gitlab-event-uuid", "x-atlassian-webhook-identifier", "idempotency-key"];
/**
 * Headers a sender may sign in, as `sha256=<hex>`; the first one that is there decides, whatever the others say.
 *
 * ⚠ `x-hub-signature` IS LAST, AND ONLY ITS SHA-256 COUNTS. Jira signs in it (https://developer.atlassian.com/cloud/jira/platform/webhooks/,
 * read 2026-12-20: `method=signature`, sha256), but GitHub and Gitea send `sha1=…` there beside their `x-hub-signature-256`: read first, it
 * would refuse every delivery of theirs, and read after a wrong one, it would be a second try.
 */
const SIGNATURE_HEADERS = ["x-pdmux-signature", "x-hub-signature-256", "x-hub-signature"];

/** Who is asking, and whether they may change this fleet (a fleet administrator, or a personal fleet's owner). */
export interface WorkflowActor {
  id: string;
  name: string;
  canManage: boolean;
  /**
   * The key the request came through, over MCP or the REST API (`over`; MCP when absent); absent
   * for a person on the page. A run started this way remembers the key, and that key is refused on
   * the run's approvals whichever way either request came.
   */
  viaKey?: { id: string; name: string; over?: "mcp" | "api" };
  /**
   * A person signed in to the web app: not a personal API key, not an MCP key. Only this actor
   * may choose an approval's answer that grants a permission to a session. Absent is no.
   */
  person?: boolean;
  /**
   * A team member acting on a workflow shared with their team (`team-access.ts`). The run is the
   * owner's: filed in the owner's scope, acting with the owner's authority. Such an actor starts a run
   * and cancels one they started, and never manages anything of the owner's (`canManage` is false).
   */
  viaTeam?: { teamId: string };
  /**
   * Asks whether the key this came through holds an extra permission (`KeyPermissionsService.require`): which giving of it, or the
   * refusal thrown. Set only by the doors of `startNow`, `acknowledgeLease` and `runNode`; absent, a key is refused there.
   */
  allowed?: (permission: KeyPermission, refusal: PermissionRefusal) => Promise<HeldPermission>;
}

/**
 * ⚠ WHAT IS A SIGNED-IN PERSON'S, OR A KEY'S WITH `runs:override`, for REST and MCP alike. Null for a person; for a key, the
 * permission that let it through, which its door puts in the audit row. ⚠ Skipping an approval never comes here.
 */
async function personOrOverride(actor: WorkflowActor, refusal: { code: string; message: string }, about: { type: string; id: string }): Promise<HeldPermission | null> {
  if (actor.person === true && !actor.viaKey) return null;
  if (!actor.viaKey || !actor.allowed) throw new AppException(refusal.code, refusal.message, 403);
  return actor.allowed("runs:override", { ...refusal, status: 403, about });
}

export interface WorkflowRepositories {
  workflows: Repository<Workflow>;
  versions: Repository<WorkflowVersion>;
  runs: Repository<WorkflowRun>;
  steps: Repository<WorkflowStep>;
}

/** A run as a question about its approvals reads it (`WorkflowsService.pastApproval`). */
interface RunStanding {
  definition: WorkflowDefinition;
  steps: WorkflowStep[];
}

/** What a trace is asked: a saved version or a draft, the outputs to follow it with, and its bounds. */
export interface TraceInput {
  subjectState?: Record<string, string>;
  version?: number;
  definition?: Record<string, unknown>;
  fromRunId?: string;
  given?: TraceGiven[];
  inputs?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  /** The issue the run would be about: over the past run's, and not replaced by one a step finds or reads. */
  subject?: { key: string; url: string | null };
  maxVisits?: number;
  /** Work out `matches` conditions too (`traceWithPatterns`); left out, no pattern is run. */
  evaluatePatterns?: boolean;
}

/** A trace and what it was of: the saved version (null for a draft) and the past run its outputs came from. */
export interface TraceView extends Omit<TraceResult, "patternsWanted"> {
  workflow: { id: string; name: string; version: number | null };
  from: { runId: string; workflowId: string; version: number; status: string; createdAt: string } | null;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  /** When it was last switched on, kept while it is off; null when it never was. */
  enabledAt: string | null;
  triggerType: string;
  currentVersion: number;
  ownerId: string;
  ownerName: string;
  lastRun: { id: string; status: WorkflowRunStatus; createdAt: string } | null;
  /** Runs that ended in the period (1, 7 or 30 days), by how they ended (handed over included), and their median duration. */
  outcomes: WorkflowOutcomes;
  /** When the newest run that only checked ended; null when none is kept. The newest one of each workflow is never swept. */
  lastCheckedAt: string | null;
  /** The lock group its current version names, and how many of its runs stand in that group's line now; null without one. */
  concurrencyGroup: { name: string; mode: "exclusive" | "shared"; waiting: number } | null;
  /** The run that switched the workflow off, when and why; null while it is on and when a person switched it off. */
  paused: PausedView | null;
  /** While it is off: how many of its runs wait for it to be switched on. */
  heldRuns: number;
  updatedAt: string;
}

export interface WorkflowDetail extends WorkflowSummary {
  definition: WorkflowDefinition;
  webhook: { configured: boolean; signature: boolean } | null;
  /** What it was saved with all the same: a command's outcome without a line, a name of an AI that nothing has here. Absent when there is nothing to say. */
  warnings?: Array<ExecRouteWarning | AiWarning>;
}

export interface WebhookCredentials {
  /** The path under the web origin; the token is shown here once. */
  url: string;
  token: string;
  /** The HMAC-SHA256 key, when the trigger asks for signatures; shown once. */
  secret: string | null;
}

/** The webhook of a workflow as it is now. ⚠ `mark` TELLS ONE ADDRESS FROM THE NEXT and is not for an answer or an audit row. */
export interface WebhookNow {
  id: string;
  name: string;
  enabled: boolean;
  signature: boolean;
  /** Whether it has an address yet. */
  configured: boolean;
  mark: string;
}

export interface RunView {
  id: string;
  /** Why a queued run is not running: its owner's limit, its workflow's, or the feature being off. Absent when it is not queued, waits in its lock group (`group`), or nothing holds it back. */
  queueReason?: QueueReason;
  workflowId: string;
  workflowName: string | null;
  version: number;
  /** Moves with every change; a person's edit, pause or retry names the one it saw. */
  revision: number;
  status: WorkflowRunStatus;
  trigger: string;
  code: string | null;
  message: string | null;
  /** Whose authority the run acts with: the one, with a fleet administrator, who may cancel it. */
  ownerId: string;
  ownerName: string;
  startedByName: string | null;
  /**
   * The ended run this one continues, and the node it continued from. `createdAt` is that
   * run's, on a run's own detail; null there when that run is no longer kept.
   */
  continuedFrom: { runId: string; nodeId: string; createdAt?: string | null } | null;
  /** The issue the run is about, once it has one: the tracker's key and the page a person opens. */
  subject: { key: string; url: string | null } | null;
  /**
   * The clean-up after the run ended failed, cancelled or handed over: `none` when none ran, `running`
   * until `deadlineAt`, then how it went. `status` above stays the run's own end.
   */
  cleanup: { status: WorkflowCleanupStatus; deadlineAt: string | null };
  /**
   * The lock group the run shares with other workflows' runs, and where it stands in it: who is ahead while it waits.
   * Null for a run of no group.
   */
  group: RunGroupView | null;
  /**
   * A dry run: its writes to outside services were recorded, not sent. Absent on an ordinary
   * run, whose view is as it was before dry runs existed.
   */
  dryRun?: true;
  /** The issue files of a dry run that was started to save them: `kept` until they are removed from the host, then `removed`. */
  dryRunFiles?: DryRunFiles;
  /** The one node this run ran by itself, with values put in for the steps before it. Absent on a run of the workflow. */
  onlyNodeId?: string;
  /**
   * The run only checked (`runOnlyChecked`): the lists leave it out unless asked. Absent on any other run, whose view is as it was.
   */
  checkOnly?: true;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface StepView {
  id: string;
  nodeId: string;
  nodeType: string;
  status: string;
  /** How often it was tried again: 0 on the first try, 1 on the second. */
  attempt: number;
  branch: string | null;
  code: string | null;
  message: string | null;
  output: Record<string, unknown> | null;
  hostId: string | null;
  waitingFor: string | null;
  deadlineAt: string | null;
  decision: WorkflowStep["decision"];
  /** Whether the engine has taken it: a step that has can no longer be changed. */
  started: boolean;
  /**
   * On a step this run took over from the run it continues, without running it: that run's id. In a run of one node, the run a
   * value came from, or this run's own id on a value a person gave by hand.
   */
  carriedFromRunId: string | null;
  /** A step of the clean-up, which ran after the run ended. */
  cleanup: boolean;
  /** The pass of its repeat group this step ran in, from 1; 0 for a step of the run itself. */
  pass: number;
  /** What the step fell back on because its host's hooks were behind; null when there was nothing to say. */
  hookNote?: WorkflowStep["hookNote"];
  /** On an approval waiting for its answer, for the person reading the run: whether they may answer it, and who may. */
  answer?: ApprovalAnswerView;
  createdAt: string;
  /** When its first attempt began, or the earliest start that is known (`firstStartedAt`); as `startedAt` on a step that was tried once. */
  firstStartedAt: string | null;
  /** When the attempt it is on, or ended with, began: what its time limit counts from. */
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * On a command that said it is not finished yet (`retry.pending`): how long it has been asked, and when it is asked again. It
   * stays on the step once that is over. Until then `output` holds what the last call printed.
   */
  pending?: PendingView;
}

/**
 * Who may answer a waiting approval, as the run page shows it to one reader. ⚠ THE PAGE DOES NOT WORK
 * IT OUT. `yours` comes from the rule `decide` keeps (`answerRight`), so a reader the answer would
 * refuse sees who may instead of buttons.
 */
export interface ApprovalAnswerView {
  yours: boolean;
  /** By name: the run's owner, then the members the approval names who are members now. A fleet administrator may as well. */
  who: string[];
}

export interface RunDetail extends RunView {
  giveBack: GiveBackView | null;
  inputs: Record<string, string | number | boolean>;
  steps: StepView[];
  /** The run's own graph after expansion or an edit. Null means its version's. */
  definition: WorkflowDefinition | null;
  /** What people changed in it, oldest first. */
  changes: WorkflowRunChange[];
  /**
   * The sum of the cost the run's `agent.judge` steps reported, every pass counted, in US dollars; null when no
   * step reported one. Steps carried over from the run this one continues are not in it: that run's own page has them.
   */
  judgeCostUsd: number | null;
  /**
   * Whether the answers `judgeCostUsd` sums ran with an API key, as their CLI said: `none` when every one ran without (a
   * subscription, or another way of signing in: not a word on billing), `key` when every one ran with one, `mixed` when some
   * did; null when that is not known. Null for a read-tier key.
   */
  judgeApiKey: JudgeApiKey | null;
  /**
   * The sum of what the run's commands said they cost (`report: true` on a `host.exec`), every attempt and every pass counted,
   * in US dollars; null when none did. Not in `judgeCostUsd`; carried-over steps are left out as there. Null for a read-tier key.
   */
  commandCostUsd: number | null;
  /** What the run's `agent.run` steps cost, every attempt counted, as their CLI estimated; null when none said. Not in the other two. */
  agentRunCostUsd: number | null;
  /** True while it waits only because its workflow is switched off: it goes on when a person switches that on. */
  held: boolean;
  /**
   * The sessions this open run holds in which a person typed: it types nothing more there until the workflow's owner or
   * an administrator lets it (`acknowledgeLease`). When and how, never what was typed. Empty for a read-tier key.
   */
  stopped: StoppedLease[];
  /**
   * The sessions this ended run held in which a person typed after the run took them. Trying a step again, skipping it or
   * continuing the run takes them again, so only a signed-in person who names this typing may (`SeenTyping`). Empty for a read-tier key.
   */
  typedSinceEnd: TypedSinceEnd[];
  /** The runs that continue this one, newest first: this run is not changed by them. */
  continuedBy: Array<{ id: string; nodeId: string; status: WorkflowRunStatus; createdAt: string }>;
  /** Read through a team share only: whether the reader started this run (`startedById`), which is all a member may cancel. */
  startedByYou?: boolean;
  /** A webhook started the run, and an API key made its address. Not which key, and not to a member reading through a share. */
  webhookByKey?: true;
}

/** What a person may send as a step's settings in a run edit. */
const EDIT_NODE_KEYS = new Set(["type", "name", "config", "timeoutMs", "retry", "onError"]);

export interface ApprovalView {
  stepId: string;
  runId: string;
  workflowId: string;
  workflowName: string | null;
  nodeId: string;
  /** `start` asks whether a run may begin at all; `step` is an approval node. */
  kind: "start" | "step";
  title: string;
  message: string;
  /**
   * Each option's `label`, its `labels` by language when the author wrote them, and the
   * permissions choosing it grants (`grants`), which only a person on the page may choose.
   */
  options: Array<{ id: string; label: string; labels?: Record<string, string>; grants?: string[] }>;
  /** The session an option's grants go to, while the run holds it. */
  grantsTo?: { hostId: string; hostLabel: string; backend: "native" | "tmux"; sessionKey: string; sessionName: string };
  /** The title and message in the author's other languages (`approvalWords` of `@pdmux/core`). */
  localized?: Record<string, { title?: string; message?: string }>;
  /** On a start approval, what wants to start the run (`webhook`, `event`, …). */
  trigger?: string;
  ownerName: string;
  createdAt: string;
  /** When it stops waiting: with `timeLimit` it then takes `timeout`, else it fails (it expires). */
  deadlineAt: string | null;
  /** The approval has its own time limit: nobody answering by `deadlineAt` sends the run on its `timeout` branch. */
  timeLimit?: true;
  /** Reminders sent so far, of how many it sends at most. */
  reminders?: { sent: number; of: number };
  /** Short lines from earlier steps, filled when it opened (`ApprovalFact`); a read-tier key never gets them. */
  facts?: ApprovalFact[];
}

/** The reminders an approval's step records, as the views give them: how many went out, of how many. */
export function remindersView(output: Record<string, unknown> | null | undefined): { sent: number; of: number } | undefined {
  const record = output?.reminders as Partial<ApprovalReminderRecord> | undefined;
  if (!record || typeof record !== "object" || typeof record.sent !== "number" || typeof record.of !== "number") return undefined;
  return { sent: record.sent, of: record.of };
}

function invalid(issues: WorkflowIssue[]): AppException {
  return new AppException("WORKFLOW_INVALID", "The workflow has problems; see details", 400, { issues });
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function header(headers: Headers, names: readonly string[]): string | null {
  for (const name of names) {
    const value = headers.get(name);
    if (value && value.trim().length > 0) return value.trim();
  }
  return null;
}

/** Without `groups` (an answer to a change) a waiting run's view does not name the runs ahead. */
function runView(run: WorkflowRun, names: ReadonlyMap<string, string>, groups?: ReadonlyMap<string, RunGroupView>, reasons?: ReadonlyMap<string, QueueReason>): RunView {
  const queueReason = reasons?.get(run.id);
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: names.get(run.workflowId) ?? null,
    version: run.version,
    revision: run.revision,
    status: run.status,
    trigger: run.trigger,
    code: run.code,
    message: run.message,
    ownerId: run.ownerId,
    ownerName: run.ownerName,
    startedByName: run.startedByName,
    continuedFrom: run.continuedFromRunId ? { runId: run.continuedFromRunId, nodeId: run.continuedFromNodeId ?? "" } : null,
    subject: run.subjectKey ? { key: run.subjectKey, url: run.subjectUrl ?? null } : null,
    cleanup: { status: run.cleanupStatus ?? "none", deadlineAt: run.cleanupStatus === "running" ? (run.cleanupDeadlineAt?.toISOString() ?? null) : null },
    group: groups?.get(run.id) ?? rowGroup(run),
    ...(queueReason ? { queueReason } : {}),
    ...(run.dryRun ? { dryRun: true as const } : {}),
    ...(run.dryRunFiles ? { dryRunFiles: run.dryRunFiles } : {}),
    ...(run.onlyNodeId ? { onlyNodeId: run.onlyNodeId } : {}),
    ...(run.checkOnly ? { checkOnly: true as const } : {}),
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
  };
}

/**
 * A run as a reader below `operate` gets it (`readsHostPaths`): a step's
 * `transcriptPath`, where the AI CLI keeps its conversation on the host, is left out, in a
 * command's earlier attempts and in the line it reported it with too, and the conversation's id stays. Takes a run, or an answer that holds one as `run`.
 */
export function runForReader<T extends { steps: StepView[] } | { run: RunDetail }>(value: T, hostPaths: boolean): T {
  if (hostPaths) return value;
  if (!("steps" in value)) return { ...value, run: runForReader(value.run, false) };
  return { ...value, steps: value.steps.map((step) => (step.output ? { ...step, output: withoutTranscripts(step.output, step.nodeType) } : step)) };
}

/**
 * What a run's read gives its reader (`GET /workflows/runs/:id`): the inputs, the steps as `stepView` shows them, the issue.
 * ⚠ THE ONE PROJECTION. A trace taken from a past run reads the run through this and through nothing else, so it can
 * show no more than the run page does. What the page does not give, such as the payload a webhook delivered (it may carry a
 * token), a trace has not got: the caller gives it, or it is unfilled.
 */
export function runRead(run: WorkflowRun, steps: readonly WorkflowStep[]): { inputs: WorkflowRun["inputs"]; steps: StepView[]; subject: { key: string; url: string | null } | null } {
  return {
    inputs: run.inputs,
    steps: steps.map(stepView),
    subject: run.subjectKey ? { key: run.subjectKey, url: run.subjectUrl ?? null } : null,
  };
}

/** Who reads a run, as the run page knows them: the projections `getRun`'s callers apply, in their order. */
export interface RunReader {
  /** At `operate` and above (`readsHostPaths`); below it a step's `transcriptPath` is left out (`runForReader`). */
  hostPaths: boolean;
  /** A read-tier key: no inputs and no step outputs (`runForReadKey`). */
  readKey: boolean;
}

/** A run's read as `reader` is given it on the run page, through the page's own projections. */
function readFor(reader: RunReader, read: ReturnType<typeof runRead>): ReturnType<typeof runRead> {
  const shown = runForReader(read, reader.hostPaths);
  return reader.readKey ? runForReadKey(shown) : shown;
}

/**
 * What the AI's decisions cost in this run, as they were reported; null when none did: its judge steps with every attempt
 * at them (one that failed cost money too), and the answers
 * an AI gave to the CLI's questions inside a task or a wait (0 there means rules answered, which is no report). Carried-over
 * steps are the earlier run's.
 */
export function judgeCost(steps: readonly StepView[]): number | null {
  let total = 0;
  let reported = false;
  for (const step of steps) {
    const answering = ANSWERING_STEPS.has(step.nodeType);
    if ((step.nodeType !== "agent.judge" && !answering) || step.carriedFromRunId) continue;
    for (const cost of answering ? [answersCost(step.output)] : attemptCosts(step.output)) {
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) continue;
      if (cost === 0 && answering) continue;
      total += cost;
      reported = true;
    }
  }
  return reported ? Math.round(total * 1e6) / 1e6 : null;
}

function stepView(step: WorkflowStep): StepView {
  return {
    id: step.id,
    nodeId: step.nodeId,
    nodeType: step.nodeType,
    status: step.status,
    attempt: step.attempt,
    branch: step.branch,
    code: step.code,
    message: step.message,
    ...pendingView(step),
    hostId: step.hostId,
    waitingFor: step.status === "waiting" || step.status === "queued" ? step.wakeKind : null,
    deadlineAt: step.deadlineAt?.toISOString() ?? null,
    decision: step.decision,
    started: stepHasStarted(step),
    carriedFromRunId: step.carriedFromRunId ?? null,
    hookNote: step.hookNote ?? null,
    cleanup: step.cleanup === true,
    pass: step.pass ?? 0,
    createdAt: step.createdAt.toISOString(),
    firstStartedAt: firstStartedAt(step),
    startedAt: (launchedAt(step) ?? step.startedAt)?.toISOString() ?? null,
    finishedAt: step.finishedAt?.toISOString() ?? null,
  };
}

/**
 * Workflows as the API serves them: saving versions, starting runs, reading them back,
 * answering approvals, receiving webhooks. The engine runs what this records.
 *
 * ⚠ CHANGING OR STARTING A WORKFLOW IS ITS OWNER'S OR A FLEET ADMINISTRATOR'S. It runs
 * with its owner's authority, so a colleague who could start it would borrow that
 * authority; reading it stays open to the organization, like the fleet itself.
 */
/**
 * What the text check walks in a definition, or in a step edited into a run. Core's own validation allows a `json` field of a
 * step to nest `WORKFLOW_JSON_DEPTH` deep, and the check never refuses what core accepts: it walks that deep and the few levels
 * that hold it (including a block's own list of nodes). It counts nothing: the size of the request body bounds the walk.
 */
const DEFINITION_WALK: StorableWalk = { depth: WORKFLOW_JSON_DEPTH + 8, count: Number.POSITIVE_INFINITY };

/** The typing `actor` read on the run's page. ⚠ A key read nothing, whatever it names: only a signed-in person looked at the terminal. */
function readBy(actor: WorkflowActor, typed: readonly SeenTyping[]): readonly SeenTyping[] {
  return actor.person === true && !actor.viaKey ? typed : [];
}

/** Why a key is refused where a person lets a run type into a session again. */
const LEASE_NEEDS_PERSON = "Only a person signed in on the run's page may let it type into a session somebody typed into";
const GROUP_NEEDS_PERSON = "Only a person signed in on the run's page may start it without waiting for its lock group";

export class WorkflowsService {
  private readonly groups: RunGroupViews;
  private readonly nodeRuns: TraceMeter;

  constructor(
    private readonly repos: WorkflowRepositories,
    private readonly engine: Pick<WorkflowEngine, "createRun" | "createNodeRun" | "continueRun" | "continuePreview" | "cancel" | "stopCleanup" | "decide" | "applySchedule" | "editRun" | "pause" | "resume" | "retryStep" | "skipStep" | "tracePattern" | "startNow" | "acknowledgeLease" | "stoppedLeases" | "typedSinceEnd" | "switched" | "leaveDryRunFiles" | "queueReasons" | "drainEnd">,
    private readonly now: () => number = Date.now,
    /** The programs a scope can start (`AiProgramsService.catalog`); absent, starts are not checked. */
    private readonly programs?: (organizationId: string) => Promise<readonly ProgramCaps[]>,
    /** The organization's members now, for an approval's named approvers; absent, nobody named may answer or be saved. */
    private readonly members?: WorkflowMembers,
    /** The AIs and lists the scope names; absent, no name is told to be unknown. */
    private readonly ais?: AiDirectory,
  ) {
    this.nodeRuns = nodeRunMeter(now);
    this.groups = new RunGroupViews(repos, () => engine.drainEnd());
  }

  // ---------------------------------------------------------------- workflows

  /** Of `runIds`, those whose sentence a member through a team share is not given (`unsaidRuns`). */
  unsaid(runIds: readonly string[]): Promise<Unsaid> {
    return unsaidRuns(this.repos, runIds);
  }

  /** `period` is the days the counts and the median cover: 1, 7 or 30; anything else is refused. */
  async list(organizationId: string, period?: unknown): Promise<WorkflowSummary[]> {
    const days = outcomePeriod(period);
    const rows = await this.repos.workflows.find({ where: { organizationId }, order: { name: "ASC" } });
    return this.summaries(rows, days);
  }

  async get(organizationId: string, id: string): Promise<WorkflowDetail> {
    const workflow = await this.find(organizationId, id);
    return this.detail(workflow);
  }

  /** Saves a new workflow from a definition; `import` is the same, audited apart. */
  /** Saves a new workflow, on unless `options.enabled` says otherwise (MCP saves one off for a key that may not approve). */
  async create(organizationId: string, actor: WorkflowActor, raw: unknown, options: { enabled?: boolean } = {}): Promise<WorkflowDetail> {
    const { definition, source } = this.check(raw, actor);
    // ⚠ Only a person on the page writes a grant; a key (an API key here, an MCP key too) does not.
    if (actor.person !== true) assertGrantsKept(NO_WORKFLOW, definition);
    await this.checkPrograms(organizationId, definition);
    await this.checkApprovers(organizationId, definition);
    const trigger = triggerOf(definition);
    const workflow: Workflow = this.repos.workflows.create({
      id: randomUUID(),
      organizationId,
      ownerId: actor.id,
      ownerName: cutText(actor.name, 255),
      name: definition.name,
      description: definition.description ?? null,
      enabled: options.enabled ?? true,
      enabledAt: enabledAtAfter(null, options.enabled ?? true, this.now()),
      triggerType: trigger?.type ?? "trigger.manual",
      currentVersion: 1,
      webhookTokenHash: null,
      webhookKeyId: null,
      webhookSecret: null,
    });
    // The schedule is checked by the queue before anything is stored: a cron it refuses is a 400.
    await this.schedule(workflow, definition);
    await this.repos.workflows.insert(workflow);
    await this.repos.versions.insert(this.version(workflow.id, 1, source, actor));
    return this.get(organizationId, workflow.id);
  }

  /**
   * Saves a definition as the next version; an unchanged one saves nothing. One without positions keeps the cards of
   * the current version where they are and places only its new ones, so a file that names none is unchanged too.
   */
  async update(organizationId: string, id: string, actor: WorkflowActor, raw: unknown): Promise<WorkflowDetail> {
    const workflow = await this.find(organizationId, id);
    this.assertMay(workflow, actor);
    const current = await this.current(workflow);
    const { definition, source } = this.check(raw, actor, current.definition);
    await this.checkPrograms(organizationId, definition);
    await this.checkApprovers(organizationId, definition);
    if (actor.person !== true) assertGrantsKept(savedGraph(current.definition), definition);
    // ⚠ BY WHAT IT SAYS, NOT BY ITS TEXT: a client may write the keys of an object in another order. That of a list counts.
    if (isDeepStrictEqual(JSON.parse(current.version.definition), JSON.parse(JSON.stringify(source)))) return this.detail(workflow);
    const trigger = triggerOf(definition);
    const next = { ...workflow, triggerType: trigger?.type ?? workflow.triggerType };
    await this.schedule(next, definition);
    await this.repos.versions.insert(this.version(id, workflow.currentVersion + 1, source, actor));
    await this.repos.workflows.update(
      { id, currentVersion: workflow.currentVersion },
      { currentVersion: workflow.currentVersion + 1, name: definition.name, description: definition.description ?? null, triggerType: next.triggerType, updatedAt: new Date(this.now()) },
    );
    return this.get(organizationId, id);
  }

  async setEnabled(organizationId: string, id: string, actor: WorkflowActor, enabled: boolean): Promise<WorkflowDetail> {
    const workflow = await this.find(organizationId, id);
    this.assertMay(workflow, actor);
    const { definition } = await this.current(workflow);
    await this.schedule({ ...workflow, enabled }, definition);
    const at = new Date(this.now());
    let groups: string[] = [];
    // ⚠ A WORKFLOW THAT PAUSED ITSELF (`workflow.pausedByRunId` is set, read before this clears it) GOES ON WHERE IT WAS
    // when it is switched on: it keeps the time it was switched on, so `issue.find` still sees the issues made while it was
    // off. Only one a person switched off starts anew.
    if (enabled) await switchOn(this.repos.workflows, id, at, enabledAtAfter({ ...workflow, pausedItself: workflow.pausedByRunId !== null }, true, at.getTime()));
    else groups = (await this.repos.workflows.manager.transaction((manager) => switchOff(manager, id, null, at))) ?? [];
    await this.engine.switched(workflow, groups);
    return this.get(organizationId, id);
  }

  async issues(organizationId: string, id: string, filter: IssueFilter, readKey: boolean): Promise<IssuesPage> {
    await this.find(organizationId, id);
    return new IssueLedger(this.repos.runs.manager, id, this.now).list(filter, readKey);
  }

  async issueMoves(organizationId: string, id: string, subject: unknown, withheld = false): ReturnType<IssueLedger["moves"]> {
    await this.find(organizationId, id);
    checkIssueKey(subject);
    return new IssueLedger(this.repos.runs.manager, id, this.now).moves(subject, withheld);
  }

  async forgetIssue(organizationId: string, id: string, actor: WorkflowActor, input: ForgetIssue, preview = false): Promise<Forgotten> {
    this.assertMay(await this.find(organizationId, id), actor);
    return new IssueLedger(this.repos.runs.manager, id, this.now).forget(input, preview);
  }

  async remove(organizationId: string, id: string, actor: WorkflowActor): Promise<{ id: string; name: string }> {
    const workflow = await this.find(organizationId, id);
    this.assertMay(workflow, actor);
    // An open run can end and leave a pending return between these reads. Read the open runs first.
    const open = await this.repos.runs.findOne({ where: [{ workflowId: id, status: In([...OPEN_RUNS]) }, { workflowId: id, cleanupStatus: "running" }] });
    if (await this.repos.runs.manager.getRepository(WorkflowIssueRecord).existsBy({ workflowId: id, giveBackDueAt: Not(IsNull()) })) {
      throw new AppException("WORKFLOW_ISSUES_PENDING", "Wait for pending issue returns before deleting this workflow", 409);
    }
    if (open) throw new AppException("WORKFLOW_RUNNING", "Cancel this workflow's open runs before deleting it", 409);
    await this.schedule({ ...workflow, enabled: false }, null);
    // The runs go with it, and with them what says where a dry run's files are.
    await this.engine.leaveDryRunFiles({ workflowId: id });
    await this.repos.workflows.delete({ id });
    return { id, name: workflow.name };
  }

  async versions(organizationId: string, id: string): Promise<Array<{ version: number; createdByName: string; createdAt: string; allowBypass: boolean }>> {
    await this.find(organizationId, id);
    const rows = await this.repos.versions.find({ where: { workflowId: id }, order: { version: "DESC" }, take: 200 });
    return rows.map((row) => ({ version: row.version, createdByName: row.createdByName, createdAt: row.createdAt.toISOString(), allowBypass: row.allowBypassSetById !== null }));
  }

  /** One version's definition, exactly as it was saved: export, then import, gives the same workflow. */
  async definition(organizationId: string, id: string, version?: number): Promise<WorkflowDefinition> {
    const workflow = await this.find(organizationId, id);
    const row = await this.repos.versions.findOne({ where: { workflowId: id, version: version ?? workflow.currentVersion } });
    if (!row) throw new AppException("WORKFLOW_VERSION_NOT_FOUND", "No such version", 404);
    return JSON.parse(row.definition) as WorkflowDefinition;
  }

  /**
   * A new webhook URL, and a new signing secret when the trigger asks for one. The old
   * ones stop working. Both are shown here once; only the token's hash is kept.
   *
   * ⚠ WHO HAS THE ADDRESS STARTS RUNS WITH IT. The key that asks for it is written down beside it, and the runs it starts are that
   * key's (`receiveWebhook`): a key that could answer them would start work and wave it through. A person's address clears it.
   */
  async rotateWebhook(organizationId: string, id: string, actor: WorkflowActor): Promise<WebhookCredentials> {
    const workflow = await this.find(organizationId, id);
    this.assertMay(workflow, actor);
    const { definition } = await this.current(workflow);
    const trigger = triggerOf(definition);
    if (trigger?.type !== "trigger.webhook") throw new AppException("WORKFLOW_NOT_WEBHOOK", "This workflow does not start from a webhook", 409);
    return this.newWebhook(this.repos.workflows, id, trigger.config.signature === true, actor.viaKey?.id ?? null);
  }

  private async newWebhook(workflows: Repository<Workflow>, id: string, signed: boolean, keyId: string | null): Promise<WebhookCredentials> {
    const token = randomBytes(32).toString("base64url");
    const secret = signed ? randomBytes(32).toString("base64url") : null;
    await workflows.update({ id }, { webhookTokenHash: tokenHash(token), webhookSecret: secret ? encryptSecret(secret) : null, webhookKeyId: keyId, updatedAt: new Date(this.now()) });
    return { url: `/api/workflows/hooks/${token}`, token, secret };
  }

  /**
   * The webhook a request is to replace; null when the workflow is gone or starts from something else. `within`: read in that
   * transaction, which holds the workflow's row to its end.
   */
  async webhookNow(organizationId: string, id: string, within?: EntityManager): Promise<WebhookNow | null> {
    const repos = within ? { workflows: within.getRepository(Workflow), versions: within.getRepository(WorkflowVersion) } : this.repos;
    return this.webhookOf(repos, await repos.workflows.findOne({ where: { id, organizationId }, ...rowLock(within) }));
  }

  private async webhookOf({ versions }: Pick<WorkflowRepositories, "versions">, workflow: Workflow | null): Promise<WebhookNow | null> {
    if (!workflow) return null;
    const { definition } = await versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    const trigger = triggerOf(JSON.parse(definition) as WorkflowDefinition);
    if (trigger?.type !== "trigger.webhook") return null;
    const { id, name, enabled, webhookTokenHash } = workflow;
    return {
      id, name, enabled, signature: trigger.config.signature === true, configured: webhookTokenHash !== null,
      mark: webhookTokenHash === null ? "none" : createHash("sha256").update(`webhook-mark ${id} ${webhookTokenHash}`).digest("hex").slice(0, 16),
    };
  }

  /**
   * As `rotateWebhook`, for a signed-in person who may manage the fleet, in the caller's transaction, and only in the place
   * of the address that `mark` stands for. ⚠ THE ROW IS HELD, so of two of these the second one finds another address.
   */
  async replaceWebhook(manager: EntityManager, organizationId: string, id: string, mark: string): Promise<WebhookCredentials | "gone" | "another"> {
    const now = await this.webhookNow(organizationId, id, manager);
    if (!now) return "gone";
    return now.mark === mark ? this.newWebhook(manager.getRepository(Workflow), id, now.signature, null) : "another";
  }

  // ---------------------------------------------------------------- runs

  /**
   * A run a person starts by hand. A turned-off workflow is refused unless the caller says
   * `allowDisabled`: a signed-in person trying a workflow before turning it on. ⚠ A caller that
   * may not approve must not pass it (an MCP key saves its workflows off so it cannot run them).
   * Schedules and webhooks never come through here, so they stay refused while it is off.
   *
   * `dryRun` starts it as a dry run (`WorkflowRun.dryRun`); this is the only start that may. `dryRunFiles` lets that dry run
   * save its issue files to a folder of its own until it ends (`WorkflowRun.dryRunFiles`).
   */
  async runManual(
    organizationId: string,
    id: string,
    actor: WorkflowActor,
    given: Record<string, unknown>,
    options: { allowDisabled?: boolean; dryRun?: boolean; dryRunFiles?: boolean; subject?: { key: string; url: string | null } | null } = {},
  ): Promise<RunView> {
    // Existence and access first: an unknown workflow answers 404 whatever the input holds, and nobody is made to pay for walking it.
    const workflow = await this.find(organizationId, id);
    // A team member reaches the workflow through its share (`team-access.ts`), never by owning it.
    if (!actor.viaTeam) this.assertMay(workflow, actor);
    // What a person typed into the run dialog or an MCP call. Inputs a program sends (a webhook, a schedule) do not come here: those are cleaned.
    assertStorable({ inputs: given, subject: options.subject?.key, subjectUrl: options.subject?.url });
    if (options.dryRunFiles === true && options.dryRun !== true) throw new AppException("VALIDATION_ERROR", "dryRunFiles is for a dry run: send dryRun as well", 400);
    // ⚠ Trying a workflow before turning it on is its owner's: a team member hears that it is off.
    if (!workflow.enabled && (options.allowDisabled !== true || actor.viaTeam)) throw new AppException("WORKFLOW_DISABLED", "This workflow is turned off", 409);
    const { definition } = await this.current(workflow);
    const inputs = resolveInputs(definition.inputs, given);
    if (!inputs.ok) throw invalid(inputs.issues);
    const { run } = await this.engine.createRun({
      workflow,
      trigger: "manual",
      inputs: inputs.values,
      triggerData: null,
      deliveryId: null,
      startedBy: { id: actor.id, name: actor.name },
      startedViaKeyId: actor.viaKey?.id ?? null,
      dryRun: options.dryRun === true,
      dryRunFiles: options.dryRunFiles === true,
      subject: options.subject?.key ? { key: cutText(options.subject.key.trim(), RUN_SUBJECT_KEY_MAX), url: options.subject.url } : null,
    });
    return runView(run, new Map([[workflow.id, workflow.name]]));
  }

  /**
   * Runs one judge node by itself, with values from a past run or given by hand for the steps before it (`node-run.ts`).
   *
   * ⚠ WHO MAY is who may start the workflow (its owner, a fleet administrator), signed in or with a key that holds
   * `runs:override`; the permission is asked first, so a key without it learns nothing. A draft is held to what a save holds it to, its administrator-only settings included, so nothing runs here that the same person could not save and start.
   * Nothing is recorded until the node, the host and every value hold.
   */
  async runNode(organizationId: string, id: string, actor: WorkflowActor, input: NodeRunInput, reader: RunReader): Promise<{ run: RunView; used: HeldPermission | null; triggerWithheld: boolean }> {
    const { asked, used, triggerWithheld } = await this.askedNodeRun(organizationId, id, actor, input, reader);
    const made = await this.engine.createNodeRun({ ...asked, startedBy: { id: actor.id, name: actor.name }, startedViaKeyId: actor.viaKey?.id ?? null });
    return { run: runView(made, new Map([[asked.workflow.id, asked.workflow.name]])), used, triggerWithheld };
  }

  /** Where `runNode` would ask, refused as it would be. Records nothing and asks no AI. */
  async nodeRunPreview(organizationId: string, id: string, actor: WorkflowActor, input: NodeRunInput, reader: RunReader): Promise<{ hostId: string; definition: WorkflowDefinition; triggerWithheld: boolean }> {
    const { asked, triggerWithheld } = await this.askedNodeRun(organizationId, id, actor, input, reader, true);
    return { hostId: asked.hostId, definition: asked.definition, triggerWithheld };
  }

  private async askedNodeRun(
    organizationId: string, id: string, actor: WorkflowActor, input: NodeRunInput, reader: RunReader, preview = false,
  ): Promise<{ asked: Omit<Parameters<WorkflowEngine["createNodeRun"]>[0], "startedBy" | "startedViaKeyId">; used: HeldPermission | null; triggerWithheld: boolean }> {
    const used = await personOrOverride(actor, { code: "NODE_RUN_NEEDS_PERSON", message: NODE_RUN_NEEDS_PERSON }, { type: "workflow", id });
    if (!preview) this.nodeRuns.take(actor.id);
    assertTraceCaller(input, "A request to run one node");
    const workflow = await this.find(organizationId, id);
    this.assertMay(workflow, actor);
    assertStorable({ outputs: input.given, inputs: input.inputs, trigger: input.trigger, subject: input.subject });
    let drafted: WorkflowDefinition;
    if (input.definition === undefined) {
      drafted = savedGraph(await this.definition(organizationId, id, workflow.currentVersion));
    } else {
      drafted = this.check(input.definition, actor).definition;
      await this.checkPrograms(organizationId, drafted);
      await this.checkApprovers(organizationId, drafted);
    }
    const { node, hostId, definition } = onlyNode(drafted, input.nodeId, input.hostId);
    const run = input.fromRunId === undefined ? null : await this.findRun(organizationId, input.fromRunId);
    // ⚠ A RUN OF THIS WORKFLOW ONLY, as for a trace.
    if (run && run.workflowId !== workflow.id) throw new AppException("RUN_NOT_FOUND", "Run not found", 404);
    if (run && actor.viaKey) await assertNodeRunKeepsGate(this, organizationId, run.id, node.id, readsOfPast(node, input));
    // ⚠ NOT FOR A KEY: whoever called the webhook wrote it, and no page shows it, so the key could not know what it has the AI read.
    const triggerWithheld = Boolean(actor.viaKey && run?.triggerData && !input.trigger);
    const read = run ? readFor(reader, await this.readRun(run)) : null;
    // What is given is checked as a start checks it; what is left out is the run's or the default, and refused only if the node reads it.
    const given = resolveInputs(definition.inputs.filter((declared) => Object.hasOwn(input.inputs ?? {}, declared.key)), input.inputs ?? {});
    if (!given.ok) throw invalid(given.issues);
    const resolved = tracedInputs(definition, undefined, { ...read?.inputs, ...given.values }, true);
    if (!resolved.ok) throw invalid(resolved.issues);
    const values = {
      inputs: resolved.traced.inputs as WorkflowRun["inputs"],
      // The run's own payload, which its page does not show: it is filled in on the server and shown nowhere, as when a run is continued.
      trigger: input.trigger ?? (actor.viaKey ? null : run?.triggerData) ?? null,
      subject: input.subject ?? read?.subject ?? null,
      steps: putIn(definition, node, run && read ? { runId: run.id, steps: read.steps } : null, input.given ?? []),
    };
    assertFilled(workflow, node, values, triggerWithheld);
    return { used, triggerWithheld, asked: { workflow, definition, nodeId: node.id, hostId, inputs: values.inputs, triggerData: values.trigger, subject: values.subject, steps: values.steps } };
  }

  /**
   * `subject` is the issue's exact key; the newest runs about it come first like any list. The runs about an issue
   * leave dry runs out unless `includeDry` asks for them: a dry run is not a try at the issue. Any other list keeps them.
   */
  async listRuns(organizationId: string, filter: { workflowId?: string; status?: RunStatusFilter; subject?: string; includeDry?: boolean; limit?: number }): Promise<RunView[]> {
    const rows = await this.repos.runs.find({
      where: runsWhere({
        organizationId,
        ...(filter.workflowId ? { workflowId: filter.workflowId } : {}),
        ...(filter.subject ? { subjectKey: filter.subject, ...(filter.includeDry === true ? {} : { dryRun: false }) } : {}),
      }, filter.status),
      order: { createdAt: "DESC" },
      take: Math.min(200, Math.max(1, filter.limit ?? 50)),
    });
    const names = await this.names(rows.map((row) => row.workflowId));
    const groups = await this.groups.ofRuns(rows);
    const reasons = await this.engine.queueReasons(rows);
    return rows.map((row) => runView(row, names, groups, reasons));
  }

  /** The organization's lock groups: who holds each, who waits, and the workflows that name it. */
  lockGroups(organizationId: string): Promise<LockGroupView[]> {
    return this.groups.ofOrganization(organizationId);
  }

  /**
   * Starts a run that waits for its lock group without waiting any longer. ⚠ ONLY A SIGNED-IN PERSON OR A KEY WITH
   * `runs:override`, the workflow's owner or a fleet administrator: it runs beside what the group was there to keep it from.
   */
  async startNow(organizationId: string, runId: string, actor: WorkflowActor, revision: number): Promise<{ run: RunDetail; ahead: string[]; used: HeldPermission | null }> {
    const { run, used } = await this.mayOverride(organizationId, runId, actor, GROUP_NEEDS_PERSON);
    const { ahead } = await this.engine.startNow(run, revision, actor);
    return { run: await this.getRun(organizationId, runId, actor), ahead, used };
  }

  /** The permission first, so a key without it learns nothing of the run; then who may change the run, as for anything else. */
  private async mayOverride(organizationId: string, runId: string, actor: WorkflowActor, message: string): Promise<{ run: WorkflowRun; used: HeldPermission | null }> {
    const used = await personOrOverride(actor, { code: "APPROVAL_NEEDS_PERSON", message }, { type: "workflow-run", id: runId });
    return { run: await this.mayChange(organizationId, runId, actor), used };
  }

  /** The run as `startNow` (`leaseId` null) or `acknowledgeLease` would find it, refused to whoever may do neither. Changes nothing. */
  async overridePreview(organizationId: string, runId: string, leaseId: string | null, actor: WorkflowActor): Promise<RunDetail> {
    await this.mayOverride(organizationId, runId, actor, leaseId === null ? GROUP_NEEDS_PERSON : LEASE_NEEDS_PERSON);
    return this.getRun(organizationId, runId, actor);
  }

  /**
   * Lets a run type again into a session a person typed into, up to the typing the reader saw (`seen`). `acknowledged` is
   * what stood, null when nothing did. ⚠ ONLY A SIGNED-IN PERSON OR A KEY WITH `runs:override`, the workflow's owner or a
   * fleet administrator, and asked before anything else: any key doing this would end "the run stops when a person steps in".
   * ⚠ A KEY NAMES THE TYPING IT READ, NOT A LATER TIME: with one it would also let go what a person typed after it looked.
   * The engine refuses it (`exact`), on the read of the lease that it acts on.
   */
  async acknowledgeLease(organizationId: string, runId: string, leaseId: string, actor: WorkflowActor, seen: Date): Promise<{ run: RunDetail; acknowledged: StoppedLease | null; used: HeldPermission | null }> {
    const { run, used } = await this.mayOverride(organizationId, runId, actor, LEASE_NEEDS_PERSON);
    const acknowledged = await this.engine.acknowledgeLease(run, leaseId, seen, actor, { exact: used !== null });
    return { run: await this.getRun(organizationId, runId, actor), acknowledged, used };
  }

  /**
   * The runs a list shows, and how many more it left out. A run that only checked is left out unless `showCheckOnly`; the count is of
   * what is left out under the same filters (workflow, status, issue), not of all of them, and is 0 when they are shown.
   * The list of open runs leaves none out, and only it has a `total`: how many are open, also when the page holds fewer.
   */
  async listRunsPage(
    organizationId: string,
    filter: { workflowId?: string; status?: RunStatusFilter; subject?: string; includeDry?: boolean; limit?: number; showCheckOnly?: boolean },
  ): Promise<{ runs: RunView[]; quietHidden: number; total?: number }> {
    const base = { organizationId, ...(filter.workflowId ? { workflowId: filter.workflowId } : {}), ...(filter.status && filter.status !== "open" ? { status: filter.status } : {}), ...(filter.subject ? { subjectKey: filter.subject, ...(filter.includeDry === true ? {} : { dryRun: false }) } : {}) };
    if (filter.status === "open") return { runs: await this.listRuns(organizationId, filter), quietHidden: 0, total: await this.repos.runs.count({ where: runsWhere(base, "open") }) };
    if (filter.showCheckOnly) return { runs: await this.listRuns(organizationId, filter), quietHidden: 0 };
    const rows = await this.repos.runs.find({ where: { ...base, checkOnly: false }, order: { createdAt: "DESC" }, take: Math.min(200, Math.max(1, filter.limit ?? 50)) });
    const quietHidden = await this.repos.runs.count({ where: { ...base, checkOnly: true } });
    const names = await this.names(rows.map((row) => row.workflowId));
    const groups = await this.groups.ofRuns(rows);
    const reasons = await this.engine.queueReasons(rows);
    return { runs: rows.map((row) => runView(row, names, groups, reasons)), quietHidden };
  }

  /**
   * Where a definition goes with the outputs it is given, and what each step would send. Reads the
   * workflow (and the past run, when one is named), writes nothing and reaches nothing: no host,
   * tracker, notifier or connection is asked, and nothing is audited, because a trace's text is a
   * prompt's or a command's and the trace stores none of it. The engine is asked for one thing, and
   * only when the caller wants patterns worked out: its bounded evaluator, on a trace's own budget.
   *
   * ⚠ ACCESS IS READING. Whoever may read the workflow (any member of its organization) may trace it,
   * and may name a run of the same organization, as they may read it. A run of another organization
   * is not found.
   */
  async trace(organizationId: string, id: string, input: TraceInput, reader: RunReader): Promise<TraceView> {
    assertTraceCaller(input);
    // ⚠ A READ KEY RUNS NO PATTERN: it costs the server a process's time, which a key made only to read does not get.
    if (input.evaluatePatterns && reader.readKey) throw new AppException("TIER_INSUFFICIENT", "A read-only key cannot have a trace work out patterns: leave evaluatePatterns out, or use a key that may operate", 403);
    const workflow = await this.find(organizationId, id);
    if (input.version !== undefined && input.definition !== undefined) {
      throw new AppException("VALIDATION_ERROR", "Name a saved version or give a draft, not both", 400);
    }
    let definition: WorkflowDefinition;
    let version: number | null = null;
    if (input.definition !== undefined) {
      const parsed = parseWorkflow(input.definition);
      if (!parsed.ok) throw invalid(parsed.issues);
      definition = parsed.definition;
    } else {
      version = input.version ?? workflow.currentVersion;
      definition = savedGraph(await this.definition(organizationId, id, version));
    }
    const refused = givenBranchProblem(definition, input.given ?? []);
    if (refused) throw new AppException("VALIDATION_ERROR", refused, 400);
    let past: TracePastStep[] = [];
    let from: TraceView["from"] = null;
    let runInputs: Record<string, unknown> | null = null;
    let subject: { key: string; url: string | null } | null = null;
    let triggerWithheld = false;
    if (input.fromRunId !== undefined) {
      const run = await this.findRun(organizationId, input.fromRunId);
      // ⚠ A RUN OF THIS WORKFLOW ONLY: the run page of a run of another workflow is not this caller's business here.
      if (run.workflowId !== workflow.id) throw new AppException("RUN_NOT_FOUND", "Run not found", 404);
      // ⚠ AS THE RUN PAGE GIVES IT TO THIS READER: a read key gets no step output and no input, below `operate` no transcript path.
      const read = readFor(reader, await this.readRun(run));
      past = read.steps.map((step) => ({ nodeId: step.nodeId, pass: step.pass, status: step.status, branch: step.branch, output: step.output ?? null, cleanup: step.cleanup, code: step.code, message: step.message }));
      // A read key is not given the run's inputs, so its trace does not know them: the same as no run.
      runInputs = reader.readKey ? null : read.inputs;
      subject = read.subject;
      triggerWithheld = run.triggerData !== null && run.triggerData !== undefined;
      from = { runId: run.id, workflowId: run.workflowId, version: run.version, status: run.status, createdAt: run.createdAt.toISOString() };
    }
    const resolved = tracedInputs(definition, input.inputs, runInputs, from !== null);
    if (!resolved.ok) throw invalid(resolved.issues);
    const { traced } = resolved;
    const request: TraceRequest = {
      definition: reader.readKey && version !== null ? { ...definition, nodes: definition.nodes.map(withoutStateValues) } : definition,
      inputs: traced.inputs,
      inputsNotGiven: traced.notGiven,
      // ⚠ UNCHANGED: a trigger the caller did not give is NOT GIVEN to the trace, not an empty one (a key of `{}` would be absent).
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
      subject: input.subject ?? subject,
      ...(input.subjectState !== undefined ? { subjectState: checkedSubjectState(input.subjectState, definition) } : {}),
      past,
      given: input.given ?? [],
      ...(input.maxVisits !== undefined ? { maxVisits: input.maxVisits } : {}),
    };
    const { patternsWanted: _wanted, ...result } = input.evaluatePatterns
      ? await traceWithPatterns(request, (pattern, subject) => this.engine.tracePattern(organizationId, workflow.id, pattern, subject))
      : traceWorkflow(request);
    const trigger = triggerOf(definition);
    if (traced.fromTrigger && trigger) {
      result.notes.push({ kind: "inputs", code: "INPUTS_FROM_TRIGGER", nodeId: trigger.id, pass: null, message: `No inputs were given, so the trace uses what ${trigger.type} starts the workflow with: the defaults, and nothing for the rest` });
    }
    // The payload of the run is not given (see `runRead`); say so when a template wanted it.
    const wanted = result.unfilled.find((item) => item.expression.startsWith("{{ trigger"));
    if (triggerWithheld && input.trigger === undefined && wanted) {
      result.notes.push({ kind: "withheld", code: "TRIGGER_WITHHELD", nodeId: wanted.nodeId, pass: null, message: "The run's trigger payload is not given to a trace: the run page does not show it. Give the trigger to fill it in" });
    }
    const view = { ...result, workflow: { id: workflow.id, name: definition.name, version }, from };
    // A draft is the caller's own text; a saved definition is read as `definitionForReadKey` gives it.
    return reader.readKey && version !== null ? traceForReadKey(view) : view;
  }

  /**
   * ⚠ THE ONE PLACE A RUN IS READ FOR A READER. The run page (`getRun`) and a trace taken from a past run both come through
   * here and through nothing else, so whatever a reader is not given of a run (today the trigger's payload; a narrower
   * reader later) is not given to the reader's trace either, with no second change. A test holds the single call site.
   */
  private async readRun(run: WorkflowRun, steps?: WorkflowStep[]): Promise<ReturnType<typeof runRead>> {
    return runRead(run, steps ?? (await this.stepsOf(run)));
  }

  /** The steps of a run as they are stored, oldest first. */
  private stepsOf(run: WorkflowRun): Promise<WorkflowStep[]> {
    return this.repos.steps.find({ where: { runId: run.id }, order: { createdAt: "ASC" } });
  }

  /** A run as `reader` reads it; with a reader, its waiting approvals say whether they may answer them (`ApprovalAnswerView`). */
  async getRun(organizationId: string, runId: string, reader?: WorkflowActor): Promise<RunDetail> {
    const run = await this.findRun(organizationId, runId);
    const workflow = await this.repos.workflows.findOne({ where: { id: run.workflowId } });
    // Found by the workflow first: its index keeps this a short read without one of its own.
    const continuations = await this.repos.runs.find({
      where: { workflowId: run.workflowId, continuedFromRunId: run.id },
      select: { id: true, continuedFromNodeId: true, status: true, createdAt: true },
      order: { createdAt: "DESC" },
      take: 20,
    });
    const earlier = run.continuedFromRunId ? await this.repos.runs.findOne({ where: { id: run.continuedFromRunId, organizationId }, select: { id: true, createdAt: true } }) : null;
    const view = runView(run, new Map(workflow ? [[workflow.id, workflow.name]] : []), await this.groups.ofRuns([run]), await this.engine.queueReasons([run]));
    const steps = await this.stepsOf(run);
    const read = await this.readRun(run, steps);
    return {
      ...view,
      giveBack: steps.some((step) => step.nodeType === "issue.move") ? await giveBackView(this.repos.runs.manager, run) : null,
      continuedFrom: view.continuedFrom ? { ...view.continuedFrom, createdAt: earlier?.createdAt.toISOString() ?? null } : null,
      inputs: read.inputs,
      steps: reader ? await this.withAnswers(organizationId, run, read.steps, reader) : read.steps,
      definition: run.definition ? (JSON.parse(run.definition) as WorkflowDefinition) : null,
      changes: run.changes ?? [],
      judgeCostUsd: judgeCost(read.steps),
      judgeApiKey: judgeApiKey(read.steps),
      commandCostUsd: commandCost(read.steps),
      agentRunCostUsd: agentRunCost(read.steps),
      held: run.status === "queued" && (await heldBack(this.repos.runs, run.id)),
      stopped: await this.engine.stoppedLeases(run),
      typedSinceEnd: await this.engine.typedSinceEnd(run, steps),
      continuedBy: continuations.map((next) => ({ id: next.id, nodeId: next.continuedFromNodeId ?? "", status: next.status, createdAt: next.createdAt.toISOString() })),
      // A member reading through a share is told whether the run is one they started: only that one is theirs to cancel.
      ...(reader?.viaTeam ? { startedByYou: run.startedById === reader.id } : run.trigger === "webhook" && run.startedViaKeyId !== null ? { webhookByKey: true as const } : {}),
    };
  }

  /**
   * A new run that continues an ended one from `nodeId`: the steps that finished before it
   * are carried over, it and what follows run again. Who may, and when, is as for starting
   * the workflow (`runManual`); a step that types into a session needs `confirm`.
   */
  async continueRun(
    organizationId: string,
    runId: string,
    actor: WorkflowActor,
    input: { nodeId: string; confirm?: boolean; typed?: readonly SeenTyping[] },
    options: { allowDisabled?: boolean } = {},
  ): Promise<RunView> {
    const { from, workflow } = await this.continuable(organizationId, runId, actor, input.nodeId, options);
    const run = await this.engine.continueRun({
      from,
      workflow,
      nodeId: input.nodeId,
      confirm: input.confirm === true,
      startedBy: { id: actor.id, name: actor.name },
      startedViaKeyId: actor.viaKey?.id ?? null,
      seen: readBy(actor, input.typed ?? []),
    });
    return runView(run, new Map([[workflow.id, workflow.name]]));
  }

  /** What `continueRun` would carry over and run again, refused as it would be. Changes nothing. */
  async continuePreview(organizationId: string, runId: string, actor: WorkflowActor, nodeId: string, options: { allowDisabled?: boolean } = {}): Promise<ContinuePreview> {
    const { from } = await this.continuable(organizationId, runId, actor, nodeId, options);
    return this.engine.continuePreview(from, nodeId);
  }

  /**
   * ⚠ CONTINUING A RUN NOBODY LET START LETS IT START, whatever step it goes on from, so only somebody who could answer its start
   * approval continues it, by the answer's own rule (`mayNotAnswer`). The new run does not ask for that yes again.
   */
  private async continuable(organizationId: string, runId: string, actor: WorkflowActor, nodeId: string, options: { allowDisabled?: boolean }): Promise<{ from: WorkflowRun; workflow: Workflow }> {
    const from = await this.findRun(organizationId, runId);
    const workflow = await this.find(organizationId, from.workflowId);
    this.assertMay(workflow, actor);
    if (!workflow.enabled && options.allowDisabled !== true) throw new AppException("WORKFLOW_DISABLED", "This workflow is turned off", 409);
    if (from.status === "pending") throw runNotFinished(from.status);
    const start = startNotGiven(await this.repos.steps.find({ where: { runId: from.id } }));
    const refused = start && (await this.mayNotAnswer(from, actor));
    if (refused) {
      throw new AppException("CONTINUE_NEEDS_APPROVER", `Nobody approved the start of this run, and continuing it would start it, which this caller may not approve. ${refused.message}`, 403, { nodeId, approval: start.nodeId, reason: refused.code });
    }
    return { from, workflow };
  }

  /** `interrupt` overrides the workflow's `onCancel` for this cancel (`WorkflowEngine.cancel`). */
  async cancelRun(organizationId: string, runId: string, actor: WorkflowActor, revision?: number, interrupt?: boolean): Promise<RunView> {
    const run = actor.viaTeam ? await this.startedBy(organizationId, runId, actor) : await this.mayChange(organizationId, runId, actor);
    if (!OPEN_RUNS.includes(run.status)) throw new AppException("RUN_FINISHED", "This run has already finished", 409, { revision: run.revision });
    return runView(await this.engine.cancel(run, actor, revision, interrupt), new Map());
  }

  /** Stops a run's clean-up while it runs; the run's own end stays as it was. */
  async stopCleanup(organizationId: string, runId: string, actor: WorkflowActor): Promise<RunDetail> {
    await this.engine.stopCleanup(await this.mayChange(organizationId, runId, actor));
    return this.getRun(organizationId, runId);
  }

  /**
   * A person's change to a step still ahead in a run. The run keeps its version; only
   * this run changes, at the revision the person saw.
   */
  async editRun(
    organizationId: string,
    runId: string,
    actor: WorkflowActor,
    input: { revision: number; action: "update" | "delete" | "insert"; nodeId: string; position?: "before" | "after"; node?: Record<string, unknown> },
  ): Promise<{ run: RunDetail; nodeId: string; fields: string[] }> {
    const run = await this.mayChange(organizationId, runId, actor);
    // A step somebody typed into a run is typed text like a saved definition: refused by the same rule, with the same sentence.
    // The step sits under `nodes` as it does in a saved definition, so the refusal names it like any other writer's and a screen can read its title.
    assertStorable({ definition: { nodes: [input.node] } }, DEFINITION_WALK);
    const edit = this.runEditOf(input);
    // ⚠ THE SAME RULE AS A SAVED VERSION (`check`): a step that starts a CLI asking before
    // nothing is written by somebody who may change the fleet, or editing its prompt in one
    // run would inherit the permission. The engine refuses it at the step anyway when the
    // owner is not an administrator; this refuses the editor, who may be someone else — a
    // fleet token below admin among them (`docs/MCP.md` §11).
    if (edit.action !== "delete" && !actor.canManage && startAsksNothing(edit.node.config, (await this.programs?.(organizationId)) ?? [])) {
      throw new AppException("FLEET_ADMIN_REQUIRED", "Only a fleet administrator can set a CLI that asks before nothing", 403, { setting: "allowBypass" });
    }
    // Tried on the run's own copy first, as the MCP tool does: an edit the engine refuses goes on for its own answer.
    const now = await this.standing(organizationId, run);
    const preview = applyRunEdit(now.definition, edit, new Set(now.steps.filter((step) => stepHasStarted(step)).map((step) => step.nodeId)));
    if (preview.ok) {
      if (actor.person !== true) assertGrantsKept(now.definition, preview.definition);
      const past = await this.pastApproval(run, now, actor, ({ definition, steps }, asked) => {
        const weakened = approvalWeakening(definition, preview.definition, asked, (id) => settledAnswer(definition, steps, id));
        return weakened?.approval === undefined ? null : { approval: weakened.approval, how: weakened.reason };
      });
      if (past) throw new AppException("EDIT_NEEDS_APPROVER", past.message, 403, { nodeId: edit.nodeId, ...past.details });
    }
    const result = await this.engine.editRun(run, input.revision, edit, actor);
    return { run: await this.getRun(organizationId, runId), nodeId: result.nodeId, fields: result.fields };
  }

  async pauseRun(organizationId: string, runId: string, actor: WorkflowActor, revision: number): Promise<RunDetail> {
    await this.engine.pause(await this.mayChange(organizationId, runId, actor), revision, actor);
    return this.getRun(organizationId, runId);
  }

  async resumeRun(organizationId: string, runId: string, actor: WorkflowActor, revision: number): Promise<RunDetail> {
    await this.engine.resume(await this.mayChange(organizationId, runId, actor), revision, actor);
    return this.getRun(organizationId, runId);
  }

  async retryStep(organizationId: string, runId: string, stepId: string, actor: WorkflowActor, revision: number, typed: readonly SeenTyping[] = []): Promise<{ run: RunDetail; outcome: "retried" | "continued"; nodeId: string }> {
    const run = await this.mayChange(organizationId, runId, actor);
    const step = await this.findStep(run, stepId);
    // It asks the AI again with what may be a draft nobody saved, so it is held to what started it.
    if (run.onlyNodeId) assertNodeRunPerson(actor);
    const { outcome } = await this.engine.retryStep(run, step, revision, actor, readBy(actor, typed));
    return { run: await this.getRun(organizationId, runId), outcome, nodeId: step.nodeId };
  }

  async skipStep(organizationId: string, runId: string, stepId: string, actor: WorkflowActor, revision: number, typed: readonly SeenTyping[] = [], branch?: string): Promise<{ run: RunDetail; nodeId: string }> {
    const run = await this.mayChange(organizationId, runId, actor);
    const step = await this.findStep(run, stepId);
    const past = await this.pastApproval(run, await this.standing(organizationId, run), actor, ({ definition, steps }, asked) => {
      // The approval itself, or any a group holds: ⚠ WHATEVER IT WAS ANSWERED, a skip of the group ends it another way than its steps do. Then one the way on goes around.
      const over = step.nodeType === APPROVAL ? [step.nodeId] : step.nodeType === REPEAT_TYPE ? approvalsIn(definition, step.nodeId) : [];
      const approval = over.find(asked) ?? skipsAround(definition, step, branch, steps, asked)?.approval;
      return approval === undefined ? null : { approval, how: `Skipping ${step.nodeId} goes past the approval ${approval}` };
    });
    if (past) throw new AppException("SKIP_NEEDS_APPROVER", past.message, 403, { nodeId: step.nodeId, ...past.details });
    await this.engine.skipStep(run, step, revision, actor, readBy(actor, typed), branch);
    return { run: await this.getRun(organizationId, runId), nodeId: step.nodeId };
  }

  /** Approvals waiting on this person: their own runs', or every run's for a fleet administrator. */
  async pendingApprovals(organizationId: string, actor: WorkflowActor): Promise<ApprovalView[]> {
    const steps = await this.repos.steps.find({ where: { organizationId, status: "waiting", wakeKind: "approval" }, relations: { run: true }, order: { createdAt: "ASC" }, take: 200 });
    // A member an approval names sees it too, while they are a member: asked once, now.
    const named = actor.person === true && !actor.viaKey ? steps.filter((step) => step.run && namedApproversOf(step.output).includes(actor.id)) : [];
    const member = named.length > 0 && (await this.membersNow(organizationId, [actor.id])).has(actor.id);
    const mine = steps.filter((step) => step.run && step.decision === null && (mayAnswerApproval(step.run.ownerId, actor) || (member && named.includes(step))));
    return this.approvalViews(mine);
  }

  /**
   * With team sharing on, the approvals waiting in personal scopes other than `exceptScope` (the one the
   * session acts in) that this person answers: their own personal runs' while an organization is active,
   * and those of a teammate's personal workflow that name them. ⚠ NAMED, NOT ADMINISTRATOR: in somebody
   * else's scope only the naming counts (`answerRight`, which also asks that they are the owner's teammate
   * now and did not start the run through a share).
   */
  async approvalsElsewhere(exceptScope: string, actor: WorkflowActor): Promise<ApprovalView[]> {
    if (actor.person !== true || actor.viaKey) return [];
    const ownScope = `personal:${actor.id}`;
    // Administering the scope the session acts in is nothing in somebody else's (`asMember`).
    const elsewhere: WorkflowActor = { ...actor, canManage: false };
    const steps = await this.repos.steps.find({ where: { organizationId: And(Like("personal:%"), Not(exceptScope)), status: "waiting", wakeKind: "approval" }, relations: { run: true }, order: { createdAt: "ASC" }, take: 500 });
    const mine: WorkflowStep[] = [];
    for (const step of steps) {
      if (!step.run || step.decision !== null) continue;
      if (step.organizationId === ownScope ? step.run.ownerId === actor.id : namedApproversOf(step.output).includes(actor.id) && (await this.answerRight(step.organizationId, step.run, step.output, elsewhere)) === "named") mine.push(step);
    }
    return this.approvalViews(mine);
  }

  private async approvalViews(mine: WorkflowStep[]): Promise<ApprovalView[]> {
    const names = await this.names(mine.flatMap((step) => (step.run ? [step.run.workflowId] : [])));
    return mine.map((step) => {
      const run = step.run as WorkflowRun;
      const options = Array.isArray(step.output?.options) ? (step.output.options as ApprovalView["options"]) : [];
      const localized = step.output?.localized;
      return {
        stepId: step.id,
        runId: run.id,
        workflowId: run.workflowId,
        workflowName: names.get(run.workflowId) ?? null,
        nodeId: step.nodeId,
        kind: step.output?.start === true ? "start" : "step",
        title: typeof step.output?.title === "string" ? step.output.title : step.nodeId,
        message: typeof step.output?.message === "string" ? step.output.message : "",
        options,
        ...(localized && typeof localized === "object" ? { localized: localized as ApprovalView["localized"] } : {}),
        ...(typeof step.output?.trigger === "string" ? { trigger: step.output.trigger } : {}),
        ...(step.output?.grantsTo && typeof step.output.grantsTo === "object" ? { grantsTo: step.output.grantsTo as ApprovalView["grantsTo"] } : {}),
        ownerName: run.ownerName,
        createdAt: step.createdAt.toISOString(),
        deadlineAt: step.deadlineAt?.toISOString() ?? null,
        ...(step.output?.timeLimit === true ? { timeLimit: true as const } : {}),
        ...(remindersView(step.output) ? { reminders: remindersView(step.output) } : {}),
        ...(factsOf(step.output) ? { facts: factsOf(step.output) } : {}),
      };
    });
  }

  /**
   * An approval's answer, from the page, a notification button or a key (over MCP or the REST API).
   *
   * ⚠ A KEY NEVER ANSWERS FOR A RUN IT STARTED. Whether the key may approve at all is the MCP
   * gateway's question (it holds the key's permission); this one needs the run, so it is here,
   * where every caller that names a key passes through it.
   */
  async decide(organizationId: string, stepId: string, actor: WorkflowActor, option: string): Promise<{ stepId: string; option: string; runId: string; namedApprover?: true }> {
    const step = await this.repos.steps.findOne({ where: { id: stepId, organizationId }, relations: { run: true } });
    // A decided approval goes on to the engine, which says who answered it; only somebody who could
    // have answered gets that far.
    if (!step?.run || (step.wakeKind !== "approval" && !step.decision)) {
      // One that ran out of time says so to whoever could have answered it, rather than "not found".
      if (step?.run && step.output?.timedOut === true && (await this.answerRight(organizationId, step.run, step.output, actor)) !== null) throw approvalTimedOut();
      throw new AppException("APPROVAL_NOT_FOUND", "Approval not found", 404);
    }
    // ⚠ A NAMED APPROVER IS A PERSON ON THE PAGE WHO IS A MEMBER NOW. Not their key, not someone who left.
    const right = await this.answerRight(organizationId, step.run, step.output, actor);
    const byName = right === "named";
    const refused = this.answerRefused(step.run, right, actor);
    if (refused) throw refused;
    await this.engine.decide(step, option, {
      id: actor.id,
      name: actor.name,
      ...(actor.viaKey ? { via: { kind: actor.viaKey.over ?? ("mcp" as const), keyId: actor.viaKey.id, keyName: cutText(actor.viaKey.name, 255) } } : {}),
      // A key always rides as `via`, and the engine refuses a grant to any answer that has one.
      person: actor.person === true,
    });
    // The audit row says the answer came from a member the approval names, not the owner or an administrator.
    return { stepId, option, runId: step.run.id, ...(byName ? { namedApprover: true as const } : {}) };
  }

  /** Whether `userId` is one of the people an approval in this scope may name now: a member, or for a personal scope the owner's teammate. */
  async approverNow(organizationId: string, userId: string): Promise<boolean> {
    return (await this.membersNow(organizationId, [userId])).has(userId);
  }

  /** Which of `userIds` are members of the organization now; nobody when members cannot be read. */
  private async membersNow(organizationId: string, userIds: readonly string[]): Promise<Set<string>> {
    return this.members ? await this.members.present(organizationId, userIds) : new Set();
  }

  /**
   * Why `actor` may answer an approval of `run`: as its owner or a fleet administrator, because the
   * approval names them, or not at all (null). ⚠ ONE RULE FOR THE ANSWER AND THE RUN PAGE: `decide`
   * refuses exactly the readers `withAnswers` shows no buttons to.
   */
  private async answerRight(organizationId: string, run: Pick<WorkflowRun, "ownerId" | "startedById" | "organizationId">, output: Record<string, unknown> | null | undefined, actor: WorkflowActor): Promise<"owner" | "named" | null> {
    // ⚠ THE MEMBER WHO STARTED A SHARED RUN NEVER ANSWERS ITS APPROVALS, even when an approval names them.
    if (startedThroughShare(run) && run.startedById === actor.id) return null;
    if (mayAnswerApproval(run.ownerId, actor)) return "owner";
    return (await this.answersByName(organizationId, output, actor)) ? "named" : null;
  }

  /** The refusal to answer an approval of `run` that `actor`, with the right `answerRight` gave them, gets; null when they may. */
  private answerRefused(run: Pick<WorkflowRun, "id" | "startedViaKeyId">, right: "owner" | "named" | null, actor: WorkflowActor): AppException | null {
    if (right === null) return new AppException("WORKFLOW_FORBIDDEN", "Only the workflow's owner, a fleet administrator or a member the approval names can answer it", 403);
    if (!actor.viaKey || run.startedViaKeyId !== actor.viaKey.id) return null;
    return new AppException(
      "APPROVAL_STARTED_BY_THIS_KEY",
      "This key started the run, or made the address of the webhook that did, so it cannot answer the run's approvals: a person or another key allowed to approve decides",
      403,
      { runId: run.id },
    );
  }

  /**
   * Why `actor`, who may change `run`, may not answer an approval of it, by the rules an answer is held to; null when they may. `grants`
   * says that one of its answers grants a permission: whoever may not give that one may not give every answer, so not go past it.
   * Only the run's owner and a fleet administrator change a run, so whom the approval names gives them no right, and is not asked.
   */
  private async mayNotAnswer(run: WorkflowRun, actor: WorkflowActor, grants = false): Promise<AppException | null> {
    const refused = this.answerRefused(run, await this.answerRight(run.organizationId, run, null, actor), actor);
    return refused ?? (grants ? grantRefused({ person: actor.person, via: actor.viaKey }) : null);
  }

  /** What a run is following now and how far it came: what a question about its approvals is asked of. */
  private async standing(organizationId: string, run: WorkflowRun): Promise<RunStanding> {
    const definition = run.definition ? (JSON.parse(run.definition) as WorkflowDefinition) : savedGraph(await this.definition(organizationId, run.workflowId, run.version));
    return { definition, steps: await this.repos.steps.find({ where: { runId: run.id } }) };
  }

  /**
   * ⚠ GOING PAST AN APPROVAL LETS THE RUN GO ON AS ITS ANSWER WOULD, so whoever may not answer it may not go past it: not by a skip,
   * nor by an edit of the run. ONE PLACE DECIDES, EVERY DOOR ASKS IT: who may is the answer's own rule (`answerRefused`), and `way`
   * says which of the approvals this caller may not answer (`asked`) its door goes past, by the functions that hold a key to the gate
   * (`approval-gate.ts`). Null is leave to go on. A continue asks only about the start approval (`continuable`): it starts at a step the
   * ended run had come to itself (`planRunContinue`), so it gets past no other. Stopping a run or its clean-up asks nothing.
   */
  private async pastApproval(
    run: WorkflowRun, now: RunStanding, actor: WorkflowActor, way: (now: RunStanding, asked: Asked) => { approval: string; how: string } | null,
  ): Promise<{ message: string; details: { approval: string; reason: string } } | null> {
    const refusals = new Map<string, AppException>();
    for (const { id, type, config } of now.definition.nodes) {
      if (type !== APPROVAL) continue;
      const refused = await this.mayNotAnswer(run, actor, approvalGrants(config).size > 0);
      if (refused) refusals.set(id, refused);
    }
    const past = refusals.size === 0 ? null : way(now, (id) => refusals.has(id));
    const refused = past && refusals.get(past.approval);
    return refused ? { message: `${past.how}, which this caller may not answer. ${refused.message}`, details: { approval: past.approval, reason: refused.code } } : null;
  }

  /** The run's steps with, on each approval still waiting for its answer, whether `reader` may answer it and who may. */
  private async withAnswers(organizationId: string, run: WorkflowRun, steps: StepView[], reader: WorkflowActor): Promise<StepView[]> {
    const open = steps.filter((step) => step.status === "waiting" && step.waitingFor === "approval" && step.decision === null);
    if (open.length === 0) return steps;
    const named = [...new Set(open.flatMap((step) => namedApproversOf(step.output)))];
    const names = named.length > 0 && this.members ? await this.members.names(organizationId, named) : new Map<string, string>();
    const answers = new Map<string, ApprovalAnswerView>();
    for (const step of open) {
      const right = await this.answerRight(organizationId, run, step.output, reader);
      // A key never answers for a run it started (`decide`).
      const yours = right !== null && !(reader.viaKey && run.startedViaKeyId === reader.viaKey.id);
      const who = [...new Set([run.ownerName, ...namedApproversOf(step.output).flatMap((id) => names.get(id) ?? [])])];
      answers.set(step.id, { yours, who });
    }
    return steps.map((step) => {
      const answer = answers.get(step.id);
      return answer ? { ...step, answer } : step;
    });
  }

  /** Whether `actor` answers this approval because it names them: a person on the page, named, and a member now. */
  private async answersByName(organizationId: string, output: Record<string, unknown> | null | undefined, actor: WorkflowActor): Promise<boolean> {
    if (actor.person !== true || actor.viaKey || !namedApproversOf(output).includes(actor.id)) return false;
    return (await this.membersNow(organizationId, [actor.id])).has(actor.id);
  }

  /**
   * ⚠ AN APPROVER IS A MEMBER WHEN THE WORKFLOW IS SAVED. A name the organization no longer has
   * (someone who left, or a member of another organization) is refused with the ids, so the editor
   * can ask to remove them. Answering checks again (`answersByName`).
   */
  private async checkApprovers(organizationId: string, definition: WorkflowDefinition): Promise<void> {
    const named = definition.nodes.filter((node) => node.type === "approval").map((node) => ({ node: node.id, ids: approvalApprovers(node.config) })).filter((entry) => entry.ids.length > 0);
    if (named.length === 0) return;
    const present = await this.membersNow(organizationId, [...new Set(named.flatMap((entry) => entry.ids))]);
    for (const entry of named) {
      const gone = entry.ids.filter((id) => !present.has(id));
      if (gone.length === 0) continue;
      const who = gone.length === 1 ? "a person who is" : `${gone.length} people who are`;
      throw new AppException("APPROVER_NOT_MEMBER", `The approval ${entry.node} names ${who} not a member of this organization: remove them from its approvers and save again`, 400, { approval: entry.node, approvers: gone });
    }
  }

  // ---------------------------------------------------------------- webhook

  /**
   * A webhook delivery: checked, recorded and answered at once. The run starts from the
   * queue; a delivery id seen before answers with the first run instead of a second one.
   */
  async receiveWebhook(token: string, headers: Headers, body: string, enabled: () => Promise<boolean>): Promise<{ workflow: Workflow; run: WorkflowRun; duplicate: boolean }> {
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token)) throw new AppException("WEBHOOK_NOT_FOUND", "Webhook not found", 404);
    const workflow = await this.repos.workflows.findOne({ where: { webhookTokenHash: tokenHash(token) } });
    if (!workflow) throw new AppException("WEBHOOK_NOT_FOUND", "Webhook not found", 404);
    if (!(await enabled())) throw new AppException("WORKFLOWS_DISABLED", "Workflows are turned off on this server", 403);
    if (!workflow.enabled) throw new AppException("WORKFLOW_DISABLED", "This workflow is turned off", 409);
    if (Buffer.byteLength(body, "utf8") > WEBHOOK_BODY_MAX) throw new AppException("PAYLOAD_TOO_LARGE", `A webhook body is at most ${WEBHOOK_BODY_MAX} bytes`, 413);
    const { definition } = await this.current(workflow);
    const trigger = triggerOf(definition);
    if (trigger?.type !== "trigger.webhook") throw new AppException("WEBHOOK_NOT_FOUND", "Webhook not found", 404);
    if (trigger.config.signature === true) this.verifySignature(workflow, headers, body);
    let parsed: unknown;
    try {
      parsed = body.length > 0 ? JSON.parse(body) : {};
    } catch {
      parsed = { text: body };
    }
    const inputs = resolveInputs(definition.inputs, {});
    if (!inputs.ok) throw invalid(inputs.issues);
    const delivery = header(headers, DELIVERY_HEADERS);
    const { run, duplicate } = await this.engine.createRun({
      workflow,
      trigger: "webhook",
      inputs: inputs.values,
      triggerData: { body: parsed, receivedAt: new Date(this.now()).toISOString() },
      deliveryId: delivery ? `delivery:${cutText(delivery, 140)}` : null,
      startedBy: null,
      // Read with the address this delivery came to, so a new address meanwhile changes nothing for it.
      startedViaKeyId: workflow.webhookKeyId,
    });
    return { workflow, run, duplicate };
  }

  private verifySignature(workflow: Workflow, headers: Headers, body: string): void {
    const given = header(headers, SIGNATURE_HEADERS);
    if (!workflow.webhookSecret || !given) throw new AppException("WEBHOOK_SIGNATURE_INVALID", "The request is not signed with this webhook's secret", 401);
    const expected = `sha256=${createHmac("sha256", decryptSecret(workflow.webhookSecret)).update(body, "utf8").digest("hex")}`;
    const a = Buffer.from(given.toLowerCase(), "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new AppException("WEBHOOK_SIGNATURE_INVALID", "The request is not signed with this webhook's secret", 401);
  }

  // ---------------------------------------------------------------- internals

  /**
   * The definition parsed, plus the rules that depend on who saves it. `placed`: the version it replaces.
   *
   * ⚠ BYPASS AND UNATTENDED WEBHOOKS ARE A FLEET ADMINISTRATOR'S. A version that lets a
   * CLI ask before nothing, or lets a stranger's request start a run without anyone
   * approving it, is saved only by somebody who may change the fleet — and every later
   * version that keeps it on is too, or editing the prompt would inherit the permission.
   */
  private check(raw: unknown, actor: WorkflowActor, placed?: WorkflowDefinition): { definition: WorkflowDefinition; source: WorkflowDefinition } {
    const parsed = parseWorkflow(raw, { placed: placed?.nodes, placedBlocks: placed?.blocks });
    if (!parsed.ok) throw invalid(parsed.issues);
    const definition = parsed.definition;
    const trigger = triggerOf(definition);
    if (definition.allowBypass === true && !actor.canManage) {
      throw new AppException("FLEET_ADMIN_REQUIRED", "Only a fleet administrator can save allowBypass: true, which lets a CLI start that asks before nothing", 403, { setting: "allowBypass" });
    }
    if (trigger?.type === "trigger.webhook" && definition.requireStartApproval === false && !actor.canManage) {
      throw new AppException("FLEET_ADMIN_REQUIRED", "Only a fleet administrator can save requireStartApproval: false, which lets a webhook start runs without approval", 403, { setting: "requireStartApproval" });
    }
    if (trigger && trigger.type !== "trigger.manual") {
      const issues = definition.inputs
        .filter((input) => input.required && (input.default === undefined || input.default === ""))
        .map((input) => ({ path: `inputs`, code: "INPUT_DEFAULT_REQUIRED", message: `${input.key} needs a default: nobody fills in a form for a ${trigger.type}` }));
      if (issues.length > 0) throw invalid(issues);
    }
    // The version stores the source, the run stores the expanded steps. Both must fit the database.
    if (parsed.source) assertStorable({ definition: parsed.source }, DEFINITION_WALK);
    assertStorable({ definition }, DEFINITION_WALK);
    return { definition, source: parsed.source ?? definition };
  }

  /**
   * Each CLI start against the programs the scope has: a program nobody defined, or a
   * model, effort or mode it has no flag for, is refused here rather than by an agent
   * when the run gets there.
   */
  private async checkPrograms(organizationId: string, definition: WorkflowDefinition): Promise<void> {
    if (!this.programs) return;
    const issues = agentStartIssues(definition, await this.programs(organizationId));
    if (issues.length > 0) throw invalid(issues);
  }

  private version(workflowId: string, version: number, definition: WorkflowDefinition, actor: WorkflowActor): Partial<WorkflowVersion> {
    return {
      id: randomUUID(),
      workflowId,
      version,
      definition: JSON.stringify(definition),
      allowBypassSetById: definition.allowBypass === true ? actor.id : null,
      createdById: actor.id,
      createdByName: cutText(actor.name, 255),
    };
  }

  private async schedule(workflow: Pick<Workflow, "id" | "enabled" | "triggerType">, definition: WorkflowDefinition | null): Promise<void> {
    try {
      await this.engine.applySchedule(workflow, definition);
    } catch (error: unknown) {
      throw new AppException("WORKFLOW_SCHEDULE_INVALID", `The schedule was refused: ${error instanceof Error ? error.message : String(error)}`, 400);
    }
  }

  private assertMay(workflow: Workflow, actor: WorkflowActor): void {
    if (workflow.ownerId !== actor.id && !actor.canManage) throw new AppException("WORKFLOW_FORBIDDEN", "Only the workflow's owner or a fleet administrator can do this", 403);
  }

  private async find(organizationId: string, id: string): Promise<Workflow> {
    const workflow = await this.repos.workflows.findOne({ where: { id, organizationId } });
    if (!workflow) throw new AppException("WORKFLOW_NOT_FOUND", "Workflow not found", 404);
    return workflow;
  }

  /** A run its owner or a fleet administrator may change: it acts with the owner's authority. */
  private async mayChange(organizationId: string, runId: string, actor: WorkflowActor): Promise<WorkflowRun> {
    const run = await this.findRun(organizationId, runId);
    if (run.ownerId !== actor.id && !actor.canManage) throw new AppException("WORKFLOW_FORBIDDEN", "Only the workflow's owner or a fleet administrator can do this", 403);
    return run;
  }

  private async findStep(run: WorkflowRun, stepId: string): Promise<WorkflowStep> {
    const step = await this.repos.steps.findOne({ where: { id: stepId, runId: run.id } });
    if (!step) throw new AppException("STEP_NOT_FOUND", "Step not found", 404);
    return step;
  }

  /** The edit a request describes; the node's own fields are `parseWorkflow`'s to judge once applied. */
  private runEditOf(input: { action: "update" | "delete" | "insert"; nodeId: string; position?: "before" | "after"; node?: Record<string, unknown> }): RunEdit {
    if (input.action === "delete") return { action: "delete", nodeId: input.nodeId };
    const raw = input.node;
    const unknown = raw ? Object.keys(raw).filter((key) => !EDIT_NODE_KEYS.has(key)) : [];
    if (unknown.includes("group")) {
      throw new AppException("VALIDATION_ERROR", "A step's repeat group cannot be changed by an edit: a step stays in its group, and a step put next to another joins that step's group. Leave \"group\" out", 400);
    }
    if (!raw || typeof raw.config !== "object" || raw.config === null || Array.isArray(raw.config) || unknown.length > 0) {
      throw new AppException("VALIDATION_ERROR", `A step is { type, name, config, timeoutMs, retry, onError }: put the settings under "config" (an update replaces the step's whole config), not at the top level${unknown.length > 0 ? `; unknown: ${unknown.slice(0, 8).join(", ")}` : ""}`, 400);
    }
    const node = raw as unknown as RunEditNode;
    if (input.action === "update") return { action: "update", nodeId: input.nodeId, node };
    if (typeof raw.type !== "string" || !input.position) throw new AppException("VALIDATION_ERROR", "An insert names the new step's type and whether it goes before or after", 400);
    return { action: "insert", nodeId: input.nodeId, position: input.position, node: { ...node, type: raw.type } };
  }

  /** A run a team member may cancel: one they started (`team-access.ts`). */
  private async startedBy(organizationId: string, runId: string, actor: WorkflowActor): Promise<WorkflowRun> {
    const run = await this.findRun(organizationId, runId);
    if (run.startedById !== actor.id) throw new AppException("WORKFLOW_FORBIDDEN", "Only the run's owner, a fleet administrator or the member who started it can cancel it", 403);
    return run;
  }

  /**
   * Where a run is filed and its workflow, whatever scope asks: what a team share is decided through
   * (`team-access.ts`). Ids only; null when there is no such run.
   */
  /** A step of a run this scope has, for what is read of it beside the run's detail (its live output, its conversation). */
  async stepOfRun(organizationId: string, runId: string, stepId: string): Promise<WorkflowStep> {
    const run = await this.findRun(organizationId, runId);
    if (!PLACE_ID.test(stepId)) throw new AppException("STEP_NOT_FOUND", "Step not found", 404);
    return this.findStep(run, stepId);
  }

  async placeOfRun(runId: string): Promise<{ organizationId: string; workflowId: string } | null> {
    if (!PLACE_ID.test(runId)) return null;
    const run = await this.repos.runs.findOne({ where: { id: runId }, select: { id: true, organizationId: true, workflowId: true } });
    return run ? { organizationId: run.organizationId, workflowId: run.workflowId } : null;
  }

  /** The scope a workflow is filed under, whatever scope asks; null when there is no such workflow. */
  async placeOfWorkflow(workflowId: string): Promise<string | null> {
    if (!PLACE_ID.test(workflowId)) return null;
    return (await this.repos.workflows.findOne({ where: { id: workflowId }, select: { id: true, organizationId: true } }))?.organizationId ?? null;
  }

  /** Where an approval step's run is filed and its workflow (`placeOfRun`), and the people the step names as its approvers. */
  async placeOfStep(stepId: string): Promise<{ organizationId: string; workflowId: string; approvers: string[] } | null> {
    if (!PLACE_ID.test(stepId)) return null;
    const step = await this.repos.steps.findOne({ where: { id: stepId }, select: { id: true, runId: true, output: true } });
    const place = step ? await this.placeOfRun(step.runId) : null;
    return step && place ? { ...place, approvers: namedApproversOf(step.output) } : null;
  }

  private async findRun(organizationId: string, runId: string): Promise<WorkflowRun> {
    const run = await this.repos.runs.findOne({ where: { id: runId, organizationId } });
    if (!run) throw new AppException("RUN_NOT_FOUND", "Run not found", 404);
    return run;
  }

  private async current(workflow: Workflow): Promise<{ definition: WorkflowDefinition; version: WorkflowVersion }> {
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    return { definition: JSON.parse(version.definition) as WorkflowDefinition, version };
  }

  private async names(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.repos.workflows.find({ where: { id: In([...new Set(ids)]) }, select: { id: true, name: true } });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /** ⚠ A DRY RUN IS IN NONE OF THESE: not the last run, not the period's outcomes. It changed nothing outside itself. */
  private async summaries(rows: Workflow[], days: OutcomePeriod = DEFAULT_OUTCOME_PERIOD): Promise<WorkflowSummary[]> {
    if (rows.length === 0) return [];
    // The last day's runs find most rows' last run in one read; a quieter workflow asks for its own.
    const since = new Date(this.now() - 24 * 60 * 60_000);
    const recent = await this.repos.runs.find({ where: { workflowId: In(rows.map((row) => row.id)), createdAt: MoreThan(since), dryRun: false }, order: { createdAt: "DESC" }, take: 5_000 });
    const latest = new Map<string, WorkflowRun>();
    for (const row of rows) {
      const run = recent.find((candidate) => candidate.workflowId === row.id)
        ?? await this.repos.runs.findOne({ where: { workflowId: row.id, dryRun: false }, order: { createdAt: "DESC" } });
      if (run) latest.set(row.id, run);
    }
    const outcomes = await workflowOutcomes(this.repos.runs, rows.map((row) => row.id), days, this.now());
    const checked = await this.lastChecked(rows.map((row) => row.id));
    const groups = await this.groups.ofWorkflows(rows);
    const held = await heldRuns(this.repos.runs, rows);
    return rows.map((row) => {
      const last = latest.get(row.id);
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        enabled: row.enabled,
        enabledAt: switchedOnAt(row)?.toISOString() ?? null,
        triggerType: row.triggerType,
        currentVersion: row.currentVersion,
        ownerId: row.ownerId,
        ownerName: row.ownerName,
        lastRun: last ? { id: last.id, status: last.status, createdAt: last.createdAt.toISOString() } : null,
        outcomes: outcomes.get(row.id) ?? emptyOutcomes(days),
        lastCheckedAt: checked.get(row.id) ?? null,
        concurrencyGroup: groups.get(row.id) ?? null,
        paused: pausedOf(row),
        heldRuns: held.get(row.id) ?? 0,
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }

  /** When the newest check-only run of each workflow ended: one grouped read. */
  private async lastChecked(ids: readonly string[]): Promise<Map<string, string>> {
    const rows: Array<{ workflowId: string; at: Date | string | null }> = await this.repos.runs
      .createQueryBuilder("run")
      .select("run.workflowId", "workflowId")
      .addSelect("MAX(run.finishedAt)", "at")
      .where("run.workflowId IN (:...ids)", { ids })
      .andWhere("run.checkOnly = :quiet", { quiet: true })
      .groupBy("run.workflowId")
      .getRawMany();
    const byWorkflow = new Map<string, string>();
    for (const row of rows) if (row.at !== null) byWorkflow.set(row.workflowId, new Date(row.at).toISOString());
    return byWorkflow;
  }

  private async detail(workflow: Workflow): Promise<WorkflowDetail> {
    const [summary] = await this.summaries([workflow]);
    const { definition } = await this.current(workflow);
    const trigger = triggerOf(definition);
    // ⚠ TOLD, NEVER REFUSED (`execRouteWarnings`, `aiWarnings`). Read again each time: an AI may be added or deleted after the
    // workflow was saved. The lines of a block's steps are read from the graph a run follows, with the blocks expanded.
    const expanded = definition.blocks ? parseWorkflow(definition, { stored: true }) : null;
    const routes = execRouteWarnings(expanded?.ok ? expanded.definition : definition);
    const named = this.ais && aiNamings(definition).length > 0 ? aiWarnings(definition, await this.ais.records(workflow.organizationId)) : [];
    const warnings = [...routes, ...named];
    return {
      ...(summary as WorkflowSummary),
      definition,
      webhook: trigger?.type === "trigger.webhook" ? { configured: workflow.webhookTokenHash !== null, signature: trigger.config.signature === true } : null,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

const PLACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
