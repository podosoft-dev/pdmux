import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { grantRefused, runNotFinished } from "./approval-access";
import { approvalOpening } from "./approval-named";
import { In, IsNull, LessThan, LessThanOrEqual, MoreThan, Not, type EntityManager, type FindOptionsWhere, type QueryDeepPartialEntity, type Repository, type UpdateResult } from "typeorm";
import { personAnswerOutput } from "./person-answer";
import { viewClock } from "../hosts/host-clock";
import { cliWords } from "./cli-words";
import { promptAdded, withAdded } from "./prompt-added";

import {
  AI_AWAY_WAIT_MS,
  aiNoneLeft,
  aiNameFor,
  aiNoneMessage,
  mayWaitForAi,
  aiStartBlocked,
  answersOnly,
  answerKeys,
  applyRunEdit,
  APPROVAL_TIMEOUT_BRANCH,
  approvalTiming,
  CHECK_NOTE_TYPES,
  CLEANUP_ENTRY_TYPE,
  cleanRunTags,
  cleanupEntryOf,
  cleanupGraph,
  cleanupLimitMs,
  cleanSubject,
  reopenedSubject,
  cleanupNodeIds,
  cleanupRunsAfter,
  claimBranch,
  commandTextProblem,
  compareCondition,
  type ConditionOperator,
  dispatchTextProblem,
  emptySetting,
  type EmptySetting,
  exitTextOf,
  fieldOf,
  findBranch,
  localizedOf,
  renderNodeFields,
  type RenderedNode,
  connectionRequestUrl,
  continueCarriesStep,
  followedEdges,
  HANDOFF_TYPE,
  branchLeaves,
  hostInWorkflowScope,
  nextApprovalReminder,
  parseWorkflow,
  planRunContinue,
  renderTemplate,
  REPEAT_PASSES,
  REPEAT_TYPE,
  repeatBody,
  repeatFrontier,
  failuresDropped,
  repeatPasses,
  scheduleFills,
  resolveInputs,
  sessionNodeOf,
  startNeedsNote,
  approvalOptionGrants as optionGrants,
  startAsksNothing,
  stepHasStarted,
  TASK_NO_RESULT,
  TASK_WAIT_BRANCHES,
  TASK_NUDGE_DEFAULT,
  TASK_TIMEOUT_MS,
  TASK_TYPE,
  taskFormat,
  taskMaxBytes,
  taskNudges,
  taskInput,
  taskDetail,
  TASK_PATTERN_FLAGS,
  taskResultPath,
  taskTemplateValues,
  triggerOf,
  withInputDefaults,
  workflowFrontier,
  workflowGroup,
  type ApprovalReminders,
  type ContinuePlan,
  type ProgramCaps,
  type RunEdit,
  type RepeatEnd,
  type StepState,
  type TaskNoResult,
  type TaskReading,
  issueStateNames,
  issueStateValues,
  stateValueEntries,
  type TemplateContext,
  type WorkflowDefinition,
  type WorkflowIssue,
  type WorkflowNode,
  WORKFLOW_EVENT_SEVERITIES,
  WORKFLOW_TRIGGER_EVENTS,
  asksBeforeNothing,
  findOnlyLooks,
  waitBackground,
  ISSUE_GET_LIMITS,
  ISSUE_SKIP_LIMITS,
  type IssueSaved,
  type IssueSkipHeld,
  type RunSubject,
  ISSUE_RATE_LIMIT_WAIT_MAX_MS,
  CLAIM_STEP_OVERLAPS,
  claimRepoKey,
  type ClaimStage,
  cutText,
  ruleLooksAtRun,
  NOTIFY_KEY_MAX,
  execFirstLine,
  execOutcomes,
  execValue,
  matchExecOutcome,
  type ExecOutcome,
  type ExecPending,
  execPatternIssue,
  failureTaken,
  taskOutcomes,
  taskPatternIssue,
  textLength,
  stepFailureMessage,
  cleanupEntryOutput,
  triggerOutput,
  hookStepKind,
  readableOutput,
  stepHookNote,
  PICK_CLOSE_LEFT_HOURS,
  planAis,
  type AiOne,
  type AiPassed,
  type AiHosts,
  type AiPlan,
} from "@pdmux/core";
import type { DispatchKey, ExecContext, ExecResult, FsDir, FsFile, MuxActivity, SessionCheckResult } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { aiPlaces, aiUsers, type AiPlace, accountResource, type AutomationSlots, type PickLimit } from "../automation/automation-slots";
import { restAi, restingAis, restsFor, type AiRestCause } from "../automation/ai-rest";
import type { DispatchAction, DispatchBackend, DispatchTarget, LeaseTime, PauseHold, SessionDispatchService, LeaseAlong } from "../automation/session-dispatch.service";
import { agentConnecting, FLEET_PAUSED, isFinal, keptByPause, RUN_PAUSED, sessionKeyOf } from "../automation/session-dispatch.service";
import { MAY_BE_ANOTHER, SESSION_NOT_FOUND, creationTime, sameSession } from "../automation/same-session";
import { whyNotFree } from "../automation/session-pool";
import { interventionBasis } from "../automation/intervention";
import type { DispatchRequest, SessionDispatch } from "../automation/session-dispatch.entity";
import { shownPath } from "../common/text-cut";
import { claimAuditMetadata } from "../claims/claim-audit";
import type { ClaimOverlapView, ClaimSessionRef, ClaimView } from "../claims/claims.service";
import { AppException } from "../common/app-exception";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { hostAiFacts } from "../hosts/host-ai-facts";
import type { HostView } from "../hosts/host-view";
import type { LiveOutputs } from "../agents/live-output";
import { AGENT_RUN_GRACE_MS, agentRunCommand, agentRunWouldSend, hadConversation, HELD_BY_EARLIER, HOST_JOB_CAPACITY, leftConversation, promptFits, standsInLine, totalOfJob, waitsForEarlier, waitsForHost, type AgentRunCommand, type ResumedConversation } from "./agent-run";
import { AgentRunJobs, conversationBusy, dueNow, heldJob, JOB_LOST, JOB_START_FAILED, JOB_STEPS, jobHostKey, startsJob, type AgentRunDeps, type JobPlace } from "./agent-run-jobs";
import { sendOver, type ConnectionResponse } from "../http-connections/connection-send";
import { EgressError, type EgressResponse, type EgressSender } from "../http-connections/http-egress";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { issueTrackerClient, systemClock, TrackerFailure, TrackerMemory, type IssueChange, type IssueQuery, type IssueRead, type IssueTrackerClient, type TrackerClock } from "../issue-trackers";
import { ProductLogger } from "../logging/product-logger";
import type { NoticeSubject, ObservedNotice } from "../notifications/notice-subject";
import type { McpTier } from "../mcp/mcp-tier";
import { WorkflowIssueRecord } from "./workflow.entity";
import { canGiveBack, IssueReturns, markReturns, refuseIssueRetry, releaseReturned, RETURN_BUDGET } from "./issue-give-back";
import type {
  Workflow,
  WorkflowCleanupStatus,
  WorkflowNotifyMemory,
  WorkflowDecisionVia,
  WorkflowRun,
  WorkflowRunChange,
  WorkflowRunStatus,
  WorkflowStep,
  WorkflowStepStatus,
  WorkflowTrigger,
  WorkflowVersion,
  WorkflowWakeKind,
} from "./workflow.entity";
import { FILE_TRANSFER_CAPABILITY } from "@pdmux/protocol";
import { saveIssue, SaveSlots, saveSettings, type SaveContext, type SaveSettings } from "../issue-trackers/issue-save-step";
import { checkedFolder } from "../issue-trackers/issue-save";
import { plainRef } from "../issue-trackers/issue-detail";
import { SAVE_TIMEOUT_MESSAGE, transferWriter, type FileWriter, type SaveTransfers } from "../issue-trackers/issue-save-write";
import type { AiCliNotReady } from "../ai-cli-installs/ai-cli-readiness";
import { AGENT_TOO_OLD, agentAtLeast, agentFloorRelease, agentTooOldMessage, dispatchFloor } from "./agent-floor";
import { dryClaims, dryFileWriter, dryNotifier, dryJob, drySender, dryTags, dryTracker, NotSent, type AgentRunNotSent, type DryRunOptions, type RunClaims, type RunTags } from "./dry-run";
import { hostLast, HostTurns } from "./host-turns";
import { AccountUsage } from "./host-usage";
import { closedForAi, closeForAi, keptAi, passedOf, pickedAi, pickedAiOf, turnsApart, unfitFor, withProgram, type AiDirectory, type PickedAi } from "./pick-ai";
import { hostsInReach, orderCandidates, PickLook, poolAsk, poolStart, type HostInReach, type PickCandidate, type SeenSession } from "./pick-look";
import { readPrefer, type Preference } from "./pick-prefer";
import { CLOSED_ENDS, SessionCloser, noOpenedSession, noLongerThere, withoutEnd, type ReportedHost } from "./session-close";
import { openingHolder, SessionOpener, type Opened, type OpenerDeps, type RunSessions } from "./session-open";
import { chosenHost, choosesHost, HOST_CHOICES_NOTE, hostChoices, keptOffer, offerOf, onlyHost, type Offer } from "./judge-hosts";
import { lookAtHosts } from "./session-look";
import { needsInput, onlyLeadsToInput } from "./input-off";
import { filledChange } from "./issue-change";
import { CommentedIssues } from "./issue-commented";
import { IssueMoves } from "./issue-moves";
import { WorkflowIssueMove } from "./issue-move.entity";
import { StageSearch } from "./issue-stage-search";
import { acknowledgeReplies, findReopened } from "./issue-reopen";
import { ProjectWalk } from "./issue-projects";
import { peekAt } from "./issue-peek";
import { absoluteFolder, type HostFileRemover } from "../issue-trackers/issue-save-remove";
import { dryRunFolder, removeDryRunFolder, stillWriting, temporarySave, temporaryStep, temporaryWriter } from "./dry-run-files";
import { removeSavedOf, removesSaved, savedGone, SavedFilesLook } from "./saved-files";
import { enabledWindow, type EnabledWindow } from "./workflow-enabled";
import { expireRuns } from "./issue-retention";
import { changeOf, dryState, IssueMemoryFailure, StateFilter, WorkflowIssueMemory } from "./workflow-issues";
import { findFirst, QueueMemory, skipIsActive, skipRuleOf, SkipReport, subjectLockKey, type SkipRule } from "./issue-queue";
import { blockersOf, frontOfLine, groupFree, groupOfRun, groupsInLine, groupUseOf, lockOf, NO_RUN, noRoomRefusal, startInGroup, startPastLine, waitingSince } from "./run-groups";
import { assertNodeRunHost, busyOr, recordNodeRun, type PutIn } from "./node-run";
import { laterSend, SENDS_FROM, stepSend, type TurnSend } from "./last-send";
import { skipBranch } from "./skip-branch";
import { phaseOf } from "./step-phase";
import { acknowledgedUpTo, heldNow, heldPicks, lastPick, leasesToRelease, passRowOf, pickedSession, pickOfLease, pickRowOf, releasedLeases, stoppedLease, stoppedLeases, takenAt, unseenTyping, workedInAnother, type SeenTyping, type StoppedLease, type TypedSinceEnd } from "./run-leases";
import { noPlace, noPlaceRefusal, ownerFull, ownerOpen, placeHolders, takePlace, type StartLimits } from "./run-places";
import { firingId, firingOf, hadBefore, NoRoom, readyForNext, recordIfRoom } from "./schedule-fill";
import { drainEndOf, drainRefusal, NEVER_DRAINED, NOT_DRAINING, type DrainState, type DrainSwitch } from "./drain-switch";
import { leaveLines } from "./workflow-drain";
import { leaveHeldLines, pauseReason, pausesAfter, switchOff, wakeable } from "./workflow-pause";
import { hasActed, nodeActs, noticeHoldOf, runOnlyChecked } from "./run-acts";
import type { PatternEvaluator, PatternVerdict } from "./pattern-evaluator";
import { claimNotice, NOTIFY_KEYS_MAX, sweepNoticeMemory, type NoticeClaim } from "./notify-hold";
import { sentBody } from "./notify-body";
import { checkFailure, checkFloor, checkLimitMs, checkOutcome, checkRequest, checkRules } from "./session-check-step";
import type { SessionCheckRequest } from "../agents/agent-check.service";
import { attemptContext, RETRYABLE, type EarlierRuns } from "./attempt-cause";
import { keptExecAttempts, launchedOutput, withExecKept } from "./exec-attempts";
import { conversationTotal, execReportOutput, withGrowth, withJobGrowth, type ExecReport } from "./exec-report";
import { countingTotal, sweepCostMarks } from "./cost-marks";
import { keptLost, lostOutput, type LostReason } from "./exec-lost";
import { auditedCall, commandOutput, endedPendingCall, keptPending, lastAlikeCall, lostUnsettled, nextPendingCall, nextUnsentCall, settledAttempts, unreadOutput, withPendingKept } from "./exec-pending";
import { CODEX, codexJudgeExec, codexJudgeStdin, readCodexVerdict } from "./codex-judge";
import { askedBefore, ASKS_NEXT_AI, chooseOnHost, markedNext, restsAi, withAiSettings } from "./step-ai";
import { keptAttempts, nextAttemptOutput, nextOutput, withLateAnswer, withLateCost } from "./judge-attempts";
import { signInOutput } from "./judge-login";
import { askOnOutput, countVote, keptVotes } from "./judge-votes";
import { JUDGE_DEFAULT_COMMAND, JUDGE_DEFAULT_TIMEOUT_SEC, JUDGE_SEALED, judgeArgs, judgeStdin, readSealedVerdict, readVerdict, type JudgeChoice } from "./judge";
import { PROMPT_SENDS, STOP_TIMEOUT_MS, stopAgent, stopSendsNext, type StopPort } from "./agent-stop";
import { backgroundHold, backgroundShownChanged, heldBackground, waitTimeoutMessage } from "./background-hold";
import { goesOn, stands, stoodSince } from "./pause-stand";
import { refusedBusy, resendLook, resendMark, resendOf, type Resend, type WaitedTurn } from "./resend";
import { letJudgeGo } from "./judge-let-go";
import { storeAnswer } from "./store-answer";
import { ASK_UNSEEN_MARK, ASK_UNSEEN_MS, deskState, judgeUnsent, keepStepLimit, withQuestions, type AskGate, type DeskPort } from "./ask-desk";
import { judgeExec, readDecision } from "./ask-decide";

/** A run's arrival: a webhook delivery, a schedule's firing, a manual start. Deduplicated by delivery id. */
export const FLOW_START_JOB = "pdmux.flow.start";
/** A run's next move after a step settled. Deduplicated by `run:<id>:rev:<n>`. */
export const FLOW_ADVANCE_JOB = "pdmux.flow.advance";
/** One look at one step. Deduplicated by `step:<id>:try:<n>`. */
export const FLOW_STEP_JOB = "pdmux.flow.step";
/** The minute schedule that recovers lost wakeups, renews leases and prunes old runs. */
export const FLOW_SWEEP_JOB = "pdmux.flow.sweep";
/** One try at removing the files an ended run saved to hosts. Deduplicated by `run:<id>:saved:<n>`. */
export const FLOW_SAVED_JOB = "pdmux.flow.saved";
/** Ends the sessions a run opened itself, or leaves them to who uses them (`session-close.ts`). */
export const FLOW_SESSIONS_JOB = "pdmux.flow.sessions";
/** How often `FLOW_SWEEP_JOB` runs. */
export const SWEEP_MS = 60_000;

/** Runs one owner may have going at once in an organization that set no limit of its own (`workflowRunsPerOwner`); more wait in line. */
export const OWNER_RUN_CAP = FLEET_SETTING_DEFAULTS.workflowRunsPerOwner;

/** Why a queued run waits and does not start (`queueReasons`). The numbers are what a person may be told. */
export type QueueReason =
  | { code: "WORKFLOWS_OFF" }
  /** The server drains (`workflow-drain.ts`): it starts when an administrator ends that. */
  | { code: "DRAINING" }
  | { code: "OWNER_LIMIT"; limit: number; open: number }
  | { code: "WORKFLOW_LIMIT"; limit: number; open: number };
/** A host's command slots for workflow steps; at most the agent's own `execSlots`. */
export const HOST_EXEC_CAPACITY = 2;
/** Where a step stands in line for a place: who came first goes first, and two of one moment by their ids. */
type PlaceInLine = Pick<WorkflowStep, "id" | "createdAt">;
const inOrder = (a: PlaceInLine, b: PlaceInLine): number => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : Number(a.id > b.id));
/** The places `family` by name: a host's for commands (`host:<id>:exec`) or for jobs (`jobFamily`). */
const placesOf = (family: string): string[] => Array.from({ length: family.endsWith(":job") ? HOST_JOB_CAPACITY : HOST_EXEC_CAPACITY }, (_, index) => `${family}#${index}`);
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** How many check-only runs one sweep pass removes, and how many passes an organization gets in a sweep. */
const QUIET_SWEEP_SLICE = 1_000;
const QUIET_SWEEP_PASSES = 20;
/** How many ended dry runs one sweep looks at whose issue files are still on a host. */
const DRY_FILES_SLICE = 50;
/** How often, and how far apart, a late answer's cost waits for a step that is being worked on (`addLateCost`). */
const LATE_COST_TRIES = 50;
const LATE_COST_WAIT_MS = 100;
/** After that, in the background, ten times as far apart, for as long as it takes the sweep to free a step whose loop died, and more. */
const LATE_COST_LONG_TRIES = 600;
/** How often a command's answer is written against the row as it was read, before it is written whatever moved (`writeAnswer`). */
const ANSWER_TRIES = 10;
const MISSED_WAKE_MS = 60_000;
/** How long a step waits for a notice to be handed over, and after how long one that was not is another's to tell: longer, and by enough. */
const NOTICE_WAIT_MS = 5_000;
const NOTICE_LATE_MS = 15_000;
/** A run's `updatedAt` as it is: that its start was told does not move the run, and the sweep goes by when it last moved. */
const UNMOVED = (): string => '"updatedAt"';
/** A loop that took a step and never put it down died with it. */
const STALE_RUNNING_MS = 2 * 60_000;
const WATCHED_WAIT_MS = 5 * 60_000;
const PICK_TIMEOUT_MS = 30 * 60_000;
const WAIT_TIMEOUT_MS = 30 * 60_000;
const APPROVAL_TIMEOUT_MS = 7 * 24 * 60 * 60_000;
const LOAD_GATE_TIMEOUT_MS = 15 * 60_000;
const LOAD_RECHECK_MS = 30_000;
const EXEC_TIMEOUT_MS = 120_000;
/** Past the agent's own deadline and the server's grace, after which a command's fate is unknown. */
const EXEC_GRACE_MS = 60_000;
/** How long the command of `node` may run, a judge's CLI included, as its host is told. */
function commandLimitMs({ type, config }: Pick<WorkflowNode, "type" | "config">): number {
  if (type === "agent.judge") return (typeof config.timeoutSec === "number" ? config.timeoutSec : JUDGE_DEFAULT_TIMEOUT_SEC) * 1000;
  return typeof config.execTimeoutMs === "number" ? config.execTimeoutMs : EXEC_TIMEOUT_MS;
}
/** Past a check's own limit before nobody answering counts: the server's wait is 5 s past it. */
const CHECK_GRACE_MS = 30_000;
const LEASE_TTL_MS = 30 * 60_000;
/** A pick writes down the session it took within milliseconds. A lease that no step names after this long is one a stopped server left. */
const LOST_LEASE_MS = 10_000;
/** How many runs are woken at once when the server's drain ends (`wakeHeld`). */
const HELD_WOKEN = 100;
/** How long one start of a run may be taking its sessions back before another may try (`takeSessionsBack`). */
const TAKE_BACK_MS = 60_000;
const AUTO_RETRY_ATTEMPTS = 3;
const AUTO_RETRY_DELAY_MS = 5_000;
/** How soon a step looks again at a host whose agent has connected and not yet said what it can do. */
const CONNECTING_RECHECK_MS = 1_000;
/** What a step keeps of a command's output, from the end. */
const OUTPUT_TAIL = 16 * 1024;
const SCREEN_LINES = 200;
/** How much of a trusted folder's path a start's record and audit row keep (`shownPath`), in characters (code points). */
const TRUSTED_FOLDER_SHOWN = 512;

/**
 * What an agent.start in a mode that asks before nothing lets its agent answer for the owner.
 * The owner's allowBypass, checked before, is also the consent to accept the CLI's own
 * first-time warning about the mode on a host that never saw it, and its question about
 * trusting the folder the step named; an agent older than 0.1.48 ignores both and stops at the
 * first. `held`: the folder had an empty part, so its question is left to a person.
 *
 * ⚠ A DRY RUN ANSWERS NEITHER. Both answers stay on the host for good, outside the run. It asks
 * the agent to judge them as a run would and press nothing (`judgeStartQuestions`); an agent
 * that does not know the field stops at the first question, and the dry run says it could not
 * tell what a run would do.
 */
export function startConsents(dryRun: boolean, held: boolean): Pick<DispatchRequest, "acceptBypassWarning" | "acceptFolderTrust" | "judgeStartQuestions" | "folderTrustHeld"> {
  const note = held ? { folderTrustHeld: true } : {};
  if (dryRun) return { judgeStartQuestions: true, ...note };
  return held ? { acceptBypassWarning: true, ...note } : { acceptBypassWarning: true, acceptFolderTrust: true };
}

/**
 * What a dry run's start found its agent would do at the CLI's first start question, from what
 * the agent reported when it only judged (`judgeStartQuestions`): answer it (the folder, with
 * nothing that keeps it waiting; or the bypass warning), wait (with why), or nothing it could
 * tell, which is what an agent that does not know the field leaves.
 */
export function dryRunStartOf(row: Pick<SessionDispatch, "folderTrustFolder" | "folderTrustWhy" | "folderTrustDeclares" | "bypassWarningWouldAccept" | "request">): "would-answer" | "would-wait" | "could-not-tell" {
  const left = row.folderTrustWhy !== null || (row.folderTrustDeclares ?? []).length > 0;
  if (row.request?.folderTrustHeld === true && (row.folderTrustFolder !== null || left)) return "would-wait";
  if (row.folderTrustFolder !== null) return left ? "would-wait" : "would-answer";
  if (left) return "would-wait";
  return row.bypassWarningWouldAccept ? "would-answer" : "could-not-tell";
}
/**
 * An event-started run may lead to another this many times in a row (run A fails, its
 * `workflow.run.failed` starts B, B fails …); the next event in the chain starts nothing.
 */
export const EVENT_CHAIN_LIMIT = 3;
/**
 * Event-started runs one workflow may make in an hour. Past it events are dropped and
 * logged: a workflow that answers `session.waiting` by prompting the session it heard
 * about can cause its own next event, and nothing in a chain depth sees that loop.
 */
export const EVENT_RUNS_PER_HOUR = 30;
/** How long a request may take unless its node says otherwise, and the most it may say. */
const HTTP_TIMEOUT_MS = 30_000;
const HTTP_TIMEOUT_MAX_MS = 120_000;
/** Past the request's own timeout, after which its fate is unknown (the process may have died). */
const HTTP_GRACE_MS = 30_000;
/** How long one request of `node` may take. */
const requestLimitMs = ({ timeoutMs }: Pick<WorkflowNode, "timeoutMs">): number => Math.min(HTTP_TIMEOUT_MAX_MS, Math.max(1_000, timeoutMs ?? HTTP_TIMEOUT_MS));
/** What a step that saves is given beyond a read's time: downloads, then the transfer to the host. */
const ISSUE_SAVE_BUDGET_MS = 5 * 60_000;
/**
 * How long `node` may take at a tracker in all. A Jira status change is up to three calls and a comment a fourth: room for each, and for
 * the time a limited tracker asks the step to wait (at most once per call, 60 s in all). No call is sent after it. A step that saves also
 * downloads and writes: room for that on top, so the step's deadline does not fall in the middle of it.
 */
const issueLimitMs = (node: Pick<WorkflowNode, "timeoutMs" | "config">): number =>
  requestLimitMs(node) * 5 + HTTP_GRACE_MS + ISSUE_RATE_LIMIT_WAIT_MAX_MS + (isRecord(node.config.save) ? ISSUE_SAVE_BUDGET_MS : 0);
/** The most of a response read; the socket closes past it. */
export const HTTP_RESPONSE_MAX = 256 * 1024;
/** What a step keeps of a response that is not JSON, from the start. */
const HTTP_TEXT_KEPT = 16 * 1024;
/** Response headers a step keeps; the rest (cookies included) are dropped. */
const HTTP_HEADERS_KEPT = ["content-type", "content-length", "location", "etag", "last-modified", "retry-after", "x-request-id"] as const;

/**
 * `PATTERN_BUSY` says nothing was checked, so the step is tried again by the engine's own back-off;
 * `PATTERN_TIMEOUT` is a verdict about the pattern and this text, and trying it again takes the
 * same time again, so it never is.
 */
function patternRetry(code: string): Retry {
  return code === "PATTERN_BUSY" ? "auto" : "never";
}

const ACTIVE_STEP: readonly WorkflowStepStatus[] = ["queued", "running", "waiting"];
/** The `wakeKind` of a failed step nobody took (`failuresDropped`): until it is told, and from then on, so that it is told once (`tellDropped`). */
const FAILURE_UNTOLD = "untold";
const FAILURE_TOLD = "told";

/**
 * The agent's refusals of a start or prompt that by their code come before its first byte: the CLI
 * already running, a session that is not an empty shell or an idle CLI, a request it cannot carry
 * out. Every other refusal can come after a keystroke: the pane changed under the second Enter of
 * a prompt the CLI took late, which then runs.
 */
const REFUSED_BEFORE_TYPING = new Set([
  "ALREADY_RUNNING",
  "NOT_SHELL",
  "NOT_READY",
  "NOT_JUDGED",
  "SEND_EMPTY",
  "SEND_TOO_LONG",
  "SEND_MULTILINE_UNMARKED",
  "PROGRAM_NOT_STARTABLE",
  "DISPATCH_DISABLED",
  "DISPATCH_UNSUPPORTED",
  MAY_BE_ANOTHER,
]);

/**
 * Whether a start or prompt certainly typed nothing: it expired in the queue, the server refused
 * it before sending it, or the agent refused it before its first byte.
 */
function typedNothing(row: SessionDispatch): boolean {
  if (row.status === "expired") return true;
  return row.status === "refused" && (row.sentAt === null || REFUSED_BEFORE_TYPING.has(row.code ?? ""));
}
/** Page size of an issue queue snapshot. */
const SUBJECT_MEMORY_ROWS = 5_000;
const OPEN_RUN: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];
/**
 * Runs that hold their sessions: renewed by the sweeper until the run ends. A run that
 * continues another holds the sessions it took over from the moment it is made, so one
 * waiting for its start approval or for room holds them too; any other such run has none.
 */
export const HOLDING_RUN: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];
/** The most a cancel's interrupt waits on one session, from asking the host to its answer. */
export const CANCEL_INTERRUPT_MS = 10_000;
/** What the agent is given to see the CLI stop; less than the bound, so its answer arrives within it. */
const CANCEL_INTERRUPT_AGENT_MS = 8_000;
/** How often a person's word about a session is written again when the run moved on under it. */
const ACKNOWLEDGE_TRIES = 10;

function leaseNotHeld(): AppException {
  return new AppException("LEASE_NOT_FOUND", "This run does not hold that session", 409);
}

/** The newest changes a run keeps on its record; the audit log has every one. */
const CHANGES_KEPT = 200;
const FINAL_RUN: readonly WorkflowRunStatus[] = ["succeeded", "failed", "cancelled", "handed-over"];
/** How a clean-up's open steps are closed when it ends. */
const CLEANUP_CLOSE: Record<Exclude<WorkflowCleanupStatus, "none" | "running">, { code: string; message: string }> = {
  succeeded: { code: "CLEANUP_ENDED", message: "The clean-up ended before this step finished" },
  failed: { code: "CLEANUP_ENDED", message: "Another clean-up step failed before this one finished" },
  cancelled: { code: "CLEANUP_STOPPED", message: "A person stopped the clean-up" },
  "timed-out": { code: "CLEANUP_TIMED_OUT", message: "The clean-up ran out of time" },
};
const TIER_RANK: Record<McpTier, number> = { read: 0, operate: 1, admin: 2 };

/** What continuing a run from a step would do, as a person is asked to confirm it. */
export interface ContinuePreview {
  nodeId: string;
  nodeType: string;
  /** Node ids carried over with their outputs, not run again. */
  carried: string[];
  /** The chosen node and every node after it. */
  runs: string[];
  /** The chosen node types into a session or starts a program: the request needs `confirm`. */
  confirm: boolean;
  /** The session the chosen node works on, when it works on one. */
  session: { hostLabel: string | null; sessionName: string } | null;
}

/** Notifications, wired to PodoKit's notifier once it is in pdmux. Absent, a notify step is skipped. */
export interface WorkflowNotice {
  organizationId: string;
  ownerId: string;
  workflowId: string;
  runId: string;
  nodeId: string;
  title: string;
  message: string;
  level: "info" | "warning" | "error";
}

export interface WorkflowNotifier {
  notify(notice: WorkflowNotice): Promise<void>;
}

/**
 * Transitions people may want to hear about, as notifier events. Each call returns at
 * once: a notice is sent beside the transition and never holds it up or fails it.
 */
export interface WorkflowEvents {
  /** May return the work it does in the background, so a caller that needs the notice out before something else can wait for it. */
  /** `paused`: the run's end switched its workflow off (`pauseOn`). */
  run(run: WorkflowRun, status: WorkflowRunStatus, code: string | null, paused?: boolean): void | Promise<void>;
  stepFailed(run: WorkflowRun, step: WorkflowStep, code: string | null): void | Promise<void>;
  approval(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null): void;
  /** An approval still unanswered when its reminder came due: the same notice again, saying so. */
  reminded(run: WorkflowRun, step: WorkflowStep, output: Record<string, unknown> | null, reminder: ApprovalReminder): void;
  decided(run: WorkflowRun, step: WorkflowStep, option: string, by: { id: string; name: string }): void;
  /** A question of the coding CLI handed to a person while the step waits: told as an approval is (`ask-desk.ts`). */
  /** Once per question: `held.id` is the agent's id of the ask, or names the hold when the agent gives none. */
  question?(run: WorkflowRun, step: WorkflowStep, held: { id: string; kind: string }): void;
  /** A run that still waits for its lock group after its workflow's `noticeMinutes`; once per run. */
  groupWaiting?(run: WorkflowRun, group: string, waitedMs: number): void;
  issueNotGivenBack?(run: WorkflowRun, code: string, moveId: string): void | Promise<void>;
}

/** Which reminder this is (`n` of `of`) and how long the approval has waited. */
export interface ApprovalReminder {
  n: number;
  of: number;
  waitedMs: number;
}

/** How many reminders an approval sent, as its step's output records it, and when the last went. */
export interface ApprovalReminderRecord {
  sent: number;
  of: number;
  lastAt?: string;
}

function reminderRecordOf(output: Record<string, unknown> | null | undefined): { sent: number; lastAt: number | null } {
  const record = output?.reminders;
  if (!isRecord(record) || typeof record.sent !== "number" || !Number.isInteger(record.sent) || record.sent < 0) return { sent: 0, lastAt: null };
  const lastAt = typeof record.lastAt === "string" ? Date.parse(record.lastAt) : Number.NaN;
  return { sent: record.sent, lastAt: Number.isNaN(lastAt) ? null : lastAt };
}

/**
 * What the engine asks about hosts that it does not know yet. Each answers "unknown"
 * (null) until something reports it: an unknown program list never excludes a host,
 * an unknown account claims no account slot, unknown cores fall back to CPU percent.
 */
export interface WorkflowPorts {
  programsOf(hostId: string): string[] | null;
  accountOf(hostId: string, program: string): string | null;
  coresOf(hostId: string): number | null;
  notifier: WorkflowNotifier | null;
  events: WorkflowEvents | null;
}

/** Makes an issue the run's subject (`takeSubject`), for one attempt of one step. */
type TakeIssue = (issue: { key: string; url: string | null }, held: IssueSkipHeld, reset?: boolean, seenRevision?: number | null) => Promise<true | "held" | "subject" | "stale">;

/** An `issue.get` ready to save. `planned`: what a dry run that keeps its files would have saved to had it been a run. */
interface PreparedSave {
  settings: SaveSettings;
  context: SaveContext;
  planned: { host: string; folder: string } | null;
}

/** Every way a step of one run reaches a service outside pdmux (`WorkflowEngine.outward`). */
interface Outward {
  /** Starts Claude on a host (`agent.run`); in a dry run it refuses with what would have run. */
  runJob(wouldSend: AgentRunNotSent, start: () => Promise<StepResult>): Promise<StepResult>;
  /** Sends a request through a connection; null when this server sends none. */
  send: EgressSender | null;
  /**
   * A tracker's client over a connection; null for a connection that is not a tracker. After
   * `deadlineAt` (ms, on `clock`) it sends no further call.
   */
  tracker(connection: ResolvedConnection, timeoutMs: number, deadlineAt?: number, clock?: TrackerClock): IssueTrackerClient | null;
  notifier: WorkflowNotifier | null;
  /** Writes a save's files to a host through the server's file transfers; null when this server has none. */
  hostFiles: FileWriter | null;
  /** Sets, compares and releases work claims, which others see and are told of; null when this server keeps none. */
  claims: RunClaims | null;
  /** Sets the tags a run shows on the session it holds, which everyone who sees the session reads. */
  tags: RunTags;
}

export interface FlowQueue {
  enqueue(name: string, payload: unknown, options?: { delayMs?: number; deduplicationKey?: string }): Promise<unknown>;
  schedule(id: string, name: string, payload: unknown, repeat: { cron: string; timezone?: string }): Promise<void>;
  unschedule(id: string): Promise<void>;
}

export interface EngineRepositories {
  workflows: Repository<Workflow>;
  versions: Repository<WorkflowVersion>;
  runs: Repository<WorkflowRun>;
  steps: Repository<WorkflowStep>;
  /** What a notify step with a key remembers (`notify-hold.ts`). */
  notifyMemory: Repository<WorkflowNotifyMemory>;
}

export interface EngineDependencies {
  repos: EngineRepositories;
  slots: AutomationSlots;
  dispatch: Pick<SessionDispatchService, "submit" | "get" | "waitFor" | "lease" | "renewLease" | "releaseLease" | "setRunTags" | "acknowledgeIntervention" | "withdraw" | "notedUnder"> & Partial<Pick<SessionDispatchService, "personAnsweredSince" | "inputSince" | "leasesOfRun" | "isOwnPrompt">>;
  hosts: {
    list(organizationId: string): Promise<HostView[]>;
    getView(organizationId: string, id: string): Promise<HostView>;
    getById(id: string): Promise<({ organizationId: string } & ReportedHost) | null>;
    /** When the server received the host's stored heartbeat, in ms; null when it does not know. */
    heartbeatReceivedAt(hostId: string): number | null;
  };
  exec: { run(organizationId: string, hostId: string, input: { command: string; args?: string[]; cwd?: string; timeoutMs?: number; stdin?: string; context?: ExecContext; commandId?: string; liveFor?: string }): Promise<ExecResult> };
  /** What running commands print (`agents/live-output.ts`): the engine only says when a step lets go of its command. */
  live?: Pick<LiveOutputs, "forgetStep" | "begin" | "forget">;
  /** Asks a host what a session did (`AgentCheckService`); absent, a `session.check` step fails saying so. */
  checks?: { run(hostId: string, request: SessionCheckRequest): Promise<SessionCheckResult & { sent: boolean }> };
  settings: Pick<FleetSettingsService, "resolve">;
  authority: { ceilingFor(userId: string, scopeId: string): Promise<McpTier | null> };
  queue: FlowQueue;
  /** Matches the patterns an author or an outside input supplies, off the main thread and under a deadline. */
  patterns: PatternEvaluator;
  flags: { workflows(): Promise<boolean>; automation(): Promise<boolean> };
  /** The server's drain (`workflow-drain.ts`); absent, nothing holds new runs back. */
  drain?: Pick<DrainSwitch, "read">;
  audit(entry: AuditEntry): void;
  /** The scope's named HTTP connections; absent, an `http.request` step fails saying so. */
  connections?: { resolve(organizationId: string, name: string): Promise<ResolvedConnection | null> };
  /** The AIs the scope names (`pick-ai.ts`); absent, a pick that names one fails saying there is none. */
  ais?: AiDirectory;
  /** Sends an `http.request` to the address it checked (`createEgressSender`). */
  http?: EgressSender;
  /**
   * The host's own files, as the file browser reads them (`AgentFilesService`): what an
   * `agent.task` reads its result file through. Absent, a task that reads one fails before it
   * sends anything.
   */
  files?: {
    list(organizationId: string, hostId: string, path: string): Promise<FsDir>;
    read(organizationId: string, hostId: string, path: string): Promise<FsFile>;
  };
  /**
   * Lists and removes files on a host. ⚠ NOT FOR A STEP: only the engine removes, after a run's end, and only what the run
   * saved (`saved-files.ts`). Absent, what a run saved stays.
   */
  savedFiles?: HostFileRemover;
  /** The server's file transfers, which `issue.get` saves through; absent, a step that saves fails saying so. */
  transfers?: SaveTransfers;
  /** Jobs on hosts (`agent.run`); absent, such a step fails saying so. */
  jobs?: AgentRunDeps["jobs"];
  /** Opens and ends sessions as a run's owner (`session-open.ts`); absent, no run opens one. */
  sessions?: RunSessions;
  /** Hosts whose credentials are not all there (`OpenerDeps`); absent, no host has any. */
  credentialsNotReady?: OpenerDeps["credentialsNotReady"];
  /** Hosts on which an AI CLI whose version is set is not there yet or not signed in (`AiCliReadiness`); absent, none is. */
  aiClisNotReady?(organizationId: string, programId: string, hostIds: readonly string[], programsOf: (hostId: string) => string[] | null): Promise<ReadonlyMap<string, AiCliNotReady>>;
  /** Work claims (`docs/CLAIMS.md`); absent, a claim step fails saying so. */
  claims?: RunClaims;
  /** The command that ends a program of the scope (`agent.stop`), null when none is written; absent, only the built-ins' are known. */
  exitTextOf?(organizationId: string, programId: string): Promise<string | null>;
  /** The programs of the scope, for one whose definition skips approvals in a mode that says it asks; absent, only a mode's name is read. */
  programs?(organizationId: string): Promise<readonly ProgramCaps[]>;
  /** Why the key that asked for a run of one node may not have the AI asked any more (`node-run-key.ts`); absent, none may. */
  nodeRunKeyRefusal?(run: WorkflowRun): Promise<{ code: string; message: string } | null>;
  /** How long a notice may take to be handed over, in ms (`NOTICE_WAIT_MS`); a test says less. */
  noticeWaitMs?: number;
  /** How long a late cost waits between two looks at a step that is being worked on (`addLateCost`). */
  lateCostWaitMs?: number;
  now?: () => number;
}

type Retry = "auto" | "policy" | "never";

/**
 * What a step's run came to. `audit`, on a finished or stopped step, is written once the
 * step records the result, so a result a racing loop discards is never audited. `asRead`: it is
 * written only while the row is as it was read then; otherwise the step looks again.
 */
export type StepResult =
  | { kind: "done"; status: "succeeded" | "failed" | "skipped"; branch?: string; output?: Record<string, unknown>; code?: string; message?: string; retry?: Retry; audits?: AuditEntry[]; asRead?: Date }
  | {
    kind: "wait";
    wakeKind: WorkflowWakeKind;
    wakeKey?: string | null;
    hostId?: string | null;
    deadlineAt?: Date | null;
    wakeAt?: Date | null;
    output?: Record<string, unknown>;
  }
  /** `output`: what the step keeps while it stands in line, when that is not what it had. */
  | { kind: "blocked"; wakeKey: string; hostId: string; output?: Record<string, unknown> }
  | Attention;

/**
 * A step only a person can settle. `lost`: a command's answer was lost, and why. `again`: its author said it may run again, so it
 * is tried again first, and a person is asked when no attempt is left.
 */
interface Attention {
  kind: "attention";
  /** Written only while the row is as it was read then; otherwise the step looks again. */
  asRead?: Date;
  code: string;
  message: string;
  output?: Record<string, unknown>;
  audits?: AuditEntry[];
  lost?: LostReason;
  again?: boolean;
}

/** The time a result is held to, for the one that takes its place. */
const asItWas = ({ asRead }: { asRead?: Date }): { asRead?: Date } => (asRead ? { asRead } : {});

/** The row of a step as a result was made from it, for the write of that result. */
const rowAsRead = ({ asRead }: { asRead?: Date }): { updatedAt?: Date } => (asRead ? { updatedAt: asRead } : {});

/** The failures that say no more than that nothing came in time: from a tracker, from the host that was asked about a session, from a person. */
const NOTHING_CAME: ReadonlySet<string> = new Set(["ISSUE_READ_TIMEOUT", "SAVE_TIMEOUT", "CHECK_UNANSWERED", "APPROVAL_TIMEOUT", "APPROVAL_TIMED_OUT"]);

/** Whether a look ends its step because nothing came: a question to a person, one of those failures, or the way an approval takes past its time. */
function nothingCame(node: WorkflowNode, look: LookResult): look is Attention | Extract<StepResult, { kind: "done" }> {
  if (look.kind === "attention") return true;
  return look.kind === "done" && (NOTHING_CAME.has(look.code ?? "") || (node.type === "approval" && look.output?.timedOut === true));
}

/** Whether what a step waits for is on its row: what a command, a request or a tracker answered, what a check found, what a person chose. */
const hasAnswer = ({ output, decision }: Pick<WorkflowStep, "output" | "decision">): boolean => isRecord(output?.result) || isRecord(output?.check) || Boolean(decision);

/** A judge that asks several times has one more answer: its step starts again for the next one, and is the same attempt. */
interface NextVote {
  kind: "again";
  output: Record<string, unknown>;
}

/**
 * A command that said it is not finished yet (`retry.pending`), or could not be sent while its step waits for that: the same
 * attempt runs it again at `at`. `code` and `message` say why it was not sent; without them it answered.
 */
interface NotYet {
  kind: "later";
  at: Date;
  output: Record<string, unknown>;
  code?: string | undefined;
  message?: string | undefined;
}

/** What is read of a command's answer beside its exit code (`finishExec`), from the step's node (`execReading`). */
interface ExecReading {
  /** The choice ids of a judge, whose answer is read as a verdict. */
  judge?: readonly string[];
  /** How that answer is read; absent for a judge that names its own CLI (`readVerdict`). */
  verdictOf?: typeof readVerdict;
  /** The first line, for the outcomes. */
  line?: boolean;
  /** What the command says of its own AI (`report: true`). */
  report?: boolean;
  /** The codes that say it is not finished yet. */
  pending?: ExecPending;
  /** A judge inside a step that does something else: what its answer comes to. */
  read?: (result: ExecResult) => unknown;
}

/** What one look at a step of any kind comes to: a judge and a command have an answer more than the other kinds. */
type LookResult = StepResult | NextVote | NotYet;

/** The session a `session.pick` step holds, as its output records it. */
interface HeldSession {
  hostId: string;
  backend: DispatchBackend;
  sessionKey: string;
  /**
   * When the session the pick took was created; null where its host did not say. ⚠ SENT WITH EVERY INPUT, and never what the
   * number has now: the run means the session it chose.
   */
  sessionCreatedAt: number | null;
  /** What a person calls it. */
  name: string;
  leaseId: string;
  /** The AI its pick chose; null when it chose none. */
  ai: PickedAi | null;
}

/** The session a pick's output names, without its lease. */
type HeldTarget = Omit<HeldSession, "leaseId" | "ai">;

/** The session a `session.pick` recorded; null where the output names none. */
function heldTarget(output: Record<string, unknown>): HeldTarget | null {
  const { hostId, backend, sessionKey, sessionCreatedAt, sessionName } = output;
  if (typeof hostId !== "string" || typeof sessionKey !== "string") return null;
  return {
    hostId,
    backend: backend === "native" ? "native" : "tmux",
    sessionKey,
    sessionCreatedAt: typeof sessionCreatedAt === "number" ? sessionCreatedAt : null,
    name: typeof sessionName === "string" ? sessionName : sessionKey,
  };
}

/** A step's columns to write. Its `output` is free-form JSON, which TypeORM's update type cannot follow. */
function stepPatch(patch: Partial<WorkflowStep>): QueryDeepPartialEntity<WorkflowStep> {
  return patch as QueryDeepPartialEntity<WorkflowStep>;
}

/** A run's columns to write; `changes` is JSON, as for a step's output. */
function runPatch(patch: Partial<WorkflowRun>): QueryDeepPartialEntity<WorkflowRun> {
  return patch as QueryDeepPartialEntity<WorkflowRun>;
}

/** Who a person's change to a run is recorded as. */
export interface RunActor {
  id: string;
  name: string;
}

/** Codes a run edit is refused with, and the status each answers. */
const EDIT_REFUSALS: Record<string, number> = { NODE_NOT_FOUND: 404, NODE_STARTED: 409 };

function done(status: "succeeded" | "failed" | "skipped", extra: Omit<Extract<StepResult, { kind: "done" }>, "kind" | "status"> = {}): StepResult {
  return { kind: "done", status, ...extra };
}

/**
 * Whether a step is back in line for a retry that is not due yet. ⚠ NOT A STEP THAT WAITS FOR A COMMAND'S PLACE
 * (`wakeKind` "slot"): its `wakeAt` is left from what it did before, and it starts when the place is free.
 */
function waitsForRetry(step: Pick<WorkflowStep, "status" | "wakeKind" | "wakeAt">, now: number): boolean {
  return step.status === "queued" && step.wakeKind === null && step.wakeAt !== null && step.wakeAt.getTime() > now;
}

function fail(code: string, message: string, retry: Retry = "never", output?: Record<string, unknown>): StepResult {
  return { kind: "done", status: "failed", code, message, retry, ...(output ? { output } : {}) };
}

/** The most entries an `agent.task` keeps of what it did: a prompt, five reminders, and a turn and a read after each is 18. */
const TASK_ACTIONS_MAX = 24;

/** One thing an `agent.task` did, as its run page lists it under the step. */
interface TaskAction {
  what: "prompt" | "nudge" | "turn" | "read";
  at: string;
  /** `sent`; how the turn ended (a branch, or a failure's code); the outcome read, or `no-result`. */
  outcome: string;
  /** Why a read found no outcome: kept apart, so an outcome an author named `empty` is never read as a cause. */
  reason?: TaskNoResult;
}

/**
 * An `agent.task`'s progress, kept on its step's output while it runs (`WorkflowEngine.task`):
 * which send it is on, the reminders it sent, its latest send and what it did.
 */
interface TaskState {
  phase: "prompt" | "nudge" | "turn";
  nudges: number;
  /** When its latest prompt or reminder was sent, and when the engine read it delivered (ms). */
  sentAt: string | null;
  doneAt: number | null;
  sawWork: boolean;
  actions: TaskAction[];
  /** The request id of its prompt, which a `session.check` counts from; its reminders do not move it. */
  promptId: string | null;
  /** The lines pdmux added after the prompt's own text (`promptAdded`), once it was sent with them; the run page shows them. */
  added: string | null;
}

function isTaskAction(value: unknown): value is TaskAction {
  return isRecord(value) && typeof value.what === "string" && typeof value.at === "string" && typeof value.outcome === "string";
}

function taskState(output: Record<string, unknown> | null): TaskState {
  const phase = output?.phase === "nudge" || output?.phase === "turn" ? output.phase : "prompt";
  return {
    phase,
    nudges: typeof output?.nudges === "number" ? output.nudges : 0,
    sentAt: typeof output?.sentAt === "string" ? output.sentAt : null,
    doneAt: typeof output?.doneAt === "number" ? output.doneAt : null,
    sawWork: output?.sawWork === true,
    actions: Array.isArray(output?.actions) ? output.actions.filter(isTaskAction) : [],
    promptId: typeof output?.promptId === "string" ? output.promptId : null,
    added: typeof output?.added === "string" ? output.added : null,
  };
}

function taskActions(actions: readonly TaskAction[], next: TaskAction): TaskAction[] {
  return [...actions, next].slice(-TASK_ACTIONS_MAX);
}

const SENDS_ONCE: readonly string[] = ["session.pick", "agent.start", "agent.prompt", "agent.answer", "session.screen"];

/** The time limits that a step's row does not have yet while its request is under way; every other sender's row does. */
const UNSET_LIMIT_MS: Readonly<Record<string, number>> = { "agent.start": LOAD_GATE_TIMEOUT_MS, "agent.prompt": WAIT_TIMEOUT_MS };

/**
 * Whether the next look at a waiting step may type into its session, or take one: it has let go of its last request, or
 * never made one. A pick waits so for a free session, a start for a host with time to spare, a prompt to go out again, a
 * task for either of its sends, and a stop for the CLI to come to rest. An answer and a screen wait so only once a pause
 * took their request back (`letGoOfPaused`).
 */
function sendsNext(step: Pick<WorkflowStep, "nodeType" | "output" | "dispatchId">): boolean {
  if (step.nodeType === "agent.stop") return stopSendsNext(step);
  if (step.dispatchId !== null) return false;
  if (step.nodeType === TASK_TYPE) return taskState(step.output).phase !== "turn";
  return SENDS_ONCE.includes(step.nodeType);
}

/** Whether a step that has begun would do something of its own at its next look, and so stands still in a pause. */
function actsNext(step: WorkflowStep): boolean {
  return step.status === "queued" ? judgeUnsent(step.output) : sendsNext(step) || startsJob(step);
}

/**
 * A task's output: while it runs, its state; once it ends, what a later step reads. `sentAt`
 * and `sessionKey` are what a later `agent.wait` counts the task's last send by (`lastSend`).
 */
function taskOutput(state: TaskState, path: string | null, session: HeldSession, final = false): Record<string, unknown> {
  return {
    ...(final ? { outcome: null } : { phase: state.phase, doneAt: state.doneAt, sawWork: state.sawWork }),
    nudges: state.nudges,
    sentAt: state.sentAt,
    sessionKey: session.sessionKey,
    path,
    actions: state.actions,
    promptId: state.promptId,
    ...(state.added ? { added: state.added } : {}),
  };
}

/** What a read of the result file adds to the output: the outcome and what matched, or why there was none. */
function taskReadOutput(reading: TaskReading): Record<string, unknown> {
  // The CLI's words for the issue's writer, made fit to quote in public (`cliWords`); absent when it wrote none.
  const text = { ...(reading.text !== undefined ? { text: reading.text } : {}), ...(reading.words ? { words: reading.words } : {}) };
  if (reading.kind === "outcome") {
    const detail = taskDetail(reading.value);
    return { outcome: reading.outcome, value: reading.value, ...(detail ? { detail } : {}), ...text };
  }
  return { outcome: null, reason: reading.reason, ...(reading.value !== undefined ? { value: reading.value } : {}), ...text };
}

/**
 * The claims a claim step's output lists: at most `CLAIM_STEP_OVERLAPS`, each with what the home
 * page shows of it, and how many there were. Only the run's organization's claims reach here.
 */
function claimOverlapsOutput(views: readonly ClaimOverlapView[]): { overlaps: Record<string, unknown>[]; overlapCount: number } {
  return {
    overlaps: views.slice(0, CLAIM_STEP_OVERLAPS).map((view) => ({
      claimId: view.claimId,
      repo: view.repo,
      issue: view.issue,
      branch: view.branch,
      stage: view.stage,
      session: view.owner.name,
      host: view.owner.hostLabel,
      pairs: view.pairs,
      truncated: view.truncated,
    })),
    overlapCount: views.length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What `agent.wait` records: the state, and what the CLI asks (`ask`), how its turn ended
 * (`ended`), what it left running (`background`, null when the host does not say) and when a
 * person last typed and what that was, for the next step's templates.
 *
 * ⚠ `ask` IS THE CLI'S OWN WORDS, a plan or a command, and may hold a secret: it is kept on
 * the step like a command's output, and never logged, audited or put in a notice.
 */
function waitOutput(activity: MuxActivity): Record<string, unknown> {
  return {
    ...conversationOutput(activity),
    state: activity.state,
    since: activity.since ?? null,
    model: activity.model ?? null,
    ask: activity.ask ?? null,
    ended: activity.ended ?? null,
    background: activity.background ?? null,
    humanInputAt: activity.humanInputAt !== undefined ? new Date(activity.humanInputAt * 1000).toISOString() : null,
    // What that input was (`keys` or `prompt`, a prompt's tag and origin); null from an older
    // agent, which the run's page words as "source unknown". Never the prompt's text.
    humanInputBy: activity.humanInputAt !== undefined ? interventionBasis(activity.humanInputBy) : null,
  };
}

/**
 * The AI CLI's current conversation, for a later step's command (`conversationId`,
 * `transcriptPath`): its id and its transcript's path on the host, as the CLI's hooks named
 * them. Identifiers and a path only. Both keys are absent, not null, when the agent does not
 * know them (no hooks installed, no hook yet, an older agent), so a template that names one
 * stops the step (`TEMPLATE_MISSING`) instead of handing a command an empty argument.
 */
function conversationOutput(activity: MuxActivity | null | undefined): Record<string, string> {
  const conversation = activity?.conversation;
  if (!conversation) return {};
  return { conversationId: conversation.id, ...(conversation.transcript !== undefined ? { transcriptPath: conversation.transcript } : {}) };
}

/** A step's permission mode as the dispatch takes it; anything else is `default`, the mode that asks. */
function permissionModeOf(value: unknown): NonNullable<DispatchRequest["permissionMode"]> {
  return value === "bypass" || value === "acceptEdits" || value === "plan" || value === "planBypass" || value === "auto" || value === "cli" ? value : "default";
}

/**
 * What a start's output says of the permission mode the CLI came up in, as its agent read it off
 * the screen (`activity.permissionMode`): `permissionModeShown` when it saw one, and
 * `autoModeOff: true` when the step asked for `auto` and the ready CLI showed another mode. Claude Code
 * starts in its manual mode, without an error, where some models, plans and administrators do not
 * allow auto; its footer then shows `default`. The other way round, `autoModeByDefault: true` when
 * the step sent no mode flag (`cli`, or `default` on a program or an agent that has no flag for it) and the
 * ready CLI shows `auto`: that is the program's own default (Claude
 * Code starts in auto on some accounts), a fact for a person and not a warning. A program without
 * such rows shows none, and then nothing is said: pdmux does not know. The mode is read off the
 * screen, so it informs a person and decides nothing. The run goes on.
 */
export function startedModeOutput(asked: string | undefined, activity: { state?: string; permissionMode?: string } | null | undefined): { permissionModeShown?: string; autoModeOff?: true; autoModeByDefault?: true } {
  const shown = activity?.permissionMode;
  const ready = activity?.state === "idle";
  return {
    ...(shown ? { permissionModeShown: shown } : {}),
    ...(asked === "auto" && shown !== undefined && shown !== "auto" && ready ? { autoModeOff: true as const } : {}),
    ...((asked === undefined || asked === "default" || asked === "cli") && shown === "auto" && ready ? { autoModeByDefault: true as const } : {}),
  };
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL ? text.slice(-OUTPUT_TAIL) : text;
}

function tierAtLeast(tier: McpTier | null, needed: McpTier): boolean {
  return tier !== null && TIER_RANK[tier] >= TIER_RANK[needed];
}

/** What a node needs of its owner's authority, on the MCP ladder a long-lived credential uses. */
export function requiredTier(node: Pick<WorkflowNode, "type" | "config">): McpTier {
  if ((node.type === "agent.start" || node.type === "agent.run") && asksBeforeNothing(node.config.permissionMode)) return "admin";
  if (node.type.startsWith("session.") || node.type.startsWith("agent.") || node.type === "lease.release" || node.type === "host.exec") return "operate";
  // A request carries the connection's credentials to another system: acting, not reading.
  if (node.type === "http.request" || node.type.startsWith("issue.")) return "operate";
  // As the claim tools: setting and releasing are `operate`, checking is reading.
  if (node.type === "claim.set" || node.type === "claim.release") return "operate";
  return "read";
}

/** An event as a start job carries it: the observed notice, minus nothing. */
export interface WorkflowEvent {
  name: string;
  severity: string;
  dedupeKey: string;
  subject: NoticeSubject;
}

/**
 * Whether an event trigger's filters let `event` through. The workflow's `hostScope` is
 * checked by the caller, which has to look the host up for its tags.
 */
export function eventTriggerMatches(config: Record<string, unknown>, event: Pick<WorkflowEvent, "name" | "severity" | "subject">): boolean {
  if (config.event !== event.name) return false;
  const rank = (value: unknown): number => (WORKFLOW_EVENT_SEVERITIES as readonly unknown[]).indexOf(value);
  if (typeof config.minSeverity === "string" && rank(event.severity) < rank(config.minSeverity)) return false;
  if (typeof config.program === "string") {
    const program = event.subject.session?.program ?? event.subject.usage?.provider;
    if (program !== config.program) return false;
  }
  return true;
}

/** What one event is about, so a second event about it waits for the first run: `host:<id>:session:<name>` and the like. */
export function eventSubjectKey(subject: NoticeSubject): string {
  if (subject.workflow) return `workflow:${subject.workflow.id}`;
  const host = subject.host ? `host:${subject.host.id}` : "fleet";
  if (subject.session) return `${host}:session:${subject.session.name}`;
  if (subject.usage) return `${host}:usage:${subject.usage.provider}:${subject.usage.account ?? ""}:${subject.usage.window}`;
  return host;
}

/** A run's delivery id for an event: the notice's dedupe key, hashed to fit the column. */
/**
 * Whether a run waits for a person before it starts.
 *
 * ⚠ A WEBHOOK'S BODY IS SOMEBODY ELSE'S TEXT. It can end up in a prompt, so a run it starts
 * waits for a person unless a fleet administrator saved the workflow saying not to. A run a
 * person started or continued waits only when the workflow asks before every start.
 */
function startApproval(definition: Pick<WorkflowDefinition, "requireStartApproval">, trigger: WorkflowTrigger): boolean {
  return definition.requireStartApproval ?? trigger === "webhook";
}

/** The AI CLI a `session.pick` names; null when it names none, and it holds no account then. */
function programOfPick(node: WorkflowNode | undefined): string | null {
  return typeof node?.config.program === "string" ? node.config.program : null;
}

/** What one look of a `session.pick` found (`pickable`). */
interface Pickable { reach: HostInReach[]; look: PickLook; accounts: AccountUsage; candidates: PickCandidate[]; preference: Preference; openable: HostInReach[] }

/**
 * A pick that waits for its next look. ⚠ WRITTEN ONLY WHEN IT SAYS SOMETHING NEW: a waiting pick looks again with every heartbeat of its
 * organization. Compared as values and not as text, since `jsonb` gives an object's keys back in an order of its own.
 */
function waitingPick(run: WorkflowRun, step: WorkflowStep, deadlineAt: Date, output: Record<string, unknown>, wakeAt?: Date | null): StepResult {
  return { kind: "wait", wakeKind: "pick", wakeKey: run.organizationId, deadlineAt, ...(wakeAt === undefined ? {} : { wakeAt }), ...(isDeepStrictEqual(step.output, output) ? {} : { output }) };
}

const aiUnknownMessage = (name: string): string => `No AI or list is named ${name}`;

/** The end of a pick for which no AI is left, and whether that is only because the others use the program it must not. */
function noAiLeft(node: WorkflowNode, name: string, passed: readonly AiPassed[], output?: Record<string, unknown>): StepResult {
  const same = passed.some(({ why }) => why === "same-program");
  if (!same) return fail("AI_NONE_LEFT", aiNoneMessage(name, passed), "never", output);
  return fail("AI_NO_OTHER_PROGRAM", `No AI of another program than that of ${String(node.config.aiOtherThan)} is left. ${aiNoneMessage(name, passed)}`, "never", output);
}

/** An account label still describes usage when the pick shares it. Apply the same rule when restoring a lease. */
function pickAccountResource(node: WorkflowNode | undefined, account: unknown): string | null {
  const program = programOfPick(node);
  return program && node?.config.holdAccount !== false && typeof account === "string" && account
    ? accountResource(program, account) : null;
}

/**
 * All picks of a workflow share the same ceiling. When several name one, honor the lowest. `own`: the names of the sessions this is
 * asked for, which take no place from themselves.
 */
function pickLimit(workflowId: string, definition: WorkflowDefinition, own: readonly unknown[] = [], carrying = false): PickLimit | undefined {
  const limits = definition.nodes.flatMap(({ type, config }) =>
    type === "session.pick" && typeof config.maxPerHost === "number" ? [config.maxPerHost] : []);
  return limits.length ? { workflowId, maxPerHost: Math.min(...limits), carrying, own: own.filter((name) => typeof name === "string") } : undefined;
}

/** How many of the workflow's runs may be open for this one to start; null is no limit, as for a run of one node, which takes no place. */
function maxRunsFor(run: Pick<WorkflowRun, "onlyNodeId">, definition: Pick<WorkflowDefinition, "concurrency">): number | null {
  return run.onlyNodeId ? null : (definition.concurrency?.maxRuns ?? null);
}

/** How a continue the plan refuses is answered: the same codes on every path, with what to fix. */
const CONTINUE_REFUSALS: Record<Extract<ContinuePlan, { ok: false }>["code"], { code: string; status: number }> = {
  NODE_NOT_FOUND: { code: "NODE_NOT_FOUND", status: 404 },
  NODE_IS_TRIGGER: { code: "NODE_IS_TRIGGER", status: 400 },
  NODE_IN_CLEANUP: { code: "CONTINUE_FROM_CLEANUP", status: 400 },
  NODE_NOT_READY: { code: "CONTINUE_NOT_READY", status: 409 },
  BRANCH_OPEN: { code: "CONTINUE_BRANCH_OPEN", status: 409 },
  REFERENCE_UNRESOLVED: { code: "CONTINUE_REFERENCE_UNRESOLVED", status: 409 },
};

function continueRefusal(plan: Extract<ContinuePlan, { ok: false }>): AppException {
  const { code, status } = CONTINUE_REFUSALS[plan.code];
  return new AppException(code, plan.message, status, { ...(plan.nodeIds ? { nodeIds: plan.nodeIds } : {}), ...(plan.path ? { path: plan.path } : {}) });
}

/** The widest hold rule of the definition's finds (§3.10): what a continued run, which takes its issue without one, is held to. */
function continueHeld(definition: Pick<WorkflowDefinition, "nodes">): IssueSkipHeld {
  const rules = definition.nodes.flatMap((node) => (node.type === "issue.find" && isRecord(node.config.skip) ? [node.config.skip.held] : []));
  if (rules.includes("any")) return "any";
  return rules.includes("workflow") ? "workflow" : "off";
}

function eventDeliveryId(dedupeKey: string): string {
  return `event:${createHash("sha256").update(dedupeKey).digest("base64url")}`;
}

function eventOf(value: unknown): WorkflowEvent | null {
  if (!isRecord(value)) return null;
  const { name, severity, dedupeKey, subject } = value;
  if (typeof name !== "string" || !(WORKFLOW_TRIGGER_EVENTS as readonly string[]).includes(name)) return null;
  if (typeof severity !== "string" || typeof dedupeKey !== "string" || !isRecord(subject) || typeof subject.organizationId !== "string") return null;
  return { name, severity, dedupeKey, subject: subject as unknown as NoticeSubject };
}

/** What `{{ trigger.event.* }}` reads: names and states, never a screen or a message. */
function eventContext(event: WorkflowEvent, depth: number, at: Date): Record<string, unknown> {
  const { subject } = event;
  return {
    name: event.name,
    severity: event.severity,
    at: at.toISOString(),
    depth,
    subject: eventSubjectKey(subject),
    ...(subject.host ? { host: { id: subject.host.id, label: subject.host.label } } : {}),
    ...(subject.session ? { session: { name: subject.session.name, ...(subject.session.program ? { program: subject.session.program } : {}) } } : {}),
    ...(subject.usage ? { usage: { ...subject.usage } } : {}),
    ...(subject.lastSeenAt ? { lastSeenAt: subject.lastSeenAt } : {}),
    ...(subject.workflow ? { workflow: { ...subject.workflow } } : {}),
  };
}

function headersKept(headers: EgressResponse["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of HTTP_HEADERS_KEPT) {
    const value = headers[name];
    if (typeof value === "string") out[name] = cutText(value, 1_024);
  }
  return out;
}

/** A response as a step's output keeps it: JSON parsed when it is whole and says it is JSON, else the start of the text. */
export function responseOutput(response: ConnectionResponse): Record<string, unknown> {
  const headers = headersKept(response.headers);
  const base = { status: response.status, headers, bytes: response.bytes, truncated: response.truncated };
  const text = response.body.toString("utf8");
  if (!response.truncated && /\bjson\b/i.test(headers["content-type"] ?? "")) {
    try {
      return { ...base, json: JSON.parse(text) as unknown };
    } catch {
      // Not the JSON it said it was: kept as text below.
    }
  }
  return { ...base, text: cutText(text, HTTP_TEXT_KEPT), truncated: response.truncated || textLength(text) > HTTP_TEXT_KEPT };
}

/** What a step says that would type into a session while the server types into none. */
const INPUT_OFF_MESSAGE = "Automated input is turned off on this server";
/** ⚠ NOT "AUTOMATED INPUT IS OFF": it is on by default, and a session can be on and still not be one to choose. */
const NO_SESSION_MESSAGE =
  "No session was free to choose before the step's timeout. A step chooses only a session somebody switched automated input on for, in its pane menu or with a key that named it; the organization's default is not enough, " +
  "except for an empty shell that nobody has open and nobody used for ten minutes, on a host whose agent clears the line before it starts something there. " +
  "To offer a session, switch automated input off and on again in its pane menu.";

/** A person typed into sessions of `run` that it would take again (`unseen`, at least one). */
function typedInto(run: Pick<WorkflowRun, "revision">, unseen: readonly TypedSinceEnd[]): AppException {
  const [first] = unseen;
  const name = first?.sessionName ?? first?.sessionKey;
  return new AppException("LEASE_INTERVENED", `A person typed into the session ${name} after the run took it; look at it, then go on from the run's page`, 409, { revision: run.revision, nodeId: first?.nodeId, typed: unseen });
}

/** A session that an ended run held is free, and the account it works with is not: another run drives that. */
function accountBusy(name: string, details: Record<string, unknown>): AppException {
  return new AppException("SESSION_TAKEN", `The account the session ${name} works with is busy`, 409, { ...details, reason: "ACCOUNT_BUSY" });
}

/** The same of the AI its pick chose: other runs use every place it has (`maxConcurrent`). */
function aiBusy(name: string, details: Record<string, unknown>): AppException {
  return new AppException("SESSION_TAKEN", `Every place of the AI ${name} is taken by other runs`, 409, { ...details, reason: "AI_BUSY" });
}

/** A run does not go on in a tmux session that may have ended since, with its number on another one now (`same-session.ts`). */
function mayBeAnother(name: string, details: Record<string, unknown>): AppException {
  return new AppException(MAY_BE_ANOTHER, mayBeAnotherWords(name), 409, details);
}

/** Also what a step says whose input the agent refused for it (`awaitDispatch`). */
function mayBeAnotherWords(name: string): string {
  return `Nothing shows that ${name} is still the session this run held: after a restart of the computer or of tmux, a new session can have its place. ` +
    "If it is the same one, switch automated input off and on again in its pane menu and try again. Otherwise start a new run.";
}

/** An answer that came after the approval's time limit: the run went on, or will, without one. */
export function approvalTimedOut(): AppException {
  return new AppException("APPROVAL_TIMED_OUT", "Nobody answered within this approval's time limit, so it takes no answer now", 409);
}

/**
 * The answer to a late answer: an approval somebody already decided, with who chose what and
 * where. A person on the page, a Telegram press and an MCP key can all see the same approval;
 * the first wins, and the others used to hear only that it was not found, which reads as a
 * fault rather than as "somebody beat you to it".
 */
export function approvalDecided(step: Pick<WorkflowStep, "decision" | "output">): AppException {
  const decision = step.decision;
  if (!decision) return new AppException("APPROVAL_CLOSED", "This approval was already decided or has ended", 409);
  const options = Array.isArray(step.output?.options) ? (step.output.options as unknown[]) : [];
  const chosen = options.find((candidate) => isRecord(candidate) && candidate.id === decision.option);
  const label = isRecord(chosen) && typeof chosen.label === "string" && chosen.label ? chosen.label : decision.option;
  // The label in the author's other languages too, so each screen names the answer in its reader's.
  const labels = isRecord(chosen) && isRecord(chosen.labels) ? chosen.labels : null;
  // A key is named, never identified, whichever way it answered.
  const via = decision.via && "keyId" in decision.via ? { kind: decision.via.kind, keyName: decision.via.keyName } : decision.via;
  return new AppException("APPROVAL_DECIDED", `Already answered "${label}" by ${decision.byName}`, 409, {
    decision: { option: decision.option, label, ...(labels ? { labels } : {}), byName: decision.byName, at: decision.at, ...(via ? { via } : {}) },
  });
}

/**
 * Runs workflows: the three queues of `docs/WORKFLOWS.md`, the steps' state machine and
 * the node types.
 *
 * ⚠ EVERY TRANSITION IS A CONDITIONAL WRITE. A step moves from `queued` or `waiting` to
 * `running` only where it still has the status the loop read, so two jobs for one step
 * (a wake and a deadline, a retry and the sweeper) cannot both act on it. A run moves
 * only from the revision it was read at.
 *
 * ⚠ A JOB NEVER WAITS FOR A HOST. A session dispatch or a command is recorded, sent,
 * and the step goes to `waiting`; its answer wakes the step. A handler that waited
 * would hold the queue's worker for as long as a model thinks.
 *
 * ⚠ WHAT MAY HAVE HAPPENED IS NEVER DONE AGAIN. A prompt, a start or a command whose
 * outcome is unknown makes the step `needs-attention` and pauses the run; only the
 * codes that say nothing reached the host (`RETRYABLE`) back off on their own.
 *
 * Single API replica: the agent sockets, the command promises and the dispatch timers
 * live in this process, as they do for session dispatch.
 */
/** A pattern of a command's outcome was not answered (took too long, or the server was busy): the outcome is unknown, not "no match". */
class OutcomePatternUnanswered extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/**
 * The request a finished step sent into its session: a task's prompt (its output keeps it), any
 * other step's own request.
 *
 * ⚠ A TASK'S `dispatchId` IS NOT ITS PROMPT. The question desk lets go of it each time it records
 * a question, a verdict or an answer, so the next request can be recorded, and a task whose
 * questions an AI or a person answered ends with none, or with the keys of its last answer.
 */
function stepSent(step: Pick<WorkflowStep, "nodeType" | "dispatchId" | "output">): string | null {
  if (step.nodeType === TASK_TYPE && typeof step.output?.promptId === "string") return step.output.promptId;
  return step.dispatchId;
}

export class WorkflowEngine {
  private readonly logger = new ProductLogger(WorkflowEngine.name);
  // The host facts are live by default. Leaving them to a later `setPorts` call meant
  // the module never made it, and the program filter and account slots did nothing in
  // the running app while every spec (which set them by hand) passed. Hosts report no
  // core count, so `coresOf` stays unknown and the load gate falls back to CPU percent.
  private ports: WorkflowPorts = {
    programsOf: (hostId) => hostAiFacts.programsOf(hostId),
    accountOf: (hostId, program) => hostAiFacts.accountOf(hostId, program),
    coresOf: () => null,
    notifier: null,
    events: null,
  };
  private changed: (organizationId: string) => void = () => undefined;
  private readonly definitions = new Map<string, { definition: WorkflowDefinition; expanded: boolean }>();
  private readonly runDefinitions = new Map<string, { text: string; definition: WorkflowDefinition }>();
  /** Interrupts a cancel sent, still being answered: a cancel never waits on them. */
  private readonly interrupting = new Set<Promise<void>>();
  /** Saving steps buffer up to about 51 MiB each: two at a time per organisation in this process. */
  private readonly saveSlots = new SaveSlots(2);
  /** Who each connection is and the last comments read, kept between steps (`comment-author.ts`). */
  private readonly trackerMemory = new TrackerMemory();
  private readonly hostOrgs = new Map<string, { organizationId: string; at: number }>();
  private watchedHosts = new Set<string>();
  private watchedOrgs = new Set<string>();
  private schedulesRestored = false;
  /** Where the next look at dry runs' files goes on from (`sweepDryRunFiles`). */
  private dryFilesAfter = NO_RUN;
  private readonly savedLook: SavedFilesLook;
  private readonly hostTurns: HostTurns;
  /** Both null on a server that opens no sessions for runs. */
  private readonly opener: SessionOpener | null = null;
  private readonly closer: SessionCloser | null = null;
  private readonly earlierRuns: EarlierRuns;
  private readonly returns: IssueReturns;
  private readonly now: () => number;

  constructor(private readonly deps: EngineDependencies) {
    this.now = deps.now ?? Date.now;
    this.savedLook = new SavedFilesLook(deps.repos.runs, deps.repos.steps);
    this.returns = new IssueReturns({
      // A trace constructs the engine with no database access for returning issues.
      get db() { return deps.repos.runs.manager; },
      now: this.now,
      client: async (run, node, name, deadline) => {
        const tier = await deps.authority.ceilingFor(run.ownerId, run.organizationId);
        if (!tierAtLeast(tier, run.ownerTier ?? "operate") || !tierAtLeast(tier, "operate")) {
          throw new TrackerFailure("OWNER_AUTHORITY_REDUCED", "The workflow owner can no longer move issues", "never");
        }
        const connection = await deps.connections?.resolve(run.organizationId, name);
        if (!connection) throw new TrackerFailure("CONNECTION_NOT_FOUND", "The tracker connection is unavailable", "never");
        const client = this.outward(run, node, deadline).tracker(connection, RETURN_BUDGET, deadline, { ...systemClock, now: this.now });
        if (!client) throw new TrackerFailure("CONNECTION_NOT_TRACKER", "This connection cannot move issues", "never");
        return client;
      },
      warn: (run, code, moveId) => this.event((events) => events.issueNotGivenBack?.(run, code, moveId)),
      changed: (run, move, code) => {
        deps.audit({
          action: "workflow.issue", actorId: run.ownerId, actorName: run.ownerName, targetType: "workflow", targetId: run.workflowId,
          metadata: { runId: run.id, kind: move.kind, moveId: move.id, code },
        });
        this.changed(run.organizationId);
      },
    });
    this.hostTurns = new HostTurns(deps.repos.steps, this.now);
    if (deps.sessions) {
      const { sessions, slots, hosts, dispatch } = deps;
      const shared = { sessions, slots, hosts, steps: deps.repos.steps, audit: (entry: AuditEntry) => this.deps.audit(entry), now: () => this.now() };
      this.opener = new SessionOpener({
        ...shared,
        inputByDefault: async (organizationId) => (await deps.settings.resolve(organizationId)).automatedInputDefault,
        coresOf: (hostId) => this.ports.coresOf(hostId),
        ...(deps.credentialsNotReady ? { credentialsNotReady: deps.credentialsNotReady } : {}),
        wake: (stepId) => this.wake(stepId, 0, false),
      });
      this.closer = new SessionCloser({
        ...shared, dispatch, runs: deps.repos.runs,
        closeLeftHours: async (run, nodeId) => {
          const hours = (await this.runDefinition(run)).definition.nodes.find(({ id }) => id === nodeId)?.config.closeLeftAfterHours;
          return typeof hours === "number" ? hours : PICK_CLOSE_LEFT_HOURS.default;
        },
        mayAct: async (run) => {
          const tier = await deps.authority.ceilingFor(run.ownerId, run.organizationId);
          return tierAtLeast(tier, run.ownerTier ?? "operate") && tierAtLeast(tier, "operate");
        },
      });
    }
    this.earlierRuns = { steps: deps.repos.steps, runOf: (runId) => deps.repos.runs.findOne({ where: { id: runId } }) };
    this.agentRuns = new AgentRunJobs({
      steps: deps.repos.steps,
      slots: deps.slots,
      jobs: deps.jobs ?? { ability: () => "none", streams: () => false, start: () => false, stop: () => false, check: () => undefined },
      live: deps.live ?? null,
      now: () => this.now(),
      audit: (entry) => this.deps.audit(entry),
      changed: (organizationId) => this.changed(organizationId),
      wake: (stepId, delayMs) => this.wake(stepId, delayMs),
      wakeWaiting: (key) => this.wakeWaiting("job", key),
      wakePlaces: (resources) => this.wakeSlotWaiters(resources),
      closed: async (step) => {
        await this.auditLastCall(step);
        await this.jobStepClosed(step);
      },
      answered: async (step, hostId, result) => {
        const run = await this.repos.runs.findOne({ where: { id: step.runId } });
        if (!run) return false;
        const node = (await this.runDefinition(run)).definition.nodes.find((candidate) => candidate.id === step.nodeId);
        const reading = node ? execReading(node, step.output) : { command: heldJob(step)?.command ?? "", argCount: 0 };
        await this.finishExec(run, step.id, result.commandId, hostId, reading.command, reading.argCount, result, reading, true);
        return true;
      },
      lateCost: (stepId, jobId, said) => this.addLateCost(stepId, jobId, totalOfJob(said), true),
      counted: async (within, step, said, write) => {
        const total = conversationTotal(totalOfJob(said));
        const run = total ? await within.getRepository(this.repos.runs.target).findOne({ where: { id: step.runId }, select: { id: true, workflowId: true } }) : null;
        await countingTotal(within, total && run ? { ...total, workflowId: run.workflowId } : null, this.date(), (growth, manager) =>
          write(withJobGrowth(said, growth, total?.totalCostUsd), manager.getRepository(this.repos.steps.target)));
      },
      runOf: (runId) => this.repos.runs.findOne({ where: { id: runId } }),
      hostThere: async (hostId) => (await this.deps.hosts.getById(hostId)) !== null,
    });
  }

  /** A step was closed whose job its ended run had waited for: its places and its live output go, and what waited goes on. */
  private async jobStepClosed(step: WorkflowStep): Promise<void> {
    await this.letGo(step);
    const run = await this.repos.runs.findOne({ where: { id: step.runId } });
    if (!run) return;
    this.changed(run.organizationId);
    if (run.cleanupStatus === "running") await this.bumpCleanup(run);
    // Its job kept the run's place and its lock group (`hasPlace`): the next run may start now.
    else if (FINAL_RUN.includes(run.status)) await this.wakeNext(run);
    // Closed on its own, in a run that is under way (`failUnbegun`).
    else await this.bump(run);
  }

  /** Wires what other parts of pdmux report later; a port left out keeps its null default. */
  setPorts(ports: Partial<WorkflowPorts>): void {
    this.ports = { ...this.ports, ...ports };
  }

  /** Tells the events port, if there is one; a notice never fails the transition. */
  private event(send: (events: WorkflowEvents) => void): void {
    const events = this.ports.events;
    if (!events) return;
    try {
      send(events);
    } catch {
      // The port sends in the background and handles its own failures.
    }
  }

  /**
   * Every way a step reaches a service outside pdmux, or what others are told of: a request
   * through a connection, a tracker's client, the notifier, a host's files, the work claims.
   *
   * ⚠ THE ONLY WAY OUT. No step reads `deps.http`, `deps.transfers`, `deps.claims`, `dispatch.setRunTags`, `ports.notifier` or `issueTrackerClient`
   * itself (`dry-run.spec.ts` reads this file to hold that), so a step added later cannot
   * forget a dry run: in one, what would write is recorded and refused with `NotSent` where it
   * leaves, and a step that does not know `NotSent` fails with nothing sent. What reads still
   * goes out (`DRY_RUN_SENT_METHODS`, a tracker's find).
   */
  private outward(run: WorkflowRun, node: WorkflowNode, deadline?: number): Outward {
    const sender = this.deps.http ?? null;
    // Every request of a return shares one budget, including the final read after the move.
    const send: EgressSender | null = sender && deadline !== undefined
      ? (request) => sender({ ...request, timeoutMs: Math.max(1, Math.min(request.timeoutMs, deadline - this.now())) })
      : sender;
    const notifier = this.ports.notifier;
    const hostFiles = this.deps.transfers ? transferWriter(this.deps.transfers) : null;
    const claims = this.deps.claims ?? null;
    const tracker = (connection: ResolvedConnection, timeoutMs: number, deadlineAt?: number, clock?: TrackerClock): IssueTrackerClient | null =>
      send ? issueTrackerClient(connection, send, timeoutMs, clock, deadlineAt ?? null, this.trackerMemory) : null;
    const tags: RunTags = { set: (organizationId, leaseId, runId, list) => this.deps.dispatch.setRunTags(organizationId, leaseId, runId, list) };
    if (!run.dryRun) return { send, tracker, notifier, hostFiles, claims, tags, runJob: (_wouldSend: AgentRunNotSent, start: () => Promise<StepResult>) => start() };
    const options: DryRunOptions = {
      textMax: HTTP_TEXT_KEPT,
      // ⚠ WHAT KIND AND WHICH METHOD, NEVER WHAT: the body, the comment and the message are the run's.
      told: (wouldSend) => this.deps.audit({
        action: "workflow.not-sent",
        actorId: run.ownerId,
        actorName: run.ownerName,
        targetType: "workflow-run",
        targetId: run.id,
        metadata: { workflowId: run.workflowId, nodeId: node.id, kind: wouldSend.kind, ...(wouldSend.kind === "http" ? { method: wouldSend.method } : {}) },
      }),
    };
    return {
      send: send ? drySender(send, options) : null,
      tracker: (connection, timeoutMs, deadlineAt, clock) => {
        const client = tracker(connection, timeoutMs, deadlineAt, clock);
        return client ? dryTracker(client, options) : null;
      },
      notifier: notifier ? dryNotifier(options) : null,
      // A server without transfers refuses a save in a dry run as it would in a run.
      // One that was started to keep its files writes them, and only to its own folder.
      hostFiles: hostFiles ? (run.dryRunFiles ? temporaryWriter(hostFiles, run.id) : dryFileWriter(options)) : null,
      // A claim row is seen by others and its overlap tells people: a dry run compares and sets nothing.
      claims: claims ? dryClaims(claims, options) : null,
      // The tags are shown on a real session to everyone: held back, though the hold and its chip are real.
      tags: dryTags(options),
      // Claude would change files, push and spend money: nothing is started.
      runJob: (wouldSend: AgentRunNotSent, _start: () => Promise<StepResult>) => dryJob(options, wouldSend),
    };
  }

  /** The jobs of `agent.run` steps; the module gives it what the hosts say. */
  readonly agentRuns: AgentRunJobs;

  /** Told when an organization's workflows or runs change, so screens re-read them. */
  onChange(listener: (organizationId: string) => void): void {
    this.changed = listener;
  }

  private get repos(): EngineRepositories {
    return this.deps.repos;
  }

  private date(offsetMs = 0): Date {
    return new Date(this.now() + offsetMs);
  }

  // ---------------------------------------------------------------- definitions

  async definitionOf(versionId: string): Promise<{ definition: WorkflowDefinition; version: WorkflowVersion; expanded: boolean }> {
    const version = await this.repos.versions.findOneOrFail({ where: { id: versionId } });
    let cached = this.definitions.get(versionId);
    if (!cached) {
      const parsed = parseWorkflow(JSON.parse(version.definition) as unknown, { stored: true });
      // Stored only after it parsed; a row that no longer does is a bug, not input.
      if (!parsed.ok) throw new AppException("WORKFLOW_INVALID", "The stored workflow no longer parses", 500, parsed.issues);
      cached = { definition: parsed.definition, expanded: parsed.source !== undefined };
      if (this.definitions.size > 256) this.definitions.clear();
      this.definitions.set(versionId, cached);
    }
    return { ...cached, version };
  }

  /**
   * What a run runs: its own graph after expansion or an edit, else its version's.
   *
   * ⚠ READ IT FROM THE RUN ROW THE CALLER ACTS ON. The definition only changes with the
   * run's revision, so a loop that compares that revision when it acts knows it acted on
   * the definition it read.
   */
  async runDefinition(run: Pick<WorkflowRun, "id" | "versionId" | "definition">): Promise<{ definition: WorkflowDefinition; version: WorkflowVersion }> {
    const base = await this.definitionOf(run.versionId);
    if (run.definition === null || run.definition === undefined) return base;
    const cached = this.runDefinitions.get(run.id);
    if (cached && cached.text === run.definition) return { definition: cached.definition, version: base.version };
    const parsed = parseWorkflow(JSON.parse(run.definition) as unknown, { stored: true, expanded: true });
    if (!parsed.ok) throw new AppException("WORKFLOW_INVALID", "The run's definition no longer parses", 500, parsed.issues);
    if (this.runDefinitions.size > 256) this.runDefinitions.clear();
    this.runDefinitions.set(run.id, { text: run.definition, definition: parsed.definition });
    return { definition: parsed.definition, version: base.version };
  }

  // ---------------------------------------------------------------- runs

  /**
   * Records a run and queues its start. A second delivery with the same id returns the
   * first run instead of making another.
   */
  async createRun(input: {
    workflow: Workflow;
    trigger: WorkflowTrigger;
    inputs: Record<string, string | number | boolean>;
    triggerData: Record<string, unknown> | null;
    deliveryId: string | null;
    startedBy: { id: string; name: string } | null;
    /** The API key whose call started it, or which made the address of the webhook that did. */
    startedViaKeyId?: string | null;
    /** A dry run (`WorkflowRun.dryRun`): only a manual start, by a person or a key, asks for one. */
    dryRun?: boolean;
    /** The dry run saves its issue files to a folder of its own and removes them when it ends (`WorkflowRun.dryRunFiles`). */
    dryRunFiles?: boolean;
    /** The issue the run is about, when whoever started it said (a person, or a tool). */
    subject?: RunSubject | null;
    /** Records the run in the place of a plain insert; one that refuses it throws. */
    record?: (row: WorkflowRun) => Promise<void>;
  }): Promise<{ run: WorkflowRun; duplicate: boolean }> {
    const { workflow } = input;
    // ⚠ A TRIGGER NEVER STARTS A DRY RUN. A schedule, a webhook or an event that did would do
    // nothing outside every time it fired, and nobody would be watching to notice.
    if (input.dryRun === true && input.trigger !== "manual") {
      throw new AppException("DRY_RUN_MANUAL_ONLY", "Only a person or a key starting a run by hand can start a dry run", 400);
    }
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    const { definition, expanded } = await this.definitionOf(version.id);
    const approval = startApproval(definition, input.trigger);
    const id = randomUUID();
    const row: Partial<WorkflowRun> = {
      id,
      organizationId: workflow.organizationId,
      workflowId: workflow.id,
      versionId: version.id,
      version: version.version,
      // Keep one ordinary graph for every reader of this run, even after a restart or a new version.
      ...(expanded ? { definition: JSON.stringify(definition) } : {}),
      ownerId: workflow.ownerId,
      ownerName: workflow.ownerName,
      ownerTier: null,
      trigger: input.trigger,
      deliveryId: input.deliveryId,
      status: approval ? "pending" : "queued",
      revision: 0,
      inputs: input.inputs,
      triggerData: input.triggerData,
      code: null,
      message: null,
      startedById: input.startedBy?.id ?? null,
      startedByName: input.startedBy ? cutText(input.startedBy.name, 255) : null,
      startedViaKeyId: input.startedViaKeyId ?? null,
      continuedFromRunId: null,
      continuedFromNodeId: null,
      dryRun: input.dryRun === true,
      dryRunFiles: input.dryRun === true && input.dryRunFiles === true ? "kept" : null,
      subjectKey: input.subject?.key ?? null,
      subjectUrl: input.subject?.url ?? null,
      ...lockOf(definition),
      createdAt: this.date(),
      startedAt: null,
      finishedAt: null,
      updatedAt: this.date(),
    };
    try {
      if (input.record) await input.record(row as WorkflowRun);
      else await this.repos.runs.insert(row as QueryDeepPartialEntity<WorkflowRun>);
    } catch (error: unknown) {
      if (input.deliveryId === null) throw error;
      const existing = await this.repos.runs.findOne({ where: { workflowId: workflow.id, deliveryId: input.deliveryId } });
      if (!existing) throw error;
      return { run: existing, duplicate: true };
    }
    await this.queueStart(row as WorkflowRun, definition, approval);
    return { run: await this.repos.runs.findOneOrFail({ where: { id } }), duplicate: false };
  }

  /**
   * Records a run of one node (`node-run.ts`) and puts it in line to start. It waits for no start approval: the person who
   * asks for it is the one an approval would ask, or an administrator.
   */
  async createNodeRun(input: {
    workflow: Workflow;
    /** The run's own definition, with the node on `hostId`. */
    definition: WorkflowDefinition;
    nodeId: string;
    hostId: string;
    inputs: WorkflowRun["inputs"];
    triggerData: Record<string, unknown> | null;
    subject: RunSubject | null;
    steps: readonly PutIn[];
    startedBy: { id: string; name: string };
    /** The key it was asked with, as for any run; null for a person signed in. */
    startedViaKeyId: string | null;
  }): Promise<WorkflowRun> {
    const { workflow } = input;
    await assertNodeRunHost(this.deps.hosts, workflow.organizationId, input.hostId, input.definition);
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    const run = await recordNodeRun(this.repos, {
      id: randomUUID(), organizationId: workflow.organizationId, workflowId: workflow.id, versionId: version.id, version: version.version,
      ownerId: workflow.ownerId, ownerName: workflow.ownerName, ownerTier: null, trigger: "manual", deliveryId: null, status: "queued", revision: 0,
      inputs: input.inputs, triggerData: input.triggerData, definition: JSON.stringify(input.definition), onlyNodeId: input.nodeId, dryRun: true,
      startedById: input.startedBy.id, startedByName: cutText(input.startedBy.name, 255), startedViaKeyId: input.startedViaKeyId,
      subjectKey: input.subject?.key ?? null, subjectUrl: input.subject?.url ?? null, createdAt: this.date(), updatedAt: this.date(),
    }, input.steps, this.date());
    await this.enqueue(FLOW_START_JOB, { runId: run.id }, { deduplicationKey: `start:${run.workflowId}:${run.id}` });
    this.changed(run.organizationId);
    return run;
  }

  /** A run just recorded waits for its start approval, or goes in line to start. */
  private async queueStart(row: WorkflowRun, definition: WorkflowDefinition, approval: boolean): Promise<void> {
    const trigger = triggerOf(definition);
    if (approval && trigger) {
      const deadline = this.date(APPROVAL_TIMEOUT_MS);
      await this.insertStep(row, trigger, {
        status: "waiting",
        wakeKind: "approval",
        wakeKey: row.organizationId,
        deadlineAt: deadline,
        startedAt: this.date(),
        output: {
          title: `Start ${definition.name}?`,
          message: row.trigger === "continue" ? "A person wants to continue an earlier run of this workflow." : `A ${row.trigger} wants to start this workflow.`,
          options: [{ id: "approve", label: "Start" }, { id: "reject", label: "Do not start" }],
          start: true,
          // What asked, so each screen says it in its reader's language rather than this English.
          trigger: row.trigger,
        },
      });
      const step = await this.repos.steps.findOne({ where: { runId: row.id, nodeId: trigger.id } });
      if (step) {
        await this.wake(step.id, APPROVAL_TIMEOUT_MS);
        this.event((events) => events.approval(row, step, step.output));
      }
    } else {
      await this.enqueue(FLOW_START_JOB, { runId: row.id }, { deduplicationKey: `start:${row.workflowId}:${row.deliveryId ?? row.id}` });
    }
    this.changed(row.organizationId);
  }

  /**
   * A new run of an ended run's definition, from `nodeId` on (`planRunContinue`): the steps
   * that finished before it are carried over with their outputs and not run again; it and
   * everything after it run. The ended run is not changed.
   *
   * ⚠ NOTHING IS WRITTEN UNTIL EVERYTHING HOLDS. The plan, the confirmation and the sessions
   * the carried steps held are settled first; the run and its carried steps are then written
   * in one transaction, so a refusal leaves no run behind and no session held.
   *
   * ⚠ THE OLD RUN'S SESSIONS ARE TAKEN AGAIN NOW, NOT WHEN IT STARTS. Its leases went back
   * when it ended. A session that is gone or held by someone else refuses the continue
   * (`SESSION_TAKEN`), and so does one a person typed into (`LEASE_INTERVENED`, `expectRead`,
   * the question a retry and a skip ask): the steps after would type over that person.
   * While the server drains it lets go of them again, and takes them once more when it starts (`takeSessionsBack`).
   *
   * It is otherwise an ordinary run: it waits for room behind its owner's and its
   * workflow's limits, waits for a start approval when the workflow asks for one, and is
   * announced and audited as any run is. Its trigger is `continue`, and it has no delivery
   * id, so no webhook's or event's de-duplication key is used twice.
   */
  async continueRun(input: {
    from: WorkflowRun;
    workflow: Workflow;
    nodeId: string;
    confirm: boolean;
    startedBy: { id: string; name: string };
    startedViaKeyId?: string | null;
    /** The typing into the old run's sessions that the person read (`expectRead`). */
    seen?: readonly SeenTyping[];
  }): Promise<WorkflowRun> {
    const { from, workflow } = input;
    const { definition, preview, kept, steps } = await this.continuePlan(from, input.nodeId);
    if (preview.confirm && !input.confirm) {
      throw new AppException("CONTINUE_CONFIRM_REQUIRED", `${input.nodeId} types into a session or starts a program there; continue again with confirm: true`, 400, {
        nodeId: input.nodeId,
        nodeType: preview.nodeType,
        ...(preview.session ? { session: preview.session } : {}),
      });
    }
    const id = randomUUID();
    const read = await this.expectRead(from, steps, input.seen ?? [], kept);
    const leases = await this.leaseCarried(from, definition, kept, id);
    const row: Partial<WorkflowRun> = {
      id,
      organizationId: from.organizationId,
      workflowId: from.workflowId,
      versionId: from.versionId,
      version: from.version,
      ownerId: workflow.ownerId,
      ownerName: workflow.ownerName,
      ownerTier: null,
      trigger: "continue",
      deliveryId: null,
      status: "queued",
      revision: 0,
      inputs: withInputDefaults(definition.inputs, from.inputs),
      // The old run's own copy of the definition, when a person changed it, else its version's.
      definition: from.definition,
      triggerData: from.triggerData,
      code: null,
      message: null,
      startedById: input.startedBy.id,
      startedByName: cutText(input.startedBy.name, 255),
      startedViaKeyId: input.startedViaKeyId ?? null,
      continuedFromRunId: from.id,
      continuedFromNodeId: input.nodeId,
      // A dry run continues dry: its earlier steps sent nothing, and the rest must not either.
      dryRun: from.dryRun,
      dryRunFiles: from.dryRunFiles === null ? null : "kept",
      // The same issue: a continued run is another try at it, and its find does not skip it (`QueueMemory`).
      subjectKey: from.subjectKey,
      subjectUrl: from.subjectUrl,
      // What the person let this run type after: its waits do not take `intervened` for it, as after a retry.
      ...(read.length > 0 ? { changes: read.map((one) => ({ at: this.date().toISOString(), byId: input.startedBy.id, byName: cutText(input.startedBy.name, 255), revision: 0, action: "acknowledge" as const, ...one })) } : {}),
      ...lockOf(definition),
      createdAt: this.date(),
      startedAt: null,
      finishedAt: null,
      updatedAt: this.date(),
    };
    const approval = startApproval(definition, "continue");
    if (approval) row.status = "pending";
    try {
      await this.repos.runs.manager.transaction(async (manager) => {
        await this.subjectFree(manager, from, definition);
        await manager.getRepository(this.repos.runs.target).insert(row as QueryDeepPartialEntity<WorkflowRun>);
        for (const [index, step] of kept.entries()) {
          const lease = leases.find((candidate) => candidate.stepId === step.id);
          await manager.getRepository(this.repos.steps.target).insert(stepPatch({
            id: randomUUID(),
            runId: id,
            organizationId: from.organizationId,
            nodeId: step.nodeId,
            nodeType: step.nodeType,
            status: step.status,
            attempt: step.attempt,
            wakes: 0,
            branch: step.branch,
            output: lease ? lease.output : step.output,
            code: step.code,
            message: step.message,
            hostId: step.hostId,
            wakeKind: null,
            wakeKey: null,
            deadlineAt: null,
            wakeAt: null,
            dispatchId: step.dispatchId,
            decision: step.decision,
            carriedFromRunId: from.id,
            pass: step.pass,
            startedAt: step.startedAt,
            finishedAt: step.finishedAt,
            // In the order the old run made them, before anything the new run makes.
            createdAt: this.date(index - kept.length),
            updatedAt: this.date(),
          }));
        }
      });
    } catch (error: unknown) {
      for (const lease of leases) await this.deps.dispatch.releaseLease(from.organizationId, lease.leaseId).catch(() => undefined);
      throw error;
    }
    await this.queueStart(row as WorkflowRun, definition, approval);
    if (leases.length > 0) {
      if ((await this.drain()).on) await this.letGoOfSessions();
      await this.refreshWatch();
    }
    return this.repos.runs.findOneOrFail({ where: { id } });
  }

  /**
   * ⚠ A CONTINUED RUN TAKES ITS OLD RUN'S ISSUE WITHOUT A FIND, so it is refused where a find would pass the
   * issue over as `held` (§3.10): while another open run that is not dry works on it, of this workflow or,
   * with `held: any`, of the organization. A dry run holds nothing and is not refused. On PostgreSQL under
   * the find's lock on the key, so a find taking the issue at this moment and this continue do not both get it.
   */
  private async subjectFree(manager: Repository<WorkflowRun>["manager"], from: WorkflowRun, definition: WorkflowDefinition): Promise<void> {
    const held = continueHeld(definition);
    if (from.dryRun || !from.subjectKey) return;
    if (manager.connection.options.type === "postgres") {
      await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [subjectLockKey(from.organizationId, from.subjectKey)]);
    }
    const claim = await manager.getRepository(WorkflowIssueRecord).findOneBy({ organizationId: from.organizationId, subjectKey: from.subjectKey, claimRunId: Not(IsNull()) });
    if (claim) throw new AppException("CONTINUE_SUBJECT_HELD", "Wait for the other run to release this issue", 409, { subject: from.subjectKey, runId: claim.claimRunId });
    if (held === "off") return;
    const other = await manager.getRepository(this.repos.runs.target).findOne({
      where: { organizationId: from.organizationId, subjectKey: from.subjectKey, status: In(OPEN_RUN), dryRun: false, ...(held === "workflow" ? { workflowId: from.workflowId } : {}) },
      select: { id: true },
    });
    if (other) throw new AppException("CONTINUE_SUBJECT_HELD", `Another run is working on ${from.subjectKey}; continue once it has ended`, 409, { subject: from.subjectKey, runId: other.id });
  }

  /**
   * ⚠ NO SECOND CLAUDE BESIDE THE FIRST, nor a second command that runs detached: an ended run goes on, in itself or in another, only once its job is gone or its host could not
   * confirm that (`AgentRunJobs.close`, 45 s at most). After that the run may go on, and an `agent.run` in it still waits until the host
   * has said that the old job is gone (`AgentRunJobs.earlier`). The sentence holds for a step that is tried again too: after the stop, that is
   * refused for good (`RUN_NOT_RESUMABLE`), and continuing is what is left.
   */
  private jobsGone(run: WorkflowRun, steps: readonly WorkflowStep[]): void {
    if (!FINAL_RUN.includes(run.status) || !steps.some((step) => heldJob(step) && ACTIVE_STEP.includes(step.status))) return;
    throw new AppException("AGENT_RUN_STOPPING", "What this run started on a host is still being stopped; continue the run from a step once it has stopped", 409, { revision: run.revision });
  }

  /** What continuing `from` at `nodeId` would carry over and run again; refused as `continueRun` would. Writes nothing. */
  async continuePreview(from: WorkflowRun, nodeId: string): Promise<ContinuePreview> {
    return (await this.continuePlan(from, nodeId)).preview;
  }

  private async continuePlan(from: WorkflowRun, nodeId: string): Promise<{ definition: WorkflowDefinition; steps: WorkflowStep[]; preview: ContinuePreview; kept: WorkflowStep[] }> {
    // Its steps hold values a person put in, which no run of the workflow may go on from as if they had happened.
    if (from.onlyNodeId) throw new AppException("CONTINUE_NOT_ALLOWED", "This run ran one node by itself, with values put in for the steps before it; it cannot be continued", 409);
    if (!FINAL_RUN.includes(from.status)) throw runNotFinished(from.status);
    // Its clean-up may be resetting what the continued run would build on.
    if (from.cleanupStatus === "running") throw new AppException("CLEANUP_RUNNING", "This run's clean-up is still running; continue it once the clean-up has ended", 409);
    const { definition } = await this.runDefinition(from);
    const steps = await this.repos.steps.find({ where: { runId: from.id } });
    this.jobsGone(from, steps);
    // The new run inherits the old run's subject (`continueRun`): a step reading it resolves as it will when it runs.
    const subject = from.subjectKey ? { key: from.subjectKey, url: from.subjectUrl ?? null } : null;
    const plan = planRunContinue(definition, { steps, inputs: withInputDefaults(definition.inputs, from.inputs), trigger: from.triggerData, subject }, nodeId);
    if (!plan.ok) throw continueRefusal(plan);
    // The rows taken over: the run's own the plan carries, and each kept pass of a repeat group.
    const kept = steps.filter((step) => !step.cleanup && continueCarriesStep(definition, plan, step));
    const output = lastPick(kept.filter((step) => step.nodeId === plan.sessionNode))?.output;
    const session = output && typeof output.sessionKey === "string"
      ? { hostLabel: typeof output.hostLabel === "string" ? output.hostLabel : null, sessionName: typeof output.sessionName === "string" ? output.sessionName : output.sessionKey }
      : null;
    const node = definition.nodes.find((candidate) => candidate.id === nodeId);
    const gone = await savedGone(this.repos, from, kept);
    if (gone) throw new AppException("CONTINUE_SAVED_GONE", `The files ${gone.nodeId} saved were removed, or are about to be; continue from ${gone.nodeId} to save them again`, 409, { nodeId: gone.nodeId });
    const temporary = temporaryStep(kept);
    if (temporary) throw this.filesGone(temporary);
    return {
      definition,
      steps,
      preview: { nodeId, nodeType: node?.type ?? "", carried: plan.carried, runs: plan.runs, confirm: plan.confirm, session },
      kept,
    };
  }

  /**
   * Takes again the sessions the carried steps held when the old run ended, refusing as a
   * whole: a session gone, held by somebody else, or not known to be the one it was
   * (`sameAsHeld`). Typing in one was asked about before (`expectRead`). An account slot the pick held goes with its session again.
   */
  private async leaseCarried(from: WorkflowRun, definition: WorkflowDefinition, steps: WorkflowStep[], runId: string): Promise<Array<{ stepId: string; leaseId: string; output: Record<string, unknown> }>> {
    const released = releasedLeases(steps);
    const taken: Array<{ stepId: string; leaseId: string; output: Record<string, unknown> }> = [];
    try {
      for (const pick of steps) {
        const output = pick.output;
        if (pick.nodeType !== "session.pick" || pick.status !== "succeeded" || !output) continue;
        if (typeof output.leaseId !== "string" || typeof output.hostId !== "string" || typeof output.sessionKey !== "string" || released.has(output.leaseId)) continue;
        const name = String(output.sessionName ?? output.sessionKey);
        const backend: DispatchBackend = output.backend === "native" ? "native" : "tmux";
        const view = await this.deps.hosts.getView(from.organizationId, output.hostId).catch(() => null);
        const found = view?.sessions.find((candidate) => sessionKeyOf(candidate, backend) === output.sessionKey);
        if (!found) throw new AppException("SESSION_TAKEN", `The session ${name} is gone`, 409, { nodeId: pick.nodeId, reason: "SESSION_GONE" });
        let leaseId: string;
        let expiresAt: string;
        try {
          ({ leaseId, expiresAt } = await this.deps.dispatch.lease(from.organizationId, output.hostId, { backend, sessionKey: output.sessionKey }, this.caller(from), LEASE_TTL_MS, runId, pickLimit(from.workflowId, definition, [output.sessionName], runId !== from.id)));
        } catch (error: unknown) {
          if (!(error instanceof AppException)) throw error;
          throw new AppException("SESSION_TAKEN", `The session ${name} is no longer free for a run`, 409, { nodeId: pick.nodeId, reason: error.code });
        }
        const lease = { stepId: pick.id, leaseId, output: { ...withoutEnd(output), leaseId } };
        taken.push(lease);
        const same = await this.sameAsHeld(from.organizationId, output.hostId, { backend, sessionKey: output.sessionKey }, output);
        if (!same) throw mayBeAnother(name, { nodeId: pick.nodeId });
        Object.assign(lease.output, same);
        if (!(await this.accountAgain(from, definition, pick, { leaseId, expiresAt }))) throw accountBusy(name, { nodeId: pick.nodeId });
        await this.aiAgain(from, pick, { leaseId, expiresAt }, { nodeId: pick.nodeId }, runId);
      }
    } catch (error: unknown) {
      for (const lease of taken) await this.deps.dispatch.releaseLease(from.organizationId, lease.leaseId).catch(() => undefined);
      throw error;
    }
    return taken;
  }

  /**
   * Claims again the slot of the account that the session of `pick` works with (`accountResource`), where the pick held one. It belongs
   * to the lease: whatever gives that back or renews it does the same with both. False while another run drives the account.
   *
   * The output says the account's name alone, and the node whose it is: a node that has started can no longer change.
   */
  private async accountAgain(run: WorkflowRun, definition: WorkflowDefinition, pick: WorkflowStep, { leaseId, expiresAt }: { leaseId: string; expiresAt: string }): Promise<boolean> {
    const { account, hostId } = pick.output ?? {};
    const resource = pickAccountResource(withProgram(definition.nodes.find((node) => node.id === pick.nodeId), pickedAiOf(pick.output)), account);
    if (!resource || typeof hostId !== "string") return true;
    return this.deps.slots.claim([{ resource, organizationId: run.organizationId, hostId, kind: "flow", holderId: leaseId, expiresAt: new Date(expiresAt) }]);
  }

  /** The same for the place of the AI that `pick` chose, by the limit it has now, for the run `runId`; refused while other runs have them all. */
  private async aiAgain(run: WorkflowRun, pick: WorkflowStep, { leaseId, expiresAt }: { leaseId: string; expiresAt: string }, details: Record<string, unknown>, runId = run.id): Promise<void> {
    const ai = pickedAiOf(pick.output);
    const hostId = pick.output?.hostId;
    if (!ai || run.dryRun || typeof hostId !== "string") return;
    const now = (await this.deps.ais?.records(run.organizationId))?.find(({ id }) => id === ai.id);
    const max = now?.kind === "ai" ? (now.spec.maxConcurrent ?? null) : null;
    const taken = await this.deps.slots.claimAi({ aiId: ai.id, max }, { organizationId: run.organizationId, hostId, holderId: leaseId, runId, expiresAt: new Date(expiresAt) });
    if (!taken) throw aiBusy(ai.name, details);
  }

  /**
   * While the server drains, a run that has not started holds no session: it cannot start before the drain ends, and a run under way
   * may need that session to come to its end. Only a continued run has any by then.
   */
  private async letGoOfSessions(): Promise<void> {
    const waiting = await this.repos.runs.find({ where: { trigger: "continue", status: In(["pending", "queued"]) }, select: { id: true, organizationId: true } });
    for (const { id, organizationId } of waiting) {
      for (const { leaseId } of (await this.deps.dispatch.leasesOfRun?.(organizationId, id)) ?? []) {
        // ⚠ ASKED FOR EACH ONE: once the drain has ended, the run may have started with it.
        if (!(await this.drain()).on) return;
        // The minute's sweep tries again.
        await this.deps.dispatch.releaseLease(organizationId, leaseId).catch(() => undefined);
      }
    }
  }

  /**
   * Takes the sessions a continued run let go of while the server drained, now that it starts. One that is gone, held by somebody
   * else or typed into since it was made ends the run, with what a continue would have been refused with. False when it does not start.
   *
   * ⚠ ONE START OF IT AT A TIME, on whichever server: the second would find the session held, by this same run, and end it for that.
   */
  private async takeSessionsBack(run: WorkflowRun): Promise<boolean> {
    if (run.trigger !== "continue" || !this.deps.dispatch.leasesOfRun) return true;
    const [first] = (await this.letGoPicks(run)).lost;
    if (!first) return true;
    const turn = randomUUID();
    const claimed = await this.deps.slots.claim([{ resource: `take-back:${run.id}`, organizationId: run.organizationId, hostId: String(first.output.hostId), kind: "flow", holderId: turn, expiresAt: new Date(this.now() + TAKE_BACK_MS) }]);
    if (!claimed) return false;
    try {
      return await this.takeLost(run);
    } finally {
      await this.deps.slots.release(turn);
    }
  }

  /** The picks of a run whose lease is gone (`lost`), and the leases it has that none of its picks names. */
  private async letGoPicks(run: WorkflowRun): Promise<{ steps: WorkflowStep[]; lost: ReturnType<typeof heldPicks>; strays: string[] }> {
    const steps = await this.repos.steps.find({ where: { runId: run.id }, order: { createdAt: "ASC" } });
    const held = ((await this.deps.dispatch.leasesOfRun?.(run.organizationId, run.id)) ?? []).map((lease) => lease.leaseId);
    const picks = heldPicks(steps);
    return { steps, lost: picks.filter((pick) => !held.includes(pick.output.leaseId)), strays: held.filter((leaseId) => !picks.some((pick) => pick.output.leaseId === leaseId)) };
  }

  private async takeLost(run: WorkflowRun): Promise<boolean> {
    const { steps, lost, strays } = await this.letGoPicks(run);
    // Taken by a start whose server stopped before it was written down.
    if (lost.length > 0) for (const leaseId of strays) await this.deps.dispatch.releaseLease(run.organizationId, leaseId);
    let taken: Awaited<ReturnType<WorkflowEngine["leaseCarried"]>>;
    try {
      const typed = await this.typedSinceTaken(run, steps, lost);
      if (typed.length > 0) throw typedInto(run, typed);
      taken = await this.leaseCarried(run, (await this.runDefinition(run)).definition, lost, run.id);
    } catch (error: unknown) {
      if (!(error instanceof AppException)) throw error;
      await this.finishRun(run, "failed", error.code, error.message, run.revision);
      return false;
    }
    for (const lease of taken) await this.repos.steps.update({ id: lease.stepId }, stepPatch({ output: lease.output, updatedAt: this.date() }));
    if (await this.repos.runs.existsBy({ id: run.id, status: "queued" })) return true;
    // Cancelled meanwhile, by somebody who may have read the steps before these sessions were on them.
    for (const lease of taken) await this.deps.dispatch.releaseLease(run.organizationId, lease.leaseId).catch(() => undefined);
    return false;
  }

  /** The start job: a queued run takes its owner's authority and begins, or keeps waiting for room. */
  async start(payload: unknown): Promise<void> {
    if (isRecord(payload) && typeof payload.workflowId === "string" && payload.scheduled === true) {
      await this.fireSchedule(payload.workflowId);
      return;
    }
    if (isRecord(payload) && payload.event !== undefined) {
      await this.fireEvent(payload.event);
      return;
    }
    if (isRecord(payload) && payload.drainEnded !== undefined) {
      await this.wakeHeld(payload.drainEnded);
      return;
    }
    const runId = isRecord(payload) && typeof payload.runId === "string" ? payload.runId : null;
    if (!runId) return;
    const run = await this.repos.runs.findOne({ where: { id: runId } });
    if (!run || run.status !== "queued") return;
    // Off, or the owner is at their limit: the run stays queued. A finishing run or the
    // sweeper wakes it.
    if (!(await this.deps.flags.workflows())) return;
    const drain = await this.drain();
    // Kept in the queue, where `drainTurned` finds it.
    if (drain.on) return;
    const { definition } = await this.runDefinition(run);
    // ⚠ A RUN IN CLEAN-UP STILL COUNTS. Its clean-up resets what the run touched; a run that
    // started beside it (with `maxRuns: 1`, the one run allowed) would work on a half-reset host.
    const limits = { maxRuns: maxRunsFor(run, definition), owner: await this.ownerLimit(run), ...this.serverLimit() };
    if (await noPlace(this.repos.runs, run, limits)) {
      // Held back by something other than its lock group: it does not stand in the group's line meanwhile.
      await this.leaveLine(run);
      return;
    }
    const tier = await this.deps.authority.ceilingFor(run.ownerId, run.organizationId);
    if (!tier) {
      await this.finishRun(run, "failed", "OWNER_UNAUTHORIZED", "The workflow's owner no longer has access to this fleet");
      return;
    }
    if (!(await this.takeSessionsBack(run))) return;
    // ⚠ THE PLACE IS TAKEN HERE, with the count in the same statement; the read above only spares the work.
    const patch = { status: "running", revision: run.revision + 1, ownerTier: tier, startedAt: this.date(), updatedAt: this.date(), ...(await this.startDue(run, definition)) } as const;
    const group = groupOfRun(run, definition, drainEndOf(drain));
    if (group) {
      const tried = await startInGroup(this.repos.runs, run, limits, group, patch, this.date());
      if (tried === "busy") await this.finishRun(run, "cancelled", "GROUP_BUSY", `The lock group ${group.name} was taken, and this workflow does not wait for it`, run.revision);
      // It stood in line for a moment: whoever saw it there looks again.
      if (tried === "limit" || tried === "off") await this.wakeGroup(run.organizationId, group.name);
      if (tried === "in-line" && !run.lockWaiting) this.changed(run.organizationId);
      if (tried !== "started") return;
    } else if (!(await takePlace(this.repos.runs, run, { status: "queued", revision: run.revision }, limits, patch))) return;
    await this.started(run, definition);
  }

  /**
   * The start a person approved has already asked somebody, so it is announced as the run is moved to running, and is due from that same
   * write on. Any other run is announced by `advance` when it first acts (run-acts.ts).
   */
  private async startDue(run: WorkflowRun, definition: WorkflowDefinition): Promise<{ startDueAt?: Date }> {
    const trigger = triggerOf(definition);
    const opened = trigger ? await this.repos.steps.findOne({ where: { runId: run.id, nodeId: trigger.id } }) : null;
    return opened?.decision ? { startDueAt: this.date() } : {};
  }

  /** A run that has just been moved to running: its trigger's step, its notice, its audit row and its first advance. */
  private async started(run: WorkflowRun, definition: WorkflowDefinition): Promise<void> {
    const trigger = triggerOf(definition);
    const opened = trigger ? await this.repos.steps.findOne({ where: { runId: run.id, nodeId: trigger.id } }) : null;
    if (opened?.decision) await this.tellStart(run);
    if (trigger && !opened && !run.onlyNodeId) {
      // The body stays on the run, where templates read it; a step's output is shown on screens.
      await this.insertStep(run, trigger, { status: "succeeded", startedAt: this.date(), finishedAt: this.date(), output: triggerOutput(run.trigger) });
    }
    this.deps.audit({
      action: "workflow.run.start",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow",
      targetId: run.workflowId,
      metadata: {
        runId: run.id,
        trigger: run.trigger,
        version: run.version,
        startedById: run.startedById,
        ...(run.continuedFromRunId ? { continuedFromRunId: run.continuedFromRunId, continuedFromNodeId: run.continuedFromNodeId } : {}),
        ...(run.dryRun ? { dryRun: true } : {}),
        ...(run.onlyNodeId ? { onlyNodeId: run.onlyNodeId } : {}),
        ...(run.lockGroup ? { lockGroup: run.lockGroup, lockMode: run.lockMode, lockWaitedSeconds: run.lockWaiting ? Math.max(0, Math.round((this.now() - waitingSince(run).getTime()) / 1000)) : 0 } : {}),
      },
    });
    this.changed(run.organizationId);
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${run.revision + 1}` });
  }

  /** The limit of the run's owner, for the statement that starts it. A run of one node is not counted, and is held back by none. */
  private async ownerLimit(run: Pick<WorkflowRun, "organizationId" | "ownerId" | "onlyNodeId">): Promise<StartLimits["owner"]> {
    return run.onlyNodeId ? null : { id: run.ownerId, max: await this.runsPerOwner(run.organizationId) };
  }

  /**
   * How many runs one owner may have going at once in the organization.
   * ⚠ A SETTING THAT CANNOT BE READ IS THE DEFAULT, never "no limit".
   */
  private async runsPerOwner(organizationId: string): Promise<number> {
    try {
      return (await this.deps.settings.resolve(organizationId)).workflowRunsPerOwner ?? OWNER_RUN_CAP;
    } catch (error: unknown) {
      this.logger.warn(`Read the run limit failed, using ${OWNER_RUN_CAP} scope=${organizationId}: ${String(error)}`);
      return OWNER_RUN_CAP;
    }
  }

  /** The organization's limit was raised: its waiting runs look again now. What this loses, the minute's sweep finds. */
  async runLimitRaised(organizationId: string): Promise<void> {
    for (const run of await wakeable(this.repos.runs).andWhere("run.organizationId = :organizationId", { organizationId }).take(200).getMany()) await this.wakeRun(run);
  }

  /**
   * Why each queued run among `runs` is not running: the same checks the start makes, in its order. A run in its lock group's line
   * is left out (its own wait is shown); so is a queued run nothing holds back, which starts on the next job.
   */
  async queueReasons(runs: ReadonlyArray<WorkflowRun>): Promise<Map<string, QueueReason>> {
    const reasons = new Map<string, QueueReason>();
    const waiting = runs.filter((run) => run.status === "queued" && !run.lockWaiting);
    if (waiting.length === 0) return reasons;
    if (!(await this.deps.flags.workflows())) {
      for (const run of waiting) reasons.set(run.id, { code: "WORKFLOWS_OFF" });
      return reasons;
    }
    if ((await this.drain()).on) {
      for (const run of waiting) reasons.set(run.id, { code: "DRAINING" });
      return reasons;
    }
    const caps = new Map<string, number>();
    const owners = new Map<string, number>();
    const placed = new Map<string, number>();
    for (const run of waiting) {
      if (!run.onlyNodeId) {
        const { organizationId } = run;
        const owner = `${organizationId}|${run.ownerId}`;
        if (!caps.has(organizationId)) caps.set(organizationId, await this.runsPerOwner(organizationId));
        if (!owners.has(owner)) owners.set(owner, await ownerOpen(this.repos.runs, run));
        const limit = caps.get(organizationId)!;
        const open = owners.get(owner)!;
        if (open >= limit) {
          reasons.set(run.id, { code: "OWNER_LIMIT", limit, open });
          continue;
        }
      }
      const limit = maxRunsFor(run, (await this.runDefinition(run)).definition);
      if (limit === null) continue;
      if (!placed.has(run.workflowId)) placed.set(run.workflowId, (await placeHolders(this.repos.runs, run.workflowId, null)).length);
      const open = placed.get(run.workflowId)!;
      if (open >= limit) reasons.set(run.id, { code: "WORKFLOW_LIMIT", limit, open });
    }
    return reasons;
  }

  // ---------------------------------------------------------------- the server's drain (`workflow-drain.ts`)

  private async drain(): Promise<DrainState> {
    return (await this.deps.drain?.read()) ?? NEVER_DRAINED;
  }

  /** The drain's condition for the statement that starts a run. */
  private serverLimit(): Pick<StartLimits, "server"> {
    return this.deps.drain ? { server: NOT_DRAINING } : {};
  }

  /** When the server's last drain ended: a run recorded by then was held back by it. */
  async drainEnd(): Promise<Date | null> {
    return drainEndOf(await this.drain());
  }

  /**
   * A person turned the drain. On: nobody stands in a lock group's line meanwhile, where a wait runs out, and no run that waits
   * holds a session. Off: every queued run looks again, oldest first.
   *
   * ⚠ THE REQUEST ONLY ASKS FOR THAT (`wakeHeld`): thousands may wait, and whoever turned it waits for the answer.
   */
  async drainTurned(on: boolean): Promise<void> {
    if (on) {
      await leaveLines(this.repos.runs);
      await this.letGoOfSessions();
    } else await this.enqueue(FLOW_START_JOB, { drainEnded: null }, {});
    const waiting = await this.repos.runs.createQueryBuilder("run").select("run.organizationId", "id").distinct(true).where(`"run"."status" = 'queued'`).getRawMany<{ id: string }>();
    for (const { id } of waiting) this.changed(id);
  }

  /**
   * Wakes the runs the drain held back, a part at a time: each part's start jobs go into the queue before the job for the next,
   * so the runs look for a place in the order they were made. `after` is the last run of the part before.
   *
   * Nothing is lost where this stops, with its server or because the drain was turned on again: a run that was not woken is
   * still queued, and the minute's sweep or the next end of a drain finds it.
   */
  private async wakeHeld(after: unknown): Promise<void> {
    if ((await this.drain()).on) return;
    const held = wakeable(this.repos.runs).addOrderBy("run.id", "ASC").select(["run.id", "run.revision", "run.createdAt"]).take(HELD_WOKEN);
    if (isRecord(after)) held.andWhere("(run.createdAt > :madeAt OR (run.createdAt = :madeAt AND run.id > :madeId))", { madeAt: new Date(String(after.createdAt)), madeId: String(after.id) });
    const runs = await held.getMany();
    for (const run of runs) await this.wakeRun(run);
    const last = runs.at(-1);
    if (last && runs.length === HELD_WOKEN) await this.enqueue(FLOW_START_JOB, { drainEnded: { createdAt: last.createdAt.toISOString(), id: last.id } }, {});
  }

  /** Takes a queued run out of its lock group's line; whoever stood behind it looks again. */
  private async leaveLine(run: WorkflowRun): Promise<void> {
    if (!run.lockWaiting || !run.lockGroup) return;
    const left = await this.repos.runs.update({ id: run.id, status: "queued", lockWaiting: true }, { lockWaiting: false, updatedAt: this.date() });
    if (left.affected) await this.wakeGroup(run.organizationId, run.lockGroup);
  }

  /** Wakes the runs at the front of a lock group's line that can start now (`frontOfLine`). */
  private async wakeGroup(organizationId: string, name: string): Promise<void> {
    for (const run of await frontOfLine(this.repos.runs, organizationId, name)) await this.wakeRun(run);
  }

  /**
   * Starts a run that waits for its lock group without waiting any longer. A person's choice (`WorkflowsService`
   * holds it to the workflow's owner and an administrator, signed in); its owner's and its workflow's limits still
   * hold. The run records who did it and which runs were ahead; those keep what they have.
   */
  async startNow(run: WorkflowRun, expected: number, by: RunActor): Promise<{ run: WorkflowRun; ahead: string[] }> {
    this.expectRevision(run, expected);
    const use = groupUseOf(run);
    // Before the line: the drain took it out of there.
    if (run.status === "queued" && (await this.drain()).on) throw drainRefusal(run.revision, "queued");
    if (run.status !== "queued" || !run.lockWaiting || !use) throw new AppException("GROUP_NOT_WAITING", "This run is not waiting for its lock group", 409, { revision: run.revision });
    const { definition } = await this.runDefinition(run);
    const limits: StartLimits = { maxRuns: definition.concurrency?.maxRuns ?? null, owner: await this.ownerLimit(run), ...this.serverLimit() };
    const refusal = async (): Promise<AppException | null> => (await ownerFull(this.repos.runs, run, limits))
      ? new AppException("OWNER_RUN_LIMIT", `The workflow's owner already has as many runs going as this organization allows (${limits.owner?.max}); try again once one of them has ended`, 409, { revision: run.revision })
      : noPlaceRefusal(this.repos.runs, run, limits);
    const full = await refusal();
    if (full) throw full;
    const tier = await this.deps.authority.ceilingFor(run.ownerId, run.organizationId);
    if (!tier) throw new AppException("OWNER_UNAUTHORIZED", "The workflow's owner no longer has access to this fleet", 409, { revision: run.revision });
    const revision = expected + 1;
    const due = await this.startDue(run, definition);
    const ahead = await startPastLine(this.repos.runs, run, use, limits, (aheadRunIds) => runPatch({
      status: "running", revision, ownerTier: tier, startedAt: this.date(), updatedAt: this.date(), ...due,
      changes: [...(run.changes ?? []), { at: this.date().toISOString(), byId: by.id, byName: cutText(by.name, 255), revision, action: "start-now" as const, aheadRunIds }].slice(-CHANGES_KEPT),
    }), this.date());
    if (!ahead) throw (await refusal()) ?? (await this.conflict(run.id));
    await this.started(run, definition);
    return { run: await this.repos.runs.findOneOrFail({ where: { id: run.id } }), ahead };
  }

  /**
   * The waits of the runs in line, counted from when each got in it: one that waited as long as its workflow lets it ends
   * (`GROUP_WAIT_EXPIRED`; it never started, so nothing is cleaned up), and one that waits long is told of once. Then each group's front is woken,
   * which is also how a wake that was lost is made up.
   */
  private async sweepGroups(): Promise<void> {
    // With workflows turned off nothing can start, so nobody is at fault for waiting.
    if (!(await this.deps.flags.workflows())) return;
    const drain = await this.drain();
    // One that got in line while the drain was being turned on.
    if (drain.on) return leaveLines(this.repos.runs);
    await leaveHeldLines(this.repos.runs);
    for (const { organizationId, name } of await groupsInLine(this.repos.runs)) {
      for (const run of await this.repos.runs.find({ where: { organizationId, lockGroup: name, status: "queued", lockWaiting: true }, order: { lockWaitSince: "ASC" }, take: 200 })) {
        const definition = await this.runDefinition(run).then((read) => read.definition, () => null);
        const group = groupOfRun(run, definition, drainEndOf(drain));
        const waited = this.now() - waitingSince(run).getTime();
        if (!group) continue;
        if (waited >= group.waitMinutes * 60_000) {
          await this.finishRun(run, "cancelled", "GROUP_WAIT_EXPIRED", `It waited ${group.waitMinutes} minutes for the lock group ${name}, as long as this workflow lets it`, run.revision);
        } else if (run.lockNoticeAt === null && waited >= group.noticeMinutes * 60_000) {
          // Recorded first, so two processes that both look tell once.
          const told = await this.repos.runs.update({ id: run.id, status: "queued", lockNoticeAt: IsNull() }, { lockNoticeAt: this.date() });
          if (told.affected) this.event((events) => events.groupWaiting?.(run, name, waited));
        }
      }
      await this.wakeGroup(organizationId, name);
    }
  }

  private async fireSchedule(workflowId: string): Promise<void> {
    const workflow = await this.repos.workflows.findOne({ where: { id: workflowId } });
    if (!workflow || !workflow.enabled || workflow.triggerType !== "trigger.schedule") return;
    if (!(await this.deps.flags.workflows())) return;
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId, version: workflow.currentVersion } });
    const { definition } = await this.definitionOf(version.id);
    const inputs = resolveInputs(definition.inputs, {});
    if (!inputs.ok) return this.startRefused(workflowId, "schedule", inputs.issues);
    // One run per minute of the schedule, however many times the queue fires it.
    const minute = new Date(Math.floor(this.now() / 60_000) * 60_000).toISOString();
    // ⚠ A tick that finds the workflow at its limit is skipped, not queued: a queued run per
    // tick would pile up behind a run that is stuck, and all of them would start at once later.
    if (definition.concurrency?.maxRuns !== undefined) {
      const busy = (await placeHolders(this.repos.runs, workflowId, null)).length + (await this.repos.runs.count({ where: { workflowId, status: "queued", onlyNodeId: IsNull() } }));
      if (busy >= definition.concurrency.maxRuns) {
        this.logger.log(`Schedule tick skipped at the run limit workflow=${workflowId} minute=${minute}`);
        return;
      }
    }
    if (await this.tickHasNoUse(workflow, definition)) {
      this.logger.log(`Schedule tick skipped at the lock group workflow=${workflowId} minute=${minute}`);
      return;
    }
    await this.createRun({ workflow, trigger: "schedule", inputs: inputs.values, triggerData: { firedAt: minute }, deliveryId: firingId({ minute, turn: 1 }), startedBy: null });
  }

  /**
   * After a find or a pick of a run succeeded: the next run of its schedule's firing, where the schedule asks for one (`fill`)
   * and there is something for it to do (`schedule-fill.ts`). What a server that stops here loses, the next firing makes up.
   */
  private async fillOn(run: WorkflowRun, definition: WorkflowDefinition, step: WorkflowStep): Promise<void> {
    if (step.cleanup || (step.nodeType !== "issue.find" && step.nodeType !== "session.pick") || !scheduleFills(definition)) return;
    const firing = firingOf(run);
    if (!firing || !(await readyForNext(this.repos.runs, this.repos.steps, definition, step))) return;
    const workflow = await this.repos.workflows.findOne({ where: { id: run.workflowId } });
    if (!workflow?.enabled || workflow.triggerType !== "trigger.schedule" || !(await this.deps.flags.workflows()) || (await this.drain()).on) return;
    // As the workflow is now: somebody may have turned this off, or changed the limit, since the run began.
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    const now = (await this.definitionOf(version.id)).definition;
    const maxRuns = now.concurrency?.maxRuns;
    if (!scheduleFills(now) || maxRuns === undefined || firing.turn >= maxRuns) return;
    if ((await hadBefore(this.repos.runs, run, firing.minute)) || (await this.tickHasNoUse(workflow, now))) return;
    const inputs = resolveInputs(now.inputs, {});
    if (!inputs.ok) return this.startRefused(workflow.id, "schedule", inputs.issues);
    const limits = { maxRuns, owner: await this.runsPerOwner(workflow.organizationId) };
    const { minute, turn } = firing;
    try {
      await this.createRun({
        workflow, trigger: "schedule", inputs: inputs.values, triggerData: { firedAt: minute }, deliveryId: firingId({ minute, turn: turn + 1 }), startedBy: null,
        record: (row) => recordIfRoom(this.repos.runs, row, limits),
      });
    } catch (error: unknown) {
      if (!(error instanceof NoRoom)) throw error;
      this.logger.log(`Schedule stops here workflow=${workflow.id} minute=${minute} runs=${turn}: ${error.message}`);
    }
  }

  /** A start nobody is waiting for that the inputs refuse: one line in the log, with the inputs' names and never their values. */
  private startRefused(workflowId: string, trigger: string, issues: readonly WorkflowIssue[]): void {
    this.logger.warn(`Start refused by its inputs workflow=${workflowId} trigger=${trigger} inputs=${issues.map((issue) => issue.path.replace(/^inputs\./, "")).join(",")}`);
  }

  /**
   * Whether a tick of a workflow in a lock group is skipped: one of its runs waits already (a second would do the
   * same work again later), or the group is taken now and the workflow does not wait for it.
   */
  private async tickHasNoUse(workflow: Workflow, definition: WorkflowDefinition): Promise<boolean> {
    const group = workflowGroup(definition);
    if (!group) return false;
    if ((await this.repos.runs.count({ where: { workflowId: workflow.id, status: "queued", onlyNodeId: IsNull() } })) > 0) return true;
    return group.waitMinutes === 0 && (await blockersOf(this.repos.runs, { id: NO_RUN, organizationId: workflow.organizationId }, group, "last", 1)).length > 0;
  }

  /**
   * A pdmux notice happened. When a workflow in its fleet starts on events, one start job
   * goes in the queue, keyed by the notice's own dedupe key: two API processes that see
   * the same heartbeat, or a notice sent twice, start one run per workflow.
   */
  async noteNotice(notice: ObservedNotice): Promise<void> {
    if (!(WORKFLOW_TRIGGER_EVENTS as readonly string[]).includes(notice.event) || !notice.dedupeKey) return;
    if (!(await this.deps.flags.workflows())) return;
    const listening = await this.repos.workflows.count({ where: { organizationId: notice.subject.organizationId, triggerType: "trigger.event", enabled: true } });
    if (listening === 0) return;
    const event: WorkflowEvent = { name: notice.event, severity: notice.severity, dedupeKey: notice.dedupeKey, subject: notice.subject };
    await this.enqueue(FLOW_START_JOB, { event }, { deduplicationKey: eventDeliveryId(notice.dedupeKey) });
  }

  private async fireEvent(raw: unknown): Promise<void> {
    const event = eventOf(raw);
    if (!event) return;
    if (!(await this.deps.flags.workflows())) return;
    const workflows = await this.repos.workflows.find({ where: { organizationId: event.subject.organizationId, triggerType: "trigger.event", enabled: true } });
    for (const workflow of workflows) {
      try {
        await this.fireEventFor(workflow, event);
      } catch (error: unknown) {
        this.logger.warn(`Start workflow on event failed workflow=${workflow.id} event=${event.name}: ${String(error)}`);
      }
    }
  }

  private async fireEventFor(workflow: Workflow, event: WorkflowEvent): Promise<void> {
    // ⚠ A WORKFLOW NEVER STARTS ON ITS OWN NEWS, and a chain of runs starting runs stops.
    if (event.subject.workflow?.id === workflow.id) return;
    const depth = (event.subject.depth ?? 0) + 1;
    if (depth > EVENT_CHAIN_LIMIT) {
      this.logger.warn(`Event chain stopped workflow=${workflow.id} event=${event.name} depth=${depth}`);
      return;
    }
    const version = await this.repos.versions.findOneOrFail({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
    const { definition } = await this.definitionOf(version.id);
    const trigger = triggerOf(definition);
    if (trigger?.type !== "trigger.event" || !eventTriggerMatches(trigger.config, event)) return;
    if (event.subject.host) {
      const host = await this.deps.hosts.getView(workflow.organizationId, event.subject.host.id).catch(() => null);
      if (!host || !hostInWorkflowScope({ id: host.id, tags: host.tags }, definition.hostScope)) return;
    }
    const subject = eventSubjectKey(event.subject);
    const open = await this.repos.runs.find({ where: { workflowId: workflow.id, trigger: "event", status: In(OPEN_RUN) }, select: { id: true, triggerData: true } });
    if (open.some((run) => isRecord(run.triggerData?.event) && run.triggerData.event.subject === subject)) return;
    const recent = await this.repos.runs.count({ where: { workflowId: workflow.id, trigger: "event", createdAt: MoreThan(this.date(-60 * 60_000)) } });
    if (recent >= EVENT_RUNS_PER_HOUR) {
      this.logger.warn(`Event runs over the hourly limit workflow=${workflow.id} event=${event.name} limit=${EVENT_RUNS_PER_HOUR}`);
      return;
    }
    const inputs = resolveInputs(definition.inputs, {});
    if (!inputs.ok) return this.startRefused(workflow.id, "event", inputs.issues);
    await this.createRun({
      workflow,
      trigger: "event",
      inputs: inputs.values,
      triggerData: { event: eventContext(event, depth, this.date()) },
      deliveryId: eventDeliveryId(event.dedupeKey),
      startedBy: null,
    });
  }

  /** The advance job: the steps that may start now are created and woken; a finished run is closed. */
  async advance(payload: unknown): Promise<void> {
    const runId = isRecord(payload) && typeof payload.runId === "string" ? payload.runId : null;
    if (!runId) return;
    if (isRecord(payload) && payload.cleanup === true) {
      await this.advanceCleanup(runId);
      return;
    }
    const run = await this.repos.runs.findOne({ where: { id: runId } });
    if (!run || run.status !== "running") return;
    const { definition } = await this.runDefinition(run);
    if (run.onlyNodeId) {
      await this.advanceOnly(run, definition, run.onlyNodeId);
      return;
    }
    // Do this here, after approval and queueing, so a lost first advance also checks the issue.
    const reclaimed = await this.returns.reclaim(run, definition);
    if (reclaimed === "waiting") return;
    if (reclaimed === "elsewhere") {
      await this.finishRun(run, "failed", "ISSUE_ELSEWHERE", "The returned issue is no longer available to this run", run.revision, undefined, true);
      return;
    }
    let steps = await this.repos.steps.find({ where: { runId } });
    // ⚠ A HAND-OVER ENDS THE RUN WHERE IT STANDS. Branches still under way stop as on a cancel,
    // but the sessions go back untouched: no interrupt, whatever the workflow's onCancel says.
    // It is the end a path chose, so it comes before a failure another branch left unhandled.
    const handed = steps.find((step) => !step.cleanup && !step.carriedFromRunId && step.nodeType === HANDOFF_TYPE && step.status === "succeeded");
    if (handed) {
      await this.finishRun(run, "handed-over", null, null, undefined, handed.nodeId);
      return;
    }
    // ⚠ A FAILURE OF A STEP WHOSE NODE IS GONE IS NOT ON THE GRAPH: no edge takes it, and the frontier below would call the run done.
    const lost = steps.find((step) => !step.cleanup && step.status === "failed" && !definition.nodes.some((node) => node.id === step.nodeId));
    if (lost) {
      await this.finishRun(run, "failed", lost.code ?? "STEP_FAILED", `${lost.nodeId}: ${lost.message ?? "failed"}`, undefined, lost.nodeId);
      return;
    }
    // A repeat group's pass moves on first; a group that ended is settled for the frontier below.
    const acted = { yet: run.startDueAt !== null || run.startToldAt !== null || hasActed(steps, definition) };
    if (await this.advanceGroups(run, definition, steps, acted)) steps = await this.repos.steps.find({ where: { runId } });
    const states = ownStates(steps);
    const frontier = workflowFrontier(definition, states);
    const failed = frontier.unhandled[0];
    if (failed !== undefined) {
      const step = steps.find((candidate) => candidate.nodeId === failed && candidate.pass === 0);
      await this.finishRun(run, "failed", step?.code ?? "STEP_FAILED", `${failed}: ${step?.message ?? "failed"}`, undefined, failed);
      return;
    }
    for (const nodeId of frontier.ready) {
      const node = definition.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) continue;
      const created = await this.makeStep(run, node, 0, acted);
      if (created) await this.wake(created);
    }
    if (frontier.complete) await this.finishRun(run, "succeeded", null, null);
  }

  /**
   * Makes the next step of a run, outside a repeat group (`pass` 0) or in a pass of one, and announces the run when that step is the
   * first of its own that acts. Null when the step was there already.
   *
   * ⚠ A RUN IS ANNOUNCED WHEN IT FIRST ACTS, NOT WHEN IT STARTS. A schedule that looks at an empty queue and stops sends nothing
   * (run-acts.ts); a failure still does. ⚠ EVERY PLACE THAT MAKES A STEP COMES THROUGH HERE, a group's first pass and its later ones
   * too: a run whose first such step was in a group went unannounced. `acted` is what the caller read.
   *
   * ⚠ ON THE RUN BEFORE THE STEP IS THERE, AND TOLD BEFORE THE STEP IS WOKEN. The run says that its start is due and, once told, that it
   * was (`startDueAt`, `startToldAt`). So the sweep finds one whose server stopped in between, whoever woke the step since, and a step
   * that a person's edit takes out again (`retire`) does not begin the run a second time with the next one.
   */
  private async makeStep(run: WorkflowRun, node: WorkflowNode, pass: number, acted: { yet: boolean }): Promise<string | null> {
    const begins = !acted.yet && !run.onlyNodeId && nodeActs(node);
    const due = begins && (await this.startsNow(run));
    if (begins) acted.yet = true;
    const created = await this.insertStep(run, node, { status: "queued", pass });
    if (due) await this.tellStart(run);
    return created;
  }

  /** Writes on the run that somebody is to hear that it began; false when that was written before. Whoever wrote it tells it (`tellStart`). */
  private async startsNow(run: WorkflowRun): Promise<boolean> {
    const open = { id: run.id, status: In(OPEN_RUN as WorkflowRunStatus[]) };
    return Boolean((await this.repos.runs.update({ ...open, startDueAt: IsNull(), startToldAt: IsNull() }, { startDueAt: this.date(), updatedAt: this.date() })).affected);
  }

  /** Tells that the run began, by whoever wrote `startDueAt`, and writes that down. */
  private async tellStart(run: WorkflowRun): Promise<void> {
    await this.handOver(() => this.ports.events?.run(run, "running", null));
    await this.repos.runs.update({ id: run.id }, { startToldAt: this.date(), updatedAt: UNMOVED });
  }

  /**
   * Tells the start of a run whose server stopped before it had: one that is due since longer than telling it takes. Once, by whoever
   * moves `startDueAt` on first. ⚠ A server that stopped between saying it and writing that down says it a second time, which is better than never.
   */
  private async tellLateStart(run: WorkflowRun): Promise<void> {
    const late = this.date(-NOTICE_LATE_MS);
    if (!run.startDueAt || run.startToldAt || run.startDueAt >= late) return;
    const mine = await this.repos.runs.update({ id: run.id, startDueAt: LessThan(late), startToldAt: IsNull() }, { startDueAt: this.date(), updatedAt: UNMOVED });
    if (mine.affected) await this.tellStart(run);
  }

  /**
   * Hands a notice to the port and waits until it has it, so that it is out before what follows. ⚠ NOT FOR LONG, and a port that fails
   * holds nothing up either: the run goes on, and the port, which has the notice, handles its own failures.
   */
  private async handOver(tell: () => unknown): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deps.noticeWaitMs ?? NOTICE_WAIT_MS); });
    const told = (async () => void (await tell()))().catch(() => undefined);
    await Promise.race([told, late]);
    clearTimeout(timer);
  }

  /**
   * Notes on the steps whose failure nobody took (`droppedIn`) that somebody has still to be told. ⚠ BEFORE WHAT ENDS THE PASS IS WRITTEN,
   * so that a server that stops after that leaves the note to the sweep.
   */
  private async noteDropped(dropped: readonly WorkflowStep[], steps: Repository<WorkflowStep> = this.repos.steps): Promise<void> {
    if (dropped.length > 0) await steps.update({ id: In(dropped.map((step) => step.id)), status: "failed", wakeKind: IsNull() }, { wakeKind: FAILURE_UNTOLD, updatedAt: this.date() });
  }

  /**
   * Tells of those steps, by the one who applied the end of the pass or the run. A pass a person opened again ends twice, and so does a
   * run: what was told stays told, until the step itself is tried again.
   */
  private async tellDropped(run: WorkflowRun, dropped: readonly WorkflowStep[]): Promise<void> {
    for (const step of dropped) {
      if (step.wakeKind === FAILURE_TOLD) continue;
      await this.handOver(() => this.ports.events?.stepFailed(run, step, step.code));
      await this.repos.steps.update({ id: step.id, status: "failed" }, { wakeKind: FAILURE_TOLD, updatedAt: this.date() });
    }
  }

  /**
   * A run of one node: that node's step is made, and how it ends is how the run ends. ⚠ THE GRAPH IS NOT ASKED: no edge is
   * followed from it, also not the one its answer names, and no step before it is run.
   */
  private async advanceOnly(run: WorkflowRun, definition: WorkflowDefinition, nodeId: string): Promise<void> {
    const step = await this.repos.steps.findOne({ where: { runId: run.id, nodeId } });
    if (step) {
      if (ACTIVE_STEP.includes(step.status)) return;
      if (step.status === "succeeded") await this.finishRun(run, "succeeded", null, null);
      else await this.finishRun(run, "failed", step.code ?? "STEP_FAILED", `${nodeId}: ${step.message ?? "failed"}`, undefined, nodeId);
      return;
    }
    const node = definition.nodes.find((candidate) => candidate.id === nodeId);
    const created = node ? await this.insertStep(run, node, { status: "queued" }) : null;
    if (created) await this.wake(created);
  }

  /**
   * Moves each repeat group under way on (`repeatFrontier`): the next steps of its pass, its
   * next pass, or its end. Says whether a group ended, which the run's frontier then reads.
   *
   * ⚠ EVERY PASS HAS ROWS OF ITS OWN. The pass a group is on is the highest any of its steps
   * ran in, so a pass starts once: its entry's insert is unique per run, node and pass.
   */
  private async advanceGroups(run: WorkflowRun, definition: WorkflowDefinition, steps: readonly WorkflowStep[], acted: { yet: boolean }): Promise<boolean> {
    let ended = false;
    for (const group of steps) {
      if (group.pass !== 0 || group.cleanup || group.nodeType !== REPEAT_TYPE || (group.status !== "waiting" && group.status !== "running")) continue;
      const node = definition.nodes.find((candidate) => candidate.id === group.nodeId);
      const max = node ? repeatPasses(node.config) : null;
      // Its own step job refuses a group it cannot run, and starts the first pass.
      if (!node || max === null) continue;
      const inside = insideOf(definition, node.id);
      const pass = passOf(steps, inside);
      if (pass === 0) continue;
      const frontier = repeatFrontier(definition, node.id, passStates(steps, inside, pass), pass, max);
      for (const nodeId of frontier.ready) {
        const inner = definition.nodes.find((candidate) => candidate.id === nodeId);
        if (!inner) continue;
        const created = await this.makeStep(run, inner, pass, acted);
        if (created) await this.wake(created);
      }
      const end = frontier.end;
      if (!end) continue;
      const dropped = droppedIn(definition, node, steps, pass, end);
      await this.noteDropped(dropped);
      if (end.kind === "again") {
        await this.startPass(run, definition, node, group, pass + 1, max, acted, dropped);
        continue;
      }
      // A failure the steps inside left: the group fails as that step did, and says which.
      const failed = end.kind === "failed" ? steps.find((step) => step.pass === pass && step.nodeId === end.nodeId) : undefined;
      const moved = await this.repos.steps.update(
        { id: group.id, status: In(["waiting", "running"]) },
        stepPatch({
          status: end.kind === "failed" ? "failed" : "succeeded",
          branch: end.kind === "succeeded" ? end.branch : null,
          output: { pass, max, ...(end.kind === "failed" ? { nodeId: end.nodeId } : {}) },
          code: end.kind === "failed" ? (failed?.code ?? "STEP_FAILED") : null,
          message: end.kind === "failed" ? stepFailureMessage(end.nodeId, failed?.message) : null,
          finishedAt: this.date(),
          wakeKind: null,
          wakeKey: null,
          updatedAt: this.date(),
        }),
      );
      if (!moved.affected) continue;
      ended = true;
      await this.tellDropped(run, dropped);
    }
    if (ended) this.changed(run.organizationId);
    return ended;
  }

  /**
   * At the end of a run: the failures it was to go on from, by a step that its end came before. In its own graph, and in the pass a
   * group was in. A step that was made and had not begun by then took nothing on. Noted on them (`noteDropped`) with `manager`, the end's own
   * transaction; whoever wrote the end tells them, and the sweep when that server stops first.
   */
  private async noteLeft(manager: EntityManager, run: WorkflowRun, definition: WorkflowDefinition): Promise<WorkflowStep[]> {
    const all = manager.getRepository(this.repos.steps.target);
    const steps = await all.find({ where: { runId: run.id } });
    if (!steps.some((step) => step.status === "failed" && !step.cleanup)) return [];
    const ran = steps.filter((step) => !step.cleanup && (!ACTIVE_STEP.includes(step.status) || stepHasStarted(step)));
    const open = ran.filter((step) => step.pass === 0 && step.nodeType === REPEAT_TYPE && ACTIVE_STEP.includes(step.status));
    const groups = open.flatMap((step) => definition.nodes.filter((node) => node.id === step.nodeId));
    const left = [...droppedIn(definition, null, ran, 0, null), ...groups.flatMap((group) => droppedIn(definition, group, ran, passOf(steps, insideOf(definition, group.id)), null))];
    await this.noteDropped(left, all);
    return left;
  }

  /** Starts pass `pass` of a repeat group at its entry, once. `dropped`: the failures the pass before it left with nobody. */
  private async startPass(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, group: WorkflowStep, pass: number, max: number, acted: { yet: boolean }, dropped: readonly WorkflowStep[]): Promise<string | null> {
    const entryId = repeatBody(definition, node.id).entry;
    const entry = definition.nodes.find((candidate) => candidate.id === entryId);
    if (!entry) return null;
    const created = await this.makeStep(run, entry, pass, acted);
    if (!created) return null;
    await this.tellDropped(run, dropped);
    await this.repos.steps.update({ id: group.id, status: In(["waiting", "running"]) }, stepPatch({ output: { pass, max }, updatedAt: this.date() }));
    this.changed(run.organizationId);
    await this.wake(created);
    return created;
  }

  /**
   * Cancels a run: its open steps stop, its slots and sessions go back. With the
   * revision a person saw, only that run is cancelled — not one that moved on since.
   *
   * ⚠ CANCELLING DOES NOT CLOSE A PROGRAM. By default a CLI the run started stays in its
   * session at whatever it was doing; the session is given back to people, not reset.
   * With `interrupt` (or the workflow's `onCancel: 'interrupt'` when it is not given) each
   * session the run still held is sent `interrupt`, which stops the CLI's turn and leaves
   * the CLI running. That happens after the run is cancelled and its sessions released,
   * and the cancel never waits for it or fails because of it (`interruptHeld`).
   */
  async cancel(run: WorkflowRun, by: RunActor, expected?: number, interrupt?: boolean): Promise<WorkflowRun> {
    if (expected !== undefined) this.expectRevision(run, expected);
    const sessions = (interrupt ?? (await this.onCancelOf(run)) === "interrupt") ? await this.heldSessions(run) : null;
    const ended = await this.finishRun(run, "cancelled", "CANCELLED", cutText(`Cancelled by ${by.name}`, 512), expected);
    if (!ended && expected !== undefined) throw await this.conflict(run.id);
    if (ended && sessions) {
      const sending: Promise<void> = this.interruptHeld(run, by, sessions)
        .catch((error: unknown) => this.logger.warn(`Interrupt on cancel failed run=${run.id}: ${String(error)}`))
        .finally(() => this.interrupting.delete(sending));
      this.interrupting.add(sending);
    }
    return this.repos.runs.findOneOrFail({ where: { id: run.id } });
  }

  /** Resolves once every interrupt a cancel sent has its answer recorded (tests, shutdown). */
  async interruptsSettled(): Promise<void> {
    while (this.interrupting.size > 0) await Promise.all([...this.interrupting]);
  }

  private async onCancelOf(run: WorkflowRun): Promise<WorkflowDefinition["onCancel"]> {
    try {
      return (await this.runDefinition(run)).definition.onCancel;
    } catch {
      // A definition that no longer reads cannot ask for anything; the cancel goes on.
      return undefined;
    }
  }

  /** The sessions a run holds: each pick's, less those a `lease.release` already gave back. */
  private async heldSessions(run: WorkflowRun): Promise<HeldTarget[]> {
    const steps = await this.repos.steps.find({ where: { runId: run.id, status: "succeeded", nodeType: In(["session.pick", "lease.release"]) } });
    const released = releasedLeases(steps);
    return steps.flatMap((step) => {
      const output = step.nodeType === "session.pick" ? step.output : null;
      const session = output ? heldTarget(output) : null;
      return !session || typeof output?.leaseId !== "string" || released.has(output.leaseId) ? [] : [session];
    });
  }

  /**
   * Stops the AI CLI's turn in each session a cancelled run held, all at once, each
   * bounded to `CANCEL_INTERRUPT_MS`, and records what each answered as a `cancel`
   * change on the run. The audit row carries counts, never a screen or a session's text.
   *
   * ⚠ SENT WITHOUT A LEASE, AFTER THE RUN LET GO. The dispatch's own gate decides: a
   * session another run or tool has taken since is refused (`SESSION_LEASED`), not
   * interrupted under it.
   */
  private async interruptHeld(run: WorkflowRun, by: RunActor, sessions: HeldTarget[]): Promise<void> {
    const interrupts = await Promise.all(
      sessions.map(async (session) => ({ hostId: session.hostId, sessionKey: session.sessionKey, outcome: await this.interruptOne(run, session) })),
    );
    const now = await this.repos.runs.findOne({ where: { id: run.id } });
    if (now) {
      const entry: WorkflowRunChange = { at: this.date().toISOString(), byId: by.id, byName: cutText(by.name, 255), revision: now.revision, action: "cancel", interrupts };
      await this.repos.runs.update({ id: run.id }, runPatch({ changes: [...(now.changes ?? []), entry].slice(-CHANGES_KEPT), updatedAt: this.date() }));
      this.changed(run.organizationId);
    }
    this.deps.audit({
      action: "workflow.run.interrupted",
      actorId: by.id,
      actorName: by.name,
      targetType: "workflow",
      targetId: run.workflowId,
      metadata: { runId: run.id, sessions: interrupts.length, interrupted: interrupts.filter((entry) => entry.outcome === "ok").length },
    });
  }

  /**
   * What one session answered to `interrupt`, within `CANCEL_INTERRUPT_MS`.
   *
   * ⚠ AN INTERRUPT NOT HANDED TO THE AGENT BY THE BOUND IS NEVER SENT. One queued behind the
   * session's dispatch in flight would otherwise go when that one ends, however late, with
   * no lease: into whatever turn a person has started since. At the bound it is withdrawn
   * from the queue and recorded as `TIMEOUT`; a request still being submitted then is
   * withdrawn the moment it lands.
   */
  private async interruptOne(run: WorkflowRun, session: HeldTarget): Promise<string> {
    const id = randomUUID();
    const attempt = { late: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        attempt.late = true;
        resolve(null);
      }, CANCEL_INTERRUPT_MS);
    });
    const sending = this.sendInterrupt(run, session, id, attempt);
    // The loser of the race still settles; its failure is the winner's business, not unhandled.
    sending.catch(() => undefined);
    try {
      const answer = await Promise.race([sending, late]);
      if (answer !== null) return answer;
    } finally {
      clearTimeout(timer);
    }
    return this.withdrawInterrupt(run, id);
  }

  private async sendInterrupt(run: WorkflowRun, session: HeldTarget, id: string, attempt: { late: boolean }): Promise<string> {
    try {
      const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
      if (!view.online) return "HOST_OFFLINE";
      // Recorded as skipped, not sent: an older agent would refuse an action it does not know.
      if (!agentAtLeast(view.agentVersion, "dispatchKeys")) return AGENT_TOO_OLD;
      if (attempt.late) return "TIMEOUT";
      await this.deps.dispatch.submit({
        id,
        organizationId: run.organizationId,
        hostId: session.hostId,
        target: { backend: session.backend, sessionKey: session.sessionKey },
        sessionCreatedAt: session.sessionCreatedAt,
        action: "interrupt",
        request: { submit: false, timeoutMs: CANCEL_INTERRUPT_AGENT_MS },
        caller: this.caller(run),
        leaseId: null,
      });
      if (attempt.late) return this.withdrawInterrupt(run, id);
      const row = await this.deps.dispatch.waitFor(run.organizationId, id, CANCEL_INTERRUPT_MS);
      if (row.status === "done") return "ok";
      if (isFinal(row.status)) return row.code ?? row.status;
      return this.withdrawInterrupt(run, id);
    } catch (error: unknown) {
      if (error instanceof AppException) return error.code;
      throw error;
    }
  }

  /** Past the bound: an interrupt still queued is taken back; what it says then is the outcome. */
  private async withdrawInterrupt(run: WorkflowRun, id: string): Promise<string> {
    let row: SessionDispatch;
    try {
      row = await this.deps.dispatch.withdraw(run.organizationId, id, "TIMEOUT", "The cancel's interrupt was not sent within its bound");
    } catch (error: unknown) {
      // Not recorded yet: the submit still under way withdraws it when it lands.
      if (error instanceof AppException) return "TIMEOUT";
      throw error;
    }
    if (row.status === "done") return "ok";
    // Handed to the agent before the bound and not answered within it: the key may still be
    // pressed. Not a TIMEOUT, which says nothing reached the session.
    if (row.status === "sent") return "SENT_UNCONFIRMED";
    // Withdrawn: never sent.
    if (row.status === "expired" || !isFinal(row.status)) return "TIMEOUT";
    return row.code ?? row.status;
  }

  /**
   * An answer to an approval. The answer is written to the step and the step reads it on its
   * next look, so a decision never races the loop looking at it. `via` is the MCP key it came
   * through, kept with the answer so the run view says so.
   *
   * ⚠ AN ANSWER THAT GRANTS IS A PERSON'S, ON THE PAGE. `person` is set only by the web app's
   * signed-in session; any `via` (an MCP key, a notification button or link) is refused for it,
   * whatever else is true. Callers that do not say are not a person.
   */
  async decide(step: WorkflowStep, option: string, by: { id: string; name: string; via?: WorkflowDecisionVia; person?: boolean }): Promise<void> {
    const options = Array.isArray(step.output?.options) ? (step.output.options as unknown[]) : [];
    const chosen = options.find((candidate) => isRecord(candidate) && candidate.id === option);
    if (!chosen) {
      throw new AppException("APPROVAL_OPTION_INVALID", "That is not one of this approval's options", 400);
    }
    const refused = optionGrants(chosen).length > 0 ? grantRefused(by) : null;
    if (refused) throw refused;
    // ⚠ PAST ITS TIME LIMIT AN APPROVAL TAKES NO ANSWER, even before the engine has looked: the
    // write is conditional on the limit, so an answer and the limit never both win.
    const limited = step.output?.timeLimit === true && step.deadlineAt !== null;
    const decision = { option, byId: by.id, byName: cutText(by.name, 255), at: this.date().toISOString(), ...(by.via ? { via: by.via } : {}) };
    const moved = await this.repos.steps.update(
      { id: step.id, decision: IsNull(), status: In(["waiting", "running"]), ...(limited ? { deadlineAt: MoreThan(this.date()) } : {}) },
      { decision, updatedAt: this.date() },
    );
    if (!moved.affected) {
      // Somebody answered first, between the read and this write: say who and how.
      const now = await this.repos.steps.findOne({ where: { id: step.id } });
      if (now?.decision) throw approvalDecided(now);
      if (limited && now?.deadlineAt && now.deadlineAt.getTime() <= this.now()) throw approvalTimedOut();
      throw new AppException("APPROVAL_CLOSED", "This approval was already decided or has ended", 409);
    }
    const run = await this.repos.runs.findOneOrFail({ where: { id: step.runId } });
    this.event((events) => events.decided(run, step, option, by));
    if (step.output?.start === true) {
      await this.decideStart(run, step, option);
    } else {
      await this.wake(step.id);
    }
    this.changed(run.organizationId);
  }

  private async decideStart(run: WorkflowRun, step: WorkflowStep, option: string): Promise<void> {
    const approved = option === "approve";
    await this.repos.steps.update(
      { id: step.id, status: In(["waiting", "running"]) },
      {
        status: approved ? "succeeded" : "failed",
        branch: null,
        code: approved ? null : "START_REJECTED",
        output: { ...(step.output ?? {}), ...triggerOutput(run.trigger) },
        finishedAt: this.date(),
        wakeKind: null,
        wakeKey: null,
        updatedAt: this.date(),
      },
    );
    if (!approved) {
      await this.finishRun(run, "cancelled", "START_REJECTED", "A person chose not to start this run");
      return;
    }
    const moved = await this.repos.runs.update({ id: run.id, status: "pending", revision: run.revision }, { status: "queued", revision: run.revision + 1, updatedAt: this.date() });
    if (moved.affected) await this.enqueue(FLOW_START_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${run.revision + 1}` });
  }

  // ---------------------------------------------------------------- a person changing a run

  /**
   * A person's edit of a step still ahead: its settings, taking it out, or a step put in
   * before or after it. The run keeps its version; the edit is this run's own copy.
   *
   * ⚠ APPLIED ONLY AT THE REVISION THE PERSON SAW. The edit moves the run's revision with
   * a conditional write, so the same request sent twice applies once, and an edit that
   * races a step starting loses with the revision it missed (`markStarted`).
   */
  async editRun(run: WorkflowRun, expected: number, edit: RunEdit, by: RunActor): Promise<{ run: WorkflowRun; nodeId: string; fields: string[] }> {
    this.expectOpen(run);
    // ⚠ What its node may be was checked when it was recorded (`nodeRunProblem`), and it has no step ahead to change.
    if (run.onlyNodeId) throw new AppException("STEP_STARTED", "This run runs one node by itself, so there is no step ahead to change", 409, { revision: run.revision });
    this.expectRevision(run, expected);
    const { definition } = await this.runDefinition(run);
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    const started = new Set(steps.filter((step) => stepHasStarted(step)).map((step) => step.nodeId));
    const result = applyRunEdit(definition, edit, started);
    if (!result.ok) {
      if (result.code === "WORKFLOW_INVALID") throw new AppException("WORKFLOW_INVALID", result.message, 400, { issues: result.issues ?? [] });
      if (result.code === "NODE_STARTED") throw new AppException("STEP_STARTED", result.message, 409, { revision: run.revision });
      throw new AppException(result.code, result.message, EDIT_REFUSALS[result.code] ?? 400);
    }
    const change: Omit<WorkflowRunChange, "at" | "byId" | "byName" | "revision"> = {
      action: edit.action,
      nodeId: edit.nodeId,
      ...(edit.action === "insert" ? { newNodeId: result.nodeId, position: edit.position } : {}),
      ...(result.fields.length > 0 ? { fields: result.fields.slice(0, 32) } : {}),
    };
    await this.moveRun(run, expected, by, change, { definition: JSON.stringify(result.definition) });
    // Steps made against the old definition look again; one no longer next goes away.
    for (const step of steps) if (!stepHasStarted(step)) await this.wake(step.id);
    if (run.status === "running") await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${expected + 1}` });
    return { run: await this.repos.runs.findOneOrFail({ where: { id: run.id } }), nodeId: result.nodeId, fields: result.fields };
  }

  /** Stops a running run from starting more steps; a step already under way still finishes. */
  async pause(run: WorkflowRun, expected: number, by: RunActor): Promise<WorkflowRun> {
    this.expectRevision(run, expected);
    if (run.status !== "running") throw new AppException("RUN_NOT_RUNNING", "Only a running run can be paused", 409, { revision: run.revision });
    await this.moveRun(run, expected, by, { action: "pause" }, { status: "paused" }, "running");
    await this.takeBack({ runId: run.id }, RUN_PAUSED);
    // One that would act next looks now, so that its time limit stands still from here on and not from its next look.
    for (const step of await this.repos.steps.find({ where: { runId: run.id, status: In(["queued", "waiting"]) } })) if (actsNext(step)) await this.wake(step.id);
    return this.repos.runs.findOneOrFail({ where: { id: run.id } });
  }

  /** The organization's automation was paused: the steps that wait stand still from here on, as after a run's own pause. */
  async automationPaused(organizationId: string): Promise<void> {
    await this.takeBack({ organizationId }, FLEET_PAUSED);
    await this.lookAtCleanups(organizationId);
    for (const step of await this.openSteps(organizationId)) if (actsNext(step)) await this.wake(step.id);
  }

  /**
   * Takes back what steps asked to send and the agent does not have yet: a start or a text that waits for a busy or a
   * disconnected host. Left in the queue it would go out in the pause, or be given up there as too old. Each of those
   * steps is woken by its request's end, lets go of it (`letGoOfPaused`) and sends it anew after the pause.
   *
   * ⚠ AFTER THE PAUSE IS STORED. A request recorded after this read finds the pause at its turn (`pauseHold`); one that is
   * being sent meanwhile is either taken back here or the agent's already, for both move the same row from `queued`.
   */
  private async takeBack(of: { runId: string } | { organizationId: string }, hold: PauseHold): Promise<void> {
    const steps = await this.repos.steps.find({ where: { ...of, status: In(ACTIVE_STEP), dispatchId: Not(IsNull()) }, order: { createdAt: "ASC" }, take: 2_000 });
    for (const step of steps) {
      try {
        await this.deps.dispatch.withdraw(step.organizationId, step.dispatchId ?? "", hold.code, hold.message);
      } catch (error: unknown) {
        // A command's id or an HTTP request's is no dispatch's, and one may not be recorded yet.
        if (!(error instanceof AppException)) this.logger.warn(`Take back a paused step's request failed step=${step.id}: ${String(error)}`);
      }
    }
  }

  /** Why a request of a run must not go to the agent now, asked as its turn in the queue comes (`RunLook`). The gate there asks for the organization. */
  async pauseHold(row: Pick<SessionDispatch, "id">): Promise<PauseHold | null> {
    const step = await this.repos.steps.findOne({ where: { dispatchId: row.id }, select: { id: true, runId: true } });
    const run = step ? await this.repos.runs.findOne({ where: { id: step.runId }, select: { id: true, status: true } }) : null;
    return run?.status === "paused" ? RUN_PAUSED : null;
  }

  private openSteps(organizationId: string): Promise<WorkflowStep[]> {
    return this.repos.steps.find({ where: { organizationId, status: In(["queued", "waiting"]) }, order: { createdAt: "ASC" }, take: 2_000 });
  }

  async resume(run: WorkflowRun, expected: number, by: RunActor): Promise<WorkflowRun> {
    this.expectRevision(run, expected);
    if (run.status !== "paused") throw new AppException("RUN_NOT_PAUSED", "This run is not paused", 409, { revision: run.revision });
    await this.moveRun(run, expected, by, { action: "resume" }, { status: "running" }, "paused");
    // What waited while it was paused looks again; what settled meanwhile moves the run on.
    for (const step of await this.repos.steps.find({ where: { runId: run.id, status: In(["queued", "waiting"]) } })) await this.wake(step.id);
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${expected + 1}` });
    return this.repos.runs.findOneOrFail({ where: { id: run.id } });
  }

  /**
   * The organization's automation was turned on again: what stood still for it looks again, as after a run's own pause. A wait for
   * a host or a place, or to send again, is looked at by itself only every few minutes. One whose own run is paused still stands.
   */
  async automationResumed(organizationId: string): Promise<void> {
    await this.lookAtCleanups(organizationId);
    // ⚠ A CLEAN-UP'S STEP THAT HAS NOT BEGUN TOO: its limit goes on from here, and can be shorter than the sweeper's next look is away.
    for (const step of await this.openSteps(organizationId)) if (actsNext(step) || (step.cleanup && step.status === "queued") || stoodSince(step.output) !== null || (step.nodeType === "agent.run" && step.dispatchId === null)) await this.wake(step.id);
  }

  /** The sessions an open run holds in which a person typed, so that it types nothing more there. */
  async stoppedLeases(run: WorkflowRun): Promise<StoppedLease[]> {
    if (!OPEN_RUN.includes(run.status)) return [];
    const leases = (await this.deps.dispatch.leasesOfRun?.(run.organizationId, run.id)) ?? [];
    return leases.some((lease) => lease.intervenedAt) ? stoppedLeases(await this.picksOf(run), leases) : [];
  }

  private picksOf(run: WorkflowRun): Promise<WorkflowStep[]> {
    return this.repos.steps.find({ where: { runId: run.id, nodeType: "session.pick", status: "succeeded" }, order: { createdAt: "ASC" } });
  }

  /**
   * Lets the run type again into a session somebody typed into, up to the typing the asker saw (`seen`). Returns what
   * stood, or null when nothing did. Who may ask is the caller's to check: a signed-in person, or a key with `runs:override`.
   *
   * ⚠ NEVER FURTHER THAN WHAT THE LEASE RECORDS. `seen` comes from a request: a time still to come would let the run
   * type over everything people type until then. A person's is cut to what stands; with `exact`, a key's, a later one is
   * refused, on this same read: cut, it would let go typing the key never read. The write lets go nothing typed after `upTo`.
   * ⚠ THE MARK GOES FIRST, THE RECORD AFTER. Stopped between the two, the run has no record and a wait takes
   * `intervened`, the careful side.
   */
  async acknowledgeLease(run: WorkflowRun, leaseId: string, seen: Date, by: RunActor, { exact = false }: { exact?: boolean } = {}): Promise<StoppedLease | null> {
    this.expectOpen(run);
    const lease = ((await this.deps.dispatch.leasesOfRun?.(run.organizationId, run.id)) ?? []).find((candidate) => candidate.leaseId === leaseId);
    const pick = lease ? pickOfLease(await this.picksOf(run), lease.leaseId) : null;
    if (!lease || !pick) throw leaseNotHeld();
    const stood = stoppedLease(pick, lease);
    if (!stood) return null;
    if (exact && seen.getTime() > Date.parse(stood.intervenedAt)) {
      throw new AppException("VALIDATION_ERROR", "seen is later than the typing on record: send the intervenedAt you read in the run's stopped", 400);
    }
    const upTo = new Date(Math.min(seen.getTime(), Date.parse(stood.intervenedAt)));
    const answer = await this.deps.dispatch.acknowledgeIntervention(run.organizationId, leaseId, upTo);
    if (!answer.acknowledged) {
      if (answer.reason === "none") return null;
      if (answer.reason === "gone") throw leaseNotHeld();
      throw new AppException("LEASE_INTERVENED", "A person typed into this session again since the page was read", 409, { intervenedAt: answer.intervenedAt, intervenedBy: answer.intervenedBy });
    }
    for (let left = ACKNOWLEDGE_TRIES; ; left--) {
      const now = await this.repos.runs.findOneOrFail({ where: { id: run.id } });
      this.expectOpen(now);
      try {
        await this.moveRun(now, now.revision, by, { action: "acknowledge", nodeId: pick.nodeId, ...(pick.pass > 0 ? { pass: pick.pass } : {}), seen: upTo.toISOString() }, {});
      } catch (error: unknown) {
        // The run moved on between the read and the write, which says nothing about the session: look again.
        if (left > 1 && error instanceof AppException && error.code === "RUN_REVISION_CHANGED") continue;
        throw error;
      }
      if (now.status === "running") await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${now.revision + 1}` });
      return stood;
    }
  }

  /**
   * A person tries a step that stopped the run again: one that needs attention, or the
   * failure that ended it. A failed run opens again, with its sessions held again.
   *
   * ⚠ A CLI START IS NOT TYPED TWICE. An `agent.start` that sent something reads the
   * session first: the CLI ready there means a person finished what it asked, and the step
   * is done (`continue`); still asking is refused; only a plain shell starts it again.
   *
   * `seen` is the typing into the run's sessions that the person read (`expectRead`).
   */
  async retryStep(run: WorkflowRun, step: WorkflowStep, expected: number, by: RunActor, seen: readonly SeenTyping[] = []): Promise<{ run: WorkflowRun; outcome: "retried" | "continued" }> {
    // A group runs again through the step inside it that failed; skipping the group goes past it.
    if (step.nodeType === REPEAT_TYPE) {
      throw new AppException("STEP_NOT_RETRYABLE", "A repeat group is tried again through the step inside it that failed", 409, { revision: run.revision });
    }
    const steps = await this.expectRecoverable(run, step, expected);
    // Before the CLI in it is looked at, which would say less.
    if (run.status === "failed") await this.expectSessions(run, heldPicks(steps));
    const resumed = step.nodeType === "agent.start" && step.dispatchId ? await this.startedCli(run, step) : null;
    const attempt = step.attempt + 1;
    const change = resumed ? { action: "continue" as const } : { action: "retry" as const, attempt, ...(step.pass > 0 ? { pass: step.pass } : {}) };
    await this.reopen(run, steps, expected, by, { ...change, nodeId: step.nodeId }, seen);
    await this.reopenGroup(steps, step);
    if (resumed) {
      await this.repos.steps.update({ id: step.id, status: step.status }, stepPatch({
        status: "succeeded", output: { ...resumed, continuedBy: cutText(by.name, 255) }, code: null, message: null, finishedAt: this.date(), wakeKind: null, wakeKey: null, updatedAt: this.date(),
      }));
      await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${expected + 1}` });
    } else {
      await this.repos.steps.update({ id: step.id, status: step.status }, stepPatch({
        status: "queued", attempt, dispatchId: null, output: nextOutput(step.nodeType, step.output, { at: step.finishedAt ?? (step.nodeType === "host.exec" ? step.updatedAt : this.date()), startedAt: step.startedAt, code: step.code, message: step.message, commandId: step.dispatchId }), code: null, message: null, branch: null, decision: null,
        wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, startedAt: null, finishedAt: null, updatedAt: this.date(),
      }));
      await this.wake(step.id);
    }
    return { run: await this.repos.runs.findOneOrFail({ where: { id: run.id } }), outcome: resumed ? "continued" : "retried" };
  }

  /** What a dry run saved goes when it ends, so what comes after the save is not run again on top of it. */
  private filesGone(step: WorkflowStep): AppException {
    return new AppException("CONTINUE_FILES_GONE", `The files ${step.nodeId} saved for this dry run are removed when it ends; continue from ${step.nodeId} to save them again`, 409, { nodeId: step.nodeId });
  }

  /**
   * A person passes over a step that stopped the run: it counts as skipped and the run goes on past it, along its `success`
   * edges or those of the branch they name (`skipWays`).
   */
  async skipStep(run: WorkflowRun, step: WorkflowStep, expected: number, by: RunActor, seen: readonly SeenTyping[] = [], branch?: string): Promise<WorkflowRun> {
    if (run.onlyNodeId) throw new AppException("STEP_NOT_RETRYABLE", "This run runs one node by itself, so there is nothing to go on to past it", 409, { revision: run.revision });
    const steps = await this.expectRecoverable(run, step, expected);
    const named = skipBranch((await this.runDefinition(run)).definition, step.nodeId, branch);
    await this.reopen(run, steps, expected, by, { action: "skip", nodeId: step.nodeId, ...(named !== null ? { branch: named } : {}) }, seen);
    await this.reopenGroup(steps, step);
    await this.repos.steps.update({ id: step.id, status: step.status }, stepPatch({
      status: "skipped", branch: named, code: "SKIPPED_BY_PERSON", message: cutText(`Skipped by ${by.name}`, 512), finishedAt: this.date(), wakeKind: null, wakeKey: null, updatedAt: this.date(),
    }));
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${expected + 1}` });
    return this.repos.runs.findOneOrFail({ where: { id: run.id } });
  }

  private expectOpen(run: WorkflowRun): void {
    if (!OPEN_RUN.includes(run.status)) throw new AppException("RUN_FINISHED", "This run has already finished", 409, { revision: run.revision });
  }

  private expectRevision(run: WorkflowRun, expected: number): void {
    if (run.revision !== expected) {
      throw new AppException("RUN_REVISION_CHANGED", "The run moved on since it was read; look at it again", 409, { revision: run.revision });
    }
  }

  private async conflict(runId: string): Promise<AppException> {
    const current = await this.repos.runs.findOne({ where: { id: runId } });
    return new AppException("RUN_REVISION_CHANGED", "The run moved on since it was read; look at it again", 409, { revision: current?.revision ?? null });
  }

  /**
   * Moves the run from the revision a person saw to the next, with their change on its
   * record, or refuses with the revision it is at now.
   */
  private async moveRun(
    run: WorkflowRun,
    expected: number,
    by: RunActor,
    change: Omit<WorkflowRunChange, "at" | "byId" | "byName" | "revision">,
    fields: Partial<WorkflowRun>,
    from?: WorkflowRunStatus | WorkflowRunStatus[],
    /** Set when the run gave its place up and must take one again: it moves only if one is free. */
    limits?: StartLimits,
  ): Promise<void> {
    const entry: WorkflowRunChange = { at: this.date().toISOString(), byId: by.id, byName: cutText(by.name, 255), revision: expected + 1, ...change };
    const changes = [...(run.changes ?? []), entry].slice(-CHANGES_KEPT);
    const status = from === undefined ? In(OPEN_RUN as WorkflowRunStatus[]) : Array.isArray(from) ? In(from) : from;
    const patch = runPatch({ ...fields, changes, revision: expected + 1, updatedAt: this.date() });
    if (limits) {
      if (!(await takePlace(this.repos.runs, run, { status: run.status, revision: expected }, limits, patch))) {
        throw (await this.drain()).on ? drainRefusal(run.revision) : ((await noRoomRefusal(this.repos.runs, run, limits)) ?? (await this.conflict(run.id)));
      }
      this.changed(run.organizationId);
      return;
    }
    const moved = await this.repos.runs.update({ id: run.id, revision: expected, status }, patch);
    if (!moved.affected) throw await this.conflict(run.id);
    this.changed(run.organizationId);
  }

  /**
   * The steps of a run whose `step` a person may try again or pass over: the one that
   * needs attention, or the unhandled failure that ended the run.
   */
  private async expectRecoverable(run: WorkflowRun, step: WorkflowStep, expected: number): Promise<WorkflowStep[]> {
    this.expectRevision(run, expected);
    await refuseIssueRetry(this.repos.runs.manager, run);
    // A person has the run now; reopening it would type into the sessions under their hands.
    if (run.status === "handed-over") {
      throw new AppException("RUN_HANDED_OVER", "This run was handed over to a person; continue it from a step instead", 409, { revision: run.revision });
    }
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    this.jobsGone(run, steps);
    // ⚠ A CLEAN-UP CLOSES THE RUN FOR GOOD. It undid what the run did; reopening the run would
    // go on from a state the clean-up has taken away. A continue starts a new run instead.
    if (run.cleanupStatus !== "none") {
      throw new AppException("CLEANUP_RAN", "This run's clean-up ran after it ended; continue the run from this step instead", 409, { revision: run.revision });
    }
    // ⚠ A FAILED STEP MAY BE A VALUE THAT WAS PUT IN: it never ran in this run, and trying it would run its command now.
    if (run.onlyNodeId && step.nodeId !== run.onlyNodeId) {
      throw new AppException("STEP_NOT_RETRYABLE", "This run runs one node by itself; the values of its other steps were put in, so only that node can be tried again", 409, { revision: run.revision });
    }
    if (run.status === "needs-attention" && step.status === "needs-attention") return steps;
    // Whatever its graph would do with the failure: in a run of one node nothing else could have handled it.
    if (run.onlyNodeId && step.nodeId === run.onlyNodeId && run.status === "failed" && step.status === "failed") return steps;
    const temporary = run.status === "failed" ? temporaryStep(steps) : null;
    if (temporary) throw this.filesGone(temporary);
    if (run.status === "failed" && step.status === "failed") {
      const { definition } = await this.runDefinition(run);
      // Inside a repeat group, the step whose failure its group took on, in the pass it failed in.
      const group = step.pass > 0 ? steps.find((candidate) => candidate.pass === 0 && candidate.nodeType === REPEAT_TYPE && candidate.output?.nodeId === step.nodeId && candidate.output?.pass === step.pass) : undefined;
      const stopped = step.pass > 0 ? group?.status === "failed" ? group.nodeId : null : step.nodeId;
      if (stopped !== null && workflowFrontier(definition, ownStates(steps)).unhandled.includes(stopped)) {
        // A branch the failure cut off may have sent something; opening the run would leave it cancelled half-way.
        if (steps.some((candidate) => candidate.code === "RUN_ENDED" || (JOB_STEPS.includes(candidate.nodeType) && candidate.status === "cancelled"))) {
          throw new AppException("RUN_NOT_RESUMABLE", "Other steps were stopped when this run failed; start a new run instead", 409, { revision: run.revision });
        }
        return steps;
      }
    }
    throw new AppException("STEP_NOT_RETRYABLE", "Only a step that stopped the run can be tried again or skipped", 409, { revision: run.revision });
  }

  /**
   * A step inside a repeat group is tried again or passed over: its group, which failed with it,
   * is under way again in the same pass.
   */
  private async reopenGroup(steps: readonly WorkflowStep[], step: WorkflowStep): Promise<void> {
    if (step.pass === 0) return;
    const group = steps.find((candidate) => candidate.pass === 0 && candidate.nodeType === REPEAT_TYPE && candidate.status === "failed" && candidate.output?.nodeId === step.nodeId && candidate.output?.pass === step.pass);
    if (!group) return;
    const { nodeId: _, ...output } = group.output ?? {};
    await this.repos.steps.update({ id: group.id, status: "failed" }, stepPatch({
      status: "waiting", wakeKind: "group", output, code: null, message: null, finishedAt: null, updatedAt: this.date(),
    }));
  }

  /**
   * The run goes back to running at the next revision; a failed one takes its sessions again first.
   *
   * ⚠ A FAILED RUN GAVE ITS PLACE AND ITS LOCK GROUP UP WHEN IT ENDED, so it takes them again, or is refused while its
   * workflow has no place free (`RUN_LIMIT_REACHED`) or somebody has the group or waits for it (`GROUP_BUSY`). Asked before its sessions are taken, so a refusal touches nothing, and again by the
   * write itself. A run that needs attention kept its place and is never refused here; neither is a resume.
   */
  private async reopen(run: WorkflowRun, steps: WorkflowStep[], expected: number, by: RunActor, change: Omit<WorkflowRunChange, "at" | "byId" | "byName" | "revision">, seen: readonly SeenTyping[]): Promise<void> {
    const limits = run.status === "failed"
      ? { maxRuns: maxRunsFor(run, (await this.runDefinition(run)).definition), group: groupFree(run.organizationId, groupUseOf(run), "last"), ...this.serverLimit() }
      : undefined;
    // ⚠ A FAILED RUN THAT OPENS AGAIN IS A START. One that needs attention is still under way, and goes on.
    if (limits && (await this.drain()).on) throw drainRefusal(run.revision);
    const refused = limits ? await noRoomRefusal(this.repos.runs, run, limits) : null;
    if (refused) throw refused;
    const typed = await this.expectRead(run, steps, seen);
    const leases = run.status === "failed" ? await this.relock(run, steps) : [];
    try {
      await this.moveRun(run, expected, by, typed.length > 0 ? { ...change, typed } : change, { status: "running", code: null, message: null, finishedAt: null, ...(run.dryRunFiles ? { dryRunFiles: "kept" as const } : {}), ...(limits && run.lockGroup ? { lockTakenAt: this.date() } : {}) }, run.status, limits);
    } catch (error: unknown) {
      for (const lease of leases) await this.deps.dispatch.releaseLease(run.organizationId, lease.leaseId).catch(() => undefined);
      throw await busyOr(this.repos.runs, run, error);
    }
    for (const lease of leases) {
      await this.repos.steps.update({ id: lease.stepId }, stepPatch({ output: lease.output, updatedAt: this.date() }));
    }
    if (leases.length > 0) await this.refreshWatch();
  }

  /**
   * Takes again the sessions a failed run held when it ended, so its next steps type into
   * the same one, and the accounts those work with (`accountAgain`). A session or an account somebody
   * else took since, or a session not known to be the one it was (`sameAsHeld`), refuses the retry; none is half-taken.
   */
  private async relock(run: WorkflowRun, steps: WorkflowStep[]): Promise<Array<{ stepId: string; leaseId: string; output: Record<string, unknown> }>> {
    const taken: Array<{ stepId: string; leaseId: string; output: Record<string, unknown> }> = [];
    const picks = heldPicks(steps);
    if (picks.length === 0) return taken;
    await this.expectSessions(run, picks);
    const { definition } = await this.runDefinition(run);
    for (const pick of picks) {
      const output = pick.output;
      const name = String(output.sessionName ?? output.sessionKey);
      const details = { revision: run.revision, nodeId: pick.nodeId };
      const target: DispatchTarget = { backend: output.backend === "native" ? "native" : "tmux", sessionKey: output.sessionKey };
      try {
        const { leaseId, expiresAt } = await this.deps.dispatch.lease(run.organizationId, output.hostId, target, this.caller(run), LEASE_TTL_MS, run.id, pickLimit(run.workflowId, definition, [output.sessionName]));
        const lease = { stepId: pick.id, leaseId, output: { ...withoutEnd(output), leaseId } };
        taken.push(lease);
        const same = await this.sameAsHeld(run.organizationId, output.hostId, target, output);
        if (!same) throw mayBeAnother(name, details);
        Object.assign(lease.output, same);
        if (!(await this.accountAgain(run, definition, pick, { leaseId, expiresAt }))) throw accountBusy(name, details);
        await this.aiAgain(run, pick, { leaseId, expiresAt }, details);
      } catch (error: unknown) {
        for (const lease of taken) await this.deps.dispatch.releaseLease(run.organizationId, lease.leaseId).catch(() => undefined);
        if (!(error instanceof AppException) || error.code === MAY_BE_ANOTHER || error.code === "SESSION_TAKEN") throw error;
        throw new AppException("SESSION_TAKEN", `The session ${name} is no longer free for this run`, 409, details);
      }
    }
    return taken;
  }

  /**
   * Refuses to go on with a failed run when a session it opened itself was closed since (`session-close.ts`): its steps would type into
   * nothing. ⚠ ONLY ONE IT OPENED: the key of any other native session is taken on trust, as it always was (`sameAsHeld`).
   */
  private async expectSessions(run: WorkflowRun, picks: readonly WorkflowStep[]): Promise<void> {
    for (const { nodeId, output } of picks) {
      if (output?.opened !== true || typeof output.hostId !== "string") continue;
      const view = await this.deps.hosts.getView(run.organizationId, output.hostId).catch(() => null);
      const gone = view?.online === true && noLongerThere(await this.deps.hosts.getById(output.hostId), (session) => session.sessionId === output.sessionKey);
      if (!gone && !CLOSED_ENDS.has(output.sessionEnd)) continue;
      throw new AppException("SESSION_CLOSED", `The session ${String(output.sessionName)}, which this run opened, was closed after the run ended; continue the run from ${nodeId} to get another`, 409, { revision: run.revision, nodeId });
    }
  }

  /**
   * Whether the session a run has just taken back is the one its pick held (`same-session.ts`): null when nothing shows it,
   * and otherwise what its pick keeps of it from now on, its creation time where the pick had none. ⚠ ASKED ONCE IT IS
   * HELD: a report that shows the old session gone ends the new lease too. A session that cannot be looked at is not.
   */
  private async sameAsHeld(organizationId: string, hostId: string, { backend, sessionKey }: DispatchTarget, output: Record<string, unknown>): Promise<{ sessionCreatedAt?: number } | null> {
    const view = await this.deps.hosts.getView(organizationId, hostId).catch(() => null);
    const now = view?.sessions.find((candidate) => sessionKeyOf(candidate, backend) === sessionKey);
    // A native key is given to no other session: whether its shell is still the same one, the agent sees by the time.
    if (!now) return backend === "native" ? {} : null;
    const held = heldTarget(output)?.sessionCreatedAt ?? null;
    const createdAt = creationTime(now);
    if (!sameSession({ backend, createdAt: held }, { createdAt, enabledFrom: now.automation?.enabledFrom })) return null;
    return createdAt === null ? {} : { sessionCreatedAt: createdAt };
  }

  /**
   * Where a CLI start that may have typed something left its session: the CLI ready
   * (the step's output, to finish it), a plain shell (null, to start it again), or
   * anything else (refused, with the state it is in).
   */
  private async startedCli(run: WorkflowRun, step: WorkflowStep): Promise<Record<string, unknown> | null> {
    const { definition } = await this.runDefinition(run);
    const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
    const session = node ? await this.held(run, definition, node, step) : null;
    if (!session) throw new AppException("SESSION_NOT_PICKED", "The session this step works on is not held", 409, { revision: run.revision });
    let row: SessionDispatch | null = null;
    try {
      row = await this.deps.dispatch.get(run.organizationId, step.dispatchId ?? "");
    } catch (error: unknown) {
      if (!(error instanceof AppException)) throw error;
    }
    const program = row?.request?.program ?? (typeof node?.config.program === "string" ? node.config.program : (session.ai?.program ?? null));
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const found = view.online ? heldNow(view, session) : undefined;
    const state = found?.activity?.state ?? null;
    if (state === "shell") return null;
    if (state === "idle" && program !== null && found?.activity?.profile === program) {
      return {
        program,
        model: row?.request?.model ?? null,
        effort: row?.request?.effort ?? null,
        state: "idle",
        sentAt: (row?.sentAt ?? row?.createdAt ?? this.date()).toISOString(),
      };
    }
    if (state === "waiting") throw new AppException("AGENT_STILL_WAITING", "The CLI is still asking something; answer it in the terminal first", 409, { revision: run.revision, state });
    throw new AppException("SESSION_NOT_READY", "The session is neither the CLI ready for a prompt nor a plain shell", 409, { revision: run.revision, state });
  }

  // ---------------------------------------------------------------- steps

  /**
   * The step job: one look at one step. `place`: the step was woken for a place that came free (`wakeSlotWaiters`), and whatever
   * became of its look, what is free after it goes to the next in line.
   */
  async step(payload: unknown): Promise<void> {
    const stepId = isRecord(payload) && typeof payload.stepId === "string" ? payload.stepId : null;
    if (!stepId) return;
    try {
      await this.look(stepId);
    } finally {
      if (isRecord(payload) && typeof payload.place === "string") await this.passPlaceOn(stepId, payload.place);
    }
  }

  /** Idempotent: a duplicate or late job finds nothing to do. */
  private async look(stepId: string): Promise<void> {
    const step = await this.repos.steps.findOne({ where: { id: stepId } });
    if (!step || (step.status !== "queued" && step.status !== "waiting")) return;
    const run = await this.repos.runs.findOne({ where: { id: step.runId } });
    if (!run) return;
    // A clean-up step runs after its run ended, while the clean-up does.
    const cleanup = step.cleanup;
    if (cleanup && run.cleanupStatus !== "running") {
      await this.closeStep(step, "cancelled", "CLEANUP_ENDED", "The clean-up ended before this step finished");
      return;
    }
    if (!cleanup && FINAL_RUN.includes(run.status)) {
      const ended = await this.closeStep(step, "cancelled", "RUN_ENDED", "The run ended before this step finished");
      // A command that ran detached and has been stopped now: the clean-up and the next run waited for that.
      if (ended && step.nodeType === "host.exec") await this.jobStepClosed(step);
      return;
    }
    // ⚠ HERE, NOT ONLY IN THE SWEEP: the last attempt's deadline job is still queued, and a resume wakes every step.
    if (waitsForRetry(step, this.now())) return;
    if (!cleanup && run.status === "pending" && step.output?.start === true) {
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now()) await this.decideStartExpired(run, step);
      return;
    }
    // A step whose judge waits for a place to run: it hears its session in a pause, and asks no judge (`ask-desk.ts`).
    const hears = step.status === "queued" && judgeUnsent(step.output);
    // A paused run starts nothing; a step already under way still hears its answer.
    if (!cleanup && run.status !== "running" && !(run.status === "paused" && (step.status === "waiting" || hears))) return;
    // Off, or the fleet's automation is paused: nothing new starts. The sweeper looks at a
    // queued step again every minute, so turning either back on resumes the run; an `agent.run`
    // that waits for a host is looked at less often and is woken (`automationResumed`).
    if (!(await this.deps.flags.workflows())) return;
    // ⚠ A STEP THAT WAITS CAN BE ONE THAT HAS STARTED NOTHING YET: `agent.run` waits for hours for a host, and its next
    // look is what starts Claude. So it is with a start held back by a busy host, and a prompt that waits to go out again.
    if (step.status === "waiting" && step.wakeKind === "dispatch" && step.dispatchId !== null && !(await this.letGoOfPaused(run, step))) return;
    const starts = step.status === "waiting" && startsJob(step);
    const sends = step.status === "waiting" && sendsNext(step);
    if (((step.status === "queued" && !hears) || starts || sends) && (await this.holds(run))) {
      if (starts) await this.agentRuns.stand(step);
      if (sends) await this.stand(step);
      return;
    }
    if (step.status === "waiting" && !starts && !(await this.goOn(step))) return;
    const { definition, version } = await this.runDefinition(run);
    const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
    // A step about to start for the first time: a person may have changed what is ahead
    // since the advance that made it. One that is no longer next goes away. Nobody changes an
    // ended run, so a clean-up step is always still next.
    const first = !stepHasStarted(step);
    if (!cleanup && first && run.onlyNodeId !== step.nodeId && !(node && this.stillAhead(definition, await this.repos.steps.find({ where: { runId: run.id } }), step))) {
      await this.retire(run, definition, step);
      return;
    }
    if (!node) {
      const message = "The node is not in the run's version";
      await this.failUnbegun(run, definition, step, "NODE_MISSING", message);
      return;
    }
    // ⚠ AUTHORITY IS READ AGAIN AT EVERY STEP. A run outlives the moment it started,
    // exactly as a token does; somebody removed from the organization or demoted since
    // must not keep acting through a workflow they started an hour ago.
    const tier = await this.deps.authority.ceilingFor(run.ownerId, run.organizationId);
    if (!tier || TIER_RANK[tier] < TIER_RANK[run.ownerTier ?? "read"]) {
      if (cleanup) {
        // The run has already ended; its clean-up fails at this step instead.
        await this.failUnbegun(run, definition, step, "OWNER_AUTHORITY_REDUCED", "The workflow's owner lost authority before the clean-up finished");
        return;
      }
      await this.finishRun(run, "failed", "OWNER_AUTHORITY_REDUCED", "The workflow's owner lost authority while it ran");
      return;
    }
    // ⚠ SO IS THE PERMISSION OF THE KEY THAT ASKED FOR ONE NODE, before every question it sends. A person who tried the node
    // again asked for it themselves.
    if (run.onlyNodeId && run.startedViaKeyId && !step.dispatchId && !run.changes?.some(({ action }) => action === "retry")) {
      const refused = this.deps.nodeRunKeyRefusal ? await this.deps.nodeRunKeyRefusal(run) : { code: "KEY_PERMISSION_GONE", message: "This server cannot tell whether the API key that asked may still do so" };
      if (refused) {
        await this.finishRun(run, "failed", refused.code, refused.message);
        return;
      }
    }
    // Whoever woke this step may not be the one that made it: that one had still to say that the run began.
    if (!cleanup) await this.tellLateStart(run);
    const claimed = await this.claim(step);
    if (!claimed) return;
    // ⚠ A FIRST START MOVES THE RUN'S REVISION, AFTER THE CLAIM. A person's edit compares
    // that revision, so the two exclude each other: if the edit came first this loop read
    // an old definition, puts the step back and looks again; if the start came first the
    // edit finds the step started, or a revision it did not see, and is refused. An ended
    // run takes no edit, so a clean-up step has nothing to exclude.
    if (!cleanup && first && !(await this.markStarted(run))) {
      await this.unclaim(claimed);
      return;
    }
    if (step.startedAt === null) await this.noteHooks(run, definition, node, claimed);
    let result: LookResult;
    try {
      if (!tierAtLeast(tier, requiredTier(node))) {
        result = fail("TIER_INSUFFICIENT", "The workflow's owner may not do this on this fleet");
      } else {
        result = await this.execute(run, definition, version, node, claimed, tier);
      }
    } catch (error: unknown) {
      const code = error instanceof AppException ? error.code : "STEP_ERROR";
      this.logger.warn(`Run workflow step failed step=${step.id} node=${node.id}: ${String(error)}`);
      result = fail(code, error instanceof Error ? error.message : String(error), RETRYABLE.has(code) ? "auto" : "never");
    }
    // A first start has told the open pages (`markStarted`); any other way out of the queue has not.
    await this.apply(run, definition, node, claimed, result, step.status === "queued" && (cleanup || !first));
  }

  /** Whether nothing new may start or be sent for this run: a person paused it, or the organization's automation. */
  private async holds(run: WorkflowRun): Promise<boolean> {
    return run.status === "paused" || (await this.deps.settings.resolve(run.organizationId)).automationPaused;
  }

  /**
   * Lets go of a request that a pause took back before the agent had it: the step is as it was before it sent, and sends it
   * anew once nothing is paused. False when another loop has the step, or a later wake does.
   */
  private async letGoOfPaused(run: WorkflowRun, step: WorkflowStep): Promise<boolean> {
    let row: SessionDispatch;
    try {
      row = await this.deps.dispatch.get(run.organizationId, step.dispatchId ?? "");
    } catch (error: unknown) {
      // Never recorded: `awaitDispatch` says what becomes of it.
      if (error instanceof AppException) return true;
      throw error;
    }
    if (!keptByPause(row)) return true;
    // ⚠ ITS LIMIT GOES ON THE ROW, where a pause can move it: counted from the step's start, a long pause would use it up.
    const unset = UNSET_LIMIT_MS[step.nodeType];
    const node = unset === undefined ? undefined : (await this.runDefinition(run)).definition.nodes.find((candidate) => candidate.id === step.nodeId);
    const next = { dispatchId: null, deadlineAt: node && unset !== undefined ? this.deadline(step, node, unset) : step.deadlineAt };
    const moved = await this.repos.steps.update({ id: step.id, status: "waiting", wakes: step.wakes, dispatchId: row.id }, { ...next, updatedAt: this.date() });
    if (!moved.affected) return false;
    Object.assign(step, next);
    return true;
  }

  /** Keeps since when a step that would send next stands still (`pause-stand.ts`). Changed meanwhile: that change's own look does it. */
  private async stand(step: WorkflowStep): Promise<void> {
    const output = stands(step.output, this.now());
    if (output) await this.repos.steps.update({ id: step.id, status: "waiting", wakes: step.wakes }, stepPatch({ output, updatedAt: this.date() }));
  }

  /** Moves the time limit of a step that stood by the time it did, on the row and on `step`. False when another loop has the step, or a later wake does. */
  private async goOn(step: WorkflowStep): Promise<boolean> {
    const next = goesOn(step.output, step.deadlineAt, this.now());
    if (!next) return true;
    const moved = await this.repos.steps.update({ id: step.id, status: "waiting", wakes: step.wakes }, stepPatch({ ...next, updatedAt: this.date() }));
    if (!moved.affected) return false;
    Object.assign(step, next);
    return true;
  }

  /**
   * Whether `step` would be ready now if it had not been made yet. A step inside a repeat group
   * is ready in its pass while its group is under way; once the pass has an end, nothing more
   * starts in it.
   */
  private stillAhead(definition: WorkflowDefinition, steps: readonly WorkflowStep[], step: WorkflowStep): boolean {
    if (step.pass === 0) return workflowFrontier(definition, ownStates(steps, step.nodeId)).ready.includes(step.nodeId);
    const groupId = definition.nodes.find((candidate) => candidate.id === step.nodeId)?.group;
    const node = definition.nodes.find((candidate) => candidate.id === groupId);
    const group = steps.find((candidate) => candidate.pass === 0 && candidate.nodeId === groupId && !candidate.cleanup);
    const max = node ? repeatPasses(node.config) : null;
    if (!node || !group || max === null || !ACTIVE_STEP.includes(group.status)) return false;
    return repeatFrontier(definition, node.id, passStates(steps, insideOf(definition, node.id), step.pass, step.nodeId), step.pass, max).ready.includes(step.nodeId);
  }

  private async markStarted(run: WorkflowRun): Promise<boolean> {
    const moved = await this.repos.runs.update({ id: run.id, status: "running", revision: run.revision }, { revision: run.revision + 1, updatedAt: this.date() });
    if (!moved.affected) return false;
    this.changed(run.organizationId);
    return true;
  }

  /** Puts a step this loop claimed back as it found it, and asks for another look. */
  private async unclaim(step: WorkflowStep): Promise<void> {
    await this.repos.steps.update({ id: step.id, status: "running", wakes: step.wakes }, { status: "queued", startedAt: null, updatedAt: this.date() });
    await this.wake(step.id);
  }

  /**
   * Drops a step made against a definition a person has since changed: the node was
   * taken out, or something now comes before it. The run's revision moves, and its
   * advance makes the step again when it is next.
   */
  private async retire(run: WorkflowRun, definition: WorkflowDefinition, step: WorkflowStep): Promise<void> {
    const moved = await this.repos.runs.update({ id: run.id, status: "running", revision: run.revision }, { revision: run.revision + 1, updatedAt: this.date() });
    if (!moved.affected) {
      await this.wake(step.id);
      return;
    }
    // An older server made this step, and said that the run began with it.
    const was = [definition, (await this.definitionOf(run.versionId)).definition].flatMap(({ nodes }) => nodes.filter((node) => node.id === step.nodeId))[0];
    if (was && nodeActs(was)) await this.repos.runs.update({ id: run.id, startDueAt: IsNull(), startToldAt: IsNull() }, { startToldAt: this.date(), updatedAt: this.date() });
    await this.repos.steps.delete({ id: step.id, status: "queued", startedAt: IsNull(), attempt: 0 });
    this.changed(run.organizationId);
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${run.revision + 1}` });
  }

  private async claim(step: WorkflowStep): Promise<WorkflowStep | null> {
    const startedAt = step.startedAt ?? this.date();
    // A retry's time is over once it starts: left there, the sweep would wake the new attempt every minute. A step that
    // waited, or stood in line for a place, keeps its own (a delay reads it).
    const wakeAt = step.status === "queued" && step.wakeKind === null ? null : step.wakeAt;
    const moved = await this.repos.steps.update(
      { id: step.id, status: step.status, wakes: step.wakes },
      { status: "running", startedAt, wakeAt, updatedAt: this.date() },
    );
    if (!moved.affected) {
      // Woken again while this loop read it: that wake's own job looks at it next.
      return null;
    }
    return { ...step, status: "running", startedAt, wakeAt };
  }

  private async execute(run: WorkflowRun, definition: WorkflowDefinition, version: WorkflowVersion, node: WorkflowNode, step: WorkflowStep, tier: McpTier): Promise<LookResult> {
    if (node.type.startsWith("trigger.") || node.type === CLEANUP_ENTRY_TYPE) return done("succeeded");
    if (needsInput(node.type) && !(await this.deps.flags.automation())) {
      return fail("AUTOMATION_DISABLED", INPUT_OFF_MESSAGE);
    }
    switch (node.type) {
      case "session.look":
        return this.lookForPick(run, definition, node, step.pass);
      case "session.pick":
        return this.pick(run, definition, node, step);
      case "agent.start":
        return this.startAgent(run, definition, version, node, step, tier);
      case "agent.prompt":
        return this.prompt(run, definition, node, step);
      case "agent.wait":
        return this.withQuestions(run, definition, node, step, WAIT_TIMEOUT_MS, (gate, current) => this.waitAgent(run, definition, node, current, gate));
      case "agent.answer":
        return this.answer(run, definition, node, step);
      case TASK_TYPE:
        return this.withQuestions(run, definition, node, step, TASK_TIMEOUT_MS, (gate, current) => this.task(run, definition, node, current, gate));
      case "agent.stop":
        return this.stopAgent(run, definition, node, step);
      case "session.screen":
        return this.sendToSession(run, definition, node, step, "screen", {});
      case "session.check":
        return this.sessionCheck(run, definition, node, step);
      case "lease.release":
        return this.releaseLease(run, definition, node, step);
      case "host.exec":
        return this.exec(run, definition, node, step);
      case "agent.judge":
        return this.judge(run, definition, node, step);
      case "agent.run":
        return this.agentRun(run, definition, version, node, step, tier);
      case "approval":
        return this.approval(run, definition, node, step);
      case "notify":
        return this.notify(run, definition, node, step);
      case "condition":
        return this.condition(run, node);
      case "delay":
        return this.delay(node, step);
      case HANDOFF_TYPE:
        return this.handoff(run, definition, node);
      case REPEAT_TYPE:
        return this.repeat(run, definition, node);
      case "http.request":
        return this.httpRequest(run, node, step);
      case "issue.find":
      case "issue.get":
      case "issue.move":
      case "issue.update":
        return this.issueStep(run, definition, node, step);
      case "claim.set":
      case "claim.check":
      case "claim.release":
        return this.claimStep(run, definition, node, step);
      case "session.tag":
        return this.tagStep(run, definition, node, step);
      case "subject.set":
        return this.rememberStep(run, node);
      default:
        return fail("UNKNOWN_NODE_TYPE", `This server cannot run ${node.type}`);
    }
  }

  private deadline(step: WorkflowStep, node: WorkflowNode, fallbackMs: number): Date {
    return step.deadlineAt ?? new Date((step.startedAt ?? this.date()).getTime() + (node.timeoutMs ?? fallbackMs));
  }

  /** What the templates of a run read. Without `carriedAnswers` a step that the run carried over from an earlier one counts as `unanswered`. */
  private async context(run: WorkflowRun, { carriedAnswers = true } = {}): Promise<TemplateContext> {
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    const nodes: TemplateContext["nodes"] = {};
    const read = new Map<string, WorkflowStep>();
    // A command that had ended, or was stopped, as its run was: a clean-up reads what it gave, although its step is cancelled.
    const endedWithRun = (step: WorkflowStep): boolean => step.status === "cancelled" && step.nodeType === "host.exec" && typeof step.output?.exitCode === "number" && steps.some((one) => one.cleanup);
    // A step inside a repeat group has a row per pass: the latest that finished is the one read.
    for (const step of [...steps].sort((a, b) => a.pass - b.pass)) {
      if (step.status !== "succeeded" && step.status !== "failed" && step.status !== "skipped" && !endedWithRun(step)) continue;
      nodes[step.nodeId] = { output: readableOutput(step.nodeType, step.output) };
      read.set(step.nodeId, step);
    }
    const unanswered = new Set([...read.values()].filter((step) => step.status !== "succeeded" || (!carriedAnswers && step.carriedFromRunId !== null)).map((step) => step.nodeId));
    // How the run ended, which only its clean-up reads: recorded on the clean-up's entry step.
    const recorded = steps.find((step) => step.cleanup && step.nodeType === CLEANUP_ENTRY_TYPE)?.output;
    const end = recorded ? { giveBack: "", giveBackReason: "", ...recorded } : null;
    // The subject is set once and never changes, so a run loaded before it was set is read again; one that has it is not.
    const subject = run.subjectKey !== null && run.subjectKey !== undefined
      ? { key: run.subjectKey, url: run.subjectUrl ?? null }
      : await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true, subjectUrl: true } }).then((row) => (row?.subjectKey ? { key: row.subjectKey, url: row.subjectUrl ?? null } : null));
    const own = { id: run.id, workflowId: run.workflowId, dryRun: run.dryRun, continuedFromRunId: run.continuedFromRunId ?? null };
    const groups = steps.filter((step) => step.pass === 0 && !step.cleanup && step.nodeType === REPEAT_TYPE);
    const { definition } = await this.runDefinition(run);
    const names = issueStateNames(definition);
    const replies = subject && reopenedSubject(steps.find((step) => step.nodeType === "issue.find" && step.status === "succeeded" && step.output?.key === subject.key && step.output.reopened === true)?.output);
    const about = !subject && !names.length ? null : {
      ...subject, ...replies,
      ...(names.length ? { state: issueStateValues(names, subject ? await this.remembered(run, subject.key, steps) : {}) } : {}),
    };
    if (groups.length === 0) return { run: own, inputs: run.inputs, trigger: run.triggerData ?? {}, nodes, unanswered: [...unanswered], ...(end ? { end } : {}), ...(about ? { subject: about } : {}) };
    const repeat: NonNullable<TemplateContext["repeat"]> = {};
    const loose: string[] = [];
    for (const group of groups) {
      const node = definition.nodes.find((candidate) => candidate.id === group.nodeId);
      const inside = insideOf(definition, group.nodeId);
      const pass = passOf(steps, inside);
      repeat[group.nodeId] = { pass, max: (node && repeatPasses(node.config)) ?? 0 };
      for (const id of inside) if ((read.get(id)?.pass ?? pass) < pass) unanswered.add(id);
      // ⚠ ONLY A STEP INSIDE READS A GROUP UNDER WAY (the save check holds every other one to
      // what ran before it), so its steps that have not run yet read as empty, not as missing.
      if (ACTIVE_STEP.includes(group.status)) loose.push(...inside);
    }
    return { run: own, inputs: run.inputs, trigger: run.triggerData ?? {}, nodes, unanswered: [...unanswered], ...(end ? { end } : {}), repeat, ...(loose.length > 0 ? { loose } : {}), ...(about ? { subject: about } : {}) };
  }

  private issueMemory(): WorkflowIssueMemory {
    return new WorkflowIssueMemory(this.repos.runs.manager.getRepository(WorkflowIssueRecord), () => this.now());
  }

  /** What the workflow remembers of an issue, as this run reads it: a dry run with what its own steps would have written. */
  private async remembered(run: WorkflowRun, key: string, steps?: readonly WorkflowStep[]): Promise<Record<string, string>> {
    const stored = await this.issueMemory().read(run.workflowId, key);
    return run.dryRun ? dryState(key, stored, steps ?? (await this.repos.steps.find({ where: { runId: run.id, nodeType: "subject.set" } }))) : stored;
  }

  /** `subject.set`: the values the workflow remembers of the run's own issue from now on. */
  private async rememberStep(run: WorkflowRun, node: WorkflowNode): Promise<StepResult> {
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const row = await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true, subjectUrl: true } });
    if (!row?.subjectKey) return fail("SUBJECT_MISSING", "The run is about no issue yet, so there is nothing to remember a value of: put an issue.find or issue.get before this step");
    try {
      const change = changeOf(stateValueEntries(node.config.values).map(([name]) => [name, fieldOf(filled.rendered, `values.${name}`) ?? ""]));
      const output = { subject: row.subjectKey, ...change };
      if (run.dryRun) return done("succeeded", { output: { ...output, sent: false, wouldSend: { kind: "subject-state", values: { ...change.values, ...Object.fromEntries(change.cleared.map((name) => [name, ""])) } } } });
      await this.issueMemory().write({ workflowId: run.workflowId, organizationId: run.organizationId, subject: { key: row.subjectKey, url: row.subjectUrl ?? null } }, change);
      return done("succeeded", { output });
    } catch (error) {
      if (error instanceof IssueMemoryFailure) return fail(error.code, error.message);
      throw error;
    }
  }

  private async render(run: WorkflowRun, text: string, missing: "error" | "empty" = "error", extra: Pick<TemplateContext, "task" | "notify"> = {}, encode?: (value: string) => string, own?: { nodeId: string; output: Record<string, unknown> }, empty?: EmptySetting): Promise<{ ok: true; value: string; emptyParts: number } | { ok: false; result: StepResult }> {
    const context = await this.context(run);
    // A step under way is not in the context; a command's outcome values read the result it just got.
    if (own) context.nodes[own.nodeId] = { output: own.output };
    const rendered = renderTemplate(text, { ...context, ...extra }, { missing, ...(encode ? { encode } : {}), ...(empty ? { empty } : {}) });
    if (rendered.ok) return rendered;
    return { ok: false, result: fail(rendered.code, rendered.message) };
  }

  /**
   * The templates of a node's settings, filled in from the run: the first one that cannot be is the step's failure.
   * ⚠ ONE FUNCTION FILLS THEM FOR A STEP AND FOR A TRACE (`renderNodeFields`); a trace shows what this sends.
   */
  private async fields(run: WorkflowRun, node: WorkflowNode, only?: readonly string[], extra?: Pick<TemplateContext, "task" | "notify">, context?: TemplateContext): Promise<{ ok: true; rendered: RenderedNode } | { ok: false; result: StepResult }> {
    const rendered = renderNodeFields(node, context ?? (await this.context(run)), { first: true, ...(only ? { only } : {}), ...(extra ? { extra } : {}) });
    const [problem] = rendered.problems;
    return problem ? { ok: false, result: fail(problem.code, problem.message) } : { ok: true, rendered };
  }

  /** The pick whose session `step` works in, in the step's own pass (`pickRowOf`); null when none took one. */
  private async pickOf(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: Pick<WorkflowStep, "nodeId" | "pass">): Promise<WorkflowStep | null> {
    const pickId = sessionNodeOf(definition, node);
    return pickId ? pickRowOf(definition, await this.repos.steps.find({ where: { runId: run.id, nodeId: pickId } }), pickId, step) : null;
  }

  private async held(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<HeldSession | null> {
    const output = (await this.pickOf(run, definition, node, step))?.output;
    const session = output ? heldTarget(output) : null;
    return session && typeof output?.leaseId === "string" ? { ...session, leaseId: output.leaseId, ai: pickedAiOf(output) } : null;
  }

  /**
   * The host the pick a clean-up step names chose, the last time it picked; null when it never did. Its lease ended with the
   * run, so nothing but the host is read: the step types into no session.
   */
  private async pickedHost(run: WorkflowRun, node: WorkflowNode): Promise<string | null> {
    if (typeof node.config.session !== "string") return null;
    const pick = lastPick(await this.repos.steps.find({ where: { runId: run.id, nodeId: node.config.session, nodeType: "session.pick" } }));
    return typeof pick?.output?.hostId === "string" ? pick.output.hostId : null;
  }

  /**
   * Records, as a step that rests on the AI CLI's hooks begins, what it falls back on when its
   * host reported those hooks partial or absent (`stepHookNote`, docs/AUTOMATION.md section 2.2).
   * ⚠ ONLY A RECORD: the step then runs, branches and times out exactly as without it. A read or
   * write that fails leaves no note and nothing else; the step itself does not wait on it.
   */
  private async noteHooks(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<void> {
    if (!hookStepKind(node.type)) return;
    try {
      const session = await this.held(run, definition, node, step);
      if (!session) return;
      const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
      const found = heldNow(view, session);
      const started = node.type !== "agent.start" ? null : typeof node.config.program === "string" ? node.config.program : (session.ai?.program ?? null);
      const note = stepHookNote(node.type, started ?? found?.activity?.profile ?? null, view.hookState);
      if (note) await this.repos.steps.update({ id: step.id }, stepPatch({ hookNote: { ...note, hostId: session.hostId } }));
    } catch {
      // Only the note is lost; the step's own reads report their failures.
    }
  }

  /**
   * The hosts the `session.pick` `node` may use now and its candidates there, in the order it tries them.
   * ⚠ ONE ANSWER FOR THE PICK AND FOR THE `session.look` BEFORE IT, which would else point to a host the pick does not take.
   * `prefer`: the pick's own setting, filled in; a look comes before there is one. `close`: closes hosts for another reason of its own.
   */
  private async pickable(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, prefer = "", step: WorkflowStep | null = null, views?: HostView[], close?: (reach: HostInReach[], accounts: AccountUsage, notReady?: ReadonlyMap<string, AiCliNotReady>) => void): Promise<Pickable> {
    views ??= await this.deps.hosts.list(run.organizationId);
    // What the step asked for itself does not stand in its own way.
    const limit = pickLimit(run.workflowId, definition, step && node.config.open === true ? this.opener?.own(step, views.map(({ id }) => id)) : []);
    const full = limit ? await this.deps.slots.fullPickHosts(limit) : undefined;
    const programsOf = (hostId: string): string[] | null => this.ports.programsOf(hostId);
    const { want, program } = poolStart(node.config);
    const notReady = want === "shell" && program !== null ? await this.deps.aiClisNotReady?.(run.organizationId, program, views.map(({ id }) => id), programsOf) : undefined;
    const reach = hostsInReach(views, definition.hostScope, node.config, programsOf, full, notReady);
    const accounts = new AccountUsage(views, programOfPick(node), this.now());
    close?.(reach, accounts, notReady);
    const look = new PickLook(reach);
    const openable = await this.openableOn(run, node, reach, step);
    const preference = readPrefer(prefer, reach, [...look.candidates, ...openable.map(({ view }) => ({ hostId: view.id }))]);
    const order = { workflowId: run.workflowId, turns: this.hostTurns, usage: accounts, prefer: preference.hostIds };
    const candidates = await orderCandidates(look.candidates, node.config.order, order);
    const inTurn = openable.length > 0 ? await orderCandidates(openable.map((host) => ({ host, hostId: host.view.id })), node.config.order, order) : [];
    return { reach, look, accounts, candidates, preference, openable: inTurn.map(({ host }) => host) };
  }

  /** The hosts of `reach` where the pick `node` may open a session now. None in a dry run, which changes nothing outside itself. */
  private async openableOn(run: WorkflowRun, node: WorkflowNode, reach: readonly HostInReach[], step: WorkflowStep | null, look?: PickLook): Promise<HostInReach[]> {
    if (node.config.open !== true || run.dryRun || !this.opener) return [];
    const program = programOfPick(node);
    const account = (hostId: string): string | null => pickAccountResource(node, program ? this.ports.accountOf(hostId, program) : null);
    return this.opener.hosts(run.organizationId, reach, step, account, look && ((hostId, reason) => look.unopened(hostId, reason)));
  }

  /**
   * `session.look`: what the pick it names would find now. It holds nothing and waits for nothing.
   * ⚠ WHERE THE PICK WOULD BE REFUSED ANYWAY the look says so itself, before a script is sent or a model asked (`onlyLeadsToInput`).
   */
  private async lookForPick(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, pass: number): Promise<StepResult> {
    const pick = definition.nodes.find((one) => one.id === node.config.pick && one.type === "session.pick");
    if (!pick) return fail("LOOK_PICK_INVALID", `${String(node.config.pick)} is not a session.pick of this workflow`, "never");
    const named = await this.aiOf(run, pick);
    if (named && !named.ok) return named.result;
    const found = named ? await this.lookForAi(run, definition, pick, named.name, pass) : await this.pickable(run, definition, pick);
    if (!found) return fail("AI_UNKNOWN", aiUnknownMessage(named?.name ?? ""));
    const { reach, accounts, candidates: free, openable } = found;
    // ⚠ AS THE PICK DOES IT: it opens a session only where no session is free on any host.
    const candidates = free.length > 0 ? free : openable.map(({ view }) => ({ hostId: view.id }));
    const { branch, output } = lookAtHosts(node.config, { reach, accounts, candidates, coresOf: (hostId) => this.ports.coresOf(hostId) });
    if (onlyLeadsToInput(definition, node, branch, pass) && !(await this.deps.flags.automation())) return fail("AUTOMATION_DISABLED", INPUT_OFF_MESSAGE);
    return done("succeeded", { branch, output });
  }

  /**
   * Gives back the sessions a pick of `run` took just before the server stopped, which is before any step had them: the run would else
   * wait for a session that it holds itself. True while there is one too new to tell from what another pick of the run is taking now.
   */
  private async giveBackLost(run: WorkflowRun): Promise<boolean> {
    const leases = await this.deps.slots.leasesOfRun(run.organizationId, run.id);
    if (leases.length === 0) return false;
    // ⚠ READ AFTER THE LEASES: one written down in between is then seen.
    const picks = await this.repos.steps.find({ where: { runId: run.id, nodeType: "session.pick" } });
    const unnamed = leases.filter(({ holderId }) => !picks.some(({ output }) => output?.leaseId === holderId));
    const lost = unnamed.filter(({ createdAt }) => createdAt.getTime() <= this.now() - LOST_LEASE_MS);
    for (const { holderId } of lost) await this.deps.dispatch.releaseLease(run.organizationId, holderId);
    return lost.length < unnamed.length;
  }

  private async pick(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const deadline = this.deadline(step, node, PICK_TIMEOUT_MS);
    const named = await this.aiOf(run, node);
    if (named && !named.ok) return named.result;
    if (deadline.getTime() <= this.now()) return named === null ? fail("NO_SESSION", NO_SESSION_MESSAGE) : noAiLeft(node, named.name, passedOf(step.output));
    // ⚠ FILLED IN AT EVERY LOOK, from outputs that do not change while this step waits.
    // ⚠ FROM ANSWERS OF THIS RUN: one it carried over is about the hosts as they were when the earlier run asked.
    const filled = node.config.prefer === undefined ? null : await this.fields(run, node, ["prefer"], undefined, await this.context(run, { carriedAnswers: false }));
    if (filled && !filled.ok) return filled.result;
    // The session it asked a host for may be the one on that lease: it is neither taken nor given up before that is known.
    if ((await this.giveBackLost(run)) && step.output?.opening) return { kind: "wait", wakeKind: "pick", wakeKey: run.organizationId, deadlineAt: deadline };
    const prefer = filled ? fieldOf(filled.rendered, "prefer") : "";
    if (named) return this.pickAi(run, definition, node, step, { ai: named.name, prefer, deadline });
    const found = await this.pickable(run, definition, node, prefer, step);
    // A session this step asked a host for comes before any other: the step waits for it, and takes that one or gives it up.
    const own = await this.openerFor(run, node)?.look(run, step);
    const taken = await this.takeOne(run, definition, node, step, found, own);
    if (taken) return taken;
    return waitingPick(run, step, deadline, await this.openOne(run, definition, node, step, found, own));
  }

  /** What opens the sessions of the pick `node`; null when it opens none. Never in a dry run, which changes nothing outside itself. */
  private openerFor(run: WorkflowRun, node: WorkflowNode): SessionOpener | null {
    return node.config.open === true && !run.dryRun ? this.opener : null;
  }

  /** The AI or list a step asks for (`aiNameFor`): null for a step that names none, and what it ends with when that comes to nothing it may use. */
  private async aiOf(run: WorkflowRun, node: WorkflowNode): Promise<{ ok: true; name: string } | { ok: false; result: StepResult } | null> {
    const { ai, aiByLabel, labelsOf } = node.config;
    if (typeof ai !== "string") return null;
    if (!ai.includes("{{") && aiByLabel === undefined) return { ok: true, name: ai };
    const context = await this.context(run);
    const filled = await this.fields(run, node, ["ai"], undefined, context);
    if (!filled.ok) return filled;
    const read = typeof labelsOf === "string" ? (context.nodes[labelsOf]?.output as { labels?: unknown } | undefined) : undefined;
    const named = aiNameFor(node.config, fieldOf(filled.rendered, "ai") ?? "", read?.labels);
    return named.ok ? named : { ok: false, result: fail(named.code, named.message, "never") };
  }

  /** The program in the session of the pick that `node` must differ from (`aiOtherThan`), in the step's own pass; null when it names none, or that pick took no session. */
  private async programToDiffer(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: Pick<WorkflowStep, "nodeId" | "pass">): Promise<string | null> {
    const id = node.config.aiOtherThan;
    if (typeof id !== "string") return null;
    // ⚠ WHAT WAS STARTED IN ITS SESSION, WHICH NEED NOT BE WHAT IT CHOSE: a start may name a program of its own.
    const starts = definition.nodes.filter((one) => one.type === "agent.start" && sessionNodeOf(definition, one) === id);
    const rows = await this.repos.steps.find({ where: { runId: run.id, nodeId: In([id, ...starts.map((one) => one.id)]) } });
    const row = pickRowOf(definition, rows, id, step);
    if (!row) return null;
    const started = starts.flatMap((one) => {
      const its = passRowOf(definition, rows, one.id, step, ({ status, dispatchId }) => status === "succeeded" || dispatchId !== null);
      return its ? [{ at: its.startedAt?.getTime() ?? 0, program: programOfPick(one) }] : [];
    }).sort((a, b) => b.at - a.at)[0];
    // ⚠ WHAT IT TOOK, not what its settings say now.
    return started?.program ?? pickedAiOf(row.output)?.program ?? programOfPick(definition.nodes.find((one) => one.id === id));
  }

  /**
   * A pick that names an AI or a list of them: each AI in its turn is a pick for its program, on the hosts where it may be used now.
   * ⚠ NOTHING IS TAKEN FOR AN AI THAT IS NOT ONE OF THESE. With none left the step ends, or waits as the list says, with why each was passed.
   */
  private async pickAi(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, { ai: name, prefer, deadline }: { ai: string; prefer: string | undefined; deadline: Date }): Promise<StepResult> {
    const opener = this.openerFor(run, node);
    const own = await opener?.look(run, step);
    // Which AI it is for is asked again once it is there: one may have been switched off since.
    if (own?.kind === "wait") return waitingPick(run, step, deadline, { ...step.output, ...own.state });
    const plan = await this.planFor(run, definition, node, name);
    if (!plan) {
      await opener?.letGo(step);
      return fail("AI_UNKNOWN", aiUnknownMessage(name));
    }
    const views = await this.deps.hosts.list(run.organizationId);
    const rests = await this.restsOf(run);
    const aiPassed: AiPassed[] = [];
    let last: { as: WorkflowNode; found: Pickable } | null = null;
    let away = false;
    // ⚠ NOR IS ONE THAT IS BEING INSTALLED: waited for as long as the step may, since the install says itself when it failed for good.
    let installing = false;
    // ⚠ AWAY IS NOT NONE LEFT: after a server's start its hosts come back one by one. The step wakes by itself when that time is over.
    const until = new Date((step.startedAt ?? this.date()).getTime() + AI_AWAY_WAIT_MS);
    const comesBack = (): boolean => installing || (away && until.getTime() > this.now());
    for (const { turn, same } of turnsApart(plan, await this.programToDiffer(run, definition, node, step))) {
      if (turn.ai === null) {
        aiPassed.push({ name: turn.name, why: turn.why });
        continue;
      }
      // ⚠ ONLY WITH NO OTHER LEFT, and one that is busy, or whose host is only away or being given its program, is left.
      if (same && (node.config.aiSameIfAlone !== true || comesBack() || aiPassed.some(({ why }) => why === "busy"))) {
        aiPassed.push({ name: turn.name, why: "same-program" });
        continue;
      }
      const as = withProgram(node, turn.ai.spec);
      const { found, why, ...comes } = await this.pickableBy(run, definition, as, turn.ai, plan, views, rests, prefer, step);
      last = { as, found };
      if (why !== null) {
        away ||= comes.away;
        installing ||= comes.installing;
        aiPassed.push({ name: turn.name, why });
        continue;
      }
      // The session it opened is of no use to an AI that may not be used on its host.
      const fits = own?.kind !== "ready" || !closedForAi(found.reach, own.candidate.hostId);
      const place = this.placeOf(run, turn.ai);
      // ⚠ ASKED BEFORE ANY HOST IS TRIED: each try is a transaction of its own, for every session and every host, at every heartbeat.
      if (fits && !(place && (await this.aiFull(turn.ai, run)))) {
        const taken = await this.takeOne(run, definition, as, step, found, own, { one: turn.ai, list: plan.list, aiPassed, place, sameProgram: same });
        if (taken) return taken;
        if (own?.kind !== "ready") {
          const output = await this.openOne(run, definition, as, step, found, own, { aiPassed }, place);
          if (output.opening) return waitingPick(run, step, deadline, output);
        }
      }
      const busy = place ? await this.whyBusy(run, turn.ai) : "busy";
      aiPassed.push({ name: turn.name, why: busy });
      if (busy === "held-up") continue;
      // ⚠ NOT WITH A SESSION OF ITS OWN THERE: it was opened for an AI further down, which has kept its place.
      if (plan.whenBusy === "wait" && own?.kind !== "ready") break;
    }
    // What is said of the hosts is about the AI looked at last.
    let output: Record<string, unknown> = { ...own?.state, aiPassed };
    if (last) output = await this.openOne(run, definition, last.as, step, { ...last.found, openable: [] }, own, { aiPassed }, "none");
    // Every AI was switched off while its session was opened: nobody takes it, and what was held for it goes back.
    else if (own?.kind === "ready") output = { ...(await this.giveUpOpened(opener, step, own.candidate)), aiPassed };
    if (aiNoneLeft(aiPassed, plan.whenNone) === "stop") {
      if (comesBack()) return waitingPick(run, step, deadline, output, installing ? null : until);
      return noAiLeft(node, name, aiPassed, output);
    }
    return waitingPick(run, step, deadline, output, null);
  }

  /** Where the AIs of the run's scope rest, for a session or for a step without one (`alone`). */
  private async restsOf(run: WorkflowRun, alone = false): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    return new Map([...(await restingAis(this.deps.slots, run.organizationId))].map(([aiId, rests]) => [aiId, restsFor(rests, alone)]));
  }

  /** The place a session of `run` takes of `ai`; none in a dry run, which starts no AI. */
  private placeOf(run: WorkflowRun, { id, spec }: AiOne): AiPlace | undefined {
    return run.dryRun ? undefined : { aiId: id, max: spec.maxConcurrent ?? null };
  }

  /** Whether every place is taken now by other runs. ⚠ A FIRST LOOK: a step finds out as it takes one, in the same transaction. */
  private async aiFull({ id, spec: { maxConcurrent } }: AiOne, run: WorkflowRun): Promise<boolean> {
    if (maxConcurrent === undefined) return false;
    const users = aiUsers(await this.deps.slots.beginning(aiPlaces(id)));
    return users.size >= maxConcurrent && !users.has(run.id);
  }

  /**
   * Why `run` got nothing of `ai`: it is busy and may be waited for, or `held-up` (`mayWaitForAi`), when the runs that use it wait for what
   * this one uses. ⚠ A RUN THAT USES NO AI MAY ALWAYS WAIT: nobody waits for it.
   */
  private async whyBusy(run: WorkflowRun, ai: AiOne): Promise<"busy" | "held-up"> {
    if (!(await this.aiFull(ai, run))) return "busy";
    const places = await this.deps.slots.beginning("ai:", run.organizationId);
    if (!places.some(({ runId }) => runId === run.id)) return "busy";
    const users = new Map<string, Set<string>>();
    const idOf = ({ resource }: { resource: string }): string => resource.slice("ai:".length).split("#")[0]!;
    for (const id of new Set(places.map(idOf))) users.set(id, aiUsers(places.filter((place) => idOf(place) === id)));
    const runIds = [...new Set(places.flatMap(({ runId }) => (runId && runId !== run.id ? [runId] : [])))];
    const [steps, records] = await Promise.all([
      this.repos.steps.find({ where: { runId: In(runIds), status: "waiting", wakeKind: "pick" }, select: { id: true, runId: true, output: true } }),
      this.deps.ais?.records(run.organizationId) ?? [],
    ]);
    const ais = records.flatMap((one) => (one.kind === "ai" ? [{ id: one.id, key: one.key, max: one.spec.maxConcurrent ?? Infinity }] : []));
    const waits = steps.flatMap(({ runId, output }) => {
      // One whose session is being opened has its place.
      const names = output?.opening ? [] : passedOf(output).flatMap(({ name, why }) => (why === "busy" ? [name] : []));
      return names.length > 0 ? [{ runId, wants: ais.filter(({ key }) => names.includes(key)).map(({ id }) => id) }] : [];
    });
    const full = (id: string): boolean => (users.get(id)?.size ?? 0) >= (ais.find((one) => one.id === id)?.max ?? Infinity);
    return mayWaitForAi(run.id, ai.id, users, waits.filter(({ wants }) => wants.length > 0), full) ? "busy" : "held-up";
  }

  /** The AI that `session` was picked for failed there: it rests (`ai-rest.ts`). A dry run says nothing of an AI. */
  private async restPicked(run: WorkflowRun, session: HeldSession, why: AiRestCause): Promise<void> {
    if (!session.ai || run.dryRun) return;
    await restAi(this.deps.slots, { aiId: session.ai.id, organizationId: run.organizationId, hostId: session.hostId, runId: run.id, why }, this.now());
  }

  private async planFor(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, name: string): Promise<AiPlan | null> {
    const [records, programs] = await Promise.all([this.deps.ais?.records(run.organizationId) ?? [], this.deps.programs?.(run.organizationId) ?? []]);
    return planAis(name, records, unfitFor(definition, node, programs));
  }

  /** `pickable` for one AI: the pick `as` it names the AI's program, without the hosts where that may not be used now; `why`, when that is all of them. */
  private async pickableBy(run: WorkflowRun, definition: WorkflowDefinition, as: WorkflowNode, ai: AiOne, { minLeftPct }: AiPlan, views: HostView[], rests: ReadonlyMap<string, ReadonlySet<string>>, prefer = "", step: WorkflowStep | null = null): Promise<{ found: Pickable } & Omit<AiHosts, "closed">> {
    let hosts: Omit<AiHosts, "closed"> = { why: null, away: false, installing: false };
    const found = await this.pickable(run, definition, as, prefer, step, views, (reach, accounts, notReady) => {
      hosts = closeForAi(reach, ai.spec.program, { accounts, lastKnown: () => new AccountUsage(views.map((view) => ({ ...view, online: true })), ai.spec.program, this.now()), programsOf: (hostId) => this.ports.programsOf(hostId), minLeftPct, notReady, restingOn: rests.get(ai.id) });
    });
    return { found, ...hosts };
  }

  /** What a pick that names an AI would find now, as `pickAi` goes through them; null when nothing has the name. */
  private async lookForAi(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, name: string, pass: number): Promise<Pickable | null> {
    const plan = await this.planFor(run, definition, node, name);
    if (!plan) return null;
    const views = await this.deps.hosts.list(run.organizationId);
    const rests = await this.restsOf(run);
    let last: Pickable | null = null;
    let left = false;
    for (const { turn: { ai }, same } of turnsApart(plan, await this.programToDiffer(run, definition, node, { nodeId: node.id, pass }))) {
      if (ai === null || (same && (node.config.aiSameIfAlone !== true || left))) continue;
      const { found, why, away, installing } = await this.pickableBy(run, definition, withProgram(node, ai.spec), ai, plan, views, rests);
      if (why === null && found.candidates.length + found.openable.length > 0 && !(await this.aiFull(ai, run))) return found;
      last = found;
      // As for the pick, which waits for one that comes back or is being installed before it takes one of the same program.
      left ||= why === null || away || installing;
      if (why === null && plan.whenBusy === "wait") break;
    }
    return { ...(last ?? (await this.pickable(run, definition, node, "", null, views))), candidates: [], openable: [] };
  }

  /** Takes a session of `found`, or the one the step opened (`own`), with the account it works with; null when none could be taken. `ai`: the AI it is for. */
  private async takeOne(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, { look, accounts, candidates: free, preference }: Pickable, own: Opened | undefined, ai?: { one: AiOne; list: string | null; aiPassed: AiPassed[]; place: AiPlace | undefined; sameProgram: boolean }): Promise<StepResult | null> {
    const program = programOfPick(node);
    const ttl = (typeof node.config.leaseTtlSec === "number" ? node.config.leaseTtlSec : LEASE_TTL_MS / 1000) * 1000;
    const candidates = own?.kind === "wait" ? [] : own?.kind === "ready" ? [own.candidate] : free;
    const turns = node.config.order === "leastRecent" ? this.hostTurns : null;
    // Said only where it decided something.
    const usage = node.config.order === "mostRemaining" ? accounts : null;
    for (const candidate of candidates) {
      const target: DispatchTarget = { backend: candidate.backend, sessionKey: candidate.sessionKey };
      const account = program ? this.ports.accountOf(candidate.hostId, program) : null;
      const resource = pickAccountResource(node, account);
      // ⚠ FOR AN AI, THE SESSION, ITS PLACE AND THE ACCOUNT ARE ONE CLAIM: all three or nothing.
      const along: LeaseAlong[] = ai ? [{ account: resource, ...(ai.place ? { ai: { ...ai.place, instead: openingHolder(step.id) } } : {}) }] : [];
      let leaseId: string;
      let expiresAt: string;
      try {
        ({ leaseId, expiresAt } = await this.deps.dispatch.lease(run.organizationId, candidate.hostId, target, this.caller(run), ttl, run.id, pickLimit(run.workflowId, definition, [candidate.name]), ...along));
      } catch (error: unknown) {
        // Taken a moment ago, or the host went away: the next candidate.
        if (!(error instanceof AppException)) throw error;
        // Its last place went a moment ago: no other session is of use to it.
        if (error.code === "AI_BUSY") return null;
        if (error.code === "ACCOUNT_BUSY") {
          look.accountBusy(candidate);
          continue;
        }
        look.refused(candidate, error.code);
        // ⚠ NOT A HOST THE PICK PREFERS: it was asked for, and its other sessions are free.
        if (turns && !preference.hostIds.includes(candidate.hostId)) hostLast(candidates, candidate);
        continue;
      }
      if (!run.dryRun) turns?.took(leaseId, run.workflowId, candidate.hostId);
      // ⚠ LOOKED AT AGAIN, NOW THAT IT IS HELD: the lease asks only whether input is on and nobody holds it, and a person
      // may have opened the session, or typed there, since the list was read.
      const again = await this.leasedNow(run, node, candidate, own?.kind === "ready");
      if (again?.reason !== null) {
        look.changed(candidate, again);
        turns?.gaveBack(leaseId);
        await this.deps.dispatch.releaseLease(run.organizationId, leaseId);
        continue;
      }
      if (resource && !ai) {
        // An account's slot belongs to the lease: releasing the lease gives both back.
        const taken = await this.deps.slots.claim([{
          resource,
          organizationId: run.organizationId,
          hostId: candidate.hostId,
          kind: "flow",
          holderId: leaseId,
          expiresAt: new Date(expiresAt),
        }]);
        if (!taken) {
          look.accountBusy(candidate);
          turns?.gaveBack(leaseId);
          await this.deps.dispatch.releaseLease(run.organizationId, leaseId);
          continue;
        }
      }
      if (own?.kind === "ready") await this.openerFor(run, node)?.taken(step, candidate.name);
      return done("succeeded", {
        output: {
          hostId: candidate.hostId,
          hostLabel: candidate.hostLabel,
          backend: candidate.backend,
          sessionKey: candidate.sessionKey,
          sessionName: candidate.name,
          ...(candidate.createdAt !== null ? { sessionCreatedAt: candidate.createdAt } : {}),
          leaseId,
          ...(own?.kind === "ready" ? { opened: true } : {}),
          ...(account ? { account } : {}),
          ...(usage ? { usage: usage.leftOn(candidate.hostId) } : {}),
          ...look.skippedOutput(candidate.hostId, usage),
          ...(preference.said ? { prefer: preference.said } : {}),
          ...(ai ? { ai: pickedAi(ai.one, ai.list, accounts.leftOn(candidate.hostId)?.remainingPct ?? null, ai.sameProgram), aiPassed: ai.aiPassed } : {}),
        },
      });
    }
    return null;
  }

  /** The session the step opened is of no use to it: it goes, with the places that were held for it. */
  private async giveUpOpened(opener: SessionOpener | null, step: WorkflowStep, { hostId, hostLabel, name }: PickCandidate): Promise<Record<string, unknown>> {
    return { ...(await opener?.gaveUp(step, { hostId, hostLabel, name, at: "" }, "SESSION_NOT_TAKEN")) };
  }

  /**
   * What a pick that took nothing writes down while it waits, with the session it asks a host for when it may open one (`open`).
   * `also`: what else it says. `place`: the AI's that the session is for; `none` when none is to be opened.
   */
  private async openOne(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, { reach, look, accounts, preference, openable }: Pickable, own: Opened | undefined, also: { aiPassed?: AiPassed[] } = {}, place?: AiPlace | "none"): Promise<Record<string, unknown>> {
    const opener = this.openerFor(run, node);
    const usage = node.config.order === "mostRemaining" ? accounts : null;
    const said = { ...(preference.said ? { prefer: preference.said } : {}), ...also };
    let output: Record<string, unknown> = { ...look.skippedOutput(null, usage), ...said, ...own?.state };
    // One it could not take after all is given up here, and the next look opens another.
    if (own?.kind === "ready") output = { ...output, ...(await this.giveUpOpened(opener, step, own.candidate)) };
    if (place !== "none" && own?.kind === "none" && opener) {
      const limit = pickLimit(run.workflowId, definition);
      // ⚠ ASKED AGAIN: a host whose free sessions were all taken from under this look is one to open on now.
      const now = await this.openableOn(run, node, reach, { ...step, output }, look);
      const inTurn = [...openable.filter((host) => now.includes(host)), ...now.filter((host) => !openable.includes(host))];
      output = { ...look.skippedOutput(null, usage), ...said, ...own.state };
      for (const host of limit ? inTurn : []) {
        const opening = await opener.begin(run, { ...step, output }, host, limit!, output, place);
        // Its last place went a moment ago: no other host is of use to it.
        if (opening === "ai-busy") break;
        if (opening) {
          output = { ...output, opening };
          break;
        }
      }
    }
    return output;
  }

  /**
   * The session this step has just leased as it is now, and why it is no longer one to choose (`reason`, null while it still is).
   * Null when the very one is not there: by now the number can be a newer session's, its host is gone, or the read failed.
   */
  private async leasedNow(run: WorkflowRun, node: WorkflowNode, { hostId, backend, sessionKey, createdAt }: PickCandidate, opened = false): Promise<SeenSession | null> {
    try {
      const view = await this.deps.hosts.getView(run.organizationId, hostId);
      const session = view.sessions.find((one) => sessionKeyOf(one, backend) === sessionKey && creationTime(one) === createdAt);
      return session ? { session, reason: whyNotFree(view, session, { ...poolAsk(node.config), held: true, ...(opened ? { opened: sessionKey } : {}) }) } : null;
    } catch {
      return null;
    }
  }

  /**
   * The failure of a start whose AI was switched off or deleted after its pick chose it; null while it may be started.
   * ⚠ ONLY THAT IS READ AGAIN. The start goes by the values the pick wrote down, and a CLI that runs already is left to finish.
   */
  private async aiGone(run: WorkflowRun, ai: PickedAi | null): Promise<StepResult | null> {
    if (!ai) return fail("SESSION_NOT_PICKED", "The session.pick this step works on chose no AI");
    const now = (await this.deps.ais?.records(run.organizationId))?.find(({ id }) => id === ai.id);
    if (now?.enabled) return null;
    const aiPassed: AiPassed[] = [{ name: ai.name, why: now ? "disabled" : "deleted" }];
    return fail("AI_NONE_LEFT", `${aiNoneMessage(ai.name, aiPassed)}. That was after the session.pick chose it: go on from that step to choose another`, "never", { aiPassed });
  }

  private async startAgent(run: WorkflowRun, definition: WorkflowDefinition, version: WorkflowVersion, node: WorkflowNode, step: WorkflowStep, tier: McpTier): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    if (step.dispatchId) {
      const result = await this.awaitDispatch(run, step, session, "start");
      if (node.config.program === undefined && "code" in result && (result.code === "START_FAILED" || result.code === "START_TIMEOUT")) await this.restPicked(run, session, "start-failed");
      return result;
    }
    const { program, model, effort } = typeof node.config.program === "string" ? node.config : (session.ai ?? node.config);
    if (node.config.program === undefined) {
      const refused = await this.aiGone(run, session.ai);
      if (refused) return refused;
    }
    const mode = permissionModeOf(node.config.permissionMode);
    // ⚠ A CLI THAT ASKS BEFORE NOTHING runs whatever a prompt says, injected text
    // included. Allowed only when a fleet administrator saved this version saying so,
    // and only while the owner is still one. `planBypass` gets there with one answer.
    if ((definition.allowBypass !== true || !version.allowBypassSetById || tier !== "admin") && startAsksNothing({ program, model, effort, permissionMode: mode }, (await this.deps.programs?.(run.organizationId)) ?? [])) {
      return fail("BYPASS_NOT_ALLOWED", "Starting a CLI that asks before nothing needs a fleet administrator's allowBypass");
    }
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const tooOld = this.dispatchTooOld(view, "start", { permissionMode: mode });
    if (tooOld) return tooOld;
    const held = aiStartBlocked({
      load1: view.resource?.load1 ?? null,
      cores: this.ports.coresOf(session.hostId),
      cpuPct: view.resource?.cpuPct ?? null,
      memPct: view.resource?.memPct ?? null,
    });
    if (held) {
      const deadline = this.deadline(step, node, LOAD_GATE_TIMEOUT_MS);
      if (deadline.getTime() <= this.now()) return fail("HOST_BUSY", `The host stayed too busy to start an AI CLI (${held})`);
      return { kind: "wait", wakeKind: "time", hostId: session.hostId, deadlineAt: deadline, wakeAt: this.date(LOAD_RECHECK_MS), output: { heldFor: held } };
    }
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const folder = filled.rendered.fields.find((item) => item.field === "cwd");
    const cwd = folder?.value;
    // ⚠ A FOLDER WITH AN EMPTY PART NAMES ITS PARENT. `~/work/{{ nodes.name.output.stdout }}`
    // after a command that printed nothing is `~/work/`, and trusting that trusts every folder
    // below it, for good: the start still happens, and leaves the question to a person. A blank
    // value counts as empty. (An empty input never gets here: `emptySetting` fails the step as
    // TEMPLATE_MISSING and nothing starts.)
    const emptyPart = (folder?.emptyParts ?? 0) > 0;
    const request: DispatchRequest = {
      program: String(program),
      ...(typeof model === "string" ? { model } : {}),
      ...(typeof effort === "string" ? { effort } : {}),
      permissionMode: mode,
      ...(cwd ? { cwd } : {}),
      ...(asksBeforeNothing(mode) ? startConsents(run.dryRun, emptyPart) : {}),
      ...((await this.takesNote(run, definition, node, session)) ? { noteFolder: true } : {}),
    };
    return this.send(run, step, session, "start", request);
  }

  private async prompt(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const added = promptAdded(definition, node);
    const deadline = this.deadline(step, node, WAIT_TIMEOUT_MS);
    if (step.dispatchId) {
      const sent = await this.awaitDispatch(run, step, session, "send");
      const again = await this.letGoOfBusy(run, definition, step, session, sent, deadline);
      if (again) return again;
      return added && sent.kind === "done" ? { ...sent, output: { ...sent.output, added } } : sent;
    }
    const resting = await this.untilResend(run, step, session, deadline);
    if (resting) return resting;
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const text = withAdded(fieldOf(filled.rendered, "text") ?? "", added);
    const tooLong = dispatchTextProblem(node.type, text);
    if (tooLong) return fail(tooLong.code, tooLong.message);
    const note = (await this.takesNote(run, definition, node, session)) ? { noteFolder: true } : {};
    return this.send(run, step, session, "send", { text, submit: node.config.submit !== false, ...note });
  }

  /**
   * Answers what the CLI asks by pressing keys, then typing the text. Sent like a prompt,
   * under the run's lease; the agent says whether the CLI moved (`NOT_WAITING`,
   * `KEYS_NO_EFFECT`). The text is a prompt's kind of secret: never logged.
   */
  private async answer(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    if (step.dispatchId) return this.awaitDispatch(run, step, session, "keys");
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const tooOld = this.dispatchTooOld(view, "keys", {});
    if (tooOld) return tooOld;
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const text = fieldOf(filled.rendered, "text") ?? "";
    const tooLong = dispatchTextProblem(node.type, text);
    if (tooLong) return fail(tooLong.code, tooLong.message);
    const submit = typeof node.config.submit === "boolean" ? node.config.submit : typeof node.config.text === "string";
    const request: DispatchRequest = {
      keys: answerKeys(node.config) as DispatchKey[],
      text,
      submit,
      ...(typeof node.config.timeoutSec === "number" ? { timeoutMs: node.config.timeoutSec * 1000 } : {}),
    };
    // ⚠ THE QUESTION OPEN WHEN THE KEYS WENT IN IS KEPT (`answeredAsk`). A CLI that opens its next
    // dialog at once stays `waiting` and its `since` does not move, so an `agent.wait` after this
    // step would read the new dialog as older than the keys; by its id it is another (`awaitTurn`).
    const asked = heldNow(view, session)?.activity?.ask?.id;
    const sent = await this.send(run, step, session, "keys", request);
    return sent.kind === "wait" && asked ? { ...sent, output: { ...(step.output ?? {}), answeredAsk: asked } } : sent;
  }

  /**
   * The failure of a step whose host's agent is too old for it.
   *
   * ⚠ NOT WHILE NO AGENT HAS SAID WHAT IT IS. The host's row keeps the version of the agent that was there before, and an
   * agent comes back from its update as another one. Until then the host is away, and the step tries again.
   */
  private tooOld(hostId: string, message: string): StepResult {
    if (this.deps.jobs?.ability(hostId) === "away") return fail("HOST_OFFLINE", "This host's agent is not connected", "auto");
    return fail(AGENT_TOO_OLD, message);
  }

  /**
   * The failure for a dispatch the host's agent is too old to parse, or null. Checked before
   * sending: an older agent drops the frame, and the step would only run out its time.
   */
  private dispatchTooOld(view: Pick<HostView, "id" | "agentVersion">, action: string, request: { permissionMode?: string }): StepResult | null {
    const floor = dispatchFloor(action, request);
    if (!floor || agentAtLeast(view.agentVersion, floor)) return null;
    return this.tooOld(view.id, agentTooOldMessage(floor));
  }

  private async sendToSession(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, action: DispatchAction, request: DispatchRequest): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    if (step.dispatchId) return this.awaitDispatch(run, step, session, action);
    return this.send(run, step, session, action, request);
  }

  /**
   * ⚠ THE DISPATCH ID IS WRITTEN TO THE STEP BEFORE THE DISPATCH EXISTS. A process that
   * dies between the two leaves an id with no row behind it, which reads as "never
   * sent"; the other order would leave a sent prompt nobody knows belongs to this step.
   */
  private async send(run: WorkflowRun, step: WorkflowStep, session: HeldSession, action: DispatchAction, request: DispatchRequest): Promise<StepResult> {
    const id = randomUUID();
    const recorded = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, { dispatchId: id, hostId: session.hostId, updatedAt: this.date() });
    if (!recorded.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
    try {
      await this.deps.dispatch.submit({
        id,
        organizationId: run.organizationId,
        hostId: session.hostId,
        target: { backend: session.backend, sessionKey: session.sessionKey },
        sessionCreatedAt: session.sessionCreatedAt,
        action,
        request,
        caller: this.caller(run),
        leaseId: session.leaseId,
      });
    } catch (error: unknown) {
      if (!(error instanceof AppException)) throw error;
      // Refused before it was recorded: nothing was sent, so a retry sends anew.
      await this.repos.steps.update({ id: step.id, dispatchId: id }, { dispatchId: null, updatedAt: this.date() });
      // The automation was paused since this look began: the step looks again at once, and stands.
      if (error.code === "AUTOMATION_PAUSED") return { kind: "wait", wakeKind: "dispatch", wakeKey: null, hostId: session.hostId, wakeAt: this.date() };
      // ⚠ NO ATTEMPT IS USED UP: the host is back, and a step that asks for no retries would end on a moment's wait.
      if (agentConnecting(error)) return { kind: "wait", wakeKind: "dispatch", wakeKey: null, hostId: session.hostId, wakeAt: this.date(CONNECTING_RECHECK_MS) };
      return fail(error.code, error.message, RETRYABLE.has(error.code) ? "auto" : "never");
    }
    return { kind: "wait", wakeKind: "dispatch", wakeKey: id, hostId: session.hostId };
  }

  private async awaitDispatch(run: WorkflowRun, step: WorkflowStep, session: HeldSession, action: DispatchAction): Promise<StepResult> {
    let row: SessionDispatch | null = null;
    try {
      row = await this.deps.dispatch.get(run.organizationId, step.dispatchId ?? "");
    } catch (error: unknown) {
      if (!(error instanceof AppException)) throw error;
    }
    if (!row) {
      // Recorded and never submitted (the process died in between): nothing was sent.
      if (this.now() - step.updatedAt.getTime() > 30_000) return fail("DISPATCH_NOT_SENT", "The request was recorded but never sent", "auto");
      return { kind: "wait", wakeKind: "dispatch", wakeKey: step.dispatchId, hostId: session.hostId };
    }
    // Taken back since this look began: its end wakes the step, which lets go of it then.
    if (keptByPause(row)) return { kind: "wait", wakeKind: "dispatch", wakeKey: row.id, hostId: session.hostId };
    switch (row.status) {
      case "queued":
      case "sent":
        return { kind: "wait", wakeKind: "dispatch", wakeKey: row.id, hostId: session.hostId };
      case "done": {
        const sentAt = (row.sentAt ?? row.createdAt).toISOString();
        // Which session it went to, so a wait counts only its own session's sends (`lastSend`).
        const sessionKey = session.sessionKey;
        if (action === "screen") return done("succeeded", { output: { lines: (row.lines ?? []).slice(-SCREEN_LINES), sentAt } });
        if (action === "start") {
          const output = { program: row.request?.program ?? null, model: row.request?.model ?? null, effort: row.request?.effort ?? null, state: row.activity?.state ?? null, ...conversationOutput(row.activity), sentAt, sessionKey };
          const accepted = this.dialogsAccepted(run, step, session, row);
          const mode = startedModeOutput(row.request?.permissionMode, row.activity);
          return done("succeeded", { output: { ...output, ...mode, ...accepted.output }, ...accepted.audits });
        }
        if (action === "keys") return done("succeeded", { output: { state: row.activity?.state ?? null, sentAt, sessionKey, ...(typeof step.output?.answeredAsk === "string" ? { answeredAsk: step.output.answeredAsk } : {}) } });
        return done("succeeded", { output: { textBytes: row.textBytes, sentAt, sessionKey } });
      }
      case "needs-attention": {
        // A second question after an accepted dialog stops the start, and the record still says
        // what was accepted.
        const accepted = action === "start" ? this.dialogsAccepted(run, step, session, row) : { output: {} };
        return {
          kind: "attention",
          code: row.code ?? "DISPATCH_UNCONFIRMED",
          message: row.message ?? "Nobody can tell whether the text reached the session",
          ...(Object.keys(accepted.output).length > 0 ? { output: accepted.output } : {}),
          ...accepted.audits,
        };
      }
      case "expired":
        return fail(row.code ?? "QUEUE_EXPIRED", row.message ?? "Nothing could send it in time", "auto");
      case "refused":
      case "failed": {
        const code = row.code ?? "DISPATCH_FAILED";
        // ⚠ KEYS THAT FAILED MAY HAVE GONE IN. `failed` on a keys dispatch means the agent
        // pressed them, and the CLI did not move or took another answer (`KEYS_NO_EFFECT`); pressing
        // them again could pick something else in whatever the first press opened. Never retried, whatever the
        // node's policy says. Refused means the agent pressed nothing: safe under the policy.
        if (row.status === "failed" && action === "keys") {
          // The keys answered the question first and the agent left the text unwritten: say
          // where the text goes instead, since that is the author's next move.
          if (code === "KEYS_TEXT_UNWRITTEN") {
            return fail(code, "The keys answered the question before the text could be typed; send the text in a following agent.prompt", "never");
          }
          return fail(code, row.message ?? code, "never");
        }
        // ⚠ NEVER BY ITSELF AGAIN, whatever the node's policy says: the next try means the same session, and the number
        // stays another one's. Typing there needs a person, or a new run.
        if (code === MAY_BE_ANOTHER) return fail(code, mayBeAnotherWords(session.name), "never");
        // Nor when the session went away on the way: some of the text may have gone in first.
        if (code === SESSION_NOT_FOUND) return fail(code, row.message ?? code, "never");
        // A CLI that quit right after a dialog was accepted: the record still says so.
        if (action === "start" && (row.bypassWarningAccepted || row.folderTrustAccepted)) {
          const accepted = this.dialogsAccepted(run, step, session, row);
          return { ...fail(code, row.message ?? code, "never", accepted.output), ...accepted.audits };
        }
        return fail(code, row.message ?? code, RETRYABLE.has(code) ? "auto" : "policy");
      }
    }
  }

  /**
   * A prompt refused because the CLI had begun to work again by itself, after this run waited for its
   * turn to end: lets go of the request and waits to send it once more (`resend.ts`). Null when the
   * refusal stands, and for every other result. `own` is the turn an `agent.task` waited for itself.
   */
  private async letGoOfBusy(run: WorkflowRun, definition: WorkflowDefinition, step: WorkflowStep, session: HeldSession, sent: StepResult, deadline: Date, own: WaitedTurn | null = null): Promise<StepResult | null> {
    if (sent.kind !== "done" || sent.code !== "NOT_READY" || !step.dispatchId || resendOf(step.output)) return null;
    const row = await this.deps.dispatch.get(run.organizationId, step.dispatchId);
    const waited = refusedBusy(row) ? (own ?? (await this.waitedTurn(run, definition, step, session))) : null;
    if (!waited) return null;
    const output = { ...(step.output ?? {}), resend: { message: row.message ?? "NOT_READY", refusedAt: this.now(), ...waited } satisfies Resend };
    const moved = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: step.dispatchId }, stepPatch({ dispatchId: null, output, updatedAt: this.date() }));
    if (!moved.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
    return this.untilResend(run, { ...step, dispatchId: null, output }, session, deadline);
  }

  /** Where a step that let go of a refused prompt stands: still waiting, or over; null when its prompt goes out now. */
  private async untilResend(run: WorkflowRun, step: WorkflowStep, session: HeldSession, deadline: Date): Promise<StepResult | null> {
    const resend = resendOf(step.output);
    if (!resend) return null;
    // Read before the view, so a heartbeat that comes in between is judged as the older one.
    const receivedAt = this.deps.hosts.heartbeatReceivedAt(session.hostId);
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const found = heldNow(view, session);
    if (!found && view.online) return fail("SESSION_GONE", "The session is no longer on the host");
    const look = resendLook(resend, found?.activity, receivedAt, deadline.getTime(), this.now(), viewClock(view));
    if (look === "send") return null;
    if (look === "exited") return fail("AGENT_EXITED", "The CLI exited back to the shell");
    if (look === "not-ready") return fail("NOT_READY", resend.message, "policy");
    return { kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId, deadlineAt: deadline, output: step.output ?? {} };
  }

  /**
   * The end of the turn this run waited for in `session`, when that is the last thing it did there: a
   * wait or a task that saw the CLI idle, with no request of the run's sent after it. Null otherwise,
   * and for a wait a run this one continues made.
   */
  private async waitedTurn(run: WorkflowRun, definition: WorkflowDefinition, asking: WorkflowStep, session: HeldSession): Promise<WaitedTurn | null> {
    const steps = await this.repos.steps.find({ where: { runId: run.id, status: "succeeded", nodeType: In(["agent.start", "agent.prompt", "agent.answer", "agent.wait", TASK_TYPE]) }, order: { finishedAt: "DESC" } });
    const picks = await this.repos.steps.find({ where: { runId: run.id, nodeType: "session.pick" } });
    const pickedBy = (step: WorkflowStep): string | null => {
      const node = definition.nodes.find(({ id }) => id === step.nodeId);
      return node ? sessionNodeOf(definition, node) : null;
    };
    const ofPick = pickedBy(asking);
    // The same pick in another pass may have taken another session: what was waited for there is no turn of this one.
    const last = steps.find((step) => {
      const output = ofPick !== null && pickedBy(step) === ofPick ? pickRowOf(definition, picks, ofPick, step)?.output : null;
      return output?.hostId === session.hostId && output.sessionKey === session.sessionKey && !workedInAnother(definition, picks, step, session) && (step.hostId === null || step.hostId === session.hostId);
    });
    if (!last?.finishedAt || last.carriedFromRunId) return null;
    const ended = last.nodeType === "agent.wait" ? last.branch === "idle" : last.nodeType === TASK_TYPE && last.output?.state === "idle" && !(TASK_WAIT_BRANCHES as readonly string[]).includes(last.branch ?? "");
    const from = definition.nodes.find(({ id }) => id === last.nodeId);
    return ended && from ? { waitedAt: last.finishedAt.getTime(), wait: waitBackground(from.config) } : null;
  }

  /**
   * What a start's record and audit say when its agent accepted the CLI's folder-trust
   * question or its bypass warning: the step's output says so, and one audit row for each
   * names the host, the program, the workflow and the consent it acted on. The folder's row
   * and the output (`trustedFolder`) also name the folder, as the agent judged it with every
   * link resolved (`folderTrustFolder`), shown with `shownPath`: a path, never the screen's
   * text, and never the step's `cwd`, which may name it through a link. An agent that does not
   * report it names none.
   *
   * Why a start left the question to a person is in the output with no row: the words from a
   * closed list (`folderTrustDeclares`), the cause they do not say (`folderTrustWhy`), the
   * folder (`folderTrustFolder`), and `folderTrustHeld` when the step's folder had an empty
   * part. A dry run's start answered nothing: `dryRunStart` says what a run would have done.
   * `startConsentFloor` names the agent release a start's consents need, when the host's agent
   * was older and was sent none.
   */
  private dialogsAccepted(run: WorkflowRun, step: WorkflowStep, session: HeldSession, row: SessionDispatch): { output: Record<string, unknown>; audits?: { audits: AuditEntry[] } } {
    const output: Record<string, unknown> = {};
    const audits: AuditEntry[] = [];
    const declares = row.folderTrustDeclares ?? [];
    if (declares.length > 0) output.folderTrustDeclares = declares;
    if (row.folderTrustWhy) output.folderTrustWhy = row.folderTrustWhy;
    const judged = row.folderTrustFolder ? shownPath(row.folderTrustFolder, TRUSTED_FOLDER_SHOWN) : null;
    const folder = row.folderTrustAccepted ? judged : null;
    if (folder !== null) output.trustedFolder = folder;
    else if (judged !== null) output.folderTrustFolder = judged;
    if (row.code === "START_WAITING") {
      if (row.request?.folderTrustHeld === true) output.folderTrustHeld = true;
      // The host's agent was too old to look at the folder, and was sent no consent: the
      // release it needs, for the page to name.
      if (row.request?.startConsentWithheld === true) output.startConsentFloor = agentFloorRelease("folderLookBelow");
      if (run.dryRun) output.dryRunStart = dryRunStartOf(row);
    }
    const record = (key: "folderTrustAccepted" | "bypassWarningAccepted", action: string): void => {
      if (!row[key]) return;
      output[key] = true;
      audits.push({
        action,
        actorId: run.ownerId,
        actorName: run.ownerName,
        targetType: "workflow",
        targetId: run.workflowId,
        metadata: {
          runId: run.id,
          version: run.version,
          nodeId: step.nodeId,
          hostId: session.hostId,
          program: row.request?.program ?? null,
          permissionMode: row.request?.permissionMode ?? null,
          consent: "allowBypass",
          ...(key === "folderTrustAccepted" && folder !== null ? { folder } : {}),
        },
      });
    };
    record("folderTrustAccepted", "workflow.run.folder-trust-accepted");
    record("bypassWarningAccepted", "workflow.run.bypass-warning-accepted");
    return audits.length > 0 ? { output, audits: { audits } } : { output };
  }

  private async waitAgent(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, gate?: AskGate): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    return this.awaitTurn(run, definition, node, step, session, {
      // An answer the step pressed itself (`questions`) is the request the turn now answers to.
      last: async () => laterSend(await this.lastSend(run, definition, session), gate?.since ?? null),
      gate,
      sawWork: step.output?.sawWork === true,
      deadline: this.deadline(step, node, WAIT_TIMEOUT_MS),
    });
  }

  /**
   * One turn of the CLI in `session`: settled (`waitSettled`), or still under way. What an
   * `agent.wait` does, and what an `agent.task` does after each prompt and reminder it sends.
   * `last` is the latest request this step answers to (`lastSend`); `sawWork` whether this
   * step has seen the CLI working since.
   */
  private async awaitTurn(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    node: WorkflowNode,
    step: WorkflowStep,
    session: HeldSession,
    turn: { last: () => Promise<TurnSend | null>; sawWork: boolean; deadline: Date; gate?: AskGate | undefined },
  ): Promise<StepResult> {
    const deadline = turn.deadline;
    // Read before the view: a beat stored in between pairs this time with an older view.
    const receivedAt = this.deps.hosts.heartbeatReceivedAt(session.hostId);
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const found = heldNow(view, session);
    if (!found && view.online) return fail("SESSION_GONE", "The session is no longer on the host");
    const activity = found?.activity;
    // The times in `activity` are the host's; a request's and a step's are the server's, moved over where they meet.
    const clock = viewClock(view);
    if (activity) turn.gate?.seen?.(activity, clock);
    // ⚠ AN IDLE FROM BEFORE THE PROMPT IS NOT AN ANSWER. The last heartbeat may still
    // show the CLI idle from before the text went in; only a state entered after the
    // latest request this run sent to the session counts.
    const last = await turn.last();
    const sentAt = last?.sentAt ?? null;
    // ⚠ AND A READING THE SERVER HAD BEFORE THAT REQUEST FINISHED IS NOT ONE EITHER,
    // whatever it says. Both times are the server's. `since` is the agent's, in whole
    // seconds: an idle that began in the second of the send passed the check below while
    // the new turn was still running (measured: idle since 15:58:15, prompt submitted at
    // 15:58:15.784, the wait done at 15:58:16.052 on the old idle). The `since` check
    // stays, to keep an old ending out of a reading that is new.
    const afterSend = last === null || (receivedAt !== null && receivedAt >= last.doneAt);
    // Seen working since this step began: the next settled state is an answer, whatever
    // the host's clock says. `since` is the agent's clock, which may run behind the server's.
    // A view from before the CLI started may still say `shell`; only `busy` is work.
    const sawWork = turn.sawWork || (afterSend && activity?.state === "busy");
    const sinceSent = (): boolean => activity?.since !== undefined && sentAt !== null && activity.since >= Math.floor(clock.toHost(sentAt) / 1000);
    // ⚠ A NEW QUESTION DOES NOT MOVE `since`. The agent's `since` is when the state began, and a CLI
    // that opens its next dialog right after an answer stays `waiting` (measured: the next one open
    // 0.22 s after the press, no busy seen between): by `since` it is older than the press. It is new
    // by its id: the press named the open occurrence, and a press is refused once another is open.
    // An `agent.answer` step keeps the question open when it sent its keys the same way (`answeredAsk`).
    const desk = turn.gate?.since;
    const pressed = desk?.askId !== undefined && last?.sentAt === desk.sentAt ? desk.askId : last?.askId;
    const another = (): boolean => pressed !== undefined && activity?.ask?.id !== undefined && activity.ask.id !== pressed;
    const fresh = (): boolean => {
      if (!activity || !afterSend) return false;
      if (sentAt === null || last?.failed || sawWork || another()) return true;
      if (activity.since !== undefined) return sinceSent();
      return this.now() - sentAt > 5_000;
    };
    let left = 0;
    if (activity && fresh()) {
      // ⚠ AN ENDING FROM BEFORE THIS RUN LOOKED IS NOT THIS RUN'S. A CLI idle since an old
      // interrupted turn still reports `ended`; it counts only when the idle began at or after
      // the run's last send to the session or, when the run sent nothing, this step's start; after a
      // step that failed, in a later second than its end: that step has told of the ending it saw.
      // `since` is in whole seconds. Seen working in this step, the idle is new whatever the
      // agent's clock says. An old ending is dropped, and the wait reads as it always did.
      const reference = sentAt ?? (step.startedAt ?? this.date()).getTime();
      const current = sawWork || (activity.since !== undefined && (last?.failed ? activity.since > Math.floor(clock.toHost(last.doneAt) / 1000) : activity.since >= Math.floor(clock.toHost(reference) / 1000)));
      const seen = current ? activity : { ...activity, ended: undefined };
      // A person's answer through pdmux's own request (`personAnsweredSince`) counts as one typed in a terminal.
      const served = (await this.deps.dispatch.personAnsweredSince?.(run.organizationId, session.hostId, { backend: session.backend, sessionKey: session.sessionKey }, reference)) ?? null;
      const output = { ...waitOutput(seen), ...personAnswerOutput(activity, reference, clock, served) };
      // With `questions`, a question the step answers itself settles the turn too (`ask-desk.ts`).
      const settled = activity.state === "idle" || (activity.state === "waiting" && (turn.gate?.settle(activity) === "desk" || branchLeaves(definition, node, "waiting")));
      const result = settled ? this.waitSettled(definition, node, seen, output, sentAt === null ? null : clock.toHost(sentAt), await this.mayGoOnAfter(run, definition, node, step, seen.humanInputAt)) : null;
      // An idle CLI that left work running goes on by itself: the turn is not over yet (`background-hold.ts`).
      if (result) left = backgroundHold(node, activity, result);
      if (result && left === 0) {
        // ⚠ TAKING `intervened` IS THE RUN SAYING IT SAW THE TYPING. The same typing stopped
        // the lease (`noteHeartbeat`), so without this the branch could send nothing more to
        // the session. Only what the wait saw is acknowledged: typing after it stops the lease
        // again. Without the branch nothing changes: the lease stays stopped, as before.
        if (result.kind === "done" && result.branch === "intervened" && seen.humanInputAt !== undefined) {
          await this.deps.dispatch.acknowledgeIntervention(run.organizationId, session.leaseId, new Date(seen.humanInputAt * 1000));
        }
        // ⚠ WHY IT FAILED IS NOT KNOWN: the CLI says that it did (`ended`), not that its usage is gone.
        if (seen.state === "idle" && seen.ended === "failure" && seen.profile === session.ai?.program) await this.restPicked(run, session, "turn-failed");
        return result;
      }
    }
    // Back at a prompt since the request went in: the CLI exited and will not settle.
    if (afterSend && activity?.state === "shell" && (sawWork || sinceSent())) return fail("AGENT_EXITED", "The CLI exited back to the shell");
    // ⚠ A WAIT THE STEP CANNOT TAKE UP IS A PERSON'S, NOT A WAIT TO THE TIME LIMIT. With `questions`,
    // a reading made `ASK_UNSEEN_MS` after the last request that still shows a wait from before it,
    // not handed over yet, goes to the desk marked, and the desk hands it to a person (`ask-desk.ts`).
    const unseen = turn.gate !== undefined && last !== null && receivedAt !== null && receivedAt - last.doneAt >= ASK_UNSEEN_MS;
    if (unseen && activity?.state === "waiting" && turn.gate?.settle(activity) === "desk") {
      return done("succeeded", { branch: "waiting", output: { ...waitOutput(activity), [ASK_UNSEEN_MARK]: true } });
    }
    const held = heldBackground(activity, left);
    if (deadline.getTime() <= this.now()) return fail("WAIT_TIMEOUT", waitTimeoutMessage(activity, left), "never", left > 0 ? held : undefined);
    const output = { ...(sawWork ? { sawWork: true } : {}), ...held };
    // Written when it says something, and once more when what it said is over.
    const told = Object.keys(output).length > 0 || backgroundShownChanged(step.output, output);
    return { kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId, deadlineAt: deadline, ...(told ? { output } : {}) };
  }

  /**
   * A wait that saw the CLI settle. A turn that did not end normally is not a success: it
   * follows `interrupted`, or fails. A person's typing is not a failure (answering a CLI in
   * the terminal is what people do here): it follows `intervened` where the node has it, and
   * otherwise the wait succeeds as before, with `humanInputAt` in the output. Typing a person let
   * the run go on after (`goOn`) is neither: the wait ends as if nobody had typed.
   *
   * ⚠ AN INTERRUPT THIS RUN SENT WHILE CANCELLING NEVER REACHES HERE: the run is cancelled
   * first, and a step of a cancelled run is not looked at again.
   *
   * `sentAt`: the latest request, by the host's clock, as `activity` is.
   */
  private waitSettled(definition: WorkflowDefinition, node: WorkflowNode, activity: MuxActivity, output: Record<string, unknown>, sentAt: number | null, goOn: boolean): StepResult {
    if (activity.state === "idle" && (activity.ended === "interrupt" || activity.ended === "failure")) {
      if (branchLeaves(definition, node, "interrupted")) return done("succeeded", { branch: "interrupted", output });
      return activity.ended === "interrupt"
        ? fail("AGENT_TURN_INTERRUPTED", "The CLI's turn was interrupted before it finished", "never", output)
        : fail("AGENT_TURN_FAILED", "The CLI's turn ended in a failure", "never", output);
    }
    // ⚠ THE AGENT REPORTS WHOLE SECONDS: a key pressed in the second of the send counts as
    // after it, as a lease's intervention does (`noteHeartbeat`).
    const typed = !goOn && activity.humanInputAt !== undefined && sentAt !== null && (activity.humanInputAt + 1) * 1000 > sentAt;
    if (typed && branchLeaves(definition, node, "intervened")) return done("succeeded", { branch: "intervened", output });
    return done("succeeded", { branch: activity.state === "idle" ? "idle" : "waiting", output });
  }

  /**
   * The sessions an ended run held with a person's typing in them that nobody has let pass, as their hosts report them now.
   * Going on from the run (a retry, a skip, a continue) takes those sessions anew, and a hold is stopped only by typing
   * after it was taken: nothing else would tell. What a host has not reported yet is not here.
   *
   * ⚠ COUNTED FROM WHEN THE RUN TOOK THE SESSION, NOT FROM ITS END. The run would have typed nothing more there, whatever it
   * ended of; its lease and the mark on it went with the end. Left out, as the lease leaves them out: what a person let
   * the run go on after (`acknowledgedUpTo`), what a wait took its `intervened` branch for, and pdmux's own prompts.
   * `taken`: the steps whose sessions are taken, when not all of the run's are.
   */
  async typedSinceEnd(run: WorkflowRun, known?: readonly WorkflowStep[], taken?: readonly WorkflowStep[]): Promise<TypedSinceEnd[]> {
    if (!FINAL_RUN.includes(run.status)) return [];
    const steps = known ?? (await this.repos.steps.find({ where: { runId: run.id }, order: { createdAt: "ASC" } }));
    return this.typedSinceTaken(run, steps, taken ?? steps);
  }

  /** As `typedSinceEnd`, of a run in any state: the typing into the sessions of `taken` since the run took them. */
  private async typedSinceTaken(run: WorkflowRun, steps: readonly WorkflowStep[], taken: readonly WorkflowStep[]): Promise<TypedSinceEnd[]> {
    const typed: TypedSinceEnd[] = [];
    for (const pick of heldPicks(taken)) {
      const session = pickedSession(pick);
      const view = await this.deps.hosts.getView(run.organizationId, session.hostId).catch((error: unknown) => {
        // A host that is gone holds no session to take. ⚠ Any other failure is not "nobody typed".
        if (error instanceof AppException) return null;
        throw error;
      });
      const held = heldTarget(pick.output);
      const activity = view && held ? heldNow(view, held)?.activity : undefined;
      const at = activity?.humanInputAt;
      // Whole seconds, as the agent reports them: a key pressed in the second the session was taken counts as after it.
      if (!view || at === undefined || (at + 1) * 1000 <= viewClock(view).toHost(takenAt(run, pick))) continue;
      if (at * 1000 <= (acknowledgedUpTo(run.changes, pick) ?? 0) || at * 1000 <= (await this.branchedUpTo(run, steps, pick))) continue;
      const by = interventionBasis(activity?.humanInputBy);
      if (await this.deps.dispatch.isOwnPrompt?.(session.hostId, session, viewClock(view).toServer(at * 1000) / 1000, by)) continue;
      typed.push({ ...session, typedAt: new Date(at * 1000).toISOString(), typedBy: by });
    }
    return typed;
  }

  /** The latest typing, in milliseconds, into the session of `pick` that a wait of the run took its `intervened` branch for: the run goes on typing there after it. */
  private async branchedUpTo(run: WorkflowRun, steps: readonly WorkflowStep[], pick: WorkflowStep): Promise<number> {
    const waits = steps.filter((step) => step.branch === "intervened" && typeof step.output?.humanInputAt === "string");
    if (waits.length === 0) return 0;
    const { definition } = await this.runDefinition(run);
    const ofPick = waits.filter((wait) => definition.nodes.some((node) => node.id === wait.nodeId && sessionNodeOf(definition, node) === pick.nodeId && pickRowOf(definition, steps, pick.nodeId, wait)?.id === pick.id));
    return Math.max(0, ...ofPick.map((wait) => Date.parse(String(wait.output?.humanInputAt)) || 0));
  }

  /**
   * Refuses to take an ended run's sessions again while one holds typing that nobody named (`seen`): the one question a
   * retry, a skip and a continue ask. A continue takes only the sessions of the steps it carries (`taken`). Returns what
   * was named, for the run's record. A key names nothing (`WorkflowsService`), so it is always refused.
   */
  private async expectRead(run: WorkflowRun, steps: readonly WorkflowStep[], seen: readonly SeenTyping[], taken?: readonly WorkflowStep[]): Promise<SeenTyping[]> {
    const typed = await this.typedSinceEnd(run, steps, taken);
    const unseen = unseenTyping(typed, seen);
    if (unseen.length > 0) throw typedInto(run, unseen);
    return typed.map((one) => ({ nodeId: one.nodeId, ...(one.pass !== undefined ? { pass: one.pass } : {}), seen: one.typedAt }));
  }

  /**
   * Whether a person let the run go on after the typing at `typedAt` (the agent's whole seconds). Read from the run's
   * row again: the step may have begun its look before the person answered.
   */
  private async mayGoOnAfter(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, typedAt: number | undefined): Promise<boolean> {
    const pick = typedAt === undefined ? null : await this.pickOf(run, definition, node, step);
    if (!pick || typedAt === undefined) return false;
    const now = await this.repos.runs.findOne({ where: { id: run.id }, select: { id: true, changes: true } });
    const upTo = acknowledgedUpTo(now?.changes, pick);
    return upTo !== null && typedAt * 1000 <= upTo;
  }

  /**
   * The last request this run typed into, answered or started in this session (`stepSend`), also
   * one whose step failed after it had been sent. A step finishes once the engine reads its dispatch closed, so `doneAt`
   * is never before the dispatch completed. Per session, not per host: a run that holds
   * two sessions on one host must not wait on one for a prompt it sent to the other. A
   * step recorded before steps named their session counts for its host, as it did then.
   * ⚠ NOR ON ONE SENT TO THE SESSION THAT HAD THE NUMBER BEFORE: an earlier pass may have worked in it (`workedInAnother`).
   * `types` narrows it to those steps: `agent.stop` asks for the run's prompts alone (`PROMPT_SENDS`).
   */
  private async lastSend(run: WorkflowRun, definition: WorkflowDefinition, session: HeldSession, types: readonly string[] = ["agent.start", "agent.prompt", "agent.answer", "agent.stop", TASK_TYPE]): Promise<TurnSend | null> {
    const steps = await this.repos.steps.find({ where: { runId: run.id, status: In([...SENDS_FROM]), nodeType: In([...types]) } });
    const picks = await this.repos.steps.find({ where: { runId: run.id, nodeType: "session.pick" } });
    let latest: TurnSend | null = null;
    for (const step of steps) {
      if (step.hostId !== session.hostId || !definition.nodes.some((candidate) => candidate.id === step.nodeId)) continue;
      if (workedInAnother(definition, picks, step, session)) continue;
      latest = laterSend(latest, stepSend(step, session.sessionKey, step.status === "succeeded" ? null : await this.mayHaveTyped(run, step)));
    }
    return latest;
  }

  /** The request a step that failed sent last, unless it certainly typed nothing. */
  private async mayHaveTyped(run: WorkflowRun, step: WorkflowStep): Promise<SessionDispatch | null> {
    if (!step.dispatchId) return null;
    try {
      const row = await this.deps.dispatch.get(run.organizationId, step.dispatchId);
      return typedNothing(row) ? null : row;
    } catch (error: unknown) {
      // Never recorded, or removed with age.
      if (error instanceof AppException) return null;
      throw error;
    }
  }

  /**
   * An `agent.task`: one prompt, the turn it starts, and, when the node reads a result file,
   * that file turned into an outcome; up to `nudges` reminders when the turn ends with none.
   *
   * ⚠ ONE ROW, NOT ONE PER ACTION. `pass` belongs to a repeat group, so the step keeps its own
   * small state machine on its output (`TaskState`): sending the prompt, its turn, sending a
   * reminder. Each send goes through `send` and `awaitDispatch`, each turn through `awaitTurn`,
   * as `agent.prompt` and `agent.wait` do, so intervention, a question and an interrupted turn
   * mean here what they mean there. What it did is a bounded list on the row (`actions`).
   *
   * ⚠ THE FILE'S CONTENT NEVER LEAVES THE OUTPUT. No audit row, notice, log line or failure
   * message carries any of it: a failure names what was wrong with the file, never what is in it.
   */
  private async task(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, gate?: AskGate): Promise<StepResult> {
    // A stored version is read without the pattern guard (`parseWorkflow` `stored`): a pattern the guard refuses now fails here, before the CLI is asked for anything.
    for (const outcome of taskOutcomes(node.config)) {
      const problem = taskPatternIssue(outcome.pattern);
      if (problem) return fail("TASK_PATTERN_INVALID", `The pattern of outcome ${outcome.name} cannot be used: ${problem}`);
    }
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const deadline = this.deadline(step, node, TASK_TIMEOUT_MS);
    const format = taskFormat(node.config);
    const path = format ? taskResultPath(node.config, { runId: run.id, nodeId: node.id, pass: step.pass, attempt: step.attempt }) : null;
    let state = taskState(step.output);
    // The `wait` results this returns keep the state, and set the node's one time limit from the first.
    const waiting = (result: StepResult, shown: Record<string, unknown> = {}): StepResult => (result.kind === "wait" ? { ...result, deadlineAt: deadline, output: { ...taskOutput(state, path, session), ...shown } } : result);
    if (state.phase !== "turn") {
      const marked = (result: StepResult): StepResult => waiting(result, result.kind === "wait" ? resendMark(result.output ?? step.output) : {});
      if (!step.dispatchId) {
        const resting = await this.untilResend(run, step, session, deadline);
        if (resting) return marked(resting);
        if (state.phase === "prompt" && path !== null) {
          const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
          if (!this.deps.files || !(view.capabilities ?? []).includes("files")) {
            return fail("TASK_RESULT_UNSUPPORTED", "This host's agent cannot read files, so the result file could not be read; update it from the dashboard");
          }
        }
        const extra = path !== null ? taskTemplateValues(path) : {};
        let words: string;
        if (state.phase === "prompt") {
          const filled = await this.fields(run, node, ["text"], extra);
          if (!filled.ok) return filled.result;
          words = withAdded(fieldOf(filled.rendered, "text") ?? "", promptAdded(definition, node));
        } else {
          const nudge = typeof node.config.nudge === "string" ? node.config.nudge : TASK_NUDGE_DEFAULT;
          const rendered = await this.render(run, nudge, "error", extra, undefined, undefined, emptySetting(node, "nudge", nudge));
          if (!rendered.ok) return rendered.result;
          words = rendered.value;
        }
        const tooLong = dispatchTextProblem(node.type, words);
        if (tooLong) return fail(tooLong.code, tooLong.message);
        // A reminder never takes the note: the work began with the prompt.
        const note = state.phase === "prompt" && (await this.takesNote(run, definition, node, session)) ? { noteFolder: true } : {};
        return marked(await this.send(run, step, session, "send", { text: words, submit: true, ...note }));
      }
      const delivered = await this.awaitDispatch(run, step, session, "send");
      // A reminder follows a turn this step waited for itself.
      const turn = state.phase === "nudge" ? state.actions.filter((action) => action.what === "turn").at(-1) : undefined;
      const again = await this.letGoOfBusy(run, definition, step, session, delivered, deadline, turn ? { waitedAt: Date.parse(turn.at), wait: waitBackground(node.config) } : null);
      if (again) return marked(again);
      // The one limit covers a send still under way as well as a turn.
      if (delivered.kind === "wait" && deadline.getTime() <= this.now()) return fail("WAIT_TIMEOUT", "The task did not finish in time: its last prompt was still being sent");
      if (delivered.kind !== "done" || delivered.status !== "succeeded") return marked(delivered);
      const sentAt = typeof delivered.output?.sentAt === "string" ? delivered.output.sentAt : this.date().toISOString();
      state = {
        ...state,
        phase: "turn",
        nudges: state.phase === "nudge" ? state.nudges + 1 : state.nudges,
        sentAt,
        doneAt: this.now(),
        sawWork: false,
        actions: taskActions(state.actions, { what: state.phase, at: sentAt, outcome: "sent" }),
        promptId: state.phase === "prompt" ? step.dispatchId : state.promptId,
        added: state.phase === "prompt" ? promptAdded(definition, node) : state.added,
      };
    }
    const own = laterSend(state.sentAt !== null ? { sentAt: Date.parse(state.sentAt), doneAt: state.doneAt ?? Date.parse(state.sentAt) } : null, gate?.since ?? null);
    const ended = await this.awaitTurn(run, definition, node, step, session, { last: async () => own, sawWork: state.sawWork, deadline, gate });
    if (ended.kind === "wait") {
      state = { ...state, sawWork: state.sawWork || ended.output?.sawWork === true };
      const { background } = ended.output ?? {};
      return waiting(ended, background === undefined ? {} : { background });
    }
    const settledAt = this.date().toISOString();
    if (ended.kind !== "done" || ended.status !== "succeeded") {
      if (ended.kind === "blocked") return ended;
      state = { ...state, actions: taskActions(state.actions, { what: "turn", at: settledAt, outcome: ended.code ?? "failed" }) };
      return { ...ended, output: { ...taskOutput(state, path, session, true), ...ended.output } };
    }
    const branch = ended.branch ?? "idle";
    state = { ...state, actions: taskActions(state.actions, { what: "turn", at: settledAt, outcome: branch }) };
    const turnOutput = ended.output ?? {};
    // A question, an interrupted turn, a person's typing on its own branch: as the wait ends.
    if (branch !== "idle" || path === null) return done("succeeded", { branch, output: { ...taskOutput(state, path, session, true), ...turnOutput } });
    const reading = await this.readResult(run, session.hostId, path, node.config);
    // The outcome is unknown, not "none": a pattern that took too long, or a busy server, fails the step.
    if (reading.kind === "pattern") return fail(reading.code, reading.message, patternRetry(reading.code));
    state = { ...state, actions: taskActions(state.actions, { what: "read", at: this.date().toISOString(), ...(reading.kind === "outcome" ? { outcome: reading.outcome } : { outcome: TASK_NO_RESULT, reason: reading.reason }) }) };
    if (reading.kind === "outcome") {
      return done("succeeded", { branch: reading.outcome, output: { ...taskOutput(state, path, session, true), ...turnOutput, ...taskReadOutput(reading) } });
    }
    // ⚠ NO REMINDER AFTER A PERSON TYPED. They are answering the CLI themselves, and the wait
    // saw it after this task's last send; the agent reports whole seconds, as `waitSettled` reads.
    const typedAt = typeof turnOutput.humanInputAt === "string" ? Date.parse(turnOutput.humanInputAt) : Number.NaN;
    const typed = Number.isFinite(typedAt) && own !== null && typedAt + 1_000 > viewClock(await this.deps.hosts.getView(run.organizationId, session.hostId)).toHost(own.sentAt) && !(await this.mayGoOnAfter(run, definition, node, step, typedAt / 1000));
    if (state.nudges < taskNudges(node.config) && !typed && deadline.getTime() > this.now()) {
      // ⚠ THE REMINDER IS RECORDED BEFORE IT IS SENT, and the prompt's request is let go of in
      // the same write: a loop that dies between the two sends the reminder on its next look,
      // never the prompt again, and never a reminder it already counted.
      state = { ...state, phase: "nudge" };
      const moved = await this.repos.steps.update(
        { id: step.id, status: "running" },
        stepPatch({ dispatchId: null, output: taskOutput(state, path, session), updatedAt: this.date() }),
      );
      if (!moved.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
      // The turn ended in a pause: the reminder goes out after it.
      if (await this.holds(run)) return waiting({ kind: "wait", wakeKind: "session", wakeKey: session.hostId, hostId: session.hostId });
      const nudge = typeof node.config.nudge === "string" ? node.config.nudge : TASK_NUDGE_DEFAULT;
      const words = await this.render(run, nudge, "error", taskTemplateValues(path), undefined, undefined, emptySetting(node, "nudge", nudge));
      if (!words.ok) return words.result;
      return waiting(await this.send(run, { ...step, dispatchId: null }, session, "send", { text: words.value, submit: true }));
    }
    return done("succeeded", { branch: TASK_NO_RESULT, output: { ...taskOutput(state, path, session, true), ...turnOutput, ...taskReadOutput(reading) } });
  }

  /**
   * Reads a task's result file on the session's host. Every way of finding no answer is a
   * reason (`TaskNoResult`), never a failure: the reminder, and the `no-result` branch after
   * the last one, are how a task copes with a CLI that did not write it.
   *
   * ⚠ THE FOLDER IS LISTED BEFORE THE FILE IS OPENED. The listing says what is at the path
   * without opening it: a folder, a link (which could point at any file in the home, an older
   * answer included) and an empty entry are refused there, and a pipe, which an open would wait
   * on, has no size. Only a regular file of 1 byte up to the cap is read.
   */
  private async readResult(run: WorkflowRun, hostId: string, path: string, config: Record<string, unknown>): Promise<TaskReading | { kind: "pattern"; code: string; message: string }> {
    const files = this.deps.files;
    if (!files) return { kind: "none", reason: "unreadable" };
    const cut = path.lastIndexOf("/");
    const name = path.slice(cut + 1);
    const cap = taskMaxBytes(config);
    const none = (reason: TaskNoResult): TaskReading => ({ kind: "none", reason });
    try {
      const listing = await files.list(run.organizationId, hostId, path.slice(0, cut));
      const entry = listing.error ? undefined : listing.entries.find((candidate) => candidate.name === name);
      if (!entry) return none("missing");
      if (entry.dir || entry.symlink) return none("not-file");
      if (entry.size === 0) return none("empty");
      if (entry.size > cap) return none("too-large");
      const file = await files.read(run.organizationId, hostId, path);
      if (file.error) return none("unreadable");
      if (file.binary) return none("not-text");
      if (file.bytes > cap) return none("too-large");
      const reading = await this.readOutcome(run, taskInput(config, file.lines, file.truncated));
      if (reading.kind === "pattern" || taskFormat(config) !== "line" || file.lines.length < 2) return reading;
      const words = cliWords(file.lines.slice(1), await this.hostWords(run.organizationId, hostId));
      return words ? { ...reading, words } : reading;
    } catch (error: unknown) {
      if (!(error instanceof AppException)) throw error;
      return none("unreadable");
    }
  }

  /** The names and addresses of a host, which the CLI's words lose before a comment quotes them (`cliWords`). */
  private async hostWords(organizationId: string, hostId: string): Promise<string[]> {
    const view = await this.deps.hosts.getView(organizationId, hostId).catch(() => null);
    return view ? [view.label, view.address, view.agentAddress].filter((word): word is string => typeof word === "string" && word !== "") : [];
  }

  /**
   * The ONE place the engine asks for a regular expression's answer. Everything that reads a
   * pattern from a workflow or an input (a condition's `matches`, a task's outcomes) comes here and
   * gets the bounded evaluator's verdict; nothing else builds a regular expression for a step.
   * `condition` reads yes or no under the condition's limits; `outcome` uses the task's flags.
   */
  private matchPattern(run: WorkflowRun, ask: { kind: "condition" | "outcome"; pattern: string; text: string }): Promise<PatternVerdict> {
    // A dry run has its own budget key: it cannot spend the workflow's real budget, and real runs never pay for it.
    // A run's edits and the text a webhook sends stay on the workflow's own key: a pattern that is slow on what
    // the workflow receives is that workflow's to fix.
    const key = run.dryRun ? `dry:${run.workflowId}` : run.workflowId;
    return ask.kind === "condition"
      ? this.deps.patterns.matches(key, ask.text, ask.pattern, run.organizationId)
      : this.deps.patterns.test(key, ask.pattern, TASK_PATTERN_FLAGS, ask.text, run.organizationId);
  }

  /**
   * One pattern of a `matches` condition for a trace, by the evaluator a run uses.
   * ⚠ UNDER THE TRACE'S OWN KEYS, for the workflow and for the organization: whoever may read a workflow may trace it, and
   * must not be able to spend what its runs have, or make a run find its pattern refused.
   */
  tracePattern(organizationId: string, workflowId: string, pattern: string, subject: string): Promise<PatternVerdict> {
    return this.deps.patterns.test(`trace:${workflowId}`, pattern, "", subject, `trace:${organizationId}`);
  }

  /**
   * The outcome of a command's result: its patterns go through `matchPattern` like every other pattern of a step, under the
   * pattern deadline. A pattern that is not an expression matches nothing; one that took too long, or a server too busy to look,
   * is no answer, and the outcome is unknown.
   */
  private async matchOutcome(run: WorkflowRun, outcomes: readonly ExecOutcome[], result: { exitCode: number; line: string }): Promise<{ ok: true; outcome: ExecOutcome | null } | { ok: false; code: string; message: string }> {
    try {
      const outcome = await matchExecOutcome(outcomes, result, async (pattern, text) => {
        const verdict = await this.matchPattern(run, { kind: "outcome", pattern, text });
        if (verdict.ok) return verdict.value;
        if (verdict.code === "BAD_PATTERN") return false;
        throw new OutcomePatternUnanswered(verdict.code, verdict.message);
      });
      return { ok: true, outcome };
    } catch (error: unknown) {
      if (error instanceof OutcomePatternUnanswered) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  /** The first outcome whose pattern matches the line, each matched under the pattern deadline. */
  private async readOutcome(run: WorkflowRun, read: ReturnType<typeof taskInput>): Promise<TaskReading | { kind: "pattern"; code: string; message: string }> {
    if (read.kind === "none") return read.reading;
    for (const outcome of read.outcomes) {
      const verdict = await this.matchPattern(run, { kind: "outcome", pattern: outcome.pattern, text: read.value });
      // A pattern that is not an expression is passed over, as before. One that took too long, or a
      // server too busy to look, is not "no match": the outcome is unknown, so the step fails and can be tried again.
      if (!verdict.ok && verdict.code === "BAD_PATTERN") continue;
      if (!verdict.ok) return { kind: "pattern", code: verdict.code, message: verdict.message };
      if (verdict.value) return { kind: "outcome", outcome: outcome.name, value: read.value, ...read.keep };
    }
    return { kind: "none", reason: "no-match", value: read.value, ...read.keep };
  }

  private async releaseLease(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const pickId = sessionNodeOf(definition, node);
    const leases = pickId ? leasesToRelease(definition, await this.repos.steps.find({ where: { runId: run.id, nodeType: In(["session.pick", "lease.release"]) } }), pickId, step) : [];
    const [leaseId] = leases;
    if (leaseId === undefined) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    let released = false;
    for (const one of leases) released = (await this.deps.dispatch.releaseLease(run.organizationId, one)).released || released;
    return done("succeeded", { output: { released, leaseId, ...(leases.length > 1 ? { leaseIds: leases } : {}) } });
  }

  /**
   * The host a command-running node runs on, or the failure to report: its own, or its session's, inside the workflow's host
   * scope. ⚠ A HOST THE NODE NAMES WAS HELD TO NO SCOPE YET, so its tags are read here, as they are now. A session's host was
   * held to them when the session was picked. A clean-up holds no session: it runs on the host its run's pick chose, which is
   * looked up and held to the scope again, for it may have left the organization or lost its tags since.
   */
  private async execTarget(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<{ hostId: string } | { result: StepResult }> {
    let hostId: string;
    const named = typeof node.config.hostId === "string";
    const ofPick = !named && cleanupNodeIds(definition).has(node.id);
    if (typeof node.config.hostId === "string") {
      hostId = node.config.hostId;
    } else if (ofPick) {
      const picked = await this.pickedHost(run, node);
      if (!picked) return { result: fail("SESSION_NOT_PICKED", `${String(node.config.session)} picked no session in this run, so there is no host to run this on`) };
      hostId = picked;
    } else {
      const session = await this.held(run, definition, node, step);
      if (!session) return { result: fail("SESSION_NOT_PICKED", "The session this step works on was not picked") };
      hostId = session.hostId;
    }
    const { hostIds, tags: wanted } = definition.hostScope ?? {};
    const byTag = (named || ofPick) && (wanted ?? []).length > 0;
    let tags: readonly string[] = [];
    if (byTag || ofPick) {
      try {
        ({ tags } = await this.deps.hosts.getView(run.organizationId, hostId));
      } catch (error: unknown) {
        if (error instanceof AppException) return { result: fail("HOST_NOT_FOUND", ofPick ? "The host the run worked on is not known any more" : "The host this step names is not known") };
        throw error;
      }
    }
    const scope = { ...(hostIds ? { hostIds } : {}), ...(byTag && wanted ? { tags: wanted } : {}) };
    if (!hostInWorkflowScope({ id: hostId, tags }, scope)) return { result: fail("HOST_OUT_OF_SCOPE", "This host is outside the workflow's host scope") };
    return { hostId };
  }

  private async exec(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult | NotYet> {
    const job = heldJob(step);
    if (job && !startsJob(step)) return this.agentRuns.look(step);
    if (step.dispatchId && !job) {
      const result = await this.awaitExecOutcomes(run, definition, node, step);
      // What the command answered takes the output's place; which attempts lost their answer stays beside it.
      return "output" in result && result.output ? { ...result, output: { ...keptLost(step.output), ...result.output } } : result;
    }
    // A stored version is read without the pattern guard (`parseWorkflow` `stored`): a pattern the guard refuses now fails here, before the command is sent.
    for (const outcome of execOutcomes(node.config)) {
      const problem = outcome.when.match === undefined ? null : execPatternIssue(outcome.when.match);
      if (problem) return fail("EXEC_OUTCOME_PATTERN", `The pattern of outcome ${outcome.name} cannot be used: ${problem}`);
    }
    const target = await this.execTarget(run, definition, node, step);
    if ("result" in target) return target.result;
    const { hostId } = target;
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const args = filled.rendered.fields.filter((item) => item.field.startsWith("args.")).map((item) => item.value);
    const tooLong = commandTextProblem(node.type, filled.rendered.fields);
    if (tooLong) return fail("SETTING_TOO_LONG", tooLong.message);
    const cwd = fieldOf(filled.rendered, "cwd");
    if (node.config.detached === true) return this.launchDetached(run, node, step, hostId, args, cwd);
    return this.launchExec(run, step, hostId, String(node.config.command), args, cwd, commandLimitMs(node), { ...execReading(node, null), live: true });
  }

  /**
   * The same as a job of its host (`detached`), which goes on without its agent, its connection and this server (`agent-run-jobs.ts`). Its end is
   * read as any command's answer, so the step ends, is tried again and is asked again later as one that does not run detached.
   */
  private async launchDetached(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, hostId: string, args: string[], cwd: string | undefined): Promise<StepResult | NotYet> {
    const { jobs } = this.deps;
    if (!jobs) return fail("EXEC_DETACHED_UNSUPPORTED", "This server does not run jobs on hosts");
    const call = { command: String(node.config.command), args, cwd, timeoutMs: Number(node.config.timeLimitMinutes) * 60_000 };
    if (step.dispatchId !== null) return this.agentRuns.start(run, step, hostId, call);
    const host = await this.deps.hosts.getView(run.organizationId, hostId);
    if (!host.enabled) return fail("HOST_DISABLED", "This host is disabled");
    const ability = jobs.ability(hostId);
    if (ability === "none") {
      if (host.os?.toLowerCase().startsWith("windows")) return fail("EXEC_DETACHED_UNSUPPORTED", "A command cannot run detached on a Windows host, so nothing was started. Choose a Linux or macOS host, or take detached out");
      return fail(AGENT_TOO_OLD, "This host's agent cannot run a command detached yet, so nothing was started. Update the agent from the dashboard and try again");
    }
    if (ability === "away") {
      // As of any command that could not be sent: a wait for "not finished yet" goes on, and `retry` asks again.
      const later = node.retry?.pending ? nextUnsentCall(step.output, node.retry.pending, this.now()) : null;
      const message = "The host is not connected, so nothing was started";
      return later ? { kind: "later", ...later, code: "HOST_OFFLINE", message } : fail("HOST_OFFLINE", message, "auto");
    }
    // Beside an earlier job of the workflow that may still run there nothing starts. ⚠ IN LINE FOR THAT JOB TO BE GONE, not for a
    // place: one that came free would wake this step, which cannot use it, and not the one behind it, which can.
    if (await this.agentRuns.earlier(hostId, run.workflowId)) return { kind: "blocked", wakeKey: jobHostKey(hostId), hostId, ...(await this.agentRuns.inLine(step, HELD_BY_EARLIER)) };
    return this.agentRuns.start(run, step, hostId, call);
  }

  /**
   * Takes a slot on the host, records the command on the step and sends it without waiting.
   * `stdin` is never logged and never recorded; `ai`: the AI the step chose, kept like the offer; `judge` (the choice ids) makes the answer be read
   * as a verdict while the full output is still in hand. `offer`: the hosts those ids are of, kept on the step before the
   * question leaves, so that a server that starts again meanwhile reads the answer against the same list.
   */
  private async launchExec(
    run: WorkflowRun,
    step: WorkflowStep,
    hostId: string,
    command: string,
    args: string[],
    cwd: string | undefined,
    timeoutMs: number,
    extra: ExecReading & { stdin?: string; live?: boolean; offer?: Offer; ai?: Record<string, unknown> } = {},
  ): Promise<StepResult> {
    const family = `host:${hostId}:exec`;
    const commandId = randomUUID();
    const deadlineAt = this.date(timeoutMs + EXEC_GRACE_MS);
    // ⚠ NOT OF A JUDGE THAT ANSWERS A CLI'S QUESTIONS (`read`): the attempt is the task's, which asks as often as it has to in each.
    const attempt = extra.read ? {} : await attemptContext({ run, step }, this.earlierRuns);
    const slot = await this.deps.slots.claimOne(
      placesOf(family),
      { id: commandId, organizationId: run.organizationId, hostId, kind: "flow", holderId: step.id, expiresAt: deadlineAt },
    );
    if (!slot) return { kind: "blocked", wakeKey: family, hostId };
    // ⚠ ONTO WHAT THE STEP HOLDS NOW, NOT WHEN THIS LOOK BEGAN: an earlier attempt's cost may have come before the claim. From the
    // claim on it waits (`addLateCost`).
    const beside = extra.offer || extra.ai ? { ...extra.offer, ...extra.ai } : null;
    const held = step.nodeType === "host.exec" || beside ? (await this.repos.steps.findOne({ where: { id: step.id } }))?.output : null;
    const launched = step.nodeType === "host.exec" ? { output: launchedOutput(held, this.date()) } : beside ? { output: { ...held, ...beside } } : {};
    // ⚠ WITH ITS DEADLINE, IN THE ONE WRITE. A server that stops right after it may have sent nothing: without a deadline the step would
    // wait for that answer for good. A task's question (`read`) is under the deadline of its task.
    const recorded = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, stepPatch({ dispatchId: commandId, hostId, ...(extra.read ? {} : { deadlineAt }), ...launched, updatedAt: this.date() }));
    if (!recorded.affected) {
      // ⚠ THE PLACE TAKEN HERE, NOT THE STEP'S: the step holds the place of the command that the other loop has just sent.
      await this.wakeSlotWaiters(await this.deps.slots.releaseClaim(commandId));
      return fail("STEP_CONFLICT", "Another loop changed this step");
    }
    // ⚠ NOT AWAITED. The command runs as long as it runs; its answer wakes the step.
    // ⚠ THE STEP'S ID FOR THE COMMAND GOES TO THE AGENT: after a restart its answer is matched to the step by it (`takeExecResult`).
    void this.deps.exec.run(run.organizationId, hostId, { commandId, command, args, ...(cwd ? { cwd } : {}), timeoutMs, ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {}), context: { runId: run.id, workflowId: run.workflowId, nodeId: step.nodeId, ...attempt }, ...(extra.live ? { liveFor: step.id } : {}) })
      .then((result) => this.finishExec(run, step.id, commandId, hostId, command, args.length, { ...result, sent: true }, extra))
      .catch((error: unknown) => {
        const code = error instanceof AppException ? error.code : "EXEC_FAILED";
        return this.finishExec(run, step.id, commandId, hostId, command, args.length, {
          commandId, exitCode: -1, stdout: "", stderr: "", truncated: false, timedOut: false, code,
          message: error instanceof Error ? error.message : String(error),
          // Thrown before the frame left (offline, too old, disabled): the host saw nothing.
          sent: false,
        }, extra);
      })
      .catch((error: unknown) => this.logger.warn(`Record command result failed step=${step.id}: ${String(error)}`));
    // ⚠ NO OUTPUT HERE. A fast command's answer can land before this result is applied,
    // and the answer is what the step's output must hold.
    return { kind: "wait", wakeKind: "exec", wakeKey: commandId, hostId, deadlineAt };
  }

  /**
   * Until when a step waits for the answer to what it sent. ⚠ ITS ROW MAY NOT SAY: a server from before the two were written together put
   * the deadline down only after it had sent, and may have stopped in between. Such a step has all of its time once more, from now.
   */
  private waitsUntil(step: WorkflowStep, limitMs: number): Date {
    return step.deadlineAt ?? this.date(limitMs);
  }

  /**
   * A step that ended, or will be tried again: its places on the host go back and what its command printed is forgotten. ⚠ WITH WHAT A PICK
   * HELD WHILE A SESSION WAS BEING OPENED, however it ended: a cancel does not come by the pick. The session itself is remembered in a row of
   * its own, by which it is ended if the host opens it after all (`session-close.ts`).
   */
  private async letGo({ id, nodeType }: Pick<WorkflowStep, "id" | "nodeType">): Promise<void> {
    this.deps.live?.forgetStep(id);
    if (nodeType === "session.pick") await this.deps.slots.release(openingHolder(id));
    await this.wakeSlotWaiters(await this.deps.slots.release(id));
  }

  /**
   * The step that waits for a command whose output comes in and which this process did not send; null when none does. Matched as
   * `takeExecResult` matches an answer. ⚠ ONLY A COMMAND STEP OR A JOB: what a judge's CLI prints is read as a verdict, never shown.
   */
  async liveStepOf(hostId: string, commandId: string): Promise<string | null> {
    const step = await this.repos.steps.findOne({ where: { dispatchId: commandId, hostId, nodeType: In(["host.exec", "agent.run"]), status: In(["running", "waiting"]) } });
    return step?.id ?? null;
  }

  /**
   * A command's answer that no caller in this process waited for: the server started again while the command ran, and the
   * agent, connected again, sent its result. The step that sent it is the one whose `dispatchId` is the command's id on the
   * same host (one agent cannot answer another host's command), and only while it still waits: a step that already gave up
   * stays as it is. What the lost caller would have read is read again from the node. False when no step takes it.
   * ⚠ ONLY A STEP THAT SENDS COMMANDS (`sendsCommands`): a session step's dispatch id is kept in the same column.
   */
  async takeExecResult(hostId: string, result: ExecResult): Promise<boolean> {
    const step = await this.repos.steps.findOne({ where: { dispatchId: result.commandId, hostId, status: In(["running", "waiting"]) } });
    if (!step) return false;
    const run = await this.repos.runs.findOne({ where: { id: step.runId } });
    if (!run) return false;
    const { definition } = await this.runDefinition(run);
    const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
    if (!node || !sendsCommands(node, step.output)) return false;
    const reading = execReading(node, step.output);
    await this.finishExec(run, step.id, result.commandId, hostId, reading.command, reading.argCount, { ...result, sent: true }, reading);
    return true;
  }

  /**
   * What a command answered goes onto its step, is counted and audited, and its place on the host goes back. `job`: it ran detached.
   * ⚠ A JOB'S END CAN COME MORE THAN ONCE, so its answer is written in the transaction that gives its place back, and who finds
   * the place gone does nothing: the step may have gone on from that answer, and what is written here would take its place.
   */
  private async finishExec(run: WorkflowRun, stepId: string, commandId: string, hostId: string, command: string, argCount: number, result: ExecResult & { sent: boolean }, { judge, verdictOf = readVerdict, line, read, report, pending }: ExecReading, job = false): Promise<void> {
    // ⚠ LENGTHS AND CODES ONLY, as for MCP's run_command: arguments are where a secret
    // passed on a command line would land.
    const call = {
      // Its start has a row of its own (`AgentRunJobs.start`).
      ...(job ? { phase: "ended" } : {}),
      command,
      argCount,
      exitCode: result.exitCode,
      code: result.code,
      timedOut: result.timedOut,
      stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
      stderrBytes: Buffer.byteLength(result.stderr, "utf8"),
    };
    /** Whether the step had ended before this answer came. */
    let over = false;
    let audited: Record<string, unknown>[] = [call];
    let released: JobPlace = [];
    const summary = {
      commandId,
      sent: result.sent,
      exitCode: result.exitCode,
      // A judgement is read from the whole output below; the step keeps no output of it.
      stdout: judge ? "" : tail(result.stdout),
      stderr: judge ? "" : tail(result.stderr),
      truncated: result.truncated || result.stdout.length > OUTPUT_TAIL || result.stderr.length > OUTPUT_TAIL,
      timedOut: result.timedOut,
      code: result.code,
      message: cutText(result.message, 512),
      // ⚠ THE FIRST LINE IS READ FROM THE WHOLE OUTPUT: the stored `stdout` is its tail, which may not hold it.
      ...(line ? { firstLine: execFirstLine(result.stdout) } : {}),
    };
    if (read) {
      // ⚠ A JUDGE INSIDE A TASK OR A WAIT (`questions`) KEEPS THE STEP'S OWN STATE: its answer is added beside it, never in its place.
      const verdict = read(result);
      const written = await this.writeAnswer(stepId, commandId, ({ output }) => ({ output: { ...output, deskResult: { commandId, verdict } } }));
      if (written === "gone" && isRecord(verdict)) await this.addLateCost(stepId, commandId, verdict);
    } else {
      // ⚠ READ FROM THE WHOLE OUTPUT, as the first line is.
      const reported = report ? execReportOutput(result.stdout) : {};
      const verdict = judge ? verdictOf(result, judge) : null;
      // The earlier attempts, and the answers a judge has when it asks several times, stay on the step: this answer is written beside them.
      const answer = (step: WorkflowStep, counted: ExecReport): { output: Record<string, unknown> } | null => {
        const held = step.output;
        over = !judge && !ACTIVE_STEP.includes(step.status);
        // ⚠ THE SAME ANSWER ONCE MORE, whether or not the step has looked at the first: the total it reports has been counted by now,
        // and read again it would come to nothing.
        if ((isRecord(held?.result) && held.result.commandId === commandId) || (!judge && typeof held?.exitCode === "number")) return null;
        const { rows, kept: wait } = auditedCall(held, call, !over && pending !== undefined && this.waitsOn(pending, held, result), this.now());
        // Who ended the step wrote down the last of the calls answered alike before this one (`auditLastCall`).
        audited = over ? [call] : rows;
        const output = { command, argCount, result: summary, ...(verdict ? { verdict } : {}), ...counted, ...(judge ? { ...keptVotes(held), ...keptAttempts(held), ...keptOffer(held) } : { ...keptExecAttempts(held), ...keptLost(held), ...wait }) };
        // ⚠ NOBODY LOOKS AT A STEP THAT IS OVER: its answer goes where the look would have put it. Its code goes on saying how the step
        // ended, and `goneAt` that a job which could not be seen to stop is gone since, as of an `agent.run`.
        return { output: over ? { ...unreadOutput(output), ...(job ? { goneAt: this.date().toISOString() } : {}) } : output };
      };
      const total = conversationTotal(reported);
      let kept = false;
      const write = async (within: EntityManager): Promise<boolean> => {
        await countingTotal(within, total && { ...total, workflowId: run.workflowId }, this.date(), async (growth, manager) => {
          const written = await this.writeAnswer(stepId, commandId, (step) => answer(step, withGrowth(reported, growth)), manager);
          kept = written !== "gone";
          return written === "written";
        });
        return kept;
      };
      if (job) released = await this.deps.slots.releaseWith(commandId, write);
      else await write(this.repos.steps.manager);
      if (released && !kept) {
        audited = [call];
        released = await this.addLateCost(stepId, commandId, verdict ?? reported, job);
      }
    }
    // Written down, and into the audit, when the host says it again.
    if (released === "later") return;
    // ⚠ THIS COMMAND'S PLACE, NOT THE STEP'S: when a person tried the step again, or a judge has asked its next question, the
    // step holds the place of the command that runs now. Giving that back, the host would run one more than it has places for.
    if (released?.length === 0) released = await this.deps.slots.releaseClaim(commandId);
    if (!released || (job && released.length === 0)) return;
    for (const [at, row] of audited.entries()) {
      if (at > 0) passMillisecond();
      this.auditExec(run, hostId, row);
    }
    // No look of the step shows this one to the open pages.
    if (over) this.changed(run.organizationId);
    await this.wakeSlotWaiters(released);
    await this.wake(stepId);
  }

  private auditExec(run: Pick<WorkflowRun, "id" | "workflowId" | "ownerId" | "ownerName">, hostId: string, call: Record<string, unknown>): void {
    this.deps.audit({ action: "workflow.exec", actorId: run.ownerId, actorName: run.ownerName, targetType: "host", targetId: hostId, metadata: { runId: run.id, workflowId: run.workflowId, ...call } });
  }

  /** Whether a step goes on waiting after this answer (`awaitExecOutcomes`): it is not finished yet, or the command was not sent while a wait is open. */
  private waitsOn(pending: ExecPending, held: WorkflowStep["output"], { sent, code, timedOut, exitCode }: ExecResult & { sent: boolean }): boolean {
    if (code === null) return sent && !timedOut && pending.exitCodes.some((one) => one === exitCode);
    return (sent ? code === "EXEC_BUSY" : RETRYABLE.has(code)) && nextUnsentCall(held, pending, this.now()) !== null;
  }

  /** A wait that is over without another answer: the audit gets the last of the calls it had left out (`auditedCall`). */
  private async auditLastCall(step: WorkflowStep): Promise<void> {
    const call = lastAlikeCall(step.output);
    if (!call || !step.hostId) return;
    const run = await this.repos.runs.findOne({ where: { id: step.runId } });
    if (run) this.auditExec(run, step.hostId, call);
  }

  /**
   * Writes a command's answer onto the step that waits for it, beside what the step holds: `gone` when it no longer waits for it,
   * `there` when `answer` says with null that the step has this answer already.
   *
   * ⚠ ONTO THE ROW AS IT WAS READ, AND READ AGAIN WHEN THAT MOVED: what an earlier attempt cost may come in between (`addLateCost`)
   * and would be written over. The answer itself goes in whatever moves: without it the step would wait for good.
   */
  private async writeAnswer(stepId: string, commandId: string, answer: (step: WorkflowStep) => { output: Record<string, unknown> } | null, manager?: EntityManager): Promise<"written" | "there" | "gone"> {
    const steps = manager ? manager.getRepository(this.repos.steps.target) : this.repos.steps;
    for (let tries = 1; ; tries++) {
      const step = await steps.findOne({ where: { id: stepId, dispatchId: commandId } });
      if (!step) return "gone";
      const answered = answer(step);
      if (!answered) return "there";
      // Its status as read whatever else moves: of a step that has ended meanwhile the answer is written in another way.
      const asRead = tries < ANSWER_TRIES ? { updatedAt: step.updatedAt } : { status: step.status };
      const soon = heldJob(step) ? dueNow(this.date()) : {};
      const moved = await steps.update({ id: stepId, dispatchId: commandId, ...asRead }, stepPatch({ ...answered, ...soon, updatedAt: this.date() }));
      if (moved.affected) return "written";
    }
  }

  /**
   * An AI's answer, or a command's report, that came after its step had given it up, or after a person tried the step again:
   * what it cost still counts, and of a conversation's total what that grew by. Read again when the step moved meanwhile. ⚠ A LOOP THAT HOLDS THE STEP WRITES ITS WHOLE OUTPUT when it is done,
   * without what came since: the cost waits for it.
   * Of a `job` its place on the host goes back with the cost (`JobPlace`), and stays when the step is worked on for too long. A command's
   * answer comes once: its cost goes on waiting in this process, and the command's place does not wait for that.
   */
  private async addLateCost(stepId: string, commandId: string, late: { costUsd?: unknown; conversationId?: unknown; totalCostUsd?: unknown }, job = false): Promise<JobPlace> {
    const waitMs = this.deps.lateCostWaitMs ?? LATE_COST_WAIT_MS;
    const added = await this.tryLateCost(stepId, commandId, late, job, LATE_COST_TRIES, waitMs);
    if (job || added !== "later") return added;
    void this.tryLateCost(stepId, commandId, late, false, LATE_COST_LONG_TRIES, 10 * waitMs)
      .then((then) => { if (then === "later") throw new Error("the step was worked on all the time"); })
      .catch((error: unknown) => this.logger.warn(`A late cost was not counted step=${stepId}: ${String(error)}`));
    return [];
  }

  /** `later` when the step was worked on at each of `most` tries. */
  private async tryLateCost(stepId: string, commandId: string, late: { costUsd?: unknown; conversationId?: unknown; totalCostUsd?: unknown }, job: boolean, most: number, waitMs: number): Promise<JobPlace> {
    const total = conversationTotal(late);
    if (typeof late.costUsd !== "number" && !total) return [];
    for (let tries = 0; tries < most; tries++) {
      const step = await this.repos.steps.findOne({ where: { id: stepId } });
      if (!step) return [];
      if (step.status === "running") {
        await new Promise((next) => setTimeout(next, waitMs));
        continue;
      }
      const run = total ? await this.repos.runs.findOne({ where: { id: step.runId }, select: { id: true, workflowId: true } }) : null;
      let written = false;
      const write = async (within: EntityManager): Promise<boolean> => (written = await countingTotal(within, total && run ? { ...total, workflowId: run.workflowId } : null, this.date(), async (growth, manager) => {
        const costUsd = typeof late.costUsd === "number" ? late.costUsd : (growth?.costUsd ?? 0);
        const output = step.nodeType === "agent.judge" || step.nodeType === "host.exec" || step.nodeType === "agent.run" ? withLateCost(step.output, commandId, costUsd, signInOutput(late)) : withLateAnswer(step.output, costUsd, signInOutput(late));
        const moved = await manager.getRepository(this.repos.steps.target).update({ id: stepId, updatedAt: step.updatedAt }, { output: output as QueryDeepPartialEntity<Record<string, unknown>>, updatedAt: this.date() });
        return (moved.affected ?? 0) > 0;
      }));
      const released = job ? await this.deps.slots.releaseWith(commandId, write) : [];
      if (!job) await write(this.repos.steps.manager);
      if (written || !released) return released;
    }
    return "later";
  }

  /**
   * `awaitExec` and then the node's outcomes (`docs/WORKFLOWS.md` §3.16): the first whose exit
   * code and first line both match is the branch the run takes, and the step succeeds on it
   * whatever the exit code was. Only a command that ran to an exit code is read: a time-out, a
   * command not sent, a silent agent or a busy host is what it was.
   *
   * ⚠ AN OUTCOME NO EDGE LEAVES IS NOT TAKEN. The step answers as it does without outcomes
   * (`success` on 0, `failure` otherwise): a run must not end quietly on a branch that goes
   * nowhere while the command failed. `outcome` and `values` still say what the command gave,
   * and `unconnected: true` says no line left it.
   */
  private async awaitExecOutcomes(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult | NotYet> {
    const waited = this.awaitExec(step, node);
    if (waited.kind === "attention" && waited.lost && node.config.retryLost === true) {
      const lost = lostOutput(step.output, { attempt: step.attempt + 1, at: this.date().toISOString(), reason: waited.lost });
      return withPendingKept(withExecKept({ ...waited, again: true, output: { ...waited.output, ...lost } }, step.output), step.output);
    }
    const base = withPendingKept(withExecKept(waited, step.output), step.output);
    const outcomes = execOutcomes(node.config);
    // ⚠ BEFORE THE OUTCOMES: one that looks at the first line alone would take an answer that says "not finished yet".
    const pending = node.retry?.pending;
    if (pending && base.kind === "done" && base.code === "EXIT_NONZERO" && base.output && pending.exitCodes.some((code) => code === base.output?.exitCode)) {
      const call = { step, ended: base.output, pending, now: this.now() };
      const next = nextPendingCall(call);
      if (next) return { kind: "later", ...next };
      return fail("EXEC_PENDING_TIMEOUT", `The command still said it is not finished (exit code ${String(base.output.exitCode)}) at its limit of ${pending.limitMinutes} min`, "never", { ...base.output, ...endedPendingCall(call), ...(outcomes.length > 0 ? { outcome: "failure", values: {} } : {}) });
    }
    if (pending && base.kind === "done" && base.retry === "auto") {
      const next = nextUnsentCall(step.output, pending, this.now());
      if (next) return { kind: "later", ...next, code: base.code, message: base.message };
    }
    if (outcomes.length === 0 || base.kind !== "done" || !base.output) return base;
    const result = isRecord(step.output?.result) ? step.output.result : null;
    const builtIn = base.status === "succeeded" ? "success" : "failure";
    const asIs = (): StepResult => ({ ...base, output: { ...base.output, outcome: builtIn, values: {} } });
    // ⚠ ONLY AN EXIT CODE IS READ: -1 is a command that never started or was killed by a signal, whatever it printed.
    const ran = (base.status === "succeeded" || base.code === "EXIT_NONZERO") && result?.timedOut !== true;
    if (!ran || !result || typeof result.exitCode !== "number" || result.exitCode < 0) return asIs();
    const tried = await this.matchOutcome(run, outcomes, { exitCode: result.exitCode, line: typeof result.firstLine === "string" ? result.firstLine : "" });
    // The command has run, so no retry (it would run again); the outcome is unknown, not "none", so the step fails and says why.
    if (!tried.ok) return fail(tried.code, tried.message, "never", { ...base.output, values: {} });
    const matched = tried.outcome;
    if (!matched) return asIs();
    const values: Record<string, string> = {};
    for (const [name, template] of Object.entries(matched.set ?? {})) {
      const rendered = await this.render(run, template, "error", {}, undefined, { nodeId: node.id, output: readableOutput(node.type, base.output) }, emptySetting(node, "outcomes", template));
      if (!rendered.ok) {
        // The command has run: asking again would run it again.
        const failed = rendered.result;
        return fail(failed.kind === "done" && failed.code ? failed.code : "TEMPLATE_MISSING", failed.kind === "done" && failed.message ? failed.message : "A value of the outcome could not be filled in", "never", { ...base.output, outcome: matched.name, values: {} });
      }
      values[name] = execValue(rendered.value);
    }
    // ⚠ THE VERDICT STAYS READABLE EVEN WHEN NO LINE LEAVES IT: a later step reads which outcome the command
    // gave without knowing how the graph was wired, and `unconnected` says the branch was not taken.
    if (!branchLeaves(definition, node, matched.name)) return { ...base, output: { ...base.output, outcome: matched.name, values, unconnected: true } };
    return done("succeeded", { branch: matched.name, output: { ...base.output, outcome: matched.name, values } });
  }

  private awaitExec(step: WorkflowStep, node: WorkflowNode): StepResult {
    const result = isRecord(step.output?.result) ? step.output.result : null;
    if (!result) {
      // ⚠ NO ANSWER PAST THE DEADLINE IS NOT A FAILURE: the command may have run. A person looks, unless the node says the
      // command may run twice (`retryLost`).
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now()) {
        return { kind: "attention", code: "EXEC_UNCONFIRMED", message: "No result arrived for the command; it may or may not have run", lost: "no-result" };
      }
      return { kind: "wait", wakeKind: "exec", wakeKey: step.dispatchId, hostId: step.hostId, deadlineAt: this.waitsUntil(step, commandLimitMs(node) + EXEC_GRACE_MS) };
    }
    const output = commandOutput(step.output, result);
    const code = typeof result.code === "string" ? result.code : null;
    // A command whose folder is not there, for one, ended with -1 where it does not run detached, and the node's `retry` is for both.
    if (result.sent === false && code === JOB_START_FAILED) return fail(code, String(result.message ?? ""), "policy", output);
    if (result.sent === false) return fail(code ?? "EXEC_NOT_SENT", String(result.message ?? ""), code && RETRYABLE.has(code) ? "auto" : "never", output);
    if (code === "AGENT_SILENT") return { kind: "attention", code: "EXEC_UNCONFIRMED", message: "The agent went silent while the command ran", output, lost: "silent" };
    if (code === "EXEC_BUSY") return fail(code, "The host was already running its maximum of commands", "auto", output);
    if (code === JOB_LOST) return { kind: "attention", code: "EXEC_UNCONFIRMED", message: "The host can no longer say how the command ended: it restarted, or what watched the command was ended. The command may have done its work", output, lost: "no-result" };
    if (code) return fail(code, String(result.message ?? code), "never", output);
    if (result.timedOut === true) return fail("EXEC_TIMEOUT", "The command ran past its time limit", "policy", output);
    if (result.exitCode === 0) return done("succeeded", { output });
    return fail("EXIT_NONZERO", `The command exited with ${String(result.exitCode)}`, "policy", output);
  }

  /**
   * `session.check`: asks the session's host what the session did since the request the
   * `since` step sent, and how its git folder stands, and branches on the verdicts.
   *
   * ⚠ VERDICTS ONLY COME BACK. The host evaluates the rules against its own record and git;
   * the step keeps per rule passed, a reason code and a count, never a command or a path.
   * ⚠ THE PROMPT IS NAMED BY ITS REQUEST'S ID, NOT A TIME. The agent marks its record with the
   * id of each request it writes into a session, so "since this prompt" compares no clock of
   * the server's with one of the host's.
   */
  private async sessionCheck(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    if (step.dispatchId) return this.awaitCheck(run, definition, node, step);
    const checks = this.deps.checks;
    if (!checks) return fail("CHECK_UNAVAILABLE", "This server does not check sessions");
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
    const floor = checkFloor(checkRules(node.config));
    if (!agentAtLeast(view.agentVersion, floor)) return this.tooOld(view.id, agentTooOldMessage(floor));
    let since: string | undefined;
    if (typeof node.config.since === "string") {
      since = (await this.sentBy(run, node.config.since)) ?? undefined;
      if (!since) return fail("CHECK_PROMPT_NOT_SENT", `${node.config.since} sent nothing to the session in this run`);
    }
    // A dry run took no note, and the host answers that it cannot tell.
    const startNote = checkRules(node.config).some(ruleLooksAtRun) && !run.dryRun ? ((await this.runNote(run, session)) ?? undefined) : undefined;
    const request = checkRequest(node.config, session, since, startNote);
    const commandId = randomUUID();
    const deadlineAt = this.date(request.timeoutMs + CHECK_GRACE_MS);
    // ⚠ WITH ITS DEADLINE, as a command is (`launchExec`).
    const recorded = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, { dispatchId: commandId, hostId: session.hostId, deadlineAt, updatedAt: this.date() });
    if (!recorded.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
    // ⚠ NOT AWAITED, as a command is not: the answer wakes the step.
    void checks
      .run(session.hostId, request)
      .then((result) => this.finishCheck(step.id, commandId, result))
      .catch((error: unknown) => this.logger.warn(`Record session check failed step=${step.id}: ${String(error)}`));
    return { kind: "wait", wakeKind: "exec", wakeKey: commandId, hostId: session.hostId, deadlineAt };
  }

  /**
   * The request a step of this run sent into its session: the latest pass's, or null when it sent
   * none. A task's is its prompt's, kept on its output: its last request may be a reminder, and the
   * work it asked for began with the prompt.
   */
  private async sentBy(run: WorkflowRun, nodeId: string): Promise<string | null> {
    const steps = await this.repos.steps.find({ where: { runId: run.id, nodeId, status: "succeeded" } });
    const latest = steps.filter((candidate) => stepSent(candidate) !== null).sort((a, b) => b.pass - a.pass)[0];
    return latest ? stepSent(latest) : null;
  }

  /**
   * Whether a start or prompt should have the agent note the folder first: the definition has
   * a check of what the run changed on this session, the run is not a dry run, and no earlier
   * start or prompt of this run asked for a note there. A run that never asks pays nothing.
   */
  private async takesNote(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, session: HeldSession): Promise<boolean> {
    if (run.dryRun || !startNeedsNote(definition, node)) return false;
    return (await this.runNote(run, session)) === null;
  }

  /**
   * The request that asked for this run's note of the folder in a session: the first start or
   * prompt (a task's, never its reminder) the run sent there with `noteFolder` that reached the
   * agent. null when none did; a check then sends no `startNote`, and the host says it cannot
   * tell.
   *
   * ⚠ THE FIRST, NOT THE LATEST. The note is "the folder before this run touched it": a later
   * pass of a repeat group compares with it too, so what an earlier pass left is the run's.
   * A continued run's carried steps keep their requests, and with them the note.
   *
   * ⚠ WHATEVER BECAME OF IT, ONCE IT REACHED THE AGENT. A prompt whose Enter nobody confirmed
   * (`needs-attention`) may have gone in and set the CLI working, and the agent noted the folder
   * before it typed. A later request that took a second note would count that work as already
   * there. A request that certainly typed nothing (`typedNothing`: expired in the queue, refused
   * before it was sent or before its first byte) did not touch the folder, so the next start or
   * prompt takes the note (a start refused because the CLI was already running, then the prompt;
   * a prompt retried after the queue). Any other refusal keeps it: it may come after the first
   * Enter of a prompt that then ran.
   *
   * ⚠ THE SAME SESSION ON THE SAME HOST. Two hosts' tmux sessions can both be `$1`.
   *
   * ⚠ FROM THE LEASE AS WELL AS THE STEPS. A retried step clears its `dispatchId`, so the steps
   * alone forget a request a person retried; the requests sent under the run's hold on the
   * session keep it. A continued run's carried steps hold the earlier run's requests.
   */
  private async runNote(run: WorkflowRun, session: HeldSession): Promise<string | null> {
    const steps = await this.repos.steps.find({ where: { runId: run.id, nodeType: In([...CHECK_NOTE_TYPES]) } });
    const ids = new Set<string>();
    for (const step of steps) {
      if (step.dispatchId) ids.add(step.dispatchId);
      const sent = stepSent(step);
      if (sent) ids.add(sent);
    }
    const rows = await this.deps.dispatch.notedUnder(run.organizationId, session.hostId, session.leaseId);
    for (const id of ids) {
      try {
        rows.push(await this.deps.dispatch.get(run.organizationId, id));
      } catch (error: unknown) {
        if (!(error instanceof AppException)) throw error;
      }
    }
    let first: SessionDispatch | null = null;
    for (const row of rows) {
      if (row.hostId !== session.hostId || row.backend !== session.backend || row.sessionKey !== session.sessionKey || row.request?.noteFolder !== true) continue;
      if (typedNothing(row)) continue;
      if (!first || row.createdAt.getTime() < first.createdAt.getTime()) first = row;
    }
    return first?.id ?? null;
  }

  private async finishCheck(stepId: string, commandId: string, result: SessionCheckResult & { sent: boolean }): Promise<void> {
    const answer = { sent: result.sent, commandId: result.commandId, code: result.code, message: cutText(result.message, 512), verdicts: result.verdicts };
    const output = { check: answer };
    if (await storeAnswer(this.repos.steps, stepId, commandId, output, this.date())) await this.wake(stepId);
  }

  private awaitCheck(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): StepResult {
    const answer = isRecord(step.output?.check) ? (step.output.check as unknown as SessionCheckResult & { sent: boolean }) : null;
    if (!answer) {
      // A check only reads, so asking again is safe; the node's retry policy decides.
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now()) return fail("CHECK_UNANSWERED", "No answer arrived from the host", "policy");
      return { kind: "wait", wakeKind: "exec", wakeKey: step.dispatchId, hostId: step.hostId, deadlineAt: this.waitsUntil(step, checkLimitMs(node.config) + CHECK_GRACE_MS) };
    }
    const outcome = checkOutcome(checkRules(node.config), answer, { dryRun: run.dryRun });
    if (outcome.kind === "fail") return fail(outcome.code, outcome.message, outcome.retry);
    // ⚠ A BRANCH WITH NO EDGE FAILS THE STEP. Falling through to the success edges would carry
    // a check that did not pass on as if it had; failing hands it to the failure edge or a default.
    if (outcome.branch === "pass" || branchLeaves(definition, node, outcome.branch)) return done("succeeded", { branch: outcome.branch, output: outcome.output });
    const failure = checkFailure(outcome.branch, outcome.output);
    return fail(failure.code, failure.message, "never", outcome.output);
  }

  /** An `agent.stop`: the CLI's exit command, and the report that the session is back at its shell (`agent-stop.ts`). */
  private async stopAgent(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const port: StopPort<WorkflowStep> = {
      now: () => this.now(),
      read: async () => {
        // Read before the view: a beat stored in between pairs this time with an older view.
        const receivedAt = this.deps.hosts.heartbeatReceivedAt(session.hostId);
        const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
        const found = heldNow(view, session);
        return { online: view.online, agentVersion: view.agentVersion, receivedAt, listed: found !== undefined, activity: found?.activity, clock: viewClock(view) };
      },
      lastSendDoneAt: async () => (await this.lastSend(run, definition, session))?.doneAt ?? null,
      lastPromptDoneAt: async () => (await this.lastSend(run, definition, session, PROMPT_SENDS))?.doneAt ?? null,
      exitText: async (program) => (this.deps.exitTextOf ? this.deps.exitTextOf(run.organizationId, program) : exitTextOf([], program)),
      holds: () => this.holds(run),
      save: async (current, output) => {
        const moved = await this.repos.steps.update({ id: current.id, status: "running" }, stepPatch({ dispatchId: null, output, updatedAt: this.date() }));
        return Boolean(moved.affected);
      },
      send: (current, action, request) => this.send(run, current, session, action, request),
      awaitRequest: (current, action) => this.awaitDispatch(run, current, session, action),
      seenAtEnd: async (current) => (await this.deps.dispatch.get(run.organizationId, current.dispatchId ?? "")).activity,
      takeBack: async (current) => {
        await this.deps.dispatch.withdraw(run.organizationId, current.dispatchId ?? "", "TIMEOUT", "The step's time limit passed before it was sent").catch((error: unknown) => {
          // Never recorded (the process died before the submit): nothing waits.
          if (!(error instanceof AppException)) throw error;
        });
      },
    };
    return stopAgent(port, { node, step, session, deadline: this.deadline(step, node, STOP_TIMEOUT_MS) }) as Promise<StepResult>;
  }

  /** An `agent.task` or `agent.wait` with `questions`: the judge answers what the CLI asks (`ask-desk.ts`). */
  private async withQuestions(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, fallbackMs: number, inner: (gate: AskGate | undefined, step: WorkflowStep) => Promise<StepResult>): Promise<StepResult> {
    if (!isRecord(node.config.questions)) return inner(undefined, step);
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const deadline = this.deadline(step, node, fallbackMs);
    return keepStepLimit(await withQuestions(this.askPort(), { run, definition, node, step, session, deadline }, inner), deadline) as StepResult;
  }

  private askPort(): DeskPort<WorkflowRun, WorkflowStep, HeldSession> {
    return {
      now: () => this.now(),
      holds: (run) => this.holds(run),
      agentCanMatch: async (run, hostId) => agentAtLeast((await this.deps.hosts.getView(run.organizationId, hostId)).agentVersion, "askMatch"),
      save: async (step, output) => {
        const moved = await this.repos.steps.update({ id: step.id, status: "running" }, stepPatch({ dispatchId: null, output, updatedAt: this.date() }));
        return Boolean(moved.affected);
      },
      purpose: async (run, definition, node, session) => {
        // A task's own prompt; for a wait, the latest prompt or task this run sent to the same session.
        let source: WorkflowNode | undefined = node.type === TASK_TYPE ? node : undefined;
        if (!source) {
          const steps = await this.repos.steps.find({ where: { runId: run.id, status: "succeeded", nodeType: In(["agent.prompt", TASK_TYPE]) }, order: { finishedAt: "DESC" }, take: 20 });
          const sent = steps.find((candidate) => candidate.hostId === session.hostId && (typeof candidate.output?.sessionKey !== "string" || candidate.output.sessionKey === session.sessionKey));
          source = definition.nodes.find((candidate) => candidate.id === sent?.nodeId);
        }
        if (!source || typeof source.config.text !== "string") return "";
        const extra = taskFormat(source.config) ? taskTemplateValues(taskResultPath(source.config, { runId: run.id, nodeId: source.id, pass: 1, attempt: 1 })) : {};
        const rendered = await this.render(run, source.config.text, "error", extra);
        return rendered.ok ? rendered.value : "";
      },
      rules: async (run, text, encode) => {
        // Each value filled into the author's rules is fenced as data; the author's own words are not.
        const rendered = renderTemplate(text, await this.context(run), { missing: "error", encode });
        return rendered.ok ? { ok: true, text: rendered.value } : { ok: false, missing: rendered.path };
      },
      launchJudge: (run, step, hostId, command, args, stdin, timeoutMs, read) => this.launchExec(run, step, hostId, command, args, undefined, timeoutMs, { stdin, read }),
      letJudgeGo: (step) => letJudgeGo(this.repos.steps, step, () => this.date()),
      send: (run, step, session, action, request) => this.send(run, step, session, action, request as DispatchRequest),
      awaitDispatch: (run, step, session, action) => this.awaitDispatch(run, step, session, action),
      // ⚠ WHAT WAS ALLOWED, NOT THE WHOLE TEXT: the tool and the program's name (`allowedSubject`).
      allowed: (run, step, hostId, entry) => this.deps.audit({
        action: "workflow.ask.answered",
        actorId: run.ownerId,
        actorName: run.ownerName,
        targetType: "host",
        targetId: hostId,
        metadata: { runId: run.id, workflowId: run.workflowId, stepId: step.id, decision: entry.decision, subject: entry.subject, by: entry.by },
      }),
      hooksAbsent: async (run, node, session) => {
        const view = await this.deps.hosts.getView(run.organizationId, session.hostId);
        const found = heldNow(view, session);
        return stepHookNote(node.type, found?.activity?.profile ?? null, view.hookState)?.state === "absent";
      },
      // No status changes: the step still waits for the terminal, where the person answers.
      heldForPerson: (run, step, held) => this.event((events) => events.question?.(run, step, held)),
      resultFile: (run, node, step) => (node.type === TASK_TYPE && taskFormat(node.config) ? taskTemplateValues(taskResultPath(node.config, { runId: run.id, nodeId: node.id, pass: step.pass, attempt: step.attempt })).task.resultPath : null),
      hasBranch: (definition, node, branch) => branchLeaves(definition, node, branch),
    };
  }

  /**
   * `agent.judge`: runs the Claude Code CLI once on a host (with `votes` again for each further
   * answer, `judge-votes.ts`) and branches on its structured answer. The prompt travels on
   * standard input and nowhere else: not in an argument, not in a log, not in the audit, not on
   * the step.
   */
  private async judge(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult | NextVote> {
    if (step.dispatchId) {
      const counted = countVote(step.output, this.awaitJudge(step, node), node.config);
      return "end" in counted ? this.orNextAi(run, node, step, counted.end) : { kind: "again", output: counted.again };
    }
    const found = choosesHost(node.config) ? offerOf(answersOnly(await this.context(run)).nodes[String(node.config.choicesFrom)]?.output) : null;
    if (found?.hosts.length === 0) return fail("JUDGE_NO_HOSTS", `${String(node.config.choicesFrom)} found no host to choose from, or did not run`, "never");
    const only = found && onlyHost(found.offer);
    if (only) return done("succeeded", only);
    const target = await this.execTarget(run, definition, node, step);
    if ("result" in target) return target.result;
    const { hostId } = target;
    const host = await this.deps.hosts.getView(run.organizationId, hostId);
    if (!agentAtLeast(host.agentVersion, "execStdin")) return this.tooOld(host.id, agentTooOldMessage("execStdin"));
    const choices = found ? hostChoices(found.hosts) : judgeChoices(node.config);
    const ids = choices.map((choice) => choice.id);
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const stdin = judgeStdin(fieldOf(filled.rendered, "prompt") ?? "", choices, found ? HOST_CHOICES_NOTE : undefined);
    if (stdin === null) return fail("JUDGE_PROMPT_TOO_LONG", "The prompt, once filled in, is too long to send");
    const tooLong = commandTextProblem(node.type, filled.rendered.fields);
    if (tooLong) return fail("SETTING_TOO_LONG", tooLong.message);
    const cwd = fieldOf(filled.rendered, "cwd");
    const offer = found ? { offer: found.offer } : {};
    if (typeof node.config.ai !== "string") {
      const { command, args } = judgeCommand(node, null, ids);
      return this.launchExec(run, step, hostId, command, args, cwd, commandLimitMs(node), { stdin, judge: ids, ...offer });
    }
    const chosen = await this.chooseAi(run, node, step, host, commandLimitMs(node) + EXEC_GRACE_MS);
    if ("result" in chosen) return chosen.result;
    if ("again" in chosen) return { kind: "again", output: chosen.again };
    const { command, args, verdictOf } = judgeCommand(node, chosen.output, ids);
    const asked = verdictOf === readCodexVerdict ? codexJudgeStdin(fieldOf(filled.rendered, "prompt") ?? "", choices, found ? HOST_CHOICES_NOTE : undefined) : stdin;
    if (asked === null) return fail("JUDGE_PROMPT_TOO_LONG", "The prompt, once filled in, is too long to send");
    return this.orGiveBack(chosen, await this.launchExec(run, step, hostId, command, args, cwd, commandLimitMs(node), { stdin: asked, judge: ids, verdictOf, ...offer, ai: chosen.output }));
  }

  /**
   * The AI a judge or a run without a screen works with on its host, with its place (`step-ai.ts`), or what the step comes to without
   * one. A judge that has answers of one already (`votes`) goes on with that one, or begins its vote anew with the next (`again`) when
   * that one may not be used any more. `keepMs`: how long the place may be needed.
   */
  private async chooseAi(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, host: HostView, keepMs: number): Promise<{ output: Record<string, unknown>; placeId: string } | { again: Record<string, unknown> } | { result: StepResult }> {
    const named = await this.aiOf(run, node);
    if (!named?.ok) return { result: named?.result ?? fail("AI_UNKNOWN", aiUnknownMessage("")) };
    const plan = await this.stepPlan(run, named.name);
    if (!plan) return { result: fail("AI_UNKNOWN", aiUnknownMessage(named.name)) };
    const placeId = randomUUID();
    const place = async (ai: AiOne): Promise<"busy" | "held-up" | null> => {
      const at = this.placeOf(run, ai);
      if (!at || (await this.deps.slots.claimAi({ ...at, instead: step.id }, { id: placeId, organizationId: run.organizationId, hostId: host.id, holderId: step.id, ownerId: run.ownerId, runId: run.id, expiresAt: this.date(keepMs) }))) return null;
      return this.whyBusy(run, ai);
    };
    const before = keptVotes(step.output).votes ? pickedAiOf(step.output) : null;
    const asked = askedBefore(step.output);
    let only: AiPlan = plan;
    if (before) {
      const now = (await this.deps.ais?.records(run.organizationId))?.find((one): one is AiOne => one.kind === "ai" && one.id === before.id);
      only = { ...plan, turns: [now?.enabled ? { name: now.key, ai: now, why: null } : { name: before.name, ai: null, why: now ? "disabled" : "deleted" }] };
    }
    const { chosen, aiPassed } = await this.chooseHere(run, node, host.id, only, before ? new Set() : asked, place);
    if (chosen) return { placeId, output: before ? keptAi(step.output) : { ai: pickedAi(chosen.ai, chosen.list, chosen.leftPct), aiPassed } };
    // ⚠ ONE AI GIVES ALL THE ANSWERS OF A VOTE: those of one that cannot go on stay with that attempt, and count for no other.
    if (before && !aiPassed.some(({ why }) => why === "busy")) {
      return { again: markedNext(nextAttemptOutput(step.output, { at: this.date(), startedAt: step.startedAt, code: "AI_NONE_LEFT", message: aiNoneMessage(before.name, aiPassed) })) };
    }
    // ⚠ A JUDGE THAT ASKED ONE ENDS AS THAT ONE DID: what the others could not be used for is beside it.
    const last = asked.size > 0 ? (keptAttempts(step.output).previousAttempts?.at(-1) as { code?: string; message?: string } | undefined) : undefined;
    const output = { ...step.output, aiPassed };
    const until = new Date((step.startedAt ?? this.date()).getTime() + (node.type === "agent.run" ? Number(node.config.timeLimitMinutes) * 60_000 : PICK_TIMEOUT_MS));
    if (aiNoneLeft(aiPassed, plan.whenNone) === "wait" && until.getTime() > this.now()) {
      // As a pick that waits (`waitingPick`), and woken like one: with every heartbeat of the organization.
      return { result: { kind: "wait", wakeKind: "pick", wakeKey: run.organizationId, wakeAt: until, ...(isDeepStrictEqual(step.output, output) ? {} : { output }) } };
    }
    return { result: last?.code ? fail(last.code, last.message ?? "", "policy", output) : fail("AI_NONE_LEFT", aiNoneMessage(named.name, aiPassed), "never", output) };
  }

  /** `chooseOnHost` with what this server knows of the host. ⚠ ONE THAT IS AWAY IS TAKEN AT ITS LAST REPORT. */
  private async chooseHere(run: WorkflowRun, node: WorkflowNode, hostId: string, plan: AiPlan, asked: ReadonlySet<string>, place: (ai: AiOne) => Promise<"busy" | "held-up" | null>): ReturnType<typeof chooseOnHost> {
    const views = (await this.deps.hosts.list(run.organizationId)).map((view) => (view.id === hostId ? { ...view, online: true } : view));
    const rests = await this.restsOf(run, true);
    return chooseOnHost(plan, node.type, ({ id, spec }) => ({
      hostId, programs: this.ports.programsOf(hostId), restingOn: rests.get(id),
      leftPct: new AccountUsage(views, spec.program, this.now()).leftOn(hostId)?.remainingPct ?? null,
    }), asked, place);
  }

  private async stepPlan(run: WorkflowRun, name: string): Promise<AiPlan | null> {
    return planAis(name, (await this.deps.ais?.records(run.organizationId)) ?? []);
  }

  /** A command or a job that did not go out after all, its host having no room: the AI's place goes back at once. */
  private async orGiveBack({ placeId }: { placeId: string }, result: StepResult): Promise<StepResult> {
    if (result.kind !== "wait") await this.deps.slots.releaseClaim(placeId);
    return result;
  }

  /**
   * How a judge ends, or its next question when its AI gave no answer to use and another one of its list may be asked. Each is asked
   * once, with an attempt and a cost of its own, and gives all the answers itself where several are asked for (`votes`).
   */
  private async orNextAi(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, end: StepResult): Promise<StepResult | NextVote> {
    const ai = pickedAiOf(step.output);
    if (!ai || end.kind !== "done" || end.status !== "failed" || !ASKS_NEXT_AI.has(end.code ?? "")) return end;
    const hostId = step.hostId ?? "";
    if (restsAi(end.code, node.config.timeoutSec) && !run.dryRun) await restAi(this.deps.slots, { aiId: ai.id, organizationId: run.organizationId, hostId, runId: run.id, why: "judge-failed" }, this.now());
    const named = await this.aiOf(run, node);
    const plan = named?.ok ? await this.stepPlan(run, named.name) : null;
    if (!plan) return end;
    const asked = askedBefore(step.output).add(ai.name);
    const { chosen, aiPassed } = await this.chooseHere(run, node, hostId, plan, asked, async () => null);
    if (!chosen) return { ...end, output: { ...(end.output ?? step.output), aiPassed } };
    await this.deps.slots.release(step.id);
    return { kind: "again", output: markedNext(nextAttemptOutput(end.output ?? step.output, { at: this.date(), startedAt: step.startedAt, code: end.code, message: end.message })) };
  }

  /**
   * `agent.run`: Claude without a screen, as a job that outlives the connection, the agent and this server
   * (`agent-run-jobs.ts`). Here is what is settled before anything is sent: who may, where, and the filled-in prompt, which
   * goes on standard input and is written down nowhere.
   */
  private async agentRun(run: WorkflowRun, definition: WorkflowDefinition, version: WorkflowVersion, node: WorkflowNode, step: WorkflowStep, tier: McpTier): Promise<StepResult> {
    if (!startsJob(step)) return this.agentRuns.look(step);
    let said: Record<string, unknown> = {};
    // ⚠ AS A START THAT ASKS BEFORE NOTHING (`startAgent`): saved by a fleet administrator, and the owner is still one.
    if (asksBeforeNothing(node.config.permissionMode) && (definition.allowBypass !== true || !version.allowBypassSetById || tier !== "admin")) {
      return fail("BYPASS_NOT_ALLOWED", "Running a CLI that asks before nothing needs a fleet administrator's allowBypass");
    }
    const resumes = typeof node.config.resume === "string" ? await this.resumed(run, definition, node, step) : null;
    if (resumes && "result" in resumes) return resumes.result;
    const target = resumes ? resumes : await this.execTarget(run, definition, node, step);
    if ("result" in target) return target.result;
    const { hostId } = target;
    const host = await this.deps.hosts.getView(run.organizationId, hostId);
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const prompt = fieldOf(filled.rendered, "prompt") ?? "";
    if (!promptFits(prompt)) return fail("AGENT_RUN_PROMPT_TOO_LONG", "The prompt, once filled in, is too long to send");
    const tooLong = commandTextProblem(node.type, filled.rendered.fields);
    if (tooLong) return fail("SETTING_TOO_LONG", tooLong.message);
    const conversation = resumes?.conversation ?? null;
    const cwd = resumes ? (conversation?.cwd ?? undefined) : fieldOf(filled.rendered, "cwd");
    const commandOf = (output: Record<string, unknown> | null): AgentRunCommand => agentRunCommand(withAiSettings(node.config, output), conversation?.conversationId);
    const byAi = typeof node.config.ai === "string";
    // A dry run says which AI it would be, and takes no place of it. Otherwise it is chosen once its host is ready for the start.
    const dry = byAi && run.dryRun ? await this.chooseAi(run, node, step, host, 0) : null;
    if (dry && "result" in dry) return dry.result;
    const dryOutput = dry && "output" in dry ? dry.output : undefined;
    said = dryOutput ?? {};
    const command = commandOf(dryOutput ?? step.output);
    const { runJob } = this.outward(run, node);
    const wouldSend = agentRunWouldSend(host.label, withAiSettings(node.config, dryOutput), command, cwd, prompt);
    const start = async (): Promise<StepResult> => {
      const go = (row: WorkflowStep, call: AgentRunCommand): Promise<StepResult> => this.agentRuns.start(run, row, host.id, { ...call, stdin: prompt, cwd, resumed: conversation?.conversationId ?? null });
      // ⚠ ONE THAT IS SENT AGAIN IS THE SAME: the AI is on its output, and its place is still held.
      if (!byAi || step.dispatchId !== null) return go(step, command);
      const chosen = await this.chooseAi(run, node, step, host, command.timeoutMs + AGENT_RUN_GRACE_MS);
      if (!("output" in chosen)) return "result" in chosen ? chosen.result : fail("AI_NONE_LEFT", "The step chose no AI");
      return this.orGiveBack(chosen, await go({ ...step, output: { ...step.output, ...chosen.output } } as WorkflowStep, commandOf(chosen.output)));
    };
    try {
      return await runJob(wouldSend, () => this.startAgentRun(run, step, host, command, conversation?.conversationId ?? null, start));
    } catch (error: unknown) {
      if (!(error instanceof NotSent)) throw error;
      return done("succeeded", { output: { answer: "", conversationId: null, turns: null, costUsd: null, sent: false, wouldSend: error.wouldSend, ...said } });
    }
  }

  /**
   * Where a step that goes on in another's conversation works: that step's host, still in the workflow's scope, and its folder. Read from that step
   * each time, so that a start which is sent again is the same. In a dry run no step has a conversation, so the host is the one that step would have had.
   */
  private async resumed(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<{ hostId: string; conversation: ResumedConversation | null } | { result: StepResult }> {
    const from = String(node.config.resume);
    if (run.dryRun) {
      const byId = new Map(definition.nodes.map((one) => [one.id, one]));
      let first: WorkflowNode | undefined = node;
      // A stored definition was saved without a circle: every `resume` names a step that runs before.
      while (first && typeof first.config.resume === "string") first = byId.get(first.config.resume);
      const target = first ? await this.execTarget(run, definition, first, { ...step, nodeId: first.id }) : null;
      return target && "hostId" in target ? { hostId: target.hostId, conversation: null } : target ?? { result: fail("NODE_MISSING", `${from} is not in this run's definition`) };
    }
    const rows = await this.repos.steps.find({ where: { runId: run.id, nodeId: from } });
    const left = leftConversation(passRowOf(definition, rows, from, step, (row) => leftConversation(row) !== null));
    if (!left && passRowOf(definition, rows, from, step, hadConversation)) {
      return { result: fail("AGENT_RUN_NO_CONVERSATION", `${from} ended before pdmux kept the folder its conversation is in, so this step cannot go on in it and nothing was started. Run ${from} again`) };
    }
    if (!left) return { result: fail("AGENT_RUN_NO_CONVERSATION", `${from} left no conversation in this run that this step could go on in, so nothing was started`) };
    const target = await this.execTarget(run, definition, { ...node, config: { hostId: left.hostId } }, step);
    return "result" in target ? target : { hostId: target.hostId, conversation: { conversationId: left.conversationId, cwd: left.cwd } };
  }

  /** The host's side of it: there, able to, not too busy, and with a place (`start`). */
  private async startAgentRun(run: WorkflowRun, step: WorkflowStep, host: HostView, command: AgentRunCommand, resumed: string | null, start: () => Promise<StepResult>): Promise<StepResult> {
    const { jobs } = this.deps;
    if (!jobs) return fail("JOBS_UNSUPPORTED", "This server does not run jobs on hosts");
    if (!host.enabled) return fail("HOST_DISABLED", "This host is disabled");
    const resent = step.dispatchId !== null;
    const ability = jobs.ability(host.id);
    if (ability === "none") {
      if (host.os?.toLowerCase().startsWith("windows")) return fail("JOBS_UNSUPPORTED", "Claude cannot be run apart from its agent on a Windows host. Choose a Linux or macOS host");
      return fail(AGENT_TOO_OLD, "This host's agent cannot run Claude for a workflow yet, so nothing was started. Update the agent from the dashboard and try again");
    }
    // ⚠ A HOST THAT IS AWAY IS WAITED FOR, AS LONG AS THE STEP MAY TAKE. Its return wakes the step (`AgentRunJobs.ready`).
    // `late` counts only that wait (`HostWait`), not the time in line for a place, nor a pause.
    const waits = (heldFor: string): { late: boolean; result: StepResult } => {
      const { until, output } = waitsForHost(step.output, heldFor, command.timeoutMs, this.now());
      const wakeAt = heldFor === "offline" ? until : this.date(LOAD_RECHECK_MS);
      return { late: until.getTime() <= this.now(), result: { kind: "wait", wakeKind: heldFor === "offline" ? "job" : "time", ...(heldFor === "offline" ? { wakeKey: jobHostKey(host.id) } : {}), hostId: host.id, wakeAt, output } };
    };
    if (ability === "away") {
      if (resent) return this.agentRuns.look(step);
      const { late, result } = waits("offline");
      return late ? fail("HOST_OFFLINE", "The host did not come back within the step's time limit, so nothing was started", "policy") : result;
    }
    // A look of its own every half minute: the old job can go between this question and the write that makes the step wait for it.
    if (!resent && (await this.agentRuns.earlier(host.id, run.workflowId))) {
      return { kind: "wait", wakeKind: "job", wakeKey: jobHostKey(host.id), hostId: host.id, wakeAt: this.date(LOAD_RECHECK_MS), output: waitsForEarlier(step.output, this.now()) };
    }
    const held = resent ? null : aiStartBlocked({ load1: host.resource?.load1 ?? null, cores: this.ports.coresOf(host.id), cpuPct: host.resource?.cpuPct ?? null, memPct: host.resource?.memPct ?? null });
    if (held) {
      const { late, result } = waits(held);
      return late ? fail("HOST_BUSY", `The host stayed too busy to start an AI CLI (${held})`, "policy") : result;
    }
    // ⚠ A PERSON MAY HAVE OPENED IT MEANWHILE (`claude --resume` in a session): two that work in one conversation lose each other's turns.
    // ⚠ ALSO BEFORE A START THAT IS SENT AGAIN: the host was away meanwhile, for as long as that took.
    if (resumed && (host.sessions ?? []).some((session) => session.activity?.conversation?.id === resumed)) {
      if (resent) await this.agentRuns.giveUp(step);
      return conversationBusy("a session on the host has it open", resent ? keptAttempts(step.output) : undefined);
    }
    const started = await start();
    const inLine = started.kind === "blocked" ? standsInLine(step.output, this.now()) : null;
    return started.kind === "blocked" && inLine ? { ...started, output: inLine } : started;
  }

  private awaitJudge(step: WorkflowStep, node: WorkflowNode): StepResult {
    const base = this.awaitExec(step, node);
    // A non-zero exit still carries what the CLI said, which the verdict reads.
    const read = base.kind === "done" && (base.status === "succeeded" || base.code === "EXIT_NONZERO");
    if (!read) {
      if (base.kind === "done" && base.code === "COMMAND_NOT_FOUND") {
        return fail(base.code, `${String(step.output?.command ?? node.config.command ?? JUDGE_DEFAULT_COMMAND)} was not found on the host: ${base.message ?? ""}`.trim(), "never");
      }
      const ended = base.kind !== "wait" && "output" in base && base.output ? { ...base, output: { ...base.output, ...keptAttempts(step.output), ...keptOffer(step.output) } } : base;
      // ⚠ NOTHING FOR A PERSON TO SETTLE: which host to try first is all that was asked, and the run can go on without it.
      return ended.kind === "attention" && choosesHost(node.config) ? fail(ended.code, ended.message, "policy", ended.output) : ended;
    }
    const verdict = isRecord(step.output?.verdict) ? step.output.verdict : null;
    if (!verdict) return fail("JUDGE_NO_ANSWER", "No answer was recorded");
    if (verdict.ok === true && typeof verdict.choice === "string") {
      const chosen = choosesHost(node.config) ? chosenHost(step.output, verdict.choice) : { branch: verdict.choice, output: { choice: verdict.choice } };
      if (!chosen) return fail("JUDGE_NO_ANSWER", "The answer did not name one of the hosts");
      return done("succeeded", { branch: chosen.branch, output: { ...chosen.output, reason: verdict.reason, costUsd: verdict.costUsd, durationMs: verdict.durationMs, ...signInOutput(verdict), ...keptAttempts(step.output) } });
    }
    const { failure, costUsd, durationMs, apiKeySource: _signIn, ...said } = verdict;
    const output = { ...step.output, verdict: said, costUsd, durationMs, ...signInOutput(verdict), failure };
    return fail(String(said.code ?? "JUDGE_NO_ANSWER"), String(said.message ?? ""), "policy", output);
  }

  /**
   * Sends a request through a named connection. Like a command, it is not awaited here:
   * the step job would hold the one start-and-step worker for as long as the other
   * server takes. The answer is written onto the step and wakes it.
   */
  private async httpRequest(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    if (step.dispatchId) return this.awaitHttp(step, node);
    const { connections } = this.deps;
    const { send } = this.outward(run, node);
    if (!connections || !send) return fail("HTTP_UNAVAILABLE", "This server does not send workflow requests");
    const name = String(node.config.connection ?? "");
    const connection = await connections.resolve(run.organizationId, name);
    if (!connection) return fail("CONNECTION_NOT_FOUND", `No connection is named ${name}`);
    const method = String(node.config.method ?? "");
    if (!connection.methods.includes(method)) return fail("HTTP_METHOD_NOT_ALLOWED", `The connection ${name} does not allow ${method}`);
    // ⚠ EVERY FILLED-IN VALUE IS ENCODED (`renderNodeFields`): a value may name a resource, never a host,
    // a query or a segment of its own.
    const path = await this.fields(run, node, ["path"]);
    if (!path.ok) return path.result;
    const target = connectionRequestUrl(connection.target, fieldOf(path.rendered, "path") ?? "");
    if (!target.ok) return fail(target.code, target.message);
    const filledBody = await this.fields(run, node, ["body"]);
    if (!filledBody.ok) return filledBody.result;
    const body = fieldOf(filledBody.rendered, "body");
    const timeoutMs = requestLimitMs(node);
    const requestId = randomUUID();
    const deadlineAt = this.date(timeoutMs + HTTP_GRACE_MS);
    // ⚠ WITH ITS DEADLINE, as a command is (`launchExec`).
    const recorded = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, { dispatchId: requestId, deadlineAt, updatedAt: this.date() });
    if (!recorded.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
    const request = { connection: connection.name, method, path: target.url.pathname };
    void sendOver(connection, send, {
      url: target.url,
      method,
      headers: {
        accept: "application/json, text/plain;q=0.9, */*;q=0.5",
        "user-agent": "pdmux-workflow",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      timeoutMs,
      maxBytes: HTTP_RESPONSE_MAX,
      allowPrivate: connection.internal,
    })
      .then((response) => this.finishHttp(run, step.id, requestId, connection, request, { response }))
      .catch((error: unknown) => this.finishHttp(run, step.id, requestId, connection, request, { error }))
      .catch((error: unknown) => this.logger.warn(`Record request result failed step=${step.id}: ${String(error)}`));
    return { kind: "wait", wakeKind: "http", wakeKey: requestId, deadlineAt };
  }

  private async finishHttp(
    run: WorkflowRun,
    stepId: string,
    requestId: string,
    connection: ResolvedConnection,
    request: { connection: string; method: string; path: string },
    outcome: { response: ConnectionResponse } | { error: unknown },
  ): Promise<void> {
    let result: Record<string, unknown>;
    if ("response" in outcome) {
      result = responseOutput(outcome.response);
    } else if (outcome.error instanceof NotSent) {
      result = { notSent: outcome.error.wouldSend };
    } else {
      const error = outcome.error;
      const code = error instanceof EgressError ? error.code : "HTTP_FAILED";
      result = { code, message: cutText(error instanceof Error ? error.message : String(error), 512), sent: error instanceof EgressError ? error.sent : true };
    }
    const output = { request, result };
    const asked = await storeAnswer(this.repos.steps, stepId, requestId, output, this.date());
    // ⚠ IDS AND STATUS ONLY. The path and body can carry what a webhook sent, and the
    // response what the other system holds; the run's page shows those to its readers.
    // A request a dry run held back was audited as not sent where it stopped (`outward`).
    if (!("notSent" in result)) this.deps.audit({
      action: "workflow.http",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "http-connection",
      targetId: connection.id,
      metadata: {
        runId: run.id,
        workflowId: run.workflowId,
        stepId,
        method: request.method,
        status: typeof result.status === "number" ? result.status : null,
        code: typeof result.code === "string" ? result.code : null,
      },
    });
    if (asked) await this.wake(stepId);
  }

  private awaitHttp(step: WorkflowStep, node: WorkflowNode): StepResult {
    const request = isRecord(step.output?.request) ? step.output.request : {};
    const result = isRecord(step.output?.result) ? step.output.result : null;
    if (!result) {
      // ⚠ NO ANSWER PAST THE DEADLINE IS NOT A FAILURE: the request may have arrived. A person looks.
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now()) {
        return { kind: "attention", code: "HTTP_UNCONFIRMED", message: "No answer was recorded for the request; it may or may not have arrived" };
      }
      return { kind: "wait", wakeKind: "http", wakeKey: step.dispatchId, deadlineAt: this.waitsUntil(step, requestLimitMs(node) + HTTP_GRACE_MS) };
    }
    if (result.notSent !== undefined) {
      // ⚠ A LATER STEP READS NO STATUS: `status` is empty, as an answer that never came is.
      return done("succeeded", { output: { ...request, status: null, headers: {}, bytes: 0, truncated: false, text: "", sent: false, wouldSend: result.notSent } });
    }
    if (typeof result.code === "string") {
      const output = { ...request, code: result.code, sent: result.sent === true };
      // A refusal is the connection's answer and will not change; anything else is the
      // node's retry policy's to decide, POST included (docs/WORKFLOWS.md).
      return fail(result.code, String(result.message ?? result.code), result.code === "HTTP_PRIVATE_ADDRESS" ? "never" : "policy", output);
    }
    const status = typeof result.status === "number" ? result.status : 0;
    const output = { ...request, ...result };
    if (status >= 200 && status < 300) return done("succeeded", { output });
    if (status >= 300 && status < 400) return fail("HTTP_REDIRECT_NOT_FOLLOWED", `The server answered ${status}; redirects are not followed`, "never", output);
    const retryable = status === 408 || status === 425 || status === 429 || status >= 500;
    return fail("HTTP_STATUS", `The server answered ${status}`, retryable ? "policy" : "never", output);
  }

  /**
   * Finds or changes an issue through a tracker connection (`issue-trackers/`). Like a
   * request, it is not awaited here: a Jira status change is three calls, and the step job
   * would hold the worker for all of them. The answer is written onto the step and wakes it.
   *
   * ⚠ EVERYTHING A STEP CHANGES IS SAFE TO REPEAT EXCEPT THE COMMENT, so the comment goes
   * last: a retry after a failed relabel, assignment or transition posts it once.
   *
   * ⚠ WHAT `issue.find` AND `issue.get` RETURN IS THE TRACKER'S OWN TEXT (a description,
   * comments, file names) and may hold a secret. It lives on the step, like a command's
   * output, and `finishIssue`'s audit entry names ids and codes only. There is no marking on
   * the output itself: the rule is that nothing here passes it to an audit, a notice or a log.
   */
  private async issueStep(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    if (step.dispatchId) return this.awaitIssue(definition, node, step);
    const { connections } = this.deps;
    const outward = this.outward(run, node);
    const send = outward.send;
    if (!connections || !send) return fail("HTTP_UNAVAILABLE", "This server does not send workflow requests");
    const name = String(node.config.connection ?? "");
    const connection = await connections.resolve(run.organizationId, name);
    if (!connection) return fail("CONNECTION_NOT_FOUND", `No connection is named ${name}`);
    const timeoutMs = requestLimitMs(node);
    const budgetMs = issueLimitMs(node);
    const requestId = randomUUID();
    const walk = node.type === "issue.find" ? ProjectWalk.of(node.config, this.now() + budgetMs, timeoutMs, () => this.now()) : null;
    const client = outward.tracker(connection, timeoutMs, walk?.deadlineAt ?? this.now() + budgetMs, { ...systemClock, now: () => this.now(), ...(walk ? { mayWait: walk.mayWait, until: walk.until } : {}) });
    if (!client) return fail("CONNECTION_NOT_TRACKER", `The connection ${name} is not a GitHub or Jira connection`);
    const stages = definition.issues?.stages ?? [];
    const moves = new IssueMoves(this.repos.runs.manager, () => this.now(), run, stages, client);
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
    const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
    let operation: () => Promise<Record<string, unknown>>;
    let key: string | null = null;
    // The host a save writes to: on the step before anything is written, so that the run page and a removal know it.
    let hostId: string | null = null;
    if (node.type === "issue.find") {
      const query: IssueQuery = {
        ...(Array.isArray(node.config.stage) ? { stages: stages.filter((stage) => strings(node.config.stage).includes(stage.id)) } : {}),
        project: text(node.config.project),
        labels: strings(node.config.labels),
        withoutLabels: strings(node.config.withoutLabels),
        author: text(node.config.author),
        fromMembers: node.config.fromMembers === true,
        jql: text(node.config.jql),
        order: node.config.order === "newest" ? "newest" : "oldest",
      };
      const rule = skipRuleOf(node.config.skip);
      const limit = ISSUE_SKIP_LIMITS.candidates[connection.kind === "jira" ? "jira" : "github"];
      const commented = CommentedIssues.of(node.config, client, () => this.now(), StateFilter.of(node.config, (key) => this.remembered(run, key)));
      const asked = commented ? { commented, limit } : null;
      const take: TakeIssue = (issue, held, reset, revision) => {
        const taken = (): ReturnType<TakeIssue> => this.takeSubject(run, requestId, issue, held, reset, revision);
        return walk ? walk.take(taken) : taken();
      };
      operation = async () => {
        if (walk && !(await walk.begin(this.repos.runs.manager, run, node.id))) return walk.nowhere();
        await commented?.ready();
        const peek = findOnlyLooks(node.config);
        const search = new StageSearch(moves, text(node.config.assignee), peek, limit);
        if (node.config.count === true) {
          const count = (asking: IssueQuery) => search.count(asking, commented, connection.kind === "jira" ? 500 : 90);
          return walk ? walk.count(query, count, commented) : count(query);
        }
        const check = stages.length || node.config.assignee || (!peek && await this.repos.runs.manager.existsBy(WorkflowIssueRecord, {
          organizationId: run.organizationId, claimRunId: Not(IsNull()),
        }));
        const source = check ? search.wrap() : client;
        const reopen = isRecord(node.config.reopen) ? node.config.reopen : null;
        const replied = async (asking: IssueQuery): Promise<Record<string, unknown> | null> => {
          if (peek || !rule || !reopen) return null;
          const reopened = await findReopened({
            manager: this.repos.runs.manager, run, client, query: asking, stages: definition.issues?.stages ?? [],
            reopen, assignee: node.config.assignee, now: this.now(), commented,
            queue: () => this.skipMemory(run, { ...rule, resetOnChange: false }, run.subjectKey, null),
            take: async (issue, reset, revision) => (await take(issue, rule.held, reset, revision)) === true,
          });
          return reopened && search.show(reopened);
        };
        const next = async (asking: IssueQuery): Promise<Record<string, unknown>> => {
          if (peek) return search.show(await peekAt(source, asking, node.config.recentMinutes, this.now(), asked));
          if (rule) return search.show(await this.findPassingOver(run, take, source, asking, rule, limit, commented));
          const { issue, output } = await findFirst(source, asking, asked);
          if (issue && await take(issue, "off") !== true) return { found: false };
          return search.show(output);
        };
        // ⚠ REPLIES IN EVERY REPOSITORY COME BEFORE NEW WORK IN ANY.
        if (walk) return walk.find(query, !peek && rule && reopen ? [replied, next] : [next], commented);
        return (await replied(query)) ?? next(query);
      };
    } else if (node.type === "issue.move") {
      const issue = await this.fields(run, node, ["issue", "comment", "to"]);
      if (!issue.ok) return issue.result;
      const about = await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true } });
      const target = node.config.issue === undefined ? about?.subjectKey : fieldOf(issue.rendered, "issue")?.trim();
      if (!target) return fail("SUBJECT_MISSING", "Name an issue or find one before moving it");
      const to = fieldOf(issue.rendered, "to") ?? "";
      if (!stages.some((stage) => stage.id === to)) return fail("STAGE_UNKNOWN", "Choose a stage defined by this workflow");
      key = target;
      operation = async () => {
        const steps = await this.repos.steps.find({
          where: { runId: run.id, nodeType: In(["issue.get", "issue.find", "issue.move"]), status: "succeeded" },
          order: { finishedAt: "DESC", createdAt: "DESC" },
        });
        // A return may have changed the issue before clean-up. A new read there supersedes the old steps.
        const recent = steps.filter((row) => row.output?.key === target && row.cleanup === step.cleanup &&
          definition.nodes.some((source) => source.id === row.nodeId && source.config.connection === name));
        // SQLite and a fast tracker can put two successive steps in the same millisecond.
        const tied = recent.filter((row) => row.finishedAt?.getTime() === recent[0]?.finishedAt?.getTime());
        const latest = tied.find((row) => definition.edges.some((edge) => edge.from === row.nodeId && edge.to === node.id))
          ?? tied.find((row) => row.nodeType === "issue.move") ?? recent[0];
        const last = latest?.output;
        const expected = last && typeof last.stage === "string" ? { stage: last.stage, assigneeId: text(last.assigneeId) }
          : last && typeof last.to === "string" && isRecord(last.assignee) ? { stage: last.to, assigneeId: text(last.assignee.to) } : undefined;
        const replay = latest?.carriedFromRunId && expected ? await this.returns.replaySource(run, definition, node, target, to, expected) : undefined;
        return moves.move({
          key: target, stepId: step.id, nodeId: node.id, cleanup: step.cleanup, connection: name, from: strings(node.config.from), to,
          assignee: text(node.config.assignee), comment: fieldOf(issue.rendered, "comment") ?? null, giveBack: node.config.giveBack, expected, replay,
        });
      };
    } else if (node.type === "issue.get") {
      const issue = await this.fields(run, node, ["issue"]);
      if (!issue.ok) return issue.result;
      key = (fieldOf(issue.rendered, "issue") ?? "").trim();
      const block = isRecord(node.config.save) ? node.config.save : null;
      const listed = node.config.attachments === true;
      const read: IssueRead = {
        comments: typeof node.config.comments === "number" ? node.config.comments : ISSUE_GET_LIMITS.comments.default,
        attachments: listed || block?.attachments === true,
      };
      const target = key;
      let save: PreparedSave | null = null;
      if (block) {
        // ⚠ SAVING IS WRITING TO A HOST, which `host.exec` is too: the same authority (`requiredTier`), the same
        // host scope (`execTarget`), and no write without the owner's say, which is the run's own tier.
        // The attachments are fetched through the run's way out; a dry run fetches none (it lists them with the sizes the tracker declares).
        const prepared = await this.prepareSave(run, definition, node, step, block, connection, send, outward.hostFiles, timeoutMs, requestId, budgetMs);
        if ("result" in prepared) return prepared.result;
        save = prepared.save;
        hostId = save.context.owner.hostId;
      }
      operation = async () => {
        const detail = await client.get(target, read);
        if (!step.cleanup) await this.takeSubject(run, requestId, detail, "off");
        if (stages.length) {
          const at = await moves.read(detail.key);
          if (!step.cleanup) await moves.observe(detail.key, at);
          Object.assign(detail, { stage: at.stage, assigneeId: at.assigneeId });
        }
        // The addresses are kept whole for the fetch; what the step stores and shows has no query (a signed link's token).
        const shown = <T extends { attachments: Array<{ ref: string }> | null }>(value: T): T => ({ ...value, attachments: value.attachments === null ? null : value.attachments.map((entry) => ({ ...entry, ref: plainRef(entry.ref) })) });
        if (!save) return { ...shown(detail) };
        const context = save.context;
        const kept = { ...shown(detail), ...(listed ? {} : { attachments: null, attachmentsOmitted: 0 }) };
        let outcome: Awaited<ReturnType<typeof saveIssue>>;
        const prepared: { answer?: Awaited<ReturnType<typeof saveIssue>> } = {};
        try {
          // ⚠ A DRY RUN DOWNLOADS NOTHING AND TAKES NO PLACE: it lists the files with the sizes the tracker declares (null where it
          // declares none), so it holds no files in memory and cannot crowd out a real save.
          const keep = (answer: Awaited<ReturnType<typeof saveIssue>>): void => {
            prepared.answer = answer;
          };
          outcome = run.dryRun && !save.planned
            ? await saveIssue({ ...context, preview: true }, detail, save.settings, { aborted: false }, keep)
            : await this.saveSlots.run(run.organizationId, context.deadlineAt, () => this.now(), (control) => saveIssue(context, detail, save.settings, control, keep));
        } catch (error) {
          // ⚠ A DRY RUN READ THE ISSUE AND ITS FILES AND WROTE NOTHING TO THE HOST: the read is the output, as in a run, so later
          // steps can use it. `saved` and `skipped` are what a save would have answered (the folder, the paths and the sizes
          // are pdmux's, not the host's), so a template that reads them reads the same in a dry run; `sent: false` and
          // `wouldSend` say that nothing was written.
          if (!(error instanceof NotSent)) throw error;
          return { ...kept, ...(prepared.answer ?? {}), sent: false, wouldSend: error.wouldSend };
        }
        const path = await absoluteFolder(this.deps.savedFiles, run.organizationId, context.owner.hostId, outcome.saved.folder);
        if (save.planned) {
          // ⚠ COUNTS AND IDS ONLY, as a save that is removed says.
          this.deps.audit({ action: "workflow.dry-run.files", actorId: run.ownerId, actorName: run.ownerName, targetType: "workflow-run", targetId: run.id, metadata: { workflowId: run.workflowId, stepId: step.id, hostId: context.owner.hostId, files: outcome.saved.files.length + 1 } });
          return { ...kept, ...temporarySave(outcome, save.planned, path) };
        }
        const saved: IssueSaved = { ...outcome.saved, ...(path !== null ? { path } : {}), ...(block?.keep === "untilSucceeded" ? { keep: block.keep } : {}) };
        return { ...kept, saved, skipped: outcome.skipped };
      };
    } else {
      const issue = await this.fields(run, node, ["issue", "comment", "addLabels", "removeLabels", "status"]);
      if (!issue.ok) return issue.result;
      key = (fieldOf(issue.rendered, "issue") ?? "").trim();
      const comment = fieldOf(issue.rendered, "comment");
      const filled = filledChange(issue.rendered);
      if (!filled.ok) return fail(filled.code, filled.message);
      const change: IssueChange = {
        ...filled.change,
        ...(stages.length ? { stages } : {}),
        assignee: text(node.config.assignee),
        comment: comment ?? null,
      };
      const target = key;
      operation = async () => ({ ...(await client.update(target, change)) });
    }
    const deadlineAt = this.date(budgetMs);
    // ⚠ WITH ITS DEADLINE, as a command is (`launchExec`).
    const recorded = await this.repos.steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, { dispatchId: requestId, deadlineAt, ...(hostId !== null ? { hostId } : {}), updatedAt: this.date() });
    if (!recorded.affected) return fail("STEP_CONFLICT", "Another loop changed this step");
    const request = { connection: connection.name, tracker: connection.kind, operation: node.type.slice("issue.".length), ...(key ? { key } : {}), ...(isRecord(node.config.save) ? { save: true } : {}) };
    void operation()
      .then((output) => ({ output }), (error: unknown) => ({ error }))
      .then((outcome) => this.finishIssue(run, step.id, requestId, connection, request, outcome))
      .finally(() => (run.dryRunFiles && hostId !== null ? this.savedAfterEnd(run.id) : undefined))
      .catch((error: unknown) => this.logger.warn(`Record issue result failed step=${step.id}: ${String(error)}`));
    return { kind: "wait", wakeKind: "http", wakeKey: requestId, deadlineAt };
  }

  /**
   * The target, the folder and the writer for an `issue.get` that saves, or the failure that says why it cannot.
   * Everything that can be refused is refused here, before the tracker is asked for anything.
   */
  private async prepareSave(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    node: WorkflowNode,
    step: WorkflowStep,
    block: Record<string, unknown>,
    connection: ResolvedConnection,
    send: EgressSender,
    write: FileWriter | null,
    timeoutMs: number,
    requestId: string,
    budgetMs: number,
  ): Promise<{ save: PreparedSave } | { result: StepResult }> {
    if (!write) return { result: fail("SAVE_UNAVAILABLE", "This server does not save files to hosts") };
    const named = typeof node.config.hostId === "string" ? node.config.hostId : null;
    const target = named !== null ? { hostId: named } : await this.execTarget(run, definition, node, step);
    if ("result" in target) return target;
    let view: HostView;
    try {
      view = await this.deps.hosts.getView(run.organizationId, target.hostId);
    } catch {
      return { result: fail("HOST_NOT_FOUND", "The host this step saves to is not known") };
    }
    // A host the node names was held to no scope yet; a session's was, when it was picked.
    if (named !== null && !hostInWorkflowScope(view, definition.hostScope)) return { result: fail("HOST_OUT_OF_SCOPE", "This host is outside the workflow's host scope") };
    if (!view.enabled) return { result: fail("HOST_DISABLED", "The host this step saves to is disabled") };
    if (named !== null && !view.online) return { result: fail("HOST_OFFLINE", "The host this step saves to is not connected", "auto") };
    if (!view.capabilities.includes(FILE_TRANSFER_CAPABILITY)) return { result: this.tooOld(view.id, "This host's agent is too old to receive files. Update the agent from the Hosts screen.") };
    // ⚠ NOTHING IS WRITTEN THAT COULD NOT BE REMOVED AGAIN.
    if (run.dryRunFiles && !view.capabilities.includes("files")) return { result: this.tooOld(view.id, "This host's agent is too old to remove files, so the dry run saves none there. Update the agent from the Hosts screen.") };
    // The default folder is the attempt's own: two runs, or two attempts, never write to the same place.
    let folder = `pdmux-issues/${requestId}`;
    if (typeof block.folder === "string") {
      // A filled-in value is ONE path part: a separator inside it (a title such as `Library/LaunchAgents`, or a backslash form)
      // becomes `_` before the folder is split, so depth and parent folders come from the template's own text only.
      const rendered = await this.render(run, block.folder, "error", {}, (value) => value.replace(/[\\/]/g, "_"), undefined, emptySetting(node, "save", block.folder, "save.folder"));
      if (!rendered.ok) return { result: rendered.result };
      const clean = checkedFolder(rendered.value);
      if ("problem" in clean) return { result: fail("SAVE_FOLDER_INVALID", `The folder is not a path a host can take. ${clean.problem}`) };
      folder = clean.folder;
    }
    // The folder the workflow names was held to what a run holds it to; a dry run's files go to the run's own all the same.
    const temporary = run.dryRunFiles ? `${dryRunFolder(run.id)}/${requestId}` : null;
    return {
      save: {
        settings: saveSettings(block, temporary ?? folder),
        planned: temporary === null ? null : { host: view.label, folder },
        context: { connection, send, write, owner: { userId: run.ownerId, organizationId: run.organizationId, hostId: target.hostId }, host: view.label, timeoutMs, deadlineAt: this.now() + budgetMs, clock: { ...systemClock, now: () => this.now() } },
      },
    };
  }

  /** Stores an issue step's answer; if the store refuses it, stores a failure in its place. Returns what was stored, and whether the step still `asked` for it. */
  private async storeIssueResult(stepId: string, requestId: string, request: Record<string, unknown>, result: Record<string, unknown>): Promise<{ result: Record<string, unknown>; asked: boolean }> {
    try {
      // Made well-formed by the column (`WELL_FORMED_JSON`), as every step output is.
      const output = { request, result };
      return { result, asked: await storeAnswer(this.repos.steps, stepId, requestId, output, this.date()) };
    } catch (error: unknown) {
      this.logger.warn(`Store issue result failed step=${stepId}: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`);
      const refused = { code: "ISSUE_RESULT_UNSTORABLE", message: "The tracker's answer could not be stored", retry: "never", status: null };
      const output = { request, result: refused };
      return { result: refused, asked: await storeAnswer(this.repos.steps, stepId, requestId, output, this.date()) };
    }
  }

  /**
   * `issue.find` with a `skip` block: the issues a query matches, in order, passing over those
   * `QueueMemory` names, until one can be taken. A candidate that cannot be taken because
   * another run took it a moment ago is passed over as `held`, and the next one is tried.
   * It looks at no more than `limit` candidates and says what it passed over (`SkipReport`). `commented` reads comments, so it
   * is asked last.
   */
  private async findPassingOver(run: WorkflowRun, take: TakeIssue, client: IssueTrackerClient, query: IssueQuery, rule: SkipRule, limit: number, commented: CommentedIssues | null): Promise<Record<string, unknown>> {
    const own = (await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true } }))?.subjectKey ?? null;
    const enabled = rule.createdAfterEnabled ? enabledWindow(await this.repos.workflows.findOne({ where: { id: run.workflowId } }), this.now()) : null;
    const since = enabled ? { enabledAt: enabled.after === null ? null : new Date(enabled.after).toISOString() } : {};
    // Never switched on, so nothing was made after it: the tracker is not asked. A run started about an issue takes that one.
    if (enabled?.after === null && own === null) return { found: false, ...since };
    const memory = await this.skipMemory(run, rule, own, enabled);
    const report = new SkipReport();
    const search = client.candidates({ ...query, createdAfter: own === null ? enabled?.query ?? null : null }, {
      limit,
      passOver: (issue) => {
        const verdict = memory.judge(issue);
        if (verdict.reason === null) return commented?.passOver(issue) ?? false;
        report.add(issue.key, verdict.reason, verdict.changedWithinGrace);
        return true;
      },
    });
    for await (const issue of search.issues) {
      const verdict = memory.judge(issue);
      const reset = verdict.reason === null && verdict.reset;
      const taken = await take(issue, rule.held, reset);
      if (taken === "stale") return { found: false };
      if (taken !== true) {
        report.add(issue.key, taken);
        continue;
      }
      return { found: true, ...issue, ...commented?.foundOutput(issue.key), ...(reset ? { attemptsReset: true } : {}), ...report.toOutput() };
    }
    // ⚠ "NONE" AFTER A SEARCH THAT STOPPED AT ITS BOUND IS NOT "NOTHING TO DO": say the bound was reached.
    if (search.bounded() || commented?.stopped) report.reachedBound(search.filtered() + (commented?.filtered ?? 0));
    return { found: false, ...since, ...report.toOutput() };
  }

  /** The runs that decide what `rule` skips: those still open anywhere in the organization, and this workflow's ended ones. */
  private async skipMemory(run: WorkflowRun, rule: SkipRule, ownKey: string | null, enabled: EnabledWindow | null): Promise<QueueMemory> {
    const context = { workflowId: run.workflowId, runId: run.id, ownKey, now: this.now(), ...(enabled ? { createdAfter: enabled.after } : {}), firing: firingOf(run)?.minute ?? null };
    if (!skipIsActive(rule)) return new QueueMemory([], rule, context);
    // Read both halves in the same snapshot. A sweep between the two reads could count a run twice, or miss it.
    const read = async (manager: EntityManager): Promise<QueueMemory> => {
      const stored = await manager.getRepository(WorkflowIssueRecord).find({
        where: [
          { workflowId: run.workflowId, triesFrom: Not(IsNull()) },
          ...(rule.resetOnChange ? [{ workflowId: run.workflowId, ownWriteAt: Not(IsNull()) }] : []),
          ...(rule.remember ? [{ workflowId: run.workflowId, tries: Not(IsNull()) }] : []),
        ],
        select: { subjectKey: true, tries: true, triesFrom: true, ownWriteAt: true },
      });
      const memory = new QueueMemory([], rule, context, new Map(stored.map((row) => [row.subjectKey, row])));
      for (let skip = 0; ; skip += SUBJECT_MEMORY_ROWS) {
        const rows = await manager.getRepository(this.repos.runs.target).find({
          where: [
            { organizationId: run.organizationId, subjectKey: Not(IsNull()), status: In(OPEN_RUN), dryRun: false },
            { organizationId: run.organizationId, workflowId: run.workflowId, subjectKey: Not(IsNull()), status: In(FINAL_RUN), dryRun: false },
          ],
          select: { id: true, createdAt: true, workflowId: true, trigger: true, deliveryId: true, subjectKey: true, subjectReset: true, status: true, finishedAt: true, updatedAt: true, cleanupStatus: true },
          order: { createdAt: "DESC", id: "DESC" },
          take: SUBJECT_MEMORY_ROWS, skip,
        });
        memory.add(rows);
        if (!rule.remember || rows.length < SUBJECT_MEMORY_ROWS) break;
      }
      memory.finish();
      return memory;
    };
    const manager = this.repos.runs.manager;
    return manager.connection.options.type === "postgres" ? manager.transaction("REPEATABLE READ", read) : manager.transaction(read);
  }

  /**
   * Makes `issue` the run's subject, and says whether the run may work on it.
   *
   * ⚠ THE CHECK AND THE WRITE ARE ONE STATEMENT. With `held` `workflow` or `any`, the update sets
   * the subject only where no other open run (of this workflow, or of the organization) already has
   * that key (a dry run's does not count: it holds nothing), so two runs finding at the same moment cannot both take it: the second statement sees
   * the first's row and changes nothing, and that run goes on to its next candidate. On PostgreSQL a
   * statement does not see a row another transaction has not committed, so the update runs in a
   * transaction that first takes an advisory lock on the key; the second waits for the first to
   * commit and then reads its row.
   *
   * A run that already has a subject keeps it (the first wins). With a hold rule it may then take that issue and no
   * other, for a second issue would be held by nobody: a plain run could take it too.
   */
  private async takeSubject(run: WorkflowRun, requestId: string, issue: { key: string; url: string | null }, held: IssueSkipHeld, reset = false, seenRevision?: number | null): Promise<true | "held" | "subject" | "stale"> {
    const subject = cleanSubject(issue);
    if (!subject) return true;
    if (await this.repos.runs.manager.existsBy(WorkflowIssueRecord, {
      organizationId: run.organizationId, subjectKey: subject.key, claimRunId: Not(run.id),
    })) return "held";
    const current = await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true } });
    if (current?.subjectKey) {
      // ⚠ A RUN WORKS ON ONE ISSUE: with a hold rule, another issue is not its to take (nothing would record the hold), so it
      // is passed over; its own subject is always its to work on.
      return held === "off" || current.subjectKey === subject.key ? true : "subject";
    }
    const write = async (manager: Repository<WorkflowRun>["manager"]): Promise<number> => {
      const builder = manager.createQueryBuilder().update(this.repos.runs.target)
        .set({ subjectKey: subject.key, subjectUrl: subject.url, ...(reset ? { subjectReset: true } : {}) })
        .where('"id" = :id AND "subjectKey" IS NULL', { id: run.id })
        // The subject is written before the answer. The same attempt must still be waiting, even after a lock wait.
        .andWhere(
          'EXISTS (SELECT 1 FROM "workflow_steps" WHERE "runId" = :id AND "dispatchId" = :requestId AND "status" IN (:...active))',
          { requestId, active: [...ACTIVE_STEP] },
        );
      builder.andWhere(
        'NOT EXISTS (SELECT 1 FROM "workflow_issues" "i" WHERE "i"."organizationId" = :org AND "i"."subjectKey" = :key AND "i"."claimRunId" <> :id)',
        { org: run.organizationId, key: subject.key },
      );
      if (seenRevision !== undefined) {
        // Another run could have finished and acknowledged these comments while the tracker answered.
        const row = 'SELECT 1 FROM "workflow_issues" i WHERE i."workflowId" = :workflow AND i."subjectKey" = :key';
        builder.andWhere(seenRevision === null ? `NOT EXISTS (${row} AND i."seenCommentAt" IS NOT NULL)` : `EXISTS (${row} AND i."revision" = :seenRevision)`,
          { workflow: run.workflowId, key: subject.key, seenRevision });
      }
      if (held !== "off") {
        builder.andWhere(
          `NOT EXISTS (SELECT 1 FROM "workflow_runs" "other" WHERE "other"."organizationId" = :org AND "other"."subjectKey" = :key AND "other"."id" <> :id AND "other"."status" IN (:...open) AND NOT "other"."dryRun"${held === "workflow" ? ' AND "other"."workflowId" = :workflow' : ""})`,
          { org: run.organizationId, key: subject.key, open: [...OPEN_RUN], workflow: run.workflowId },
        );
      }
      return (await builder.execute()).affected ?? 0;
    };
    const manager = this.repos.runs.manager;
    const affected = manager.connection.options.type === "postgres"
      ? await manager.transaction(async (transaction) => {
          await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [subjectLockKey(run.organizationId, subject.key)]);
          return write(transaction);
        })
      : await write(manager);
    if (affected > 0) {
      this.changed(run.organizationId);
      return true;
    }
    // A stale search must not keep walking the tracker for more candidates.
    if (!(await this.repos.steps.existsBy({ runId: run.id, dispatchId: requestId, status: In(ACTIVE_STEP) }))) return "stale";
    // Another loop gave the run a subject first (then it may go on), or another run holds the issue.
    const after = await this.repos.runs.findOne({ where: { id: run.id }, select: { subjectKey: true } });
    if (after?.subjectKey == null) return "held";
    // ⚠ A SUBJECT SET MEANWHILE (a parallel branch) IS ONE ISSUE: under a hold rule the run may take this issue only if it is that one.
    return held === "off" || after.subjectKey === subject.key ? true : "subject";
  }

  private async finishIssue(
    run: WorkflowRun,
    stepId: string,
    requestId: string,
    connection: ResolvedConnection,
    request: Record<string, unknown>,
    outcome: { output: Record<string, unknown> } | { error: unknown },
  ): Promise<void> {
    let result: Record<string, unknown>;
    if ("output" in outcome) {
      result = { output: outcome.output };
    } else if (outcome.error instanceof NotSent) {
      result = { notSent: outcome.error.wouldSend };
    } else if (outcome.error instanceof TrackerFailure) {
      result = { code: outcome.error.code, message: cutText(outcome.error.message, 512), retry: outcome.error.retry, status: outcome.error.status, ...(outcome.error.detail ? { detail: outcome.error.detail } : {}) };
    } else {
      result = { code: "ISSUE_TRACKER_FAILED", message: cutText(outcome.error instanceof Error ? outcome.error.message : String(outcome.error), 512), retry: "policy", status: null };
    }
    // ⚠ WHAT IS STORED IS WELL-FORMED, AND A REFUSAL TO STORE IS A RESULT: a tracker's text can hold half of a
    // surrogate pair, which jsonb refuses; a throw here would leave the step waiting out its deadline unconfirmed.
    const stored = await this.storeIssueResult(stepId, requestId, request, result);
    result = stored.result;
    // ⚠ IDS AND CODES ONLY, as for a request: the issue's words are the tracker's to keep.
    // A change a dry run held back was audited as not sent where it stopped (`outward`).
    if (!("notSent" in result)) this.deps.audit({
      action: "workflow.issue",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "http-connection",
      targetId: connection.id,
      metadata: {
        runId: run.id,
        workflowId: run.workflowId,
        stepId,
        tracker: connection.kind,
        operation: request.operation,
        code: typeof result.code === "string" ? result.code : null,
        ...this.savedCounts(result),
      },
    });
    if (stored.asked) await this.wake(stepId);
  }

  /** What a save adds to the audit row: counts and bytes. Never a folder, a name or a word of the issue. */
  private savedCounts(result: Record<string, unknown>): Record<string, number> {
    const output = isRecord(result.output) ? result.output : null;
    const saved = output && isRecord(output.saved) ? output.saved : null;
    if (!saved) return {};
    const files = Array.isArray(saved.files) ? saved.files.length : 0;
    const skipped = output && Array.isArray(output.skipped) ? output.skipped.length : 0;
    return { savedFiles: files + 1, skippedFiles: skipped, savedBytes: typeof saved.bytes === "number" ? saved.bytes : 0 };
  }

  private awaitIssue(definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): StepResult {
    const request = isRecord(step.output?.request) ? step.output.request : {};
    const result = isRecord(step.output?.result) ? step.output.result : null;
    if (!result) {
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now() && node.type === "issue.get" && isRecord(node.config.save)) {
        // ⚠ A SAVE THAT RAN OUT OF TIME MAY HAVE WRITTEN SOME OF ITS FILES: not "nothing was changed", and not retried by itself
        // (the default folder is new each time, but an explicit one would meet its own files). It writes nothing after this.
        return fail("SAVE_TIMEOUT", SAVE_TIMEOUT_MESSAGE, "never");
      }
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now() && node.type !== "issue.update" && node.type !== "issue.move") {
        // A read changes nothing, so running out of time is a failure the retry setting may act on, not a doubt about the issue.
        return fail("ISSUE_READ_TIMEOUT", "The tracker did not answer in time; nothing was changed", "policy");
      }
      // ⚠ NO ANSWER IS NOT A FAILURE: the tracker may have changed the issue. A person looks.
      if (step.deadlineAt && step.deadlineAt.getTime() <= this.now()) {
        return { kind: "attention", code: "ISSUE_UNCONFIRMED", message: "No answer was recorded; the tracker may or may not have changed the issue" };
      }
      return { kind: "wait", wakeKind: "http", wakeKey: step.dispatchId, deadlineAt: this.waitsUntil(step, issueLimitMs(node)) };
    }
    if (typeof result.code === "string") {
      return fail(result.code, String(result.message ?? result.code), result.retry === "policy" ? "policy" : "never", { ...request, code: result.code, status: result.status ?? null, ...(isRecord(result.detail) ? result.detail : {}) });
    }
    if (result.notSent !== undefined) {
      // What a change answers, empty: the tracker was never asked.
      const key = typeof request.key === "string" ? request.key : "";
      return done("succeeded", { output: { key, url: null, added: [], removed: [], assignee: null, status: null, comment: null, sent: false, wouldSend: result.notSent } });
    }
    const output = isRecord(result.output) ? result.output : {};
    if (node.type === "issue.find") return done("succeeded", { branch: findBranch(output.found), output });
    if (node.type === "issue.move") {
      if (output.reason && !definition.edges.some((edge) => edge.from === node.id && edge.when === "elsewhere")) {
        return fail("ISSUE_ELSEWHERE", "The stage or assignee changed, or another run holds this issue", "never", output);
      }
      return done("succeeded", { branch: output.reason ? "elsewhere" : "moved", output });
    }
    return done("succeeded", { output });
  }

  /**
   * Says what the run's session works on (`docs/CLAIMS.md`), as `pdmux-agent claim` says it
   * from inside one, through the same service, rules and overlap notices.
   *
   * ⚠ A CLAIM IS A SIGNAL, NOT A LOCK. An overlap is the `overlap` branch, never a failure, and
   * the claim is set all the same. Only the run's own organization's claims are compared.
   *
   * ⚠ A SET NEEDS THE RUN'S LEASE ON THE SESSION, and a claim it creates goes with that lease
   * (`WorkClaim.leaseSlotId`): released, expired, the run's end or the session's. A check needs
   * none; a release removes only what the run set, so it needs none either.
   */
  private async claimStep(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const { claims } = this.outward(run, node);
    if (!claims) return fail("CLAIMS_UNAVAILABLE", "This server keeps no work claims");
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const ref: ClaimSessionRef = { hostId: session.hostId, backend: session.backend, sessionKey: session.sessionKey };
    const rendered = await this.claimFields(run, node);
    if (!rendered.ok) return rendered.result;
    const { repo, issue, branch, paths } = rendered.value;
    const audited = (action: string, claim: ClaimView, extra: Record<string, unknown> = {}): void => this.deps.audit({
      action,
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "claim",
      targetId: claim.id,
      metadata: claimAuditMetadata(claim, { hostId: ref.hostId, backend: ref.backend, session: ref.sessionKey, ...extra, via: "workflow", runId: run.id, nodeId: node.id }),
    });
    try {
      if (node.type === "claim.set") {
        const lease = await this.deps.slots.byHolder(session.leaseId, "lease");
        // The definition was parsed before the run took it: the stage is one of `CLAIM_STAGES`.
        const stage = node.config.stage as ClaimStage;
        let result: Awaited<ReturnType<RunClaims["setForRun"]>>;
        try {
          result = await claims.setForRun(run.organizationId, ref, { repo: repo ?? "", issue, branch, paths, stage }, lease?.id ?? null);
        } catch (error) {
          if (!(error instanceof NotSent) || error.wouldSend.kind !== "claim" || error.wouldSend.action !== "set") throw error;
          // ⚠ A DRY RUN SETS NO CLAIM AND TELLS NOBODY. The comparison is a read, so it is made, and the branch is the one
          // the set would have taken; what only a stored claim answers (its id, created, changed, adopted) is empty.
          const would = error.wouldSend;
          const overlaps = await claims.check(run.organizationId, { repo: would.repo, paths: would.paths, asking: ref });
          return done("succeeded", {
            branch: claimBranch(overlaps.length),
            output: {
              claimId: null, repo: would.repo, issue: would.issue, branch: would.branch, paths: would.paths, stage: would.stage,
              created: null, changed: null, adopted: null,
              ...claimOverlapsOutput(overlaps),
              sent: false, wouldSend: would,
            },
          });
        }
        audited("claim.set", result.claim, { created: result.created, adopted: result.adopted });
        const { claim } = result;
        return done("succeeded", {
          branch: claimBranch(result.overlaps.length),
          output: {
            claimId: claim.id, repo: claim.repo, issue: claim.issue, branch: claim.branch, paths: claim.paths, stage: claim.stage,
            created: result.created, changed: result.changed, adopted: result.adopted,
            ...claimOverlapsOutput(result.overlaps),
          },
        });
      }
      if (node.type === "claim.check") {
        if (repo !== null) {
          const overlaps = await claims.check(run.organizationId, { repo, paths, asking: ref });
          return done("succeeded", { branch: claimBranch(overlaps.length), output: { repo, claims: [], ...claimOverlapsOutput(overlaps) } });
        }
        const current = await claims.current(run.organizationId, ref);
        const overlaps = current.flatMap((entry) => entry.overlaps);
        return done("succeeded", {
          branch: claimBranch(overlaps.length),
          output: { repo: null, claims: current.map(({ claim }) => ({ claimId: claim.id, repo: claim.repo, issue: claim.issue, branch: claim.branch, stage: claim.stage })), ...claimOverlapsOutput(overlaps) },
        });
      }
      const lease = await this.deps.slots.byHolder(session.leaseId, "lease");
      let answer: Awaited<ReturnType<RunClaims["releaseForRun"]>>;
      try {
        answer = await claims.releaseForRun(run.organizationId, ref, lease?.id ?? null, repo ?? undefined);
      } catch (error) {
        if (!(error instanceof NotSent) || error.wouldSend.kind !== "claim") throw error;
        // A dry run set no claim, so a release would have released none of the run's; the session's own stay, counted.
        const would = error.wouldSend;
        const current = await claims.current(run.organizationId, ref);
        const kept = current.filter(({ claim }) => repo === null || claimRepoKey(claim.repo) === claimRepoKey(repo)).length;
        return done("succeeded", { output: { released: [], kept, sent: false, wouldSend: would } });
      }
      const { released, kept } = answer;
      for (const claim of released) audited("claim.release", claim);
      return done("succeeded", { output: { released: released.map((claim) => ({ claimId: claim.id, repo: claim.repo })), kept } });
    } catch (error: unknown) {
      if (error instanceof AppException) return fail(error.code, error.message);
      throw error;
    }
  }

  /**
   * Sets the tags this run shows on its session, beside its chip (`RUN_TAG_LIMITS`), replacing the
   * ones it set before; none clears them. They live on the lease row, so they end with the hold.
   *
   * ⚠ A SET NEEDS THE RUN'S LEASE ON THE SESSION: a session the run gave back (`lease.release`), one
   * it lost, or one whose lease ran out has no row to put them on, and the step fails
   * (`TAGS_NO_LEASE`) rather than succeed at showing nothing. It sends nothing to the session (so the
   * automation switch does not stop it), but a dry run holds it back through `outward()` like `claim.set`.
   *
   * ⚠ THE TEXT CAN COME FROM AN ISSUE. It is rendered, cut and stored on the row and kept as the
   * step's output; it is never logged and never audited (the audit entry carries counts).
   */
  private async tagStep(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const session = await this.held(run, definition, node, step);
    if (!session) return fail("SESSION_NOT_PICKED", "The session this step works on was not picked");
    const rendered: string[] = [];
    for (const raw of Array.isArray(node.config.tags) ? node.config.tags : []) {
      if (typeof raw !== "string") continue;
      const text = await this.render(run, raw, "empty");
      if (!text.ok) return text.result;
      rendered.push(text.value);
    }
    const tags = cleanRunTags(rendered);
    const { tags: shown } = this.outward(run, node);
    try {
      if (!(await shown.set(run.organizationId, session.leaseId, run.id, tags))) {
        return fail("TAGS_NO_LEASE", "The run holds no lease on this session now, so there is nothing to tag");
      }
    } catch (error) {
      if (!(error instanceof NotSent) || error.wouldSend.kind !== "tags") throw error;
      // ⚠ A DRY RUN PUTS NO TAG ON A SESSION EVERYONE SEES. The hold is real, so its chip shows (marked as a dry
      // run); the tags are what the step would have set, in its output only. Nothing is audited but the held-back kind.
      return done("succeeded", { output: { tags, sent: false, wouldSend: error.wouldSend } });
    }
    this.deps.audit({
      action: "session.tag",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow-run",
      targetId: run.id,
      metadata: { runId: run.id, nodeId: node.id, hostId: session.hostId, backend: session.backend, tags: tags.length, via: "workflow" },
    });
    return done("succeeded", { output: { tags } });
  }

  /** A claim step's fields, rendered. An empty repository is none; a pattern that renders empty is left out. */
  private async claimFields(run: WorkflowRun, node: WorkflowNode): Promise<
    { ok: true; value: { repo: string | null; issue: string | null; branch: string | null; paths: string[] } } | { ok: false; result: StepResult }
  > {
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled;
    // Not given (the editor drops an emptied field): a check or a release reads the session's claims.
    // ⚠ A TEMPLATE THAT RENDERS BLANK STAYS BLANK. The claim rules refuse a blank repository;
    // made "not given" here, a check would quietly read the session's own claims instead.
    const text = (name: string): string | null => fieldOf(filled.rendered, name) ?? null;
    const paths = filled.rendered.fields.filter((item) => item.field.startsWith("paths.")).map((item) => item.value).filter((value) => value.trim() !== "");
    return { ok: true, value: { repo: text("repo"), issue: text("issue"), branch: text("branch"), paths } };
  }

  private async approval(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const timing = approvalTiming(node.config);
    const limitMs = timing.limitMs;
    const deadline = limitMs === null ? this.deadline(step, node, APPROVAL_TIMEOUT_MS) : (step.deadlineAt ?? new Date((step.startedAt ?? this.date()).getTime() + limitMs));
    const late = deadline.getTime() <= this.now();
    // An answer written just before the time limit, after this look read the step, still counts:
    // `decide` refuses one once the limit has passed, so a fresh read here is the last word.
    const decision = step.decision ?? (late && limitMs !== null ? ((await this.repos.steps.findOne({ where: { id: step.id } }))?.decision ?? null) : null);
    if (decision) {
      const granted = await this.grant(run, definition, node, step, decision);
      if (!granted.ok) return granted.result;
      return done("succeeded", {
        branch: decision.option,
        output: { ...(step.output ?? {}), decision: decision.option, decidedBy: decision.byName, decidedAt: decision.at, ...(granted.value ? { granted: granted.value } : {}) },
      });
    }
    if (late) {
      // ⚠ A STORED APPROVAL WITHOUT A TIME LIMIT FAILS AS IT ALWAYS DID.
      if (limitMs === null) return fail("APPROVAL_TIMEOUT", "Nobody decided before the approval's timeout");
      return this.timedOut(definition, node, step);
    }
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const title = { value: fieldOf(filled.rendered, "title") ?? "" };
    const message = { value: fieldOf(filled.rendered, "message") ?? "" };
    const options = Array.isArray(node.config.options) ? node.config.options : [];
    const localized = { value: localizedOf(filled.rendered) };
    // Which session an answer's grants would go to, so the card can say so before anyone chooses.
    const grantsTo = options.some((option) => optionGrants(option).length > 0) ? await this.grantSession(run, definition, node, step) : null;
    const output: Record<string, unknown> = {
      title: title.value,
      message: message.value,
      options,
      // Its facts, filled once when it opens, and the members it names; neither goes into a notification.
      ...approvalOpening(node.config, await this.context(run), step.output),
      ...(localized.value ? { localized: localized.value } : {}),
      ...(grantsTo ? { grantsTo: grantsTo.view } : {}),
      // The card says "waits until" rather than "expires" for an approval that takes `timeout`.
      ...(limitMs !== null ? { timeLimit: true } : {}),
    };
    const reminded = timing.reminders ? await this.remind(run, step, timing.reminders, deadline, output) : null;
    return {
      kind: "wait",
      wakeKind: "approval",
      wakeKey: run.organizationId,
      deadlineAt: deadline,
      // The next reminder is the step's own wake; none left clears it, so the sweeper does not look every minute.
      ...(reminded ? { wakeAt: reminded.next } : {}),
      output: { ...output, ...(reminded ? { reminders: reminded.record } : {}) },
    };
  }

  /**
   * The time limit passed and nobody answered. ⚠ IT CHOOSES NO ANSWER AND GRANTS NOTHING. The step
   * takes `timeout` where the approval has an edge for it (its own, or a default branch by that
   * name), and otherwise fails with `APPROVAL_TIMED_OUT`, which the run handles as any failure.
   */
  private timedOut(definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): StepResult {
    const output = { ...(step.output ?? {}), timedOut: true };
    if (branchLeaves(definition, node, APPROVAL_TIMEOUT_BRANCH)) return done("succeeded", { branch: APPROVAL_TIMEOUT_BRANCH, output });
    return fail("APPROVAL_TIMED_OUT", "Nobody answered within the approval's time limit, and it has no timeout branch", "never", output);
  }

  /**
   * Sends the approval's next reminder when it is due, and says when the one after is.
   *
   * ⚠ RECORDED BEFORE IT IS SENT, AND ONLY WHILE NOBODY HAS ANSWERED. The count is written to the
   * step on the condition that it has no decision and is still this loop's, so an answer or the
   * run's end that came first sends nothing. One reminder per look at most, and the schedule keeps
   * them apart (`nextApprovalReminder`), so a server back from downtime sends one late reminder.
   */
  private async remind(
    run: WorkflowRun,
    step: WorkflowStep,
    reminders: ApprovalReminders,
    deadline: Date,
    output: Record<string, unknown>,
  ): Promise<{ next: Date | null; record: ApprovalReminderRecord }> {
    const startedAt = (step.startedAt ?? this.date()).getTime();
    let { sent, lastAt } = reminderRecordOf(step.output);
    const due = nextApprovalReminder(reminders, startedAt, sent, lastAt);
    if (due !== null && due <= this.now()) {
      const record: ApprovalReminderRecord = { sent: sent + 1, of: reminders.times, lastAt: this.date().toISOString() };
      const moved = await this.repos.steps.update(
        { id: step.id, status: "running", decision: IsNull() },
        stepPatch({ output: { ...(step.output ?? {}), ...output, reminders: record }, updatedAt: this.date() }),
      );
      if (moved.affected) {
        sent = record.sent;
        lastAt = this.now();
        const reminder: ApprovalReminder = { n: sent, of: reminders.times, waitedMs: this.now() - startedAt };
        this.event((events) => events.reminded(run, { ...step, deadlineAt: deadline }, { ...output, reminders: record }, reminder));
      }
    }
    const next = nextApprovalReminder(reminders, startedAt, sent, lastAt);
    return {
      // None after the wait ends: the time limit decides then.
      next: next !== null && next < deadline.getTime() ? new Date(next) : null,
      record: { sent, of: reminders.times, ...(lastAt !== null ? { lastAt: new Date(lastAt).toISOString() } : {}) },
    };
  }

  /** The session an approval's grants go to: its pick's, while the run holds that lease. */
  private async grantSession(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<{ leaseId: string; view: GrantSessionView } | null> {
    const output = (await this.pickOf(run, definition, node, step))?.output;
    if (!output || typeof output.hostId !== "string" || typeof output.sessionKey !== "string" || typeof output.leaseId !== "string") return null;
    const releases = await this.repos.steps.find({ where: { runId: run.id, nodeType: "lease.release", status: "succeeded" } });
    if (releases.some((release) => release.output?.leaseId === output.leaseId)) return null;
    return {
      leaseId: output.leaseId,
      view: {
        hostId: output.hostId,
        hostLabel: typeof output.hostLabel === "string" ? output.hostLabel : output.hostId,
        backend: output.backend === "native" ? "native" : "tmux",
        sessionKey: output.sessionKey,
        sessionName: typeof output.sessionName === "string" ? output.sessionName : output.sessionKey,
      },
    };
  }

  /**
   * Attaches the chosen answer's grants to the run's lease on the approval's session. A run
   * that holds no lease there at this moment fails the step with `GRANT_NO_LEASE`: an answer
   * that was meant to grant something never goes on as if it had.
   */
  private async grant(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    node: WorkflowNode,
    step: WorkflowStep,
    decision: NonNullable<WorkflowStep["decision"]>,
  ): Promise<{ ok: true; value: GrantedView | null } | { ok: false; result: StepResult }> {
    const options = Array.isArray(step.output?.options) ? (step.output.options as unknown[]) : [];
    const names = optionGrants(options.find((option) => isRecord(option) && option.id === decision.option));
    if (names.length === 0) return { ok: true, value: null };
    const session = await this.grantSession(run, definition, node, step);
    if (!session) return { ok: false, result: fail("GRANT_NO_LEASE", "The run holds no lease on the approval's session now, so the permission was not granted") };
    const attached = await this.deps.slots.attachGrants(session.leaseId, { runId: run.id, names, by: { id: decision.byId, name: decision.byName } });
    if (!attached.ok) return { ok: false, result: fail(attached.code, attached.message) };
    if (attached.added.length > 0) {
      this.deps.audit({
        action: "lease.grant.attached",
        actorId: decision.byId,
        actorName: decision.byName,
        targetType: "workflow-run",
        targetId: run.id,
        metadata: { runId: run.id, stepId: step.id, nodeId: node.id, hostId: session.view.hostId, backend: session.view.backend, session: session.view.sessionKey, grants: attached.added },
      });
      this.changed(run.organizationId);
    }
    return { ok: true, value: { names, session: session.view } };
  }

  private async notify(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep): Promise<StepResult> {
    const { notifier } = this.outward(run, node);
    // Until PodoKit's notifier is wired in, a notify step says so and the run goes on.
    if (!notifier) return done("skipped", { code: "NOTIFIER_UNAVAILABLE", message: "No notifier is configured on this server" });
    const hold = noticeHoldOf(node.config);
    let claim: NoticeClaim | null = null;
    if (hold) {
      const key = await this.render(run, hold.key);
      if (!key.ok) return key.result;
      // ⚠ CUT BY CODE POINTS, never by UTF-16 units: the key is stored, and a lone surrogate would be stored as U+FFFD, so two different keys could become one.
      const cut = cutText(key.value.trim(), NOTIFY_KEY_MAX);
      if (cut.length === 0) return fail("NOTIFY_KEY_EMPTY", "The key rendered to nothing, so there is nothing to hold a notification back by");
      // ⚠ A DRY RUN ONLY READS: what it says is what a real run would do, and the last send does not move.
      claim = await claimNotice(this.repos.notifyMemory, run.workflowId, cut, hold.minutes * 60_000, this.date(), run.dryRun);
      if (claim.kind === "full") return fail("NOTIFY_KEYS_FULL", `This workflow already remembers ${NOTIFY_KEYS_MAX} keys; use fewer different keys or wait for the oldest to expire`);
      // ⚠ COUNTS AND THE FACT ONLY: the key and the message are never logged or audited as text.
      if (claim.kind === "held") {
        return done("succeeded", { output: { held: true, lastSentAt: claim.lastSentAt.toISOString(), heldCount: claim.held, sent: false } });
      }
    }
    const undo = claim?.kind === "send" ? claim.undo : null;
    try {
      const extra = claim?.kind === "send" ? { notify: { held: claim.held } } : {};
      const filled = await this.fields(run, node, undefined, extra);
      if (!filled.ok) {
        await undo?.();
        return filled.result;
      }
      const title = { value: fieldOf(filled.rendered, "title") ?? "" };
      const message = { value: fieldOf(filled.rendered, "message") ?? "" };
      const level = node.config.level === "warning" || node.config.level === "error" ? node.config.level : "info";
      const held = claim?.kind === "send" ? { held: false, heldBefore: claim.held } : {};
      if (claim && !run.dryRun) await this.announceStart(run, definition, step);
      try {
        await notifier.notify({ organizationId: run.organizationId, ownerId: run.ownerId, workflowId: run.workflowId, runId: run.id, nodeId: node.id, title: title.value, message: message.value, level });
      } catch (error: unknown) {
        if (!(error instanceof NotSent)) throw error;
        return done("succeeded", { output: { title: title.value, sent: false, wouldSend: error.wouldSend, ...held } });
      }
      return done("succeeded", { output: { title: title.value, ...sentBody(message.value), ...held } });
    } catch (error: unknown) {
      // ⚠ A FAILED SEND GIVES THE KEY BACK: one bad request must not silence the key for a whole interval.
      await undo?.().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Announces a run's start when its first acting step is a notify step that is about to send: a notify step with a key
   * is not counted as acting until it sends (`run-acts.ts`), so `advance` did not announce the run when it made the step.
   * The path is the same one (`events.run(run, "running")`), and it is taken only when no step before this one acted.
   */
  private async announceStart(run: WorkflowRun, definition: WorkflowDefinition, step: WorkflowStep): Promise<void> {
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    if (hasActed(steps.filter((other) => other.id !== step.id), definition)) return;
    if (await this.startsNow(run)) await this.tellStart(run);
  }

  private async condition(run: WorkflowRun, node: WorkflowNode): Promise<StepResult> {
    const op = String(node.config.op) as ConditionOperator;
    const left = await this.render(run, String(node.config.left ?? ""), op === "exists" ? "empty" : "error");
    if (!left.ok) return left.result;
    const right = typeof node.config.right === "string" ? await this.render(run, node.config.right) : { ok: true as const, value: "" };
    if (!right.ok) return right.result;
    const compared = op === "matches" ? await this.matchPattern(run, { kind: "condition", text: left.value, pattern: right.value }) : compareCondition(left.value, op, right.value);
    if (!compared.ok) return fail(compared.code, compared.message, patternRetry(compared.code));
    return done("succeeded", { branch: compared.value ? "true" : "false", output: { result: compared.value } });
  }

  /**
   * A hand-over: what the person who takes over reads, rendered as an approval's words are, and
   * which steps led here. The run's advance ends the run `handed-over` once this has finished.
   */
  private async handoff(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode): Promise<StepResult> {
    const filled = await this.fields(run, node);
    if (!filled.ok) return filled.result;
    const message = { value: fieldOf(filled.rendered, "message") ?? "" };
    const localized = { value: localizedOf(filled.rendered) };
    const steps = await this.repos.steps.find({ where: { runId: run.id, cleanup: false } });
    const states = new Map<string, StepState>(steps.map((step) => [step.nodeId, { phase: phaseOf(step.status), branch: step.branch }] as const));
    const from = followedEdges(definition, states).filter((edge) => edge.to === node.id).map((edge) => ({ nodeId: edge.from, when: edge.when }));
    return done("succeeded", { output: { message: message.value, ...(localized.value ? { localized: localized.value } : {}), from } });
  }

  /**
   * A repeat group's own step: it starts the group's first pass (in a continued run, the pass
   * after those carried over) and waits; `advanceGroups` moves its passes on and ends it.
   *
   * ⚠ THE MOST PASSES ARE READ AGAIN HERE. A definition is checked when it is saved; a run of
   * one stored before the check existed, or edited since, still runs no more than ten.
   */
  private async repeat(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode): Promise<StepResult> {
    const max = repeatPasses(node.config);
    if (max === null) return fail("REPEAT_MAX_INVALID", `A repeat group runs ${REPEAT_PASSES.min} to ${REPEAT_PASSES.max} passes`);
    const inside = insideOf(definition, node.id);
    const entryId = repeatBody(definition, node.id).entry;
    const entry = definition.nodes.find((candidate) => candidate.id === entryId);
    if (!entry) return fail("REPEAT_ENTRY", "This repeat group has no single step to start a pass at");
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    const rows = steps.filter((row) => inside.has(row.nodeId));
    const last = passOf(rows, inside);
    // A pass every row of which came over from the run this one continues is over: the next starts.
    const started = rows.some((row) => row.pass === last && row.pass > 0 && !row.carriedFromRunId);
    if (started) return { kind: "wait", wakeKind: "group", output: { pass: last, max } };
    if (last >= max) return done("succeeded", { branch: "exhausted", output: { pass: last, max } });
    const created = await this.makeStep(run, entry, last + 1, { yet: hasActed(steps, definition) });
    if (created) await this.wake(created);
    return { kind: "wait", wakeKind: "group", output: { pass: last + 1, max } };
  }

  private delay(node: WorkflowNode, step: WorkflowStep): StepResult {
    const ms = typeof node.config.ms === "number" ? node.config.ms : 0;
    const due = step.wakeAt ?? new Date((step.startedAt ?? this.date()).getTime() + ms);
    if (due.getTime() <= this.now()) return done("succeeded", { output: { waitedMs: ms } });
    return { kind: "wait", wakeKind: "time", wakeAt: due };
  }

  // ---------------------------------------------------------------- applying a result

  /** `begun`: this look took the step out of the queue and no page has heard of it yet. */
  private async apply(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, step: WorkflowStep, look: LookResult, begun: boolean): Promise<void> {
    const came = nothingCame(node, look) ? await this.unanswered(step, look) : look;
    if (!came) return;
    // ⚠ BEFORE A CLEAN-UP'S DOUBT BECOMES A FAILURE BELOW: a command that may run again does so there too.
    const outcome = await this.lostAgain(run, node, step, came);
    if (!outcome) return;
    // Nobody is asked during a clean-up: what would stop a run for a person fails the step.
    const result: LookResult = step.cleanup && outcome.kind === "attention" ? { kind: "done", status: "failed", code: outcome.code, message: outcome.message, ...asItWas(outcome) } : outcome;
    const watchedBefore = step.wakeKind === "session" || step.wakeKind === "pick";
    switch (result.kind) {
      case "done": {
        if (result.status === "failed" && (await this.retry(run, node, step, result))) {
          // The next attempt may be minutes away: the open pages show this one as over now, and not when that one begins.
          this.changed(run.organizationId);
          break;
        }
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running", ...rowAsRead(result) },
          stepPatch({
            status: result.status,
            branch: result.branch ?? null,
            output: result.output ?? step.output ?? null,
            code: result.code ?? null,
            message: result.message ? cutText(result.message, 512) : null,
            finishedAt: this.date(),
            wakeKind: null,
            wakeKey: null,
            updatedAt: this.date(),
          }),
        );
        if (!moved.affected) return this.lookAgain(step, result);
        for (const entry of result.audits ?? []) this.deps.audit(entry);
        // ⚠ A FAILURE THE WORKFLOW GOES ON FROM IS NO NEWS: its author drew where it leads, and what comes after it speaks for itself.
        // One nobody takes is told here, and ends the run, which is told too; in a clean-up, whose end is not told, this is all there is.
        // Nobody is told of a run of one node, here or at its end: the person who pressed the button is looking at it.
        if (result.status === "failed" && !run.onlyNodeId && !failureTaken(definition, node, step.pass)) this.event((events) => events.stepFailed(run, step, result.code ?? null));
        await this.auditLastCall(step);
        await this.letGo(step);
        await (step.cleanup ? this.bumpCleanup(run) : this.bump(run));
        if (result.status === "succeeded") await this.fillOn(run, definition, step).catch((error: unknown) => this.logger.warn(`Start a schedule's next run failed run=${run.id}: ${String(error)}`));
        break;
      }
      case "wait": {
        const first = step.deadlineAt === null && result.deadlineAt;
        // A step's next wake is the earliest of what it waits for now. ⚠ A LATER ONE NEVER MOVES A PENDING
        // WAKE: events re-enter a waiting step often, and a recheck each entry set again would move on
        // with every entry and never come due, with a job queued each time. An earlier one (a judge
        // started after a held question) takes its place and is queued; the old job finds nothing due.
        const due = result.wakeAt && (!step.wakeAt || step.wakeAt.getTime() <= this.now() || result.wakeAt.getTime() < step.wakeAt.getTime());
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running" },
          stepPatch({
            status: "waiting",
            wakeKind: result.wakeKind,
            wakeKey: result.wakeKey ?? null,
            ...(result.hostId !== undefined ? { hostId: result.hostId } : {}),
            deadlineAt: result.deadlineAt ?? step.deadlineAt,
            // An explicit null says there is nothing left to wake for (an approval's last reminder went out).
            wakeAt: result.wakeAt === null ? null : due ? (result.wakeAt ?? null) : step.wakeAt,
            ...(result.output ? { output: result.output } : {}),
            updatedAt: this.date(),
          }),
        );
        if (!moved.affected) return;
        await this.rewakeIfMissed(step);
        // A deadline is queued once, when it is first set; a recheck when the last one came due.
        if (first && result.deadlineAt) await this.wake(step.id, Math.max(1_000, result.deadlineAt.getTime() - this.now()), false);
        if (due && result.wakeAt) await this.wake(step.id, Math.max(1_000, result.wakeAt.getTime() - this.now()), false);
        // An `agent.run` that goes from one wait to another, or from its wait to its job: the open pages say which.
        const host = step.nodeType === "agent.run" && step.output?.heldFor !== result.output?.heldFor;
        // A pick hands its output over only when what it did not take, or why, is not what it was.
        const shown = host || result.output && (result.wakeKind === "pick" || backgroundShownChanged(step.output, result.output) || (resendOf(result.output) && !resendOf(step.output)));
        if (result.wakeKind === "approval" && first) this.event((events) => events.approval(run, { ...step, deadlineAt: result.deadlineAt ?? step.deadlineAt }, result.output ?? null));
        // ⚠ `begun` IS TOLD HERE, NOT WHEN THE STEP IS CLAIMED: one that finds no free place is claimed at every
        // look and goes back in line as it was, and one that waits is looked at again and again.
        if (begun || shown || result.wakeKind === "approval") this.changed(run.organizationId);
        break;
      }
      case "blocked": {
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running" },
          stepPatch({ status: "queued", wakeKind: "slot", wakeKey: result.wakeKey, hostId: result.hostId, ...(result.output ? { output: result.output } : {}), updatedAt: this.date() }),
        );
        if (!moved.affected) break;
        await this.rewakeIfMissed(step);
        await this.freeMeanwhile(run, step, result);
        if (result.output) this.changed(run.organizationId);
        break;
      }
      case "again": {
        // ⚠ QUEUED, NOT ASKED FROM HERE: a pause, a switch turned off, a cancel or authority taken away since stops the next
        // answer as it stops a step. The answers so far are on the row before that, so a restart does not ask for them again.
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running" },
          stepPatch({ status: "queued", dispatchId: null, deadlineAt: null, wakeKind: null, wakeKey: null, output: result.output, updatedAt: this.date() }),
        );
        if (!moved.affected) return;
        // That answer's place among the host's commands is back already, unless the server stopped between the answer and that.
        // ⚠ THAT COMMAND'S, NOT THE STEP'S: another loop may have asked the next question since the line above.
        if (step.dispatchId) await this.wakeSlotWaiters(await this.deps.slots.releaseClaim(step.dispatchId));
        await this.wake(step.id);
        break;
      }
      case "later": {
        // ⚠ THE SAME ATTEMPT, STILL STARTED: `startedAt` stays, so no edit of the run takes the step for one that is ahead. It stands
        // in line as one that waits for its retry does (`waitsForRetry`), and a pause, a cancel and a restart find it there.
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running" },
          stepPatch({ status: "queued", dispatchId: null, deadlineAt: null, wakeKind: null, wakeKey: null, wakeAt: result.at, code: result.code ?? null, message: result.message ? cutText(result.message, 512) : null, output: result.output, updatedAt: this.date() }),
        );
        if (!moved.affected) return;
        // ⚠ THAT COMMAND'S PLACE, NOT THE STEP'S, as after a judge's answer above.
        this.deps.live?.forgetStep(step.id);
        if (step.dispatchId) await this.wakeSlotWaiters(await this.deps.slots.releaseClaim(step.dispatchId));
        await this.wake(step.id, Math.max(1_000, result.at.getTime() - this.now()));
        this.changed(run.organizationId);
        break;
      }
      case "attention": {
        const moved = await this.repos.steps.update(
          { id: step.id, status: "running", ...rowAsRead(result) },
          stepPatch({
            status: "needs-attention",
            code: result.code,
            message: cutText(result.message, 512),
            ...(result.output ? { output: result.output } : {}),
            wakeKind: null,
            wakeKey: null,
            updatedAt: this.date(),
          }),
        );
        if (!moved.affected) return this.lookAgain(step, result);
        for (const entry of result.audits ?? []) this.deps.audit(entry);
        await this.auditLastCall(step);
        await this.letGo(step);
        const paused = await this.repos.runs.update(
          { id: run.id, status: In(["running", "paused"]) },
          { status: "needs-attention", code: result.code, message: cutText(`${node.id}: ${result.message}`, 512), revision: () => '"revision" + 1', updatedAt: this.date() },
        );
        if (paused.affected) {
          this.deps.audit({
            action: "workflow.run.needs-attention",
            actorId: run.ownerId,
            actorName: run.ownerName,
            targetType: "workflow",
            targetId: run.workflowId,
            metadata: { runId: run.id, nodeId: node.id, code: result.code },
          });
          // As of its failure and its end: the person who pressed the button is looking at a run of one node.
          if (!run.onlyNodeId) this.event((events) => events.run(run, "needs-attention", result.code));
        }
        this.changed(run.organizationId);
        break;
      }
    }
    const watchedAfter = result.kind === "wait" && (result.wakeKind === "session" || result.wakeKind === "pick");
    if (watchedBefore || watchedAfter) await this.refreshWatch();
  }

  /**
   * What says that nothing came (`nothingCame`). ⚠ IT IS WRITTEN ONLY WHILE THAT IS SO, whatever becomes
   * of it: a question to a person, a failure, another attempt. The answer can be put on the step until that very
   * moment, and would be written over, or stay there with nobody to read it. Null when it is there already: the step looks again.
   */
  private async unanswered<T extends { asRead?: Date }>(step: WorkflowStep, came: T): Promise<T | null> {
    if (came.asRead) return came;
    const now = await this.repos.steps.findOne({ where: { id: step.id } });
    if (!now) return came;
    const held = { ...came, asRead: now.updatedAt };
    if (!hasAnswer(now) || hasAnswer(step)) return held;
    await this.lookAgain(step, held);
    return null;
  }

  /** What this look came to was not written. When the row had moved since it was read (`asRead`), the step looks again, at what is on it now. */
  private async lookAgain(step: WorkflowStep, { asRead }: { asRead?: Date }): Promise<void> {
    if (!asRead) return;
    const moved = await this.repos.steps.update({ id: step.id, status: "running" }, { status: "waiting", updatedAt: this.date() });
    if (moved.affected) await this.wake(step.id);
  }

  /**
   * A command that may run again when its answer is lost (`retryLost`): tried again as one that never reached the host is, and
   * null when it was put back in line. With no attempt left, what a person is asked about.
   *
   * ⚠ AN ATTEMPT THAT COULD NOT BE SENT DOES NOT SETTLE THE ONE BEFORE IT. When the host stays away until the attempts are used
   * up, the command whose answer was lost may still have run: a person is asked, as if that attempt had been the last.
   */
  private async lostAgain(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, came: LookResult): Promise<LookResult | null> {
    if (came.kind === "attention" && came.again) {
      return (await this.retry(run, node, step, { kind: "done", status: "failed", code: came.code, message: came.message, retry: "auto", ...(came.output ? { output: came.output } : {}), ...asItWas(came) })) ? null : came;
    }
    if (node.type !== "host.exec" || node.config.retryLost !== true || came.kind !== "done" || came.retry !== "auto") return came;
    const output = came.output ?? step.output ?? {};
    if (!lostUnsettled({ run, step }, output)) return came;
    if (await this.retry(run, node, step, came)) return null;
    return { kind: "attention", code: "EXEC_UNCONFIRMED", message: `An earlier attempt lost its answer, and the command could not be sent again: ${came.message ?? came.code ?? ""}`, output };
  }

  /**
   * Puts a failed step back in line when that is safe: always for the codes that say
   * nothing reached the host, and for a definite failure (a command's exit code, a
   * refusal) only when the node asks for retries. Never for an unknown outcome, unless
   * the node says its command may run twice (`lostAgain`).
   *
   * `wakeAt` says when the next attempt is due. Nothing starts the step before that (`waitsForRetry`), and the sweep
   * finds it after that when the delayed job was lost.
   */
  private async retry(run: WorkflowRun, node: WorkflowNode, step: WorkflowStep, result: Extract<StepResult, { kind: "done" }>): Promise<boolean> {
    const policy = result.retry ?? "never";
    if (policy === "never") return false;
    const attempts = node.retry?.attempts ?? (policy === "auto" ? AUTO_RETRY_ATTEMPTS : 0);
    const output = result.output ?? step.output;
    // Those before the command last said "not finished yet" (`retry.pending`), or before a person tried the step again, are behind it.
    const tried = step.attempt - settledAttempts({ run, step }, output);
    if (tried >= attempts) return false;
    const base = node.retry?.delayMs ?? AUTO_RETRY_DELAY_MS;
    const delayMs = Math.min(10 * 60_000, Math.max(1_000, base * 2 ** tried));
    const end = { at: this.date(), startedAt: step.startedAt, code: result.code, message: result.message };
    // ⚠ "auto" SAYS NOTHING REACHED THE HOST: no answer was bad, and those a judge has got so far (`votes`) were paid for.
    const next = (policy === "auto" ? askOnOutput(output, end) : null) ?? nextOutput(node.type, output, end);
    const kept = next && { ...next, ...keptPending(output) };
    const moved = await this.repos.steps.update(
      { id: step.id, status: "running", ...rowAsRead(result) },
      stepPatch({
        status: "queued",
        attempt: step.attempt + 1,
        dispatchId: null,
        output: kept,
        code: result.code ?? null,
        message: result.message ? cutText(result.message, 512) : null,
        wakeKind: null,
        wakeKey: null,
        deadlineAt: null,
        wakeAt: this.date(delayMs),
        startedAt: null,
        updatedAt: this.date(),
      }),
    );
    if (!moved.affected) {
      await this.lookAgain(step, result);
      return true;
    }
    // Nothing answered this attempt, and the next one does not count on with the calls answered alike before it: the last of them is written now.
    if (!lastAlikeCall(kept)) await this.auditLastCall(step);
    await this.letGo(step);
    await this.wake(step.id, delayMs);
    return true;
  }

  /** A wake that arrived while this loop held the step found it `running` and did nothing; look again. */
  private async rewakeIfMissed(step: WorkflowStep): Promise<void> {
    const current = await this.repos.steps.findOne({ where: { id: step.id } });
    if (current && current.wakes !== step.wakes) await this.wake(step.id);
  }

  /** Moves the run's revision on and queues the advance for it. */
  private async bump(run: WorkflowRun): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await this.repos.runs.findOne({ where: { id: run.id } });
      // A paused run's revision moves too, so an edit sees the step settle; its resume advances it.
      if (!current || (current.status !== "running" && current.status !== "paused")) return;
      const moved = await this.repos.runs.update({ id: run.id, status: current.status, revision: current.revision }, { revision: current.revision + 1, updatedAt: this.date() });
      if (moved.affected) {
        this.changed(run.organizationId);
        if (current.status === "running") await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${current.revision + 1}` });
        return;
      }
    }
  }

  /**
   * Ends a step that could not begin, and moves its run or the clean-up on. Told as any failure is (`apply`), unless something goes on
   * from it. ⚠ NOBODY IS TOLD HOW A CLEAN-UP ENDS, so there this is the only word of it.
   */
  private async failUnbegun(run: WorkflowRun, definition: WorkflowDefinition, step: WorkflowStep, code: string, message: string): Promise<void> {
    const ended = await this.closeStep(step, "failed", code, message);
    const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
    if (ended && !run.onlyNodeId && !(node && failureTaken(definition, node, step.pass))) this.event((events) => events.stepFailed(run, step, code));
    await (step.cleanup ? this.bumpCleanup(run) : this.bump(run));
  }

  /** Ends an open step from outside its own look; false when it was not this call that ended it. */
  private async closeStep(step: WorkflowStep, status: WorkflowStepStatus, code: string, message: string): Promise<boolean> {
    // ⚠ NOT BEFORE ITS JOB IS GONE: Claude, or a command that runs detached, would work on in a step that says it was stopped.
    if (JOB_STEPS.includes(step.nodeType) && (await this.agentRuns.close(step, { status, code, message }))) return false;
    const active = { id: step.id, status: In(ACTIVE_STEP as WorkflowStepStatus[]) };
    for (let tries = 1; ; tries++) {
      const now = await this.repos.steps.findOne({ where: active });
      if (!now) return false;
      // ⚠ A COMMAND'S ANSWER THAT THE STEP HAS NOT LOOKED AT YET is what the step leaves, and can come between this read and the write.
      const output = now.nodeType === "host.exec" ? unreadOutput(now.output) : null;
      const moved = await this.repos.steps.update(
        { ...active, ...(now.nodeType === "host.exec" && tries < ANSWER_TRIES ? { updatedAt: now.updatedAt } : {}) },
        stepPatch({ status, code, message, finishedAt: this.date(), wakeKind: null, wakeKey: null, updatedAt: this.date(), ...(output ? { output } : {}) }),
      );
      if (!moved.affected) continue;
      await this.auditLastCall(now);
      await this.letGo(step);
      return true;
    }
  }

  private async decideStartExpired(run: WorkflowRun, step: WorkflowStep): Promise<void> {
    await this.closeStep(step, "failed", "START_APPROVAL_EXPIRED", "Nobody approved the start in time");
    await this.finishRun(run, "cancelled", "START_APPROVAL_EXPIRED", "Nobody approved the start in time");
  }

  /**
   * Closes a run: open steps stop, held slots and sessions go back, the next queued run may start.
   * A run that ended `failed`, `cancelled` or `handed-over` then runs its clean-up, if it has one for that end.
   * `nodeId` is the step whose failure or hand-over ended it, which the clean-up reads as `end.nodeId`.
   */
  private async finishRun(run: WorkflowRun, status: WorkflowRunStatus, code: string | null, message: string | null, revision?: number, nodeId?: string, beforeFirstStep = false): Promise<boolean> {
    const entry = beforeFirstStep ? null : await this.cleanupAfter(run, status);
    const pause = await this.pauseAfter(run, status, message, nodeId);
    // ⚠ THE CLEAN-UP IS MARKED IN THE SAME WRITE AS THE END. A worker that dies between the
    // two would otherwise leave an ended run whose clean-up nobody starts; the sweeper finds
    // a `running` clean-up with nothing in flight and moves it on (`advanceCleanup`).
    const end = (runs: Repository<WorkflowRun>): Promise<UpdateResult> => runs.update(
      { id: run.id, status: In(OPEN_RUN as WorkflowRunStatus[]), ...(revision !== undefined ? { revision } : {}) },
      {
        status,
        code,
        message: message ? cutText(message, 512) : null,
        finishedAt: this.date(),
        updatedAt: this.date(),
        lockWaiting: false,
        ...(revision !== undefined ? { revision: revision + 1 } : {}),
        ...(entry ? { cleanupStatus: "running" as const, cleanupDeadlineAt: this.date(cleanupLimitMs(entry)) } : {}),
      },
    );
    // ⚠ WHATEVER IS WRONG WITH ITS DEFINITION, THE RUN ENDS, and its end is told.
    const definition = run.onlyNodeId ? null : await this.runDefinition(run).then((read) => read.definition, (error: unknown) => {
      this.logger.warn(`Read the failures left run=${run.id} failed: ${String(error)}`);
      return null;
    });
    // ⚠ A WORKFLOW THAT PAUSES ITSELF IS OFF IN THE SAME TRANSACTION. Between the two writes the next run could start:
    // the place is free, and the workflow still on. ⚠ AND THE FAILURES NOBODY WILL TAKE ANY MORE ARE NOTED IN IT: noted before, they would
    // be told of a run that goes on when this end is refused, and after it a server that stops between the two writes would lose them.
    const { moved, off, left, returning } = await this.repos.runs.manager.transaction(async (manager) => {
      const ended = await end(manager.getRepository(this.repos.runs.target));
      if (!ended.affected) return { moved: false, off: null, left: [], returning: false };
      const returning = !run.dryRun && (!definition || canGiveBack(definition)) && await markReturns(manager, run, status, !!entry, this.date());
      if (definition && (status === "succeeded" || status === "handed-over")) await acknowledgeReplies(manager, run, definition, this.date());
      const switched = pause ? await switchOff(manager, run.workflowId, { runId: run.id, reason: pause.reason }, this.date()) : null;
      return { moved: true, off: switched, left: definition ? await this.noteLeft(manager, run, definition) : [], returning };
    });
    if (!moved) return false;
    if (off) await this.pausedItself(run, status, code);
    const steps = await this.repos.steps.find({ where: { runId: run.id } });
    // A dry run's own files go however it ended, after its clean-up when one runs: `removeDryRunFiles` waits for it and `endCleanup`
    // asks again. ⚠ NO KEY: a run that is tried again ends again, and the queue would drop that removal as one it had.
    if (run.dryRunFiles) await this.enqueue(FLOW_SAVED_JOB, { runId: run.id, attempt: 0 }, {});
    // A server that goes down before this line leaves it to the sweep (`sweepSavedFiles`).
    else if (removesSaved(status, steps)) await this.enqueue(FLOW_SAVED_JOB, { runId: run.id, attempt: 0 }, { deduplicationKey: `run:${run.id}:saved:0` });
    for (const step of steps) {
      if (ACTIVE_STEP.includes(step.status)) await this.closeStep(step, "cancelled", "RUN_ENDED", "The run ended before this step finished");
    }
    for (const step of steps) {
      const leaseId = step.nodeType === "session.pick" && step.status === "succeeded" ? step.output?.leaseId : undefined;
      if (typeof leaseId !== "string") continue;
      await this.deps.dispatch.releaseLease(run.organizationId, leaseId).catch(() => undefined);
    }
    // Once its sessions are given back: those it opened itself are ended by a job of their own, which waits for their hosts.
    if (await this.closer?.ended(run, steps).catch(() => true)) await this.enqueue(FLOW_SESSIONS_JOB, { runId: run.id }, {});
    this.deps.audit({
      action: `workflow.run.${status}`,
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow",
      targetId: run.workflowId,
      metadata: { runId: run.id, code },
    });
    // ⚠ WHATEVER GOES WRONG WITH THAT, THE RUN'S OWN END IS STILL TO BE TOLD.
    await this.tellDropped(run, left).catch((error: unknown) => this.logger.warn(`Tell the failures left run=${run.id} failed: ${String(error)}`));
    // A run that only looked was never announced, so its success is not news either.
    const acted = status !== "succeeded" || (await this.acted(run, steps));
    // One that switched the workflow off is, whatever it did.
    if ((acted || off) && !run.onlyNodeId) this.event((events) => events.run(run, status, code, off !== null));
    if (!acted) await this.classQuiet(run, steps);
    this.changed(run.organizationId);
    await this.refreshWatch();
    // ⚠ ANNOUNCED FIRST, CLEANED UP AFTER. The end's notice goes out as for any run; the
    // clean-up neither delays it nor sends one of its own. Its sessions are free by now: after a hand-over the person has
    // theirs at once, and the clean-up, which holds no session kind, types into none of them.
    if (entry || returning) {
      const output = await this.endOf(run.id, { status, code, message, nodeId: nodeId ?? null });
      if (returning) await this.tryReturns(run.id, output);
      else if (entry) await this.startCleanup(run, entry, output);
    }
    await this.wakeQueuedRuns(run);
    for (const name of off ?? []) await this.wakeGroup(run.organizationId, name);
    if (run.lockGroup) await this.wakeGroup(run.organizationId, run.lockGroup);
    return true;
  }

  /** A dry run's save is over. When the run ended meanwhile, what it wrote since may be there after the removal: it is removed again. */
  private async savedAfterEnd(runId: string): Promise<void> {
    const ended = await this.repos.runs.update({ id: runId, status: In(FINAL_RUN as WorkflowRunStatus[]), cleanupStatus: Not("running"), dryRunFiles: Not(IsNull()) }, { dryRunFiles: "kept" });
    if (ended.affected) await this.enqueue(FLOW_SAVED_JOB, { runId, attempt: 0, over: true }, {});
  }

  /**
   * One try at removing the folder a dry run saved its issue files to, on every host it saved to. `over`: no save of the run
   * is still writing. `away` collects the hosts that did not answer, so that one pass asks each of them once.
   */
  private async removeDryRunFiles(run: WorkflowRun, files: HostFileRemover | null, over = false, away: Set<string> = new Set()): Promise<string[]> {
    if (run.dryRunFiles !== "kept" || !FINAL_RUN.includes(run.status) || run.cleanupStatus === "running") return [];
    const steps = await this.repos.steps.find({ where: { runId: run.id, nodeType: "issue.get" } });
    const hosts = [...new Set(steps.flatMap((step) => (step.hostId !== null ? [step.hostId] : [])))];
    if (!files || (!over && stillWriting(steps, this.now()))) return hosts;
    const left: string[] = [];
    for (const hostId of hosts) {
      if (!away.has(hostId) && (await removeDryRunFolder(files, run.organizationId, hostId, run.id))) continue;
      away.add(hostId);
      left.push(hostId);
    }
    if (left.length > 0) return left;
    // Not when a person opened the run again meanwhile: it may be writing.
    await this.repos.runs.update({ id: run.id, status: In(FINAL_RUN as WorkflowRunStatus[]), dryRunFiles: "kept" }, { dryRunFiles: "removed" });
    this.changed(run.organizationId);
    return [];
  }

  /**
   * Dry runs that ended with their files still on a host: the host was away, or this server went down before it removed
   * them. A bounded page each time, going on where the last one stopped, so hosts that stay away do not hold up the rest.
   */
  private async sweepDryRunFiles(): Promise<void> {
    if (!(await this.deps.flags.workflows())) return;
    const runs = await this.repos.runs.find({
      where: { dryRunFiles: "kept", status: In(FINAL_RUN as WorkflowRunStatus[]), cleanupStatus: Not("running"), id: MoreThan(this.dryFilesAfter) },
      order: { id: "ASC" },
      take: DRY_FILES_SLICE,
    });
    this.dryFilesAfter = runs.length < DRY_FILES_SLICE ? NO_RUN : (runs.at(-1)?.id ?? NO_RUN);
    const away = new Set<string>();
    for (const run of runs) await this.removeDryRunFiles(run, this.deps.savedFiles ?? null, false, away);
  }

  /** Runs that succeeded and whose saved files nobody removes (`SavedFilesLook`). ⚠ NOT `enqueue`, which hides a queue that refused. */
  private async sweepSavedFiles(): Promise<void> {
    if (!(await this.deps.flags.workflows())) return;
    await this.savedLook.next(this.now(), (runId, attempt) => this.deps.queue.enqueue(FLOW_SAVED_JOB, { runId, attempt }, { deduplicationKey: `run:${runId}:saved:${attempt}` }));
  }

  /** The last try at the files of dry runs whose rows are about to go. What is left after it stays on the host, which the log says. */
  async leaveDryRunFiles(where: FindOptionsWhere<WorkflowRun>): Promise<void> {
    const files = (await this.deps.flags.workflows()) ? (this.deps.savedFiles ?? null) : null;
    const away = new Set<string>();
    for (const run of await this.repos.runs.find({ where: { ...where, dryRunFiles: "kept" }, take: 500 })) {
      const left = await this.removeDryRunFiles(run, files, true, away);
      // ⚠ IDS ONLY: what the files are named after is the tracker's.
      if (left.length > 0) this.logger.warn(`A dry run's issue files were left on a host run=${run.id} host=${left.join(",")}`);
    }
  }

  /**
   * One try at removing what a run that succeeded saved with `keep: "untilSucceeded"`, and the next try when a host was away.
   * While workflows are switched off on this server nothing on a host is touched: that try counts as one that did not finish.
   */
  async removeSaved(payload: unknown): Promise<void> {
    if (!isRecord(payload) || typeof payload.runId !== "string" || typeof payload.attempt !== "number") return;
    const { runId, attempt } = payload;
    const run = await this.repos.runs.findOne({ where: { id: runId } });
    if (!run) return;
    const files = (await this.deps.flags.workflows()) ? (this.deps.savedFiles ?? null) : null;
    if (run.dryRunFiles) {
      // The sweeper tries again (`sweepDryRunFiles`).
      await this.removeDryRunFiles(run, files, payload.over === true);
      return;
    }
    const next = await removeSavedOf(this.repos, files, run, attempt, (entry) => this.deps.audit(entry));
    if (next !== null) await this.enqueue(FLOW_SAVED_JOB, { runId, attempt: attempt + 1 }, { delayMs: next, deduplicationKey: `run:${runId}:saved:${attempt + 1}` });
    this.changed(run.organizationId);
  }

  /**
   * Ends the sessions a run opened, as far as that can be done now (`SessionCloser`). While workflows are off on this server, none.
   * `at`: the sweep that asked. One that waited until the next sweep is left to that one, so that slow hosts do not pile them up.
   */
  async settleSessions(payload: unknown): Promise<void> {
    if (!isRecord(payload) || typeof payload.runId !== "string" || !(await this.deps.flags.workflows())) return;
    if (typeof payload.at === "number" && payload.at + SWEEP_MS < this.now()) return;
    await this.closer?.settle(payload.runId);
  }

  /** Why this end switches the run's workflow off, when its own version's `pauseOn` names it; null when it does not. */
  private async pauseAfter(run: WorkflowRun, status: WorkflowRunStatus, message: string | null, nodeId?: string): Promise<{ reason: string | null } | null> {
    const definition = await this.runDefinition(run).then((read) => read.definition, () => null);
    if (!definition?.pauseOn) return null;
    // Read again, as `cleanupAfter` does: the caller's row may be from before the run started.
    const current = await this.repos.runs.findOne({ where: { id: run.id }, select: { id: true, startedAt: true, dryRun: true } });
    if (!current || !pausesAfter(current, definition, status)) return null;
    const handed = status === "handed-over" && nodeId !== undefined ? await this.repos.steps.findOne({ where: { runId: run.id, nodeId, status: "succeeded" } }) : null;
    return { reason: pauseReason(definition, { status, message, nodeId, handedOver: handed?.output?.message }) };
  }

  /** After a run's end switched its workflow off: its schedule is taken down, and the audit log says which run did it. */
  private async pausedItself(run: WorkflowRun, status: WorkflowRunStatus, code: string | null): Promise<void> {
    // A schedule left behind does nothing: `fireSchedule` reads whether the workflow is on.
    await this.applySchedule({ id: run.workflowId, enabled: false, triggerType: "" }, null).catch((error: unknown) => {
      this.logger.warn(`Take down a paused workflow's schedule failed workflow=${run.workflowId}: ${String(error)}`);
    });
    // ⚠ NEVER THE REASON: it can quote a host.
    this.deps.audit({ action: "workflow.pause", actorId: run.ownerId, actorName: run.ownerName, targetType: "workflow", targetId: run.workflowId, metadata: { runId: run.id, status, code } });
  }

  /** After a person switched a workflow on or off: its runs that may start now are woken, and the lines that moved. */
  async switched(workflow: Pick<Workflow, "id" | "organizationId">, groups: readonly string[]): Promise<void> {
    for (const run of await wakeable(this.repos.runs).andWhere("run.workflowId = :workflowId", { workflowId: workflow.id }).take(200).getMany()) await this.wakeRun(run);
    for (const name of groups) await this.wakeGroup(workflow.organizationId, name);
    this.changed(workflow.organizationId);
  }

  // ---------------------------------------------------------------- clean-up

  /**
   * The clean-up entry a run that ends `status` runs, or `null`. A run that never started (refused
   * at its start approval, cancelled in the queue) did nothing to clean up; a definition that
   * cannot be read runs none.
   */
  private async cleanupAfter(run: WorkflowRun, status: WorkflowRunStatus): Promise<WorkflowNode | null> {
    if (status === "succeeded") return null;
    // A run of one node did nothing a clean-up is there to undo, and the clean-up is other nodes.
    if (run.onlyNodeId) return null;
    // Read again: the caller's row may be from before the run started.
    const current = await this.repos.runs.findOne({ where: { id: run.id }, select: { id: true, startedAt: true } });
    if (!current?.startedAt) return null;
    try {
      const entry = cleanupEntryOf((await this.runDefinition(run)).definition);
      return entry && cleanupRunsAfter(entry, status) ? entry : null;
    } catch {
      return null;
    }
  }

  /**
   * How a run ended, as its clean-up's entry records it. A hand-over leaves no message on the run: what it told the person is on
   * its step, which is read here, and so is which step it was when the caller does not know.
   */
  private async endOf(runId: string, end: { status: WorkflowRunStatus; code: string | null; message: string | null; nodeId: string | null }): Promise<Record<string, unknown>> {
    if (end.status !== "handed-over") return cleanupEntryOutput(end);
    const handed = (await this.repos.steps.find({ where: { runId, nodeType: HANDOFF_TYPE, status: "succeeded" } })).find((step) => step.carriedFromRunId === null);
    const told = handed?.output?.message;
    return cleanupEntryOutput({ ...end, message: typeof told === "string" ? told : null, nodeId: end.nodeId ?? handed?.nodeId ?? null });
  }

  /** Close any remaining host work first. A null deadline means clean-up still awaits the first return attempt. */
  private async tryReturns(runId: string, output?: Record<string, unknown>): Promise<void> {
    const run = await this.repos.runs.findOneBy({ id: runId });
    if (!run || !FINAL_RUN.includes(run.status)) return;
    const active = await this.repos.steps.findBy({ runId, cleanup: false, status: In(ACTIVE_STEP) });
    if (active.length) {
      // The worker may have stopped just after recording the end, before closing a waiting approval.
      if (output || !run.finishedAt || run.finishedAt.getTime() > this.now() - MISSED_WAKE_MS) return;
      for (const step of active) await this.closeStep(step, "cancelled", "RUN_ENDED", "The run ended before this step finished");
      if (await this.repos.steps.countBy({ runId, cleanup: false, status: In(ACTIVE_STEP) })) return;
    }
    const { definition } = await this.runDefinition(run);
    const deadline = this.now() + RETURN_BUDGET;
    for (const row of await this.returns.due(runId)) await this.returns.send(run, definition, row, deadline);
    if (run.cleanupStatus !== "running" || run.cleanupDeadlineAt !== null) return;
    const giveBack = await this.returns.forCleanup(run);
    const entry = cleanupEntryOf(definition);
    if (giveBack === null || !entry) return;
    const began = await this.repos.runs.update({ id: runId, cleanupStatus: "running", cleanupDeadlineAt: IsNull() }, {
      cleanupDeadlineAt: this.date(cleanupLimitMs(entry)), updatedAt: this.date(),
    });
    if (began.affected) {
      const end = output ?? await this.endOf(run.id, { status: run.status, code: run.code, message: run.message, nodeId: null });
      await this.startCleanup(run, entry, { ...end, giveBack });
    }
  }

  /** Records how the run ended on the clean-up's entry step, and queues the clean-up and its time limit. */
  private async startCleanup(run: WorkflowRun, entry: WorkflowNode, end: Record<string, unknown>): Promise<void> {
    const output = { ...end, giveBackReason: await this.returns.reason(run, end.giveBack) };
    await this.insertStep(run, entry, { status: "succeeded", cleanup: true, startedAt: this.date(), finishedAt: this.date(), output });
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id, cleanup: true }, { deduplicationKey: `run:${run.id}:cleanup:start` });
    await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id, cleanup: true }, { delayMs: cleanupLimitMs(entry) + 1_000, deduplicationKey: `run:${run.id}:cleanup:deadline` });
  }

  /**
   * What a clean-up does next, as `advance` does for the run: its own graph from its entry,
   * its own steps. It ends `failed` on a failure no edge handles, `succeeded` when nothing is
   * left, `timed-out` past its deadline. The run's status is never touched.
   */
  private async advanceCleanup(runId: string): Promise<void> {
    const run = await this.repos.runs.findOne({ where: { id: runId } });
    if (!run || run.cleanupStatus !== "running") return;
    if (run.cleanupDeadlineAt === null) {
      await this.tryReturns(runId);
      return;
    }
    if (await this.cleanupOver(runId)) {
      await this.endCleanup(run, "timed-out");
      return;
    }
    // A job the run started is being stopped: what cleans up after it waits until it is gone (`AgentRunJobs.close`, 45 s at most).
    if (await this.repos.steps.count({ where: { runId, cleanup: false, nodeType: In([...JOB_STEPS]), status: In(ACTIVE_STEP as WorkflowStepStatus[]) } })) return;
    const { definition } = await this.runDefinition(run);
    const entry = cleanupEntryOf(definition);
    if (!entry) {
      await this.endCleanup(run, "failed");
      return;
    }
    // The entry step is written when the run ends; a worker that died before writing it left
    // the clean-up marked, and this writes it. Which step's failure ended the run is lost then; a hand-over's step is not.
    if (!await this.repos.steps.existsBy({ runId, nodeId: entry.id, cleanup: true })) {
      const giveBack = canGiveBack(definition) ? await this.returns.forCleanup(run) : "";
      if (giveBack === null) return;
      const end = await this.endOf(run.id, { status: run.status, code: run.code, message: run.message, nodeId: null });
      await this.insertStep(run, entry, {
        status: "succeeded", cleanup: true, startedAt: this.date(), finishedAt: this.date(),
        output: { ...end, giveBack, giveBackReason: await this.returns.reason(run, giveBack) },
      });
    }
    const steps = await this.repos.steps.find({ where: { runId, cleanup: true } });
    const states = new Map<string, StepState>();
    for (const step of steps) states.set(step.nodeId, { phase: phaseOf(step.status), branch: step.branch });
    const frontier = workflowFrontier(cleanupGraph(definition), states);
    if (frontier.unhandled.length > 0) {
      await this.endCleanup(run, "failed");
      return;
    }
    for (const nodeId of frontier.ready) {
      const node = definition.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) continue;
      const created = await this.insertStep(run, node, { status: "queued", cleanup: true });
      if (created) await this.wake(created);
    }
    if (frontier.complete) await this.endCleanup(run, "succeeded");
  }

  /**
   * Whether a running clean-up is past its time limit. The limit stands still while the organization's automation is paused,
   * which holds the clean-up's steps as it holds every run's: since when it stands is kept on the entry step (`pause-stand.ts`),
   * and the first look after the pause moves the limit on by that time. A pause of the run itself never reaches its clean-up.
   *
   * ⚠ THE ENTRY IS READ BEFORE THE RUN, and both change in one transaction: read the other way round, a limit of before a
   * pause could be judged with a mark that is already gone, and end a clean-up that has its time left.
   */
  private async cleanupOver(runId: string): Promise<boolean> {
    const entry = await this.repos.steps.findOne({ where: { runId, cleanup: true, nodeType: CLEANUP_ENTRY_TYPE } });
    const run = await this.repos.runs.findOne({ where: { id: runId } });
    if (!run || run.cleanupStatus !== "running") return false;
    if ((await this.deps.settings.resolve(run.organizationId)).automationPaused) {
      const output = entry && stands(entry.output, this.now());
      if (output) await this.repos.steps.update({ id: entry.id, updatedAt: entry.updatedAt }, stepPatch({ output, updatedAt: this.date() }));
      return false;
    }
    const next = entry && goesOn(entry.output, run.cleanupDeadlineAt, this.now());
    if (next) {
      await this.repos.runs.manager.transaction(async (manager) => {
        const moved = await manager.getRepository(this.repos.steps.target).update({ id: entry.id, updatedAt: entry.updatedAt }, stepPatch({ output: next.output, updatedAt: this.date() }));
        if (moved.affected) await manager.getRepository(this.repos.runs.target).update({ id: runId, cleanupStatus: "running" }, { cleanupDeadlineAt: next.deadlineAt, updatedAt: this.date() });
      });
    }
    const limit = next ? next.deadlineAt : run.cleanupDeadlineAt;
    return limit !== null && limit.getTime() <= this.now();
  }

  /** The limits of the organization's running clean-ups stand still from here on, or go on. */
  private async lookAtCleanups(organizationId: string): Promise<void> {
    for (const run of await this.repos.runs.find({ where: { organizationId, cleanupStatus: "running" }, select: { id: true }, take: 1_000 })) await this.cleanupOver(run.id);
  }

  /** Moves the run's revision on and queues the clean-up's advance for it, as `bump` does for a running run. */
  private async bumpCleanup(run: WorkflowRun): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await this.repos.runs.findOne({ where: { id: run.id } });
      if (!current || current.cleanupStatus !== "running") return;
      const moved = await this.repos.runs.update({ id: run.id, cleanupStatus: "running", revision: current.revision }, { revision: current.revision + 1, updatedAt: this.date() });
      if (moved.affected) {
        this.changed(run.organizationId);
        await this.enqueue(FLOW_ADVANCE_JOB, { runId: run.id, cleanup: true }, { deduplicationKey: `run:${run.id}:cleanup:rev:${current.revision + 1}` });
        return;
      }
    }
  }

  /**
   * Ends a running clean-up as `outcome`: its open steps stop, its slots go back, and the run's
   * place under its limits is free. `false` when it was not running.
   */
  private async endCleanup(run: Pick<WorkflowRun, "id" | "organizationId" | "ownerId" | "ownerName" | "workflowId" | "lockGroup">, outcome: Exclude<WorkflowCleanupStatus, "none" | "running">): Promise<boolean> {
    const moved = await this.repos.runs.manager.transaction(async (manager) => {
      const result = await manager.getRepository(this.repos.runs.target).update({ id: run.id, cleanupStatus: "running" }, { cleanupStatus: outcome, revision: () => '"revision" + 1', updatedAt: this.date() });
      if (result.affected) await releaseReturned(manager, run, this.date());
      return result;
    });
    if (!moved.affected) return false;
    const closing = CLEANUP_CLOSE[outcome];
    const current = await this.repos.runs.findOne({ where: { id: run.id } });
    for (const step of await this.repos.steps.find({ where: { runId: run.id, cleanup: true, status: In(ACTIVE_STEP as WorkflowStepStatus[]) } })) {
      await this.closeStep(step, "cancelled", closing.code, closing.message);
      // A clean-up that ran out of time is a problem to look at; the step it cut short says so.
      if (outcome === "timed-out" && current) this.event((events) => events.stepFailed(current, step, closing.code));
    }
    if (current?.dryRunFiles) await this.enqueue(FLOW_SAVED_JOB, { runId: run.id, attempt: 0 }, {});
    this.deps.audit({
      action: "workflow.run.cleanup",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow",
      targetId: run.workflowId,
      metadata: { runId: run.id, outcome },
    });
    this.changed(run.organizationId);
    await this.refreshWatch();
    await this.wakeNext(run);
    return true;
  }

  /** A person stops a running clean-up. Its open steps are cancelled; what they already sent stays sent. */
  async stopCleanup(run: WorkflowRun): Promise<WorkflowRun> {
    if (!(await this.endCleanup(run, "cancelled"))) {
      throw new AppException("CLEANUP_NOT_RUNNING", "This run has no clean-up running", 409, { cleanupStatus: run.cleanupStatus });
    }
    return this.repos.runs.findOneOrFail({ where: { id: run.id } });
  }

  /**
   * The oldest run waiting for room in each workflow of the owner, and in the run's own. Not one in a lock group's
   * line: it waits for the group, and `wakeGroup` wakes it.
   *
   * ⚠ ONE PER WORKFLOW, NOT THE OLDEST OF ALL: that one may wait behind a paused run of its own workflow, and
   * waking it alone left the run that could start to the minute's sweep. None a workflow that is off holds: enough of
   * those would fill the read, here and in the sweep, and nothing else would be woken.
   */
  private async wakeQueuedRuns(run: Pick<WorkflowRun, "ownerId" | "workflowId">): Promise<void> {
    const waiting = await wakeable(this.repos.runs).andWhere("(run.ownerId = :ownerId OR run.workflowId = :workflowId)", { ownerId: run.ownerId, workflowId: run.workflowId }).take(200).getMany();
    const woken = new Set<string>();
    for (const next of waiting) {
      if (woken.has(next.workflowId)) continue;
      woken.add(next.workflowId);
      await this.wakeRun(next);
    }
  }

  /** An ended run let go of its place: who waited for it looks again. */
  private async wakeNext(run: Pick<WorkflowRun, "organizationId" | "ownerId" | "workflowId" | "lockGroup">): Promise<void> {
    await this.wakeQueuedRuns(run);
    if (run.lockGroup) await this.wakeGroup(run.organizationId, run.lockGroup);
  }

  private async wakeRun(run: Pick<WorkflowRun, "id" | "revision">): Promise<void> {
    const moved = await this.repos.runs.update({ id: run.id, status: "queued", revision: run.revision }, { revision: run.revision + 1, updatedAt: this.date() });
    if (moved.affected) await this.enqueue(FLOW_START_JOB, { runId: run.id }, { deduplicationKey: `run:${run.id}:rev:${run.revision + 1}` });
  }

  // ---------------------------------------------------------------- waking

  /**
   * Stores that a run that has just ended only checked (`runOnlyChecked`), so the lists can leave it out and the sweep can keep it
   * for less time. Read from the database again for what a person did to it: the row in hand may be from before.
   */
  private async classQuiet(run: WorkflowRun, steps: WorkflowStep[]): Promise<void> {
    try {
      const fresh = await this.repos.runs.findOne({ where: { id: run.id }, select: { id: true, status: true, trigger: true, dryRun: true, changes: true, subjectKey: true } });
      if (!fresh) return;
      const { definition } = await this.runDefinition(run);
      if (runOnlyChecked(fresh, steps, definition)) await this.repos.runs.update({ id: run.id }, { checkOnly: true });
    } catch {
      // Not classed: the run stays an ordinary one, which is shown and kept as before.
    }
  }

  /** Whether any of a run's own steps acted (not one it carried over); a definition that cannot be read counts as acted. */
  private async acted(run: WorkflowRun, steps: WorkflowStep[]): Promise<boolean> {
    try {
      const { definition } = await this.runDefinition(run);
      return hasActed(steps, definition);
    } catch {
      return true;
    }
  }

  private async insertStep(run: Pick<WorkflowRun, "id" | "organizationId">, node: WorkflowNode, fields: Partial<WorkflowStep>): Promise<string | null> {
    const id = randomUUID();
    try {
      await this.repos.steps.insert(stepPatch({
        id,
        runId: run.id,
        organizationId: run.organizationId,
        nodeId: node.id,
        nodeType: node.type,
        status: "queued",
        attempt: 0,
        wakes: 0,
        branch: null,
        output: null,
        code: null,
        message: null,
        hostId: null,
        wakeKind: null,
        wakeKey: null,
        deadlineAt: null,
        wakeAt: null,
        dispatchId: null,
        decision: null,
        carriedFromRunId: null,
        cleanup: false,
        pass: 0,
        startedAt: null,
        finishedAt: null,
        // Stamped here: slot waiters go in this order, and SQLite's default is whole seconds.
        createdAt: this.date(),
        updatedAt: this.date(),
        ...fields,
      }));
      return id;
    } catch {
      // Already created by an earlier advance of the same run.
      return null;
    }
  }

  /**
   * Asks for a look at a step. `wakes` moves first with a conditional write, so two
   * wakers racing for one step enqueue one job between them and each job has a key of
   * its own (`step:<id>:try:<n>`). `place`: woken for one of these places (`passPlaceOn`).
   */
  private async wake(stepId: string, delayMs = 0, touch = true, place?: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const step = await this.repos.steps.findOne({ where: { id: stepId } });
      if (!step) return;
      // ⚠ ALWAYS WRITE `updatedAt`. Left out, TypeORM stamps the database's clock, and a
      // deadline queued for later would read as a step somebody just looked at.
      const moved = await this.repos.steps.update({ id: stepId, wakes: step.wakes }, { wakes: step.wakes + 1, updatedAt: touch ? this.date() : step.updatedAt });
      if (!moved.affected) continue;
      await this.enqueue(FLOW_STEP_JOB, { stepId, ...(place ? { place } : {}) }, { ...(delayMs > 0 ? { delayMs } : {}), deduplicationKey: `step:${stepId}:try:${step.wakes + 1}` });
      return;
    }
  }

  private async enqueue(name: string, payload: unknown, options: { delayMs?: number; deduplicationKey?: string }): Promise<void> {
    try {
      await this.deps.queue.enqueue(name, payload, options);
    } catch (error: unknown) {
      // The sweeper finds what this lost within a minute.
      this.logger.warn(`Enqueue workflow job failed name=${name}: ${String(error)}`);
    }
  }

  /** For each place on a host that came free, a command's or a job's, the oldest step in line for one looks. */
  private async wakeSlotWaiters(resources: string[]): Promise<void> {
    for (const resource of resources) {
      const family = resource.replace(/#[0-9]+$/, "");
      if (family !== resource) await this.wakeNextInLine(family);
    }
  }

  /**
   * A step that was woken for one of the places `family` has looked. ⚠ IT NEED NOT HAVE TAKEN ONE: its run is paused, the host is too
   * busy for it, an earlier job holds it back, it failed or is gone. Nobody can say that before the look, so after it, while a place is
   * free, the next in line is woken, which would wait for the sweep else. Two that came free at once are given out this way too.
   *
   * ⚠ ALWAYS TO THE ONE BEHIND, never back to the front: so it ends at the end of the line, also when nobody there can go. Who passed it on
   * keeps its place in the line, and is the first to be woken again.
   */
  private async passPlaceOn(stepId: string, family: string): Promise<void> {
    if (!(await this.deps.slots.anyFree(placesOf(family)))) return;
    const from = await this.repos.steps.findOne({ where: { id: stepId }, select: { id: true, createdAt: true } });
    await this.wakeNextInLine(family, from);
  }

  /**
   * A step has just gone back in line. ⚠ WHAT IT WAITS FOR CAN HAVE GONE AWAY WHILE IT WAS STILL `running`: whoever looked through the
   * line then did not find it there, and nobody looks again before the sweep. So it is asked once more from the line: a place that is free
   * now is offered to the front of it, as ever, and an earlier job that is gone holds this step no longer. ⚠ NOTHING IS WOKEN WHILE THE ANSWER
   * IS STILL NO, so a full host costs one read for each step that goes back.
   */
  private async freeMeanwhile(run: WorkflowRun, step: WorkflowStep, { wakeKey, hostId }: { wakeKey: string; hostId: string }): Promise<void> {
    if (wakeKey !== jobHostKey(hostId)) {
      if (await this.deps.slots.anyFree(placesOf(wakeKey))) await this.wakeNextInLine(wakeKey);
    } else if (!(await this.agentRuns.earlier(hostId, run.workflowId))) await this.wake(step.id);
  }

  /**
   * Wakes the oldest step in line for one of the places `family`, or the oldest behind the step `from`. The order is made here and not by
   * the database: one keeps a time finer than it is read, so that a step could stand behind itself.
   */
  private async wakeNextInLine(family: string, from: PlaceInLine | null = null): Promise<void> {
    const line: PlaceInLine[] = await this.repos.steps.find({ where: { status: "queued", wakeKind: "slot", wakeKey: family }, select: { id: true, createdAt: true } });
    const next = line.filter((step) => !from || inOrder(from, step) < 0).sort(inOrder)[0];
    if (next) await this.wake(next.id, 0, true, family);
  }

  /** A session dispatch reached its outcome: the step that sent it looks again. */
  async noteDispatch(row: SessionDispatch): Promise<void> {
    if (row.via !== "flow") return;
    const step = await this.repos.steps.findOne({ where: { dispatchId: row.id } });
    if (step) await this.wake(step.id);
  }

  /**
   * A host said for the first time when the session a run holds was created, as after an update of its agent: the run's pick
   * keeps it where it had none, and never another time over one. ⚠ ON THE PICK AND NOT ONLY ON THE LEASE: the lease goes with
   * its session, and what the run looks at or takes back afterwards is told by its pick.
   */
  async noteLeaseTime({ leaseId, runId, createdAt }: LeaseTime): Promise<void> {
    const pick = pickOfLease(await this.repos.steps.find({ where: { runId, nodeType: "session.pick" } }), leaseId);
    if (!pick?.output || typeof pick.output.sessionCreatedAt === "number") return;
    await this.repos.steps.update({ id: pick.id }, stepPatch({ output: { ...pick.output, sessionCreatedAt: createdAt }, updatedAt: this.date() }));
  }

  /**
   * A host reported in, or its sessions' automation, its credentials or its AI CLIs changed. Steps waiting on that
   * host's sessions, and picks waiting in its organization, look again — no polling.
   */
  async noteHostEvent(event: unknown): Promise<void> {
    if (!isRecord(event) || typeof event.hostId !== "string") return;
    if (event.type === "host.removed") await this.agentRuns.removed(event.hostId);
    if (event.type !== "host.heartbeat" && event.type !== "host.automation-changed" && event.type !== "host.credentials-changed" && event.type !== "host.ai-clis-changed") return;
    if (this.watchedHosts.size === 0 && this.watchedOrgs.size === 0) return;
    const hostId = event.hostId;
    if (event.type === "host.heartbeat" && this.watchedHosts.has(hostId)) await this.wakeWaiting("session", hostId);
    if (this.watchedOrgs.size > 0) {
      const organizationId = await this.organizationOf(hostId);
      if (organizationId && this.watchedOrgs.has(organizationId)) {
        if (event.type === "host.heartbeat") await this.closer?.reported(organizationId, hostId).catch(() => undefined);
        await this.wakeWaiting("pick", organizationId);
      }
    }
  }

  private async organizationOf(hostId: string): Promise<string | null> {
    const cached = this.hostOrgs.get(hostId);
    if (cached && this.now() - cached.at < 60_000) return cached.organizationId;
    const host = await this.deps.hosts.getById(hostId);
    if (!host) return null;
    if (this.hostOrgs.size > 1024) this.hostOrgs.clear();
    this.hostOrgs.set(hostId, { organizationId: host.organizationId, at: this.now() });
    return host.organizationId;
  }

  private async wakeWaiting(kind: WorkflowWakeKind, key: string): Promise<void> {
    // A command that an earlier job holds back stands in line under its host's key (`launchDetached`).
    const inLine = kind === "job" ? [{ status: "queued" as const, wakeKind: "slot" as const, wakeKey: key }] : [];
    const steps = await this.repos.steps.find({ where: [{ status: "waiting", wakeKind: kind, wakeKey: key }, ...inLine], order: { createdAt: "ASC" }, take: 50 });
    for (const step of steps) await this.wake(step.id, 0, false);
  }

  /** Which hosts and organizations have steps waiting on them, so other heartbeats cost nothing. */
  async refreshWatch(): Promise<void> {
    const rows = await this.repos.steps.find({ where: { status: "waiting", wakeKind: In(["session", "pick"]) }, select: { wakeKind: true, wakeKey: true }, take: 1_000 });
    this.watchedHosts = new Set(rows.filter((row) => row.wakeKind === "session" && row.wakeKey).map((row) => row.wakeKey as string));
    this.watchedOrgs = new Set(rows.filter((row) => row.wakeKind === "pick" && row.wakeKey).map((row) => row.wakeKey as string));
  }

  // ---------------------------------------------------------------- schedules and the sweeper

  /** Puts a schedule trigger on the queue's schedule, or takes it off. Rejects a cron the queue refuses. */
  async applySchedule(workflow: Pick<Workflow, "id" | "enabled" | "triggerType">, definition: WorkflowDefinition | null): Promise<void> {
    const id = `${FLOW_START_JOB}:${workflow.id}`;
    const trigger = definition ? triggerOf(definition) : null;
    if (!workflow.enabled || workflow.triggerType !== "trigger.schedule" || trigger?.type !== "trigger.schedule" || typeof trigger.config.cron !== "string") {
      await this.deps.queue.unschedule(id);
      return;
    }
    await this.deps.queue.schedule(id, FLOW_START_JOB, { workflowId: workflow.id, scheduled: true }, {
      cron: trigger.config.cron,
      ...(typeof trigger.config.timezone === "string" ? { timezone: trigger.config.timezone } : {}),
    });
  }

  /** At start-up: the queue's schedules for every enabled schedule trigger. */
  async restoreSchedules(): Promise<void> {
    const workflows = await this.repos.workflows.find({ where: { enabled: true, triggerType: "trigger.schedule" } });
    for (const workflow of workflows) {
      const version = await this.repos.versions.findOne({ where: { workflowId: workflow.id, version: workflow.currentVersion } });
      if (!version) continue;
      try {
        await this.applySchedule(workflow, (await this.definitionOf(version.id)).definition);
      } catch (error: unknown) {
        this.logger.warn(`Restore workflow schedule failed workflow=${workflow.id}: ${String(error)}`);
      }
    }
  }

  /** The minute schedule: lost wakeups, loops that died holding a step, leases, old runs. */
  /** A move whose reply was lost can be observed again. It cannot safely be sent again. */
  private async reconcileIssueMoves(now: number): Promise<void> {
    const manager = this.repos.runs.manager;
    const pending = await manager.find(WorkflowIssueMove, {
      where: { status: "sending", stepId: Not(IsNull()), createdAt: LessThan(new Date(now - 60_000)) },
      order: { createdAt: "ASC" }, take: 25,
    });
    for (const move of pending) {
      if (!move.runId || !move.stepId) continue;
      try {
        const step = await this.repos.steps.findOneBy({ id: move.stepId, runId: move.runId });
        if (!step || (step.deadlineAt && step.deadlineAt.getTime() > now)) continue;
        const run = await this.repos.runs.findOneBy({ id: move.runId, workflowId: move.workflowId, organizationId: move.organizationId });
        if (!run || run.dryRun || !tierAtLeast(await this.deps.authority.ceilingFor(run.ownerId, run.organizationId), "operate")) continue;
        const { definition } = await this.runDefinition(run);
        const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
        if (node?.type !== "issue.move" || !definition.issues?.stages) continue;
        const connection = await this.deps.connections?.resolve(run.organizationId, String(node.config.connection));
        if (!connection) continue;
        const client = this.outward(run, node).tracker(connection, requestLimitMs(node), now + issueLimitMs(node), { ...systemClock, now: () => this.now() });
        if (!client) continue;
        const moves = new IssueMoves(manager, () => this.now(), run, definition.issues.stages, client);
        await moves.confirm(move, await moves.read(move.subjectKey), null, step.cleanup);
      } catch {
        this.logger.warn(`Could not read back issue move ${move.id}; the next sweep will try again`);
      }
    }
  }

  async sweep(): Promise<void> {
    const now = this.now();
    const stale = new Date(now - MISSED_WAKE_MS);
    // ⚠ A STEP THAT WAITS FOR ITS RETRY LOST NOTHING (`waitsForRetry`, said in SQL). Left out of the read, not skipped
    // after it: enough of them would fill the read, and a step that did lose its wake would not be found.
    const queued = await this.repos.steps.find({
      where: [
        { status: "queued", updatedAt: LessThan(stale), wakeAt: IsNull() },
        { status: "queued", updatedAt: LessThan(stale), wakeAt: LessThanOrEqual(new Date(now)) },
        { status: "queued", updatedAt: LessThan(stale), wakeKind: Not(IsNull()) },
      ],
      order: { createdAt: "ASC" },
      take: 500,
    });
    // ⚠ ALSO OF A RUN THAT HAS ENDED SINCE: late is better than never. Together, so that a port that hangs holds the sweep up once.
    await Promise.all((await this.repos.runs.find({ where: { startDueAt: LessThan(stale), startToldAt: IsNull() }, take: 100 })).map((run) => this.tellLateStart(run)));
    for (const step of queued) await this.wake(step.id);
    for (const step of await this.repos.steps.find({ where: { status: "failed", wakeKind: FAILURE_UNTOLD, updatedAt: LessThan(stale) }, relations: { run: true }, take: 100 })) {
      const mine = await this.repos.steps.update({ id: step.id, wakeKind: FAILURE_UNTOLD, updatedAt: LessThan(stale) }, { updatedAt: this.date() });
      if (mine.affected && step.run) await this.tellDropped(step.run, [step]);
    }
    const overdue = new Date(now - 30_000);
    const waiting = await this.repos.steps.find({
      where: [
        { status: "waiting", deadlineAt: LessThan(overdue) },
        { status: "waiting", wakeAt: LessThan(overdue) },
        { status: "waiting", wakeKind: In(["session", "pick", "dispatch", "exec", "job", "http"]), updatedAt: LessThan(new Date(now - WATCHED_WAIT_MS)) },
      ],
      take: 500,
    });
    for (const step of waiting) await this.wake(step.id);
    for (const step of await this.repos.steps.find({ where: { status: "running", updatedAt: LessThan(new Date(now - STALE_RUNNING_MS)) }, take: 100 })) {
      // The loop that held it died. What it sent is recorded on the step, so the next look decides.
      const back: WorkflowStepStatus = step.dispatchId || step.wakeKind ? "waiting" : "queued";
      const moved = await this.repos.steps.update({ id: step.id, status: "running", wakes: step.wakes }, { status: back, updatedAt: this.date() });
      if (moved.affected) await this.wake(step.id);
    }
    await this.reconcileIssueMoves(now);
    await this.agentRuns.sweep();
    for (const runId of new Set((await this.returns.due()).map((row) => row.claimRunId))) {
      if (runId) await this.tryReturns(runId).catch(() => this.logger.warn(`Return a workflow issue failed run=${runId}`));
    }
    await this.sweepGroups();
    const draining = (await this.drain()).on;
    // One that was made, or approved, while the drain was being turned on.
    if (draining) await this.letGoOfSessions();
    const startable = draining ? [] : await wakeable(this.repos.runs).andWhere("run.updatedAt < :stale", { stale }).take(100).getMany();
    for (const run of startable) await this.wakeRun(run);
    // A running run with nothing in flight lost its advance: move it on.
    for (const run of await this.repos.runs.find({ where: { status: "running", updatedAt: LessThan(stale) }, take: 100 })) {
      // A repeat group waits for its steps; it is not in flight itself.
      const active = await this.repos.steps.count({ where: { runId: run.id, status: In(ACTIVE_STEP as WorkflowStepStatus[]), nodeType: Not(REPEAT_TYPE) } });
      if (active === 0) await this.bump(run);
    }
    // A clean-up past its time limit ends; one with nothing in flight lost its advance (a
    // worker died) and moves on. Its steps came back above, as any step does.
    for (const run of await this.repos.runs.find({ where: { cleanupStatus: "running" }, take: 100 })) {
      if (await this.cleanupOver(run.id)) {
        await this.endCleanup(run, "timed-out");
        continue;
      }
      if (run.updatedAt.getTime() >= stale.getTime()) continue;
      const active = await this.repos.steps.count({ where: { runId: run.id, cleanup: true, status: In(ACTIVE_STEP as WorkflowStepStatus[]) } });
      if (active === 0) await this.bumpCleanup(run);
    }
    if (!this.schedulesRestored) {
      // At start-up the database may not be there yet; the first sweep that finds it puts schedules back.
      await this.restoreSchedules();
      this.schedulesRestored = true;
    }
    // Sessions an open run holds stay held until it ends: paused, or waiting on a person, too.
    const picks = await this.repos.steps.find({ where: { nodeType: "session.pick", status: "succeeded", run: { status: In(HOLDING_RUN as WorkflowRunStatus[]) } }, relations: { run: true }, take: 500 });
    for (const pick of picks) {
      const leaseId = pick.output?.leaseId;
      if (typeof leaseId !== "string") continue;
      await this.deps.dispatch.renewLease(pick.organizationId, leaseId, LEASE_TTL_MS).catch(() => undefined);
    }
    const old = { status: In(FINAL_RUN as WorkflowRunStatus[]), finishedAt: LessThan(new Date(now - RETENTION_MS)), id: noOpenedSession() };
    await this.leaveDryRunFiles(old);
    const kept = await expireRuns(this.repos.runs, old, now);
    if (kept) this.logger.warn(`Retain expired runs because issue memory is full or busy count=${kept}`);
    await sweepNoticeMemory(this.repos.notifyMemory, now);
    await sweepCostMarks(this.repos.steps.manager, now);
    await this.sweepQuietRuns(now);
    await this.refreshWatch();
    await this.sweepSavedFiles();
    // ⚠ ANOTHER KEY EACH MINUTE: the desktop app's queue keeps the key of a job that is done, and would take none by the same again.
    for (const runId of (await this.closer?.due()) ?? []) await this.enqueue(FLOW_SESSIONS_JOB, { runId, at: this.now() }, { deduplicationKey: `run:${runId}:sessions:${Math.floor(now / SWEEP_MS)}` });
    // Last: a host that does not answer takes its time.
    await this.sweepDryRunFiles();
  }

  /**
   * Removes the runs that only checked once they are older than the organization's own setting
   * (`workflowQuietRunRetentionDays`, a day by default, at most thirty).
   *
   * ⚠ THE NEWEST CHECK-ONLY RUN OF EACH WORKFLOW STAYS, however old: a workflow that checks and finds nothing
   * is otherwise a workflow with no runs at all, and its row could not say when it last checked. (The ordinary
   * thirty-day sweep still takes it when nothing has checked for a month.)
   *
   * ⚠ ONE ORGANIZATION AT A TIME, with that organization's cutoff in the query. A read of "some 500 old check-only runs" across all
   * organizations starved: rows that were old but inside their own organization's setting came back on every sweep, and the
   * rest never got a turn. Each pass takes a bounded slice in the oldest-first order, so one sweep stays small.
   */
  private async sweepQuietRuns(now: number): Promise<void> {
    const dayAgo = new Date(now - DAY_MS);
    // The shortest setting is a day: nothing younger is looked at, so a sweep with nothing old costs one read.
    const orgs = await this.repos.runs
      .createQueryBuilder("r")
      .select("r.organizationId", "organizationId")
      .distinct(true)
      .where("r.checkOnly = :quiet AND r.finishedAt < :dayAgo", { quiet: true, dayAgo })
      .getRawMany<{ organizationId: string }>();
    for (const { organizationId } of orgs) {
      const days = (await this.deps.settings.resolve(organizationId)).workflowQuietRunRetentionDays;
      const cutoff = new Date(now - days * DAY_MS);
      for (let pass = 0; pass < QUIET_SWEEP_PASSES; pass += 1) {
        const stale = await this.repos.runs
          .createQueryBuilder("r")
          .select("r.id")
          .where("r.organizationId = :organizationId AND r.checkOnly = :quiet AND r.finishedAt < :cutoff", { organizationId, quiet: true, cutoff })
          .andWhere((qb) => {
            const newest = qb.subQuery().select("k.id").from(this.repos.runs.target, "k").where("k.organizationId = :organizationId AND k.checkOnly = :quiet")
              .andWhere((inner) => `k.finishedAt = ${inner.subQuery().select("MAX(m.finishedAt)").from(this.repos.runs.target, "m").where("m.workflowId = k.workflowId AND m.checkOnly = :quiet").getQuery()}`);
            return `r.id NOT IN ${newest.getQuery()}`;
          })
          .orderBy("r.finishedAt", "ASC")
          .limit(QUIET_SWEEP_SLICE)
          .getMany();
        if (stale.length === 0) break;
        const kept = await expireRuns(this.repos.runs, { id: In(stale.map((run) => run.id)), checkOnly: true, finishedAt: LessThan(cutoff) }, now);
        if (kept) break;
        if (stale.length < QUIET_SWEEP_SLICE) break;
      }
    }
  }

  private caller(run: WorkflowRun): { id: string; name: string; via: "flow" } {
    return { id: run.ownerId, name: run.ownerName, via: "flow" };
  }
}

/**
 * Every step's state, for the run's frontier. It reads only the run's own nodes (a group is one
 * node there, `outerGraph`), whose rows are all pass 0, so the passes inside a group never reach it.
 */
function ownStates(steps: readonly WorkflowStep[], except?: string): Map<string, StepState> {
  const states = new Map<string, StepState>();
  for (const step of steps) if (step.nodeId !== except) states.set(step.nodeId, { phase: phaseOf(step.status), branch: step.branch });
  return states;
}

/** The steps whose failure nobody took (`failuresDropped`): of a repeat group's pass `pass` that came to `end`, or of the run's own graph (`group` null). */
function droppedIn(definition: WorkflowDefinition, group: WorkflowNode | null, steps: readonly WorkflowStep[], pass: number, end: RepeatEnd | null): WorkflowStep[] {
  const states = group ? passStates(steps, insideOf(definition, group.id), pass) : ownStates(steps);
  const ids = new Set(failuresDropped(definition, group?.id ?? null, states, pass, end));
  return steps.filter((step) => step.pass === pass && step.status === "failed" && !step.cleanup && !step.carriedFromRunId && ids.has(step.nodeId));
}

/** The steps of a repeat group's pass, as `repeatFrontier` reads them. */
function passStates(steps: readonly WorkflowStep[], inside: ReadonlySet<string>, pass: number, except?: string): Map<string, StepState> {
  const states = new Map<string, StepState>();
  for (const step of steps) if (step.pass === pass && inside.has(step.nodeId) && step.nodeId !== except) states.set(step.nodeId, { phase: phaseOf(step.status), branch: step.branch });
  return states;
}

/**
 * Lets the clock go on between two audit rows of one answer: the log lists its rows by the millisecond they were written in, and those
 * of one millisecond in no order. ⚠ HELD, NOT AWAITED, so that nothing else writes a row in between; and not for long, for a clock
 * that is set back meanwhile.
 */
function passMillisecond(): void {
  const from = Date.now();
  for (let tries = 0; tries < 5 && Date.now() <= from; tries++) Bun.sleepSync(1);
}

/** The node ids inside repeat group `groupId`. */
function insideOf(definition: WorkflowDefinition, groupId: string): Set<string> {
  return new Set(definition.nodes.filter((node) => node.group === groupId).map((node) => node.id));
}

/** The pass a group is on: the highest any of its steps ran in, 0 before its first. */
function passOf(steps: readonly WorkflowStep[], inside: ReadonlySet<string>): number {
  return steps.reduce((most, step) => (step.pass > 0 && inside.has(step.nodeId) ? Math.max(most, step.pass) : most), 0);
}

/** The session an approval's grants go to, as the run's record names it. */
export interface GrantSessionView {
  hostId: string;
  hostLabel: string;
  backend: "native" | "tmux";
  sessionKey: string;
  sessionName: string;
}

/** What a decided approval granted, kept on its step's output for the run's record. */
export interface GrantedView {
  names: string[];
  session: GrantSessionView;
}

/**
 * How a command's answer is read when the caller that sent it is gone (`takeExecResult`), from the node that sent it: a judge
 * reads its verdict, a judge answering a CLI's question (`questions`) its decision, a command with outcomes its first line.
 */
/**
 * Whether a step of `node` holds a command's id in its `dispatchId` now: a command, a judge, or a task or a wait while its
 * question judge asks (as `execReading` reads them). ⚠ AN agent.prompt, agent.stop OR A TASK'S PROMPT KEEPS ITS SESSION
 * DISPATCH'S ID IN THE SAME COLUMN: a "command result" an agent sends with that id is no command's, and taking it would
 * write a command's output over the step's.
 */
function sendsCommands(node: WorkflowNode, output: Record<string, unknown> | null): boolean {
  if (node.type === "host.exec" || node.type === "agent.judge") return true;
  return (node.type === "agent.wait" || node.type === TASK_TYPE) && deskState(output).ask !== null && isRecord(node.config.questions);
}

/** The answers the author of a judge wrote. */
function judgeChoices(config: Record<string, unknown>): JudgeChoice[] {
  return (Array.isArray(config.choices) ? config.choices : []) as JudgeChoice[];
}

/** What a judge runs, and how its answer is read: the AI on its `output` where it chose one by name, which sees the text alone, else its own settings. */
function judgeCommand(node: WorkflowNode, output: Record<string, unknown> | null, ids: readonly string[]): { command: string; args: string[]; verdictOf?: typeof readVerdict } {
  const { config } = node;
  const ai = config.ai === undefined ? null : pickedAiOf(output);
  if (ai?.program === CODEX) return { ...codexJudgeExec(ai.model, ai.effort, commandLimitMs(node)), verdictOf: readCodexVerdict };
  if (ai) return { command: JUDGE_DEFAULT_COMMAND, args: [...judgeArgs(ids, ai.model ?? undefined, ai.effort ?? undefined), ...JUDGE_SEALED], verdictOf: readSealedVerdict };
  return { command: typeof config.command === "string" ? config.command : JUDGE_DEFAULT_COMMAND, args: judgeArgs(ids, typeof config.model === "string" ? config.model : undefined) };
}

function execReading(node: WorkflowNode, output: Record<string, unknown> | null): ExecReading & { command: string; argCount: number } {
  if (node.type === "agent.judge") {
    const ids = choosesHost(node.config) ? (keptOffer(output).offered ?? []).map(({ hostId }) => hostId) : judgeChoices(node.config).map((choice) => choice.id);
    const { command, args, verdictOf } = judgeCommand(node, output, ids);
    return { command, argCount: args.length, judge: ids, verdictOf };
  }
  const ask = deskState(output).ask;
  if (ask && isRecord(node.config.questions)) {
    const model = typeof node.config.questions.model === "string" ? node.config.questions.model : null;
    const exec = judgeExec(ask, model, 0);
    return { command: exec.command, argCount: exec.args.length, read: (result) => readDecision(result, ask) };
  }
  return { command: String(node.config.command), argCount: Array.isArray(node.config.args) ? node.config.args.length : 0, ...(execOutcomes(node.config).length > 0 ? { line: true } : {}), report: node.config.report === true, ...(node.retry?.pending ? { pending: node.retry.pending } : {}) };
}
