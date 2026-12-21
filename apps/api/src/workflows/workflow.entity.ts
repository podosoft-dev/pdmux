import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

import type { DryRunFiles } from "./dry-run-files";
import type { IssueClaim } from "./issue-move.entity";
import type { StepHookNote } from "@pdmux/core";
import { WELL_FORMED_JSON, WELL_FORMED_TEXT } from "../common/text-cut";

/**
 * A workflow: who owns it, whether it runs, and which version is current.
 *
 * ⚠ IT RUNS AS ITS OWNER. Every step re-reads the owner's authority in the
 * organization; whoever pressed "run" or sent the webhook lends nothing.
 *
 * ⚠ THE WEBHOOK TOKEN IS STORED AS A HASH. The URL is shown once when it is made; a
 * database read must not be enough to start somebody's workflow. The signing secret
 * has to be read back to check a signature, so it is encrypted instead.
 */
@Entity("workflows")
@Index("IDX_workflows_organization", ["organizationId"])
export class Workflow {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 128 })
  ownerId!: string;

  @Column({ type: "varchar", length: 255 })
  ownerName!: string;

  @Column({ type: "varchar", length: 120 })
  name!: string;

  @Column({ type: "text", nullable: true })
  description!: string | null;

  @Column({ type: "boolean", default: true })
  enabled!: boolean;

  /** When it was last switched on (`enabledAtAfter`); kept while it is off, null when it never was on. */
  @Column({ type: "timestamptz", nullable: true })
  enabledAt!: Date | null;

  @Column({ type: "varchar", length: 24 })
  triggerType!: string;

  @Column({ type: "integer" })
  currentVersion!: number;

  @Index("IDX_workflows_webhook_token", { unique: true })
  @Column({ type: "varchar", length: 64, nullable: true })
  webhookTokenHash!: string | null;

  @Column({ type: "text", nullable: true })
  webhookSecret!: string | null;

  /**
   * The API key that made or last replaced the webhook's address; null when a person did, and for an address from before this was
   * written down. Written with the address, in one statement: the two never tell of different callers. The key may be gone since.
   */
  @Column({ type: "varchar", length: 64, nullable: true })
  webhookKeyId!: string | null;

  /** When it was switched off; null while it is on (`workflow-pause.ts`). A run that waited then does not start. */
  @Column({ type: "timestamptz", nullable: true })
  pausedAt!: Date | null;

  /** Why it switched itself off: text a run carried, for a person to read and for nothing else. */
  @Column({ type: "varchar", length: 500, nullable: true })
  pauseReason!: string | null;

  /** The run whose end switched it off; null when a person did. The run may have been swept since. */
  @Column({ type: "uuid", nullable: true })
  pausedByRunId!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}

/**
 * One saved definition. A run is pinned to the version it started with, so editing a
 * workflow never changes a run that is already going.
 */
@Entity("workflow_versions")
@Index("IDX_workflow_versions_workflow_version", ["workflowId", "version"], { unique: true })
export class WorkflowVersion {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @Column({ type: "integer" })
  version!: number;

  /** The `pdmux.workflow/v1` JSON as saved. */
  @Column({ type: "text" })
  definition!: string;

  /** The fleet administrator who saved a version with `allowBypass`; null otherwise. */
  @Column({ type: "varchar", length: 128, nullable: true })
  allowBypassSetById!: string | null;

  @Column({ type: "varchar", length: 128 })
  createdById!: string;

  @Column({ type: "varchar", length: 255 })
  createdByName!: string;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}

/**
 * `handed-over`: a hand-over step ended the run for a person to take on. Neither a success nor a
 * failure: its sessions were given back as they were, and a clean-up runs only where its `when` names this end.
 */
export type WorkflowRunStatus = "pending" | "queued" | "running" | "paused" | "needs-attention" | "succeeded" | "failed" | "cancelled" | "handed-over";

/** What a person did to a run, as the run keeps it: ids and setting names, never a value. */
export interface WorkflowRunChange {
  at: string;
  byId: string;
  byName: string;
  action: "update" | "delete" | "insert" | "pause" | "resume" | "retry" | "skip" | "continue" | "cancel" | "start-now" | "acknowledge";
  /** The run's revision the change made. */
  revision: number;
  nodeId?: string;
  /** The step an insert put in, beside `nodeId`. */
  newNodeId?: string;
  position?: "before" | "after";
  /** Which settings an update or an insert set (`config.text`), never what to. */
  fields?: string[];
  /** `start-now`: the runs that were ahead in the lock group, which it did not wait for. */
  aheadRunIds?: string[];
  /** `skip`: the branch the person chose in the step's place; absent when the run went on by the step's `success` edges. */
  branch?: string;
  /** `retry`: the attempt it began, 0 for the first, so the step's own retries are counted from there (`settledAttempts`). Absent in older runs. */
  attempt?: number;
  /** `retry`, `acknowledge`: the pass of the step `nodeId` in its repeat group; absent outside one. */
  pass?: number;
  /** `acknowledge`: the typing the person saw, up to which the run may go on (`acknowledgedUpTo`); `nodeId` is the pick. */
  seen?: string;
  /** A retry, a skip or a continued start of a failed run: the typing into its sessions the person had read, by the pick of each session. */
  typed?: Array<{ nodeId: string; seen: string; pass?: number }>;
  /** A cancel that interrupted the AI CLIs: what each session the run held answered. */
  interrupts?: WorkflowRunInterrupt[];
}

/**
 * What a cancel's interrupt did in one session the run held. `outcome` is `ok` (the turn
 * stopped, or there was none), the agent's code (`INTERRUPT_NO_EFFECT`, `NOT_AI_CLI`),
 * why nothing was sent (`AGENT_TOO_OLD`, `HOST_OFFLINE`, `SESSION_LEASED`), or `TIMEOUT`.
 */
export interface WorkflowRunInterrupt {
  hostId: string;
  sessionKey: string;
  outcome: string;
}
/**
 * A run's clean-up (the workflow's `cleanup.start` graph): `none` when none ran, `running`,
 * then how it ended. `cancelled`: a person stopped it.
 */
export type WorkflowCleanupStatus = "none" | "running" | "succeeded" | "failed" | "cancelled" | "timed-out";

/** What started a run. `continue`: a person continued an ended run from one of its steps. */
export type WorkflowTrigger = "manual" | "schedule" | "webhook" | "event" | "continue";

/**
 * One run. `revision` moves with every change of state, so two loops that both saw
 * revision n cannot both act on it, and each change queues its own `advance` job.
 */
@Entity("workflow_runs")
@Index("IDX_workflow_runs_delivery", ["workflowId", "deliveryId"], { unique: true })
@Index("IDX_workflow_runs_organization_status", ["organizationId", "status"])
@Index("IDX_workflow_runs_owner_status", ["ownerId", "status"])
@Index("IDX_workflow_runs_status_created", ["status", "createdAt"])
@Index("IDX_workflow_runs_subject", ["organizationId", "subjectKey"])
@Index("IDX_workflow_runs_check_only", ["organizationId", "checkOnly", "createdAt"])
@Index("IDX_workflow_runs_lock_group", ["organizationId", "lockGroup"], { where: '"lockGroup" IS NOT NULL' })
@Index("IDX_workflow_runs_start_untold", ["startDueAt"], { where: '"startDueAt" IS NOT NULL AND "startToldAt" IS NULL' })
@Index("IDX_workflow_runs_only_node", ["workflowId"], { unique: true, where: `"onlyNodeId" IS NOT NULL AND "status" IN ('pending', 'queued', 'running', 'paused', 'needs-attention')` })
export class WorkflowRun {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @Column({ type: "uuid" })
  versionId!: string;

  @ManyToOne(() => WorkflowVersion, { onDelete: "CASCADE" })
  @JoinColumn({ name: "versionId" })
  versionRow?: WorkflowVersion;

  @Column({ type: "integer" })
  version!: number;

  @Column({ type: "varchar", length: 128 })
  ownerId!: string;

  @Column({ type: "varchar", length: 255 })
  ownerName!: string;

  /** The owner's authority when the run started; a step stops if it is lower now. */
  @Column({ type: "varchar", length: 8, nullable: true })
  ownerTier!: "read" | "operate" | "admin" | null;

  @Column({ type: "varchar", length: 16 })
  trigger!: WorkflowTrigger;

  /** The webhook's delivery id or the schedule's firing: the same one never makes two runs. */
  @Column({ type: "varchar", length: 160, nullable: true })
  deliveryId!: string | null;

  @Column({ type: "varchar", length: 20 })
  status!: WorkflowRunStatus;

  @Column({ type: "integer" })
  revision!: number;

  @Column({ type: "jsonb", transformer: WELL_FORMED_JSON })
  inputs!: Record<string, string | number | boolean>;

  /**
   * The run's own graph after block expansion or a change to a step still ahead.
   * Null means its version's graph. The workflow and its other runs stay as saved.
   */
  @Column({ type: "text", nullable: true })
  definition!: string | null;

  /** Who changed the run and how, oldest first (`WorkflowRunChange`). */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  changes!: WorkflowRunChange[] | null;

  /** What the trigger carried: a webhook's body (at most 64 KiB), a schedule's time. */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  triggerData!: Record<string, unknown> | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  code!: string | null;

  @Column({ type: "varchar", length: 512, nullable: true })
  message!: string | null;

  @Column({ type: "varchar", length: 128, nullable: true })
  startedById!: string | null;

  @Column({ type: "varchar", length: 255, nullable: true })
  startedByName!: string | null;

  /**
   * The API key whose call started this run, or which made the address of the webhook that did (`Workflow.webhookKeyId`); null when a
   * person or another trigger started it.
   * A key allowed to approve is refused on a run it started (`WorkflowsService.decide`).
   */
  @Column({ type: "varchar", length: 64, nullable: true })
  startedViaKeyId!: string | null;

  /**
   * The ended run this one continues, and the node it continued from; null for a run that
   * continues none. The earlier run is not changed: its screen finds this run by this column.
   */
  @Column({ type: "uuid", nullable: true })
  continuedFromRunId!: string | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  continuedFromNodeId!: string | null;

  /**
   * The issue this run is about (`RunSubject`): set by the first `issue.find` that finds one or the
   * first `issue.get` that reads one, or when the run is started; a run that continues another
   * inherits it. Null until then, and for a run that never touches an issue.
   */
  @Column({ type: "varchar", length: 200, nullable: true, transformer: WELL_FORMED_TEXT })
  subjectKey!: string | null;

  @Column({ type: "varchar", length: 2048, nullable: true, transformer: WELL_FORMED_TEXT })
  subjectUrl!: string | null;

  /**
   * Taking the issue started this workflow's count of tries at it again, because it had changed since
   * the last run about it ended (`issue.find`'s `skip.resetOnChange`): no older run counts. Written in
   * the one statement that writes `subjectKey`.
   */
  @Column({ type: "boolean", default: false })
  subjectReset!: boolean;

  /**
   * The clean-up that runs after the run ended failed, cancelled or handed over. The run's `status` is its
   * end and never changes for the clean-up; this says how the clean-up went.
   */
  @Column({ type: "varchar", length: 16, default: "none" })
  cleanupStatus!: WorkflowCleanupStatus;

  /** When a running clean-up is stopped as `timed-out`. */
  @Column({ type: "timestamptz", nullable: true })
  cleanupDeadlineAt!: Date | null;

  /**
   * A dry run: its steps that write to an outside service through pdmux record what they would
   * send and do not send it (`WorkflowEngine.outward`). Set when the run is recorded.
   *
   * ⚠ NEVER UPDATED (`update: false`): a run that turned real halfway would send the rest of what
   * its person started it not to send, and one that turned dry would hide what it already sent.
   * TypeORM leaves the column out of every update and save, so no edit, key or bug can move it.
   */
  @Column({ type: "boolean", default: false, update: false })
  dryRun!: boolean;

  /**
   * The issue files a dry run saves to a folder of its own when it was started so (`dry-run-files.ts`): `kept` while they may
   * be on a host, written when the run is recorded and so before any file is; `removed` once they are gone. Null for every
   * other run.
   */
  @Column({ type: "varchar", length: 8, nullable: true })
  dryRunFiles!: DryRunFiles | null;

  /**
   * The one node this run runs, with values put in for the steps before it (`node-run.ts`); null for a run of the workflow.
   * Set when the run is recorded and, like `dryRun`, left out of every update: such a run never goes on to another node.
   */
  @Column({ type: "varchar", length: 64, nullable: true, update: false })
  onlyNodeId!: string | null;

  /**
   * The run only checked: it succeeded, nobody asked for it by hand, nothing in it sent, changed or asked
   * (`runOnlyChecked` in `run-acts.ts`). Set once when the run ends. The lists hide such runs by default and
   * they are kept for their own, shorter time. Runs from before this column are `false`: they are not classed
   * afterwards, and keep the thirty days.
   */
  @Column({ type: "boolean", default: false })
  checkOnly!: boolean;

  /**
   * The lock group this run shares with other workflows' runs, from its version's `concurrency` when it was
   * recorded, and how it uses it. Null: no group.
   */
  @Column({ type: "varchar", length: 48, nullable: true })
  lockGroup!: string | null;

  @Column({ type: "varchar", length: 9, nullable: true })
  lockMode!: "exclusive" | "shared" | null;

  /** It stands in the group's line now. A run held back by anything else is not in line, so it blocks nobody. */
  @Column({ type: "boolean", default: false })
  lockWaiting!: boolean;

  /** When it first stood in line; kept when it leaves and comes back, so its place in the line is the same. */
  @Column({ type: "timestamptz", nullable: true })
  lockWaitSince!: Date | null;

  /**
   * Since when somebody is to hear that the run began: written before its first step that acts is made, or with the start a person
   * approved, and moved on by whoever makes up for a server that stopped meanwhile. Null before that, and on a run an older server began.
   */
  @Column({ type: "timestamptz", nullable: true })
  startDueAt!: Date | null;

  /** When they were told. A run says once that it began, whatever becomes of the step it began with. */
  @Column({ type: "timestamptz", nullable: true })
  startToldAt!: Date | null;

  /** When it last got in the line. How long it has waited for the group is counted from this: time out of the line is not. */
  @Column({ type: "timestamptz", nullable: true })
  lockLineSince!: Date | null;

  /** When it took the group. It holds the group from then until it, and its clean-up, has ended (`run-places.ts`). */
  @Column({ type: "timestamptz", nullable: true })
  lockTakenAt!: Date | null;

  /** When somebody was told that it waits long; told once. */
  @Column({ type: "timestamptz", nullable: true })
  lockNoticeAt!: Date | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  startedAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  finishedAt!: Date | null;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}

/**
 * Where an approval was answered, when it was not a person on the run's own pages: through a key,
 * over MCP or the REST API (`api`) (its id and the name its person gave it, never the key), or with
 * a notification's button, in a Telegram chat or on its link page.
 */
export type WorkflowDecisionVia =
  | { kind: "mcp" | "api"; keyId: string; keyName: string }
  | { kind: "telegram" }
  | { kind: "link" };

export type WorkflowStepStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "skipped" | "cancelled" | "needs-attention";
/** What a waiting or queued step is waiting for, so the right event wakes it. `untold`: on a repeat group that ended, until what its last pass left is told. */
export type WorkflowWakeKind = "session" | "pick" | "slot" | "dispatch" | "exec" | "job" | "http" | "approval" | "time" | "group" | "untold" | "told";

/**
 * One node's execution in one run.
 *
 * ⚠ `running` IS HELD ONLY WHILE A LOOP EVALUATES IT. A step that waits — for a session,
 * an approval, a dispatch's answer, a command — is `waiting`, and whoever moves it on
 * first takes it to `running` with a conditional write; the second finds nothing to do.
 * `wakes` counts the times somebody asked for it to be looked at, so a wake that lands
 * while it is being looked at is not lost.
 */
@Entity("workflow_steps")
@Index("IDX_workflow_steps_run_node_pass", ["runId", "nodeId", "pass"], { unique: true })
@Index("IDX_workflow_steps_wake", ["status", "wakeKind", "wakeKey"])
@Index("IDX_workflow_steps_dispatch", ["dispatchId"])
export class WorkflowStep {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ type: "uuid" })
  runId!: string;

  @ManyToOne(() => WorkflowRun, { onDelete: "CASCADE" })
  @JoinColumn({ name: "runId" })
  run?: WorkflowRun;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 64 })
  nodeId!: string;

  @Column({ type: "varchar", length: 24 })
  nodeType!: string;

  @Column({ type: "varchar", length: 20 })
  status!: WorkflowStepStatus;

  /** Retries so far. */
  @Column({ type: "integer" })
  attempt!: number;

  @Column({ type: "integer" })
  wakes!: number;

  @Column({ type: "varchar", length: 64, nullable: true })
  branch!: string | null;

  /** ⚠ WHAT A STEP KEPT FROM OUTSIDE: written through `WELL_FORMED_JSON`, which `jsonb` needs (no NUL, no lone surrogate). */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  output!: Record<string, unknown> | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  code!: string | null;

  @Column({ type: "varchar", length: 512, nullable: true })
  message!: string | null;

  @Column({ type: "uuid", nullable: true })
  hostId!: string | null;

  @Column({ type: "varchar", length: 16, nullable: true })
  wakeKind!: WorkflowWakeKind | null;

  /** The host, organization or resource family the wake is keyed by. */
  @Column({ type: "varchar", length: 160, nullable: true })
  wakeKey!: string | null;

  @Column({ type: "timestamptz", nullable: true })
  deadlineAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  wakeAt!: Date | null;

  /** The session dispatch or command this step sent, recorded BEFORE it is sent. */
  @Column({ type: "uuid", nullable: true })
  dispatchId!: string | null;

  /**
   * An approval's answer; the step reads it on its next look. `via` names the MCP key when a
   * key decided rather than a person on the page (or a notification button).
   */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  decision!: { option: string; byId: string; byName: string; at: string; via?: WorkflowDecisionVia } | null;

  /**
   * On a step this run took over from the run it continues, without running it: that run's id. In a run of one node
   * (`WorkflowRun.onlyNodeId`) the run a value came from, and the run's own id on a value a person gave by hand.
   */
  @Column({ type: "uuid", nullable: true })
  carriedFromRunId!: string | null;

  /** A step of the clean-up, which runs after the run has ended, not of the run's main graph. */
  @Column({ type: "boolean", default: false })
  cleanup!: boolean;

  /**
   * What the step fell back on because its host's AI CLI lacked some of pdmux's hooks, taken as
   * it began (`stepHookNote`, docs/AUTOMATION.md section 2.2), with the host it looked at. Null
   * for every other step. Apart from `output`, which is the step's result: nothing here changes it.
   */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  hookNote!: (StepHookNote & { hostId: string }) | null;

  /**
   * The pass of its repeat group this step ran in, from 1; 0 for a step of the run itself. A
   * group's step has a row per pass, and none is overwritten.
   */
  @Column({ type: "integer", default: 0 })
  pass!: number;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  startedAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  finishedAt!: Date | null;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}

/**
 * What a notify step with a key remembers (`notify-hold.ts`): when the key last sent and how many
 * notifications it held back since. One row per workflow and key, removed with the workflow. The key
 * is the rendered text, never logged or audited.
 */
@Entity("workflow_notify_memory")
export class WorkflowNotifyMemory {
  @PrimaryColumn({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @PrimaryColumn({ type: "varchar", length: 200 })
  key!: string;

  @Column({ type: "timestamptz" })
  lastSentAt!: Date;

  /** When the key stops holding: the last send plus the interval that send asked for. A key is only pushed out of a full list after this. */
  @Column({ type: "timestamptz" })
  holdUntil!: Date;

  @Column({ type: "integer", default: 0 })
  held!: number;
}

/** How this workflow's runs about an issue ended, counted from the runs that are gone. */
export interface FoldedTries {
  succeeded: number;
  failed: number;
  cancelled: number;
  "handed-over": number;
  /** ISO 8601: the last of those ends, and the same with the clean-up after it. */
  lastEndAt: string | null;
  lastWriteAt: string | null;
  /** A reset already folded, so a run that expires later but started earlier cannot add its try back. */
  reset?: { createdAt: string; id: string };
}

/**
 * What a workflow remembers of one issue (`workflow-issues.ts`): the values `subject.set` wrote. It outlives the runs and goes with
 * the workflow. ⚠ THE VALUES MAY BE STRANGERS' WORDS: never logged or audited.
 */
@Entity("workflow_issues")
@Index("IDX_workflow_issues_claimed", ["organizationId", "subjectKey"], { unique: true, where: '"claimRunId" IS NOT NULL' })
@Index("IDX_workflow_issues_give_back", ["giveBackDueAt"], { where: '"giveBackDueAt" IS NOT NULL' })
@Index("IDX_workflow_issues_touched", ["workflowId", "updatedAt"])
export class WorkflowIssueRecord {
  @PrimaryColumn({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @PrimaryColumn({ type: "varchar", length: 200, transformer: WELL_FORMED_TEXT })
  subjectKey!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 2048, nullable: true, transformer: WELL_FORMED_TEXT })
  subjectUrl!: string | null;

  @Column({ type: "jsonb", default: () => "'{}'", transformer: WELL_FORMED_JSON })
  state!: Record<string, string>;

  @Column({ type: "varchar", length: 32, nullable: true })
  stage!: string | null;

  @Column({ type: "timestamptz", nullable: true })
  stageSeenAt!: Date | null;

  @Column({ type: "uuid", nullable: true })
  claimRunId!: string | null;

  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  claim!: IssueClaim | null;

  @Column({ type: "timestamptz", nullable: true })
  ownWriteAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  giveBackDueAt!: Date | null;

  @Column({ type: "integer", default: 0 })
  giveBackTries!: number;

  @Column({ type: "varchar", length: 64, nullable: true })
  giveBackCode!: string | null;

  @Column({ type: "timestamptz", nullable: true })
  seenCommentAt!: Date | null;

  @Column({ type: "varchar", length: 100, nullable: true, transformer: WELL_FORMED_TEXT })
  seenCommentId!: string | null;

  /** Null until a run about the issue was removed for its age. */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  tries!: FoldedTries | null;

  /** When a person had the tries forgotten: a run that ended before this is no try. */
  @Column({ type: "timestamptz", nullable: true })
  triesFrom!: Date | null;

  /** Goes up with every write, which names the one it read: two at the same moment cannot both win. */
  @Column({ type: "integer", default: 0 })
  revision!: number;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}

/**
 * What an AI conversation had cost in total when the workflow last heard of it (`cost-marks.ts`): the next total of it counts
 * only what is above this. One row per workflow and conversation, removed with the workflow.
 */
@Entity("workflow_cost_marks")
@Index("IDX_workflow_cost_marks_reported", ["reportedAt"])
export class WorkflowCostMark {
  @PrimaryColumn({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @PrimaryColumn({ type: "uuid" })
  conversationId!: string;

  /** US dollars, the CLI's own estimate. Never moves down. */
  @Column({ type: "double precision" })
  totalCostUsd!: number;

  @Column({ type: "timestamptz" })
  reportedAt!: Date;
}
