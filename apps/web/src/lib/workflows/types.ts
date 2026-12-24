/**
 * What the workflow routes answer, as the screens read it. Mirrors the API's
 * `workflows.service.ts` views; the definition itself is `@pdmux/core`'s type, so the
 * editor and the server agree on it by construction.
 */
import type { ListSharing } from "@pdmux/protocol/shares";
import type { ApprovalFact } from "@pdmux/core";
import type { TraceResult, WorkflowDefinition, WorkflowGroupMode, WorkflowNode } from "@pdmux/core";
import type { SaveWarning } from "./save-warnings";

/** `handed-over`: a hand-over step ended the run for a person to take on; neither a success nor a failure. */
export type WorkflowRunStatus = "pending" | "queued" | "running" | "paused" | "needs-attention" | "succeeded" | "failed" | "cancelled" | "handed-over";

export interface WorkflowSummary {
  /** With team sharing on: where it comes from, the team it is shared through, the teams I share mine with (`#lib/team-shares/list-origin.js`). */
  sharing?: ListSharing;
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  /** When it was last switched on, kept while it is off; null when it never was, absent on an older API. */
  enabledAt?: string | null;
  triggerType: string;
  currentVersion: number;
  ownerId: string;
  ownerName: string;
  lastRun: { id: string; status: WorkflowRunStatus; createdAt: string } | null;
  /** How the runs that ended in the period (1, 7 or 30 days) ended, and their median duration; a run still open counts nowhere. */
  outcomes?: WorkflowOutcomes;
  /** When the newest run that only checked ended; null when none is kept, absent on an older API. */
  lastCheckedAt?: string | null;
  /** The lock group its current version names, and how many of its runs wait for it now; absent on an older API. */
  concurrencyGroup?: { name: string; mode: WorkflowGroupMode; waiting: number } | null;
  /** The run that switched the workflow off, when, and why in the run's own words; absent on an older API. */
  paused?: { at: string; runId: string; reason: string | null } | null;
  /** While it is off: how many of its runs wait for it to be switched on; absent on an older API. */
  heldRuns?: number;
  updatedAt: string;
}

/**
 * Why a queued run waits (the API's `queueReason`). A member reading a run shared with their team gets the code
 * alone: the limit and the open count are the owner's.
 */
export type QueueReasonView =
  | { code: "WORKFLOWS_OFF" }
  | { code: "DRAINING" }
  | { code: "OWNER_LIMIT"; limit?: number; open?: number }
  | { code: "WORKFLOW_LIMIT"; limit?: number; open?: number };

/** Holding new runs back before an upgrade, as `GET /workflows/drain` answers it: the counts are the whole server's. */
export interface DrainView {
  state: "off" | "draining" | "ready";
  since: string | null;
  by: string | null;
  running: number;
  cleanups: number;
  waitingForPerson: number;
  queued: number;
  /** Of `running` and `cleanups`, those in an organization whose automation is paused. */
  standing: number;
  workflowsOff: boolean;
}

/** A run in another's way in a lock group. */
export interface GroupBlocker {
  runId: string;
  workflowId: string;
  workflowName: string | null;
  status: WorkflowRunStatus;
  mode: WorkflowGroupMode;
}

/** A run's lock group: `none` when the run never had it and is not in line for it. */
export interface RunGroupView {
  name: string;
  mode: WorkflowGroupMode;
  state: "waiting" | "held" | "released" | "none";
  since: string | null;
  expiresAt: string | null;
  blockedBy: GroupBlocker[];
  /** How many runs are ahead, at most ten, when the reader is not told which (a run shared with them): `blockedBy` is empty then. */
  ahead?: number;
}

export interface LockGroupView {
  name: string;
  holders: Array<GroupBlocker & { since: string | null }>;
  waiting: Array<GroupBlocker & { since: string | null }>;
  workflows: Array<{ id: string; name: string; mode: WorkflowGroupMode }>;
}

export interface WorkflowOutcomes {
  days: 1 | 7 | 30;
  succeeded: number;
  failed: number;
  cancelled: number;
  handedOver: number;
  /** Milliseconds; null when no run ended succeeded, failed or handed over in the period. */
  medianDurationMs: number | null;
}

export interface WorkflowDetail extends WorkflowSummary {
  definition: WorkflowDefinition;
  webhook: { configured: boolean; signature: boolean } | null;
  /** What it was saved with all the same: a step names an AI that is not there, or that it cannot use. */
  warnings?: SaveWarning[];
}

export interface WorkflowRunView {
  id: string;
  workflowId: string;
  workflowName: string | null;
  version: number;
  /** Moves with every change of the run; a person's change names the one they saw. */
  revision: number;
  status: WorkflowRunStatus;
  trigger: string;
  code: string | null;
  message: string | null;
  ownerId: string;
  ownerName: string;
  startedByName: string | null;
  /**
   * The ended run this one continues and the node it continued from; null for any other run.
   * `createdAt` is that run's, on a run's detail; null there once that run is no longer kept.
   */
  continuedFrom?: { runId: string; nodeId: string; createdAt?: string | null } | null;
  /**
   * The clean-up after the run ended failed or cancelled, which leaves `status` as it was:
   * `none` when none ran; `deadlineAt` while it runs.
   */
  cleanup?: { status: WorkflowCleanupStatus; deadlineAt: string | null };
  /** A dry run: its writes to outside services were recorded, not sent. Absent on any other run. */
  dryRun?: true;
  /** A dry run that saved its issue files to a folder of its own: `kept` until that folder is removed. */
  dryRunFiles?: "kept" | "removed";
  /** The one node this run ran by itself, with values put in for the steps before it. Absent on a run of the workflow. */
  onlyNodeId?: string;
  /** The run only checked: succeeded unattended and sent, changed and asked nothing. The lists leave it out unless asked. */
  checkOnly?: true;
  /** The issue the run is about, when it is about one. */
  subject?: { key: string; url: string | null } | null;
  /** The lock group it shares with other workflows' runs, and who is ahead while it waits; absent on an older API. */
  group?: RunGroupView | null;
  /** Why a queued run is not running; absent when it is not queued, waits in its lock group, or nothing holds it back. */
  queueReason?: QueueReasonView;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** One node's execution in a run, as `GET /workflows/runs/:runId` lists it. */
/** Who may answer a waiting approval, as the server tells this reader: `yours`, and the names of the people who may. */
export interface ApprovalAnswerView {
  yours: boolean;
  who: string[];
}

export interface WorkflowStepView {
  id: string;
  nodeId: string;
  nodeType: string;
  status: WorkflowStepStatus;
  /** How often it was tried again: 0 on a step that was tried once (`attemptsMade`). */
  attempt: number;
  branch: string | null;
  code: string | null;
  message: string | null;
  output: Record<string, unknown> | null;
  hostId: string | null;
  waitingFor: string | null;
  deadlineAt: string | null;
  /** `via` says where the answer came from; absent when a person answered on the run's pages. */
  decision: { option: string; byName: string; at: string; via?: WorkflowDecisionVia } | null;
  /** The engine has taken it; a step that has can no longer be changed. */
  started: boolean;
  /** Carried over, not run, from the run this one continues: that run's id. In a run of one node, its own id on a value given by hand. */
  carriedFromRunId?: string | null;
  /** What the step fell back on because its host's hooks were behind as it began; absent or null when nothing. */
  hookNote?: (import("@pdmux/core").StepHookNote & { hostId: string }) | null;
  /** On an approval waiting for its answer: whether the reader may answer it, and who may (the server decides; the page never works it out). */
  answer?: ApprovalAnswerView;
  /** A step of the clean-up that ran after the run ended. */
  cleanup?: boolean;
  /** The pass of its repeat group the step ran in, from 1; 0 or absent for a step of the run itself. */
  pass?: number;
  createdAt: string;
  /** When its first attempt began; `startedAt` is the one it is on, or ended with. Absent on an older API. */
  firstStartedAt?: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** A command that waits to look again (`step-pending.ts`); absent on any other step and on an older API. */
  pending?: WorkflowStepPending | null;
}

export interface WorkflowStepPending {
  since: string;
  until: string;
  /** How often it said that it is not ready: not the call that ended the step, nor one that did not reach the host. */
  calls: number;
  /** When it last said so. */
  lastAt: string | null;
  /** When it is run next; null while it runs, while it waits for a place, and once the step ended. */
  nextAt: string | null;
}

/**
 * Where an answer came from when it was not this site's run pages: a key, over MCP or the REST API
 * (`api`) (its id and the name its person gave it, never the key itself), or a notification's
 * button in a Telegram chat or on its link page.
 */
export type WorkflowDecisionVia =
  | { kind: "mcp" | "api"; /** Absent for a team's reader, who is told the key's name only. */ keyId?: string; keyName: string }
  | { kind: "telegram" }
  | { kind: "link" };

export type WorkflowCleanupStatus = "none" | "running" | "succeeded" | "failed" | "cancelled" | "timed-out";

export type WorkflowStepStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "skipped" | "cancelled" | "needs-attention";

/** What a person did to a run: ids and setting names, never a value. */
export interface WorkflowRunChange {
  at: string;
  /** Absent for a team's reader, who is told the person's name only. */
  byId?: string;
  byName: string;
  action: "update" | "delete" | "insert" | "pause" | "resume" | "retry" | "skip" | "continue" | "cancel" | "start-now" | "acknowledge";
  revision: number;
  nodeId?: string;
  newNodeId?: string;
  position?: "before" | "after";
  fields?: string[];
  /** `start-now`: the runs that were ahead in the lock group. */
  aheadRunIds?: string[];
  /** `acknowledge`: the typing into the session of the pick `nodeId` that the person let the run go on after. */
  seen?: string;
  /** A cancel that interrupted the AI CLIs: what each held session answered (`ok` or a code). */
  interrupts?: Array<{ hostId: string; sessionKey: string; outcome: string }>;
  /** `skip`: the branch the person chose; absent when they chose none. */
  branch?: string;
  /** `retry`: the attempt it began, 0 for the first; absent on an older API. */
  attempt?: number;
  /** The pass of its repeat group the step was in. */
  pass?: number;
}

/** A session an ended run held in which a person typed after the run took it: going on from the run takes the session again, so the dialog says it first. */
export interface WorkflowTypedSinceEnd {
  /** The step that picked the session. */
  nodeId: string;
  hostId: string;
  hostLabel: string | null;
  backend: "native" | "tmux";
  sessionKey: string;
  sessionName: string | null;
  typedAt: string;
  /** What the typing was (`human-input.ts`); null when the host's agent does not say. */
  typedBy: { source: string; tag?: string; origin?: string } | null;
  /** The pass of the repeat group whose pick took the session; 0 or absent outside one. */
  pass?: number;
}

/** A session an open run holds in which a person typed, so that the run types nothing more there. */
export interface WorkflowStoppedLease {
  leaseId: string;
  /** The step that picked the session. */
  nodeId: string;
  hostId: string;
  hostLabel: string | null;
  backend: "native" | "tmux";
  sessionKey: string;
  sessionName: string | null;
  intervenedAt: string;
  /** What the typing was (`human-input.ts`); null when the host's agent does not say. */
  intervenedBy: { source: string; tag?: string; origin?: string } | null;
  /** The pass of the repeat group whose pick took the session; 0 or absent outside one. */
  pass?: number;
}

export interface WorkflowRunDetail extends WorkflowRunView {
  /** Read through a team share: the team and level that let the reader in (`share-access.ts`). Absent otherwise. */
  sharing?: ListSharing;
  /** Read through a team share: whether the reader started this run, which is all a member may cancel. Absent otherwise. */
  startedByYou?: boolean;
  inputs: Record<string, string | number | boolean>;
  steps: WorkflowStepView[];
  /** The run's own definition once a person changed it; null means its version's. */
  definition: WorkflowDefinition | null;
  changes: WorkflowRunChange[];
  /** What its AI decision steps reported they cost, in US dollars, every pass; null when none did, absent on an older API. */
  judgeCostUsd?: number | null;
  /** Whether the answers that sum is of ran with an API key, as their CLI said; null when not known, absent on an older API. */
  judgeApiKey?: "none" | "key" | "mixed" | null;
  /** What its commands said they cost (`report: true`), apart from `judgeCostUsd`; null when none did, absent on an older API. */
  commandCostUsd?: number | null;
  /** What its `agent.run` steps cost, apart from the other two; null when none said, absent on an older API. */
  agentRunCostUsd?: number | null;
  /** True while it waits only because its workflow is switched off; absent on an older API. */
  held?: boolean;
  /** The held sessions a person typed into; empty for a read-only key, absent on an older API. */
  stopped?: WorkflowStoppedLease[];
  /** The sessions of an ended run a person typed into; empty for a read-only key, absent on an older API. */
  typedSinceEnd?: WorkflowTypedSinceEnd[];
  /** The runs that continue this one, newest first. */
  continuedBy?: Array<{ id: string; nodeId: string; status: WorkflowRunStatus; createdAt: string }>;
}

/** A change to a step still ahead in a run, as `POST /workflows/runs/:runId/edits` takes it. */
export type WorkflowRunEdit =
  | { action: "update"; nodeId: string; node: Omit<WorkflowNode, "id" | "position"> }
  | { action: "delete"; nodeId: string }
  | { action: "insert"; nodeId: string; position: "before" | "after"; node: Omit<WorkflowNode, "id" | "position"> };

/** An answer an approval offers, as its author wrote it. */
export interface ApprovalOption {
  id: string;
  label: string;
  labels?: Record<string, string>;
  /** Permissions choosing it attaches to the run's lease on a session; only a person on the page chooses it. */
  grants?: string[];
}

/** The session an approval's grants go to: the one the run holds a lease on. */
export interface GrantSessionView {
  hostId: string;
  hostLabel: string;
  backend: "tmux" | "native";
  sessionKey: string;
  sessionName: string;
}

/** A question a run is waiting on: `start` asks whether it may begin, `step` is an approval node. */
export interface WorkflowApprovalView {
  stepId: string;
  runId: string;
  workflowId: string;
  workflowName: string | null;
  nodeId: string;
  kind: "start" | "step";
  title: string;
  message: string;
  /** Each option's `label`, and its `labels` by language when the author wrote them. */
  options: ApprovalOption[];
  /** The title and message in the author's other languages. */
  localized?: Record<string, { title?: string; message?: string }>;
  /** On a start approval, what wants to start the run (`webhook`, `event`, …). */
  trigger?: string;
  /** Where an answer's grants go, when any answer grants something and the run holds a lease there. */
  grantsTo?: GrantSessionView;
  ownerName: string;
  createdAt: string;
  /** When it stops waiting: with `timeLimit` it then takes its `timeout` branch, otherwise it fails. */
  deadlineAt: string | null;
  /** The approval has its own time limit: nobody answering by `deadlineAt` sends the run on without an answer. */
  timeLimit?: true;
  /** Reminders sent so far, of how many it sends at most. */
  reminders?: ApprovalRemindersView;
  /** Short lines from earlier steps, filled when it opened; absent when it lists none, and from a read-tier key. */
  facts?: ApprovalFact[];
}

export interface ApprovalRemindersView {
  sent: number;
  of: number;
}

export interface WebhookCredentials {
  url: string;
  token: string;
  secret: string | null;
}

/** A trace and what it was of: the saved version (null for a draft) and the past run its outputs came from. */
export interface TraceView extends TraceResult {
  workflow: { id: string; name: string; version: number | null };
  from: { runId: string; workflowId: string; version: number; status: string; createdAt: string } | null;
}
