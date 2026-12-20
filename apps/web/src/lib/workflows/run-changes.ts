/**
 * What a person may change in a run, and what people have changed, as the run view reads it.
 *
 * ⚠ THE API DECIDES; THIS ONLY HIDES BUTTONS IT WOULD REFUSE. Which step is still ahead
 * and which one stopped the run are the engine's rules (`stepHasStarted`, the frontier's
 * `unhandled`), imported from `@pdmux/core` rather than restated, so a button shown here is
 * one the API takes at the revision the screen read.
 */
import { isTriggerType, RUN_EDIT_CHANGEABLE, workflowFrontier, type RunEditNode, type StepState, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { sessionFromOutput, TIMELINE_LIMIT, type RunSession } from "./run-model";
import type { WorkflowRunChange, WorkflowRunView, WorkflowStepView } from "./types";

type Copy = Messages["workflows"];

/** Runs a person may still change the rest of. */
const EDITABLE_RUN = new Set(["pending", "queued", "running", "paused", "needs-attention"]);

/** The nodes a person may still change: every step the run has not taken, never the trigger. */
export function editableNodes(run: Pick<WorkflowRunView, "status" | "onlyNodeId">, definition: WorkflowDefinition | null, steps: readonly WorkflowStepView[]): Set<string> {
  // A run of one node has no step ahead, whatever its graph shows.
  if (!definition || run.onlyNodeId || !EDITABLE_RUN.has(run.status)) return new Set();
  const started = new Set(steps.filter((step) => step.started).map((step) => step.nodeId));
  return new Set(definition.nodes.filter((node) => !isTriggerType(node.type) && !started.has(node.id)).map((node) => node.id));
}

/**
 * A step as an edit sends it: its type and what an edit may set. ⚠ NOT THE WHOLE STEP: the API refuses a
 * body that names what an edit never changes, so a step sent with its repeat group could not be saved at all.
 */
export function editedStep(node: WorkflowNode): RunEditNode & { type: string } {
  const set = RUN_EDIT_CHANGEABLE.flatMap((key) => (node[key] === undefined ? [] : [[key, node[key]] as const]));
  return { type: node.type, config: node.config, ...Object.fromEntries(set) };
}

/** The nodes a person touched, for the mark on the graph: a step edited, put in, tried again or passed over. */
export function changedNodes(changes: readonly WorkflowRunChange[]): Set<string> {
  const out = new Set<string>();
  for (const change of changes) {
    if (change.action === "insert" && change.newNodeId) out.add(change.newNodeId);
    // A word about the session a pick holds changes nothing of that step.
    else if (change.action !== "delete" && change.action !== "insert" && change.action !== "acknowledge" && change.nodeId) out.add(change.nodeId);
  }
  return out;
}

function phaseOf(status: string): StepState["phase"] {
  if (status === "succeeded" || status === "skipped") return status;
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "needs-attention") return "paused";
  return "active";
}

/** Each node's state for the frontier, by its latest step. */
export function stepStatesOf(steps: readonly WorkflowStepView[]): Map<string, StepState> {
  return new Map(steps.map((step) => [step.nodeId, { phase: phaseOf(step.status), branch: step.branch }] as const));
}

/**
 * The step a person may try again or pass over: the one that needs attention, or the
 * failure that ended the run when no other branch was cut off with it. Null otherwise.
 */
export function recoverableStep(run: Pick<WorkflowRunView, "status" | "cleanup" | "onlyNodeId">, definition: WorkflowDefinition | null, steps: readonly WorkflowStepView[]): WorkflowStepView | null {
  if (run.status === "needs-attention") return steps.find((step) => step.status === "needs-attention") ?? null;
  if (run.status !== "failed" || !definition || steps.some((step) => step.code === "RUN_ENDED")) return null;
  // Its clean-up ran after the end: trying the step again in place would follow undone work (CLEANUP_RAN).
  if ((run.cleanup?.status ?? "none") !== "none") return null;
  // In a run of one node no edge could have handled the failure.
  if (run.onlyNodeId) return steps.find((step) => step.status === "failed" && step.nodeId === run.onlyNodeId) ?? null;
  const unhandled = new Set(workflowFrontier(definition, stepStatesOf(steps)).unhandled);
  return steps.find((step) => step.status === "failed" && unhandled.has(step.nodeId)) ?? null;
}

export type TimelineEvent = { kind: "step"; at: string; step: WorkflowStepView } | { kind: "change"; at: string; change: WorkflowRunChange };

/** Steps and people's changes in the order they happened, the newest `limit`, with the rest counted. */
export function timelineEvents(steps: readonly WorkflowStepView[], changes: readonly WorkflowRunChange[], limit = TIMELINE_LIMIT): { entries: TimelineEvent[]; dropped: number } {
  // ⚠ A continued run's carried steps are made with the run, so they are older than the trigger
  // that started it. The path reads trigger, what was carried (in the order it ran), then what
  // this run did: a carried step is placed at its trigger's instant, behind it.
  const startedAt = steps.filter((step) => step.nodeType.startsWith("trigger.")).map((step) => Date.parse(step.createdAt)).sort((a, b) => a - b)[0];
  const place = (step: WorkflowStepView): number => (step.carriedFromRunId && startedAt !== undefined ? startedAt : Date.parse(step.createdAt));
  const rank = (event: TimelineEvent): number => (event.kind === "step" ? (event.step.nodeType.startsWith("trigger.") ? 0 : event.step.carriedFromRunId ? 1 : 2) : 2);
  const all: TimelineEvent[] = [
    ...steps.map((step): TimelineEvent => ({ kind: "step", at: step.createdAt, step })),
    ...changes.map((change): TimelineEvent => ({ kind: "change", at: change.at, change })),
  ];
  const timeOf = (event: TimelineEvent): number => (event.kind === "step" ? place(event.step) : Date.parse(event.at));
  // Stable: a change and the step it made at the same instant keep their own order.
  const sorted = all.map((event, index) => ({ event, index })).sort((a, b) => timeOf(a.event) - timeOf(b.event) || rank(a.event) - rank(b.event) || a.index - b.index).map(({ event }) => event);
  const dropped = Math.max(0, sorted.length - limit);
  return { entries: sorted.slice(dropped), dropped };
}

/** The catalogue's sentence for a change (`runView.changes`). */
function changeWords(change: WorkflowRunChange, unconfirmed: number): string {
  if (change.action === "insert") return change.position === "before" ? "insertBefore" : "insertAfter";
  if (change.action === "skip" && change.branch) return "skipTo";
  if (change.action === "cancel" && unconfirmed > 0) return "cancelUnconfirmed";
  return change.action;
}

/**
 * One change in words: who did what to which step, the way they chose when they skipped one, and which pass and attempt
 * of the step it was. The setting names, never their values. `branchOf` words a branch as the step's lines do.
 */
export function changeText(change: WorkflowRunChange, titleOf: (nodeId: string) => string, copy: Copy, branchOf: (nodeId: string, branch: string) => string = (_nodeId, branch) => branch): string {
  const words = copy.runView.changes as Record<string, string>;
  // An interrupt handed to the agent and not answered within the bound may still stop a turn:
  // said apart, so "stopped 0 of 2" is not read as "nothing reached the sessions".
  const unconfirmed = change.interrupts?.filter((entry) => entry.outcome === "SENT_UNCONFIRMED").length ?? 0;
  const template = words[changeWords(change, unconfirmed)];
  // The server counts as a step does, 0 for the first attempt, and says it of a retry: the attempt that one began.
  const attempt = change.attempt === undefined ? null : change.attempt + 1;
  const which = [...((change.pass ?? 0) > 0 ? [fmt(copy.runView.passLabel, { pass: change.pass ?? 0 })] : []), ...(attempt === null ? [] : [fmt(copy.runView.attemptOf, { attempt })])];
  const said = fmt(template ?? change.action, {
    name: change.byName,
    node: change.nodeId ? titleOf(change.nodeId) : "",
    added: change.newNodeId ? titleOf(change.newNodeId) : "",
    sessions: change.interrupts?.length ?? 0,
    stopped: change.interrupts?.filter((entry) => entry.outcome === "ok").length ?? 0,
    unconfirmed,
    ahead: change.aheadRunIds?.length ?? 0,
    branch: change.nodeId && change.branch ? branchOf(change.nodeId, change.branch) : "",
  });
  // The dot stays with the word before it: a line never begins with one.
  return [said, ...which].join("\u00a0· ");
}

/**
 * Why a stop's interrupt did not stop the coding CLI in a session. Each reason is one
 * sentence in the catalogue (`runView.interrupts`), so the screen never shows the code.
 */
export type InterruptMiss =
  | "engine"
  | "agent"
  | "offline"
  | "automationOff"
  | "taken"
  | "late"
  | "unconfirmed"
  | "noEffect"
  | "unclear"
  | "failed"
  | "gone"
  | "noCli";

/**
 * The outcomes the engine records for an interrupt (`interruptOne` in the API's workflow
 * engine): its own (`TIMEOUT`, `SENT_UNCONFIRMED`, `AGENT_TOO_OLD`, `HOST_OFFLINE`), the
 * dispatch gate's refusals, and the agent's dispatch result codes. An outcome not listed
 * here (a dispatch status, a code added later) reads as `failed`: nothing says it stopped.
 */
const INTERRUPT_MISSES: Readonly<Record<string, InterruptMiss>> = {
  // The session's engine predates the stop key (an agent updated under a live session).
  SESSION_ENGINE_UPDATE_REQUIRED: "engine",
  AGENT_TOO_OLD: "agent",
  HOST_DISPATCH_UNSUPPORTED: "agent",
  KEY_UNKNOWN: "agent",
  DISPATCH_UNSUPPORTED: "agent",
  HOST_OFFLINE: "offline",
  HOST_DISABLED: "offline",
  HOST_NOT_FOUND: "offline",
  SESSION_AUTOMATION_OFF: "automationOff",
  AUTOMATION_DISABLED: "automationOff",
  AUTOMATION_PAUSED: "automationOff",
  DISPATCH_DISABLED: "automationOff",
  SESSION_LEASED: "taken",
  TIMEOUT: "late",
  SENT_UNCONFIRMED: "unconfirmed",
  INTERRUPT_NO_EFFECT: "noEffect",
  NOT_READY: "unclear",
  SESSION_NOT_FOUND: "gone",
  NOT_AI_CLI: "noCli",
};

/** Misses with no turn left to stop: said, but nothing for a person to do. */
const NOTHING_TO_STOP: ReadonlySet<InterruptMiss> = new Set(["gone", "noCli"]);

/** What an interrupt's outcome says about the session: null when the CLI's turn stopped. */
export function interruptMiss(outcome: string): InterruptMiss | null {
  if (outcome === "ok") return null;
  return INTERRUPT_MISSES[outcome] ?? "failed";
}

/** One session a stop did not stop, in words. */
export interface InterruptNotice {
  hostId: string;
  sessionKey: string;
  /** The session as the run's pick recorded it, so a person can open it; null if no pick names it. */
  session: RunSession | null;
  outcome: string;
  miss: InterruptMiss;
  /** The CLI may still be working there, and a person should look. */
  needsHand: boolean;
  text: string;
}

/**
 * Every session a person's stop tried to interrupt and did not stop, each in one sentence:
 * which session, that its coding CLI may still be working, and what to do about it. The
 * session is named as the run's `session.pick` recorded it; without one, by its key.
 *
 * ⚠ A CANCEL ANSWERS BEFORE ITS INTERRUPTS DO. They are recorded on the run as a change
 * when each session answered (up to the engine's bound), and the page re-reads the run on
 * the fleet stream's `workflows.changed`, so this is read from the run, not the cancel's response.
 */
export function interruptNotices(changes: readonly WorkflowRunChange[], steps: readonly WorkflowStepView[], copy: Copy): InterruptNotice[] {
  const words = copy.runView.interrupts as Record<InterruptMiss | "where", string>;
  const picked = steps.flatMap((step) => (step.nodeType === "session.pick" ? (sessionFromOutput(step.output) ?? []) : []));
  const out: InterruptNotice[] = [];
  for (const change of changes) {
    for (const entry of change.interrupts ?? []) {
      const miss = interruptMiss(entry.outcome);
      if (!miss) continue;
      const session = picked.findLast((candidate) => candidate.hostId === entry.hostId && candidate.sessionKey === entry.sessionKey) ?? null;
      const where = session ? fmt(words.where, { session: session.sessionName, host: session.hostLabel }) : entry.sessionKey;
      out.push({
        hostId: entry.hostId,
        sessionKey: entry.sessionKey,
        session,
        outcome: entry.outcome,
        miss,
        needsHand: !NOTHING_TO_STOP.has(miss),
        text: fmt(words[miss], { session: where }),
      });
    }
  }
  return out;
}
