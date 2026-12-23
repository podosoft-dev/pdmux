/**
 * A run as the screens read it: which step each node is at, how long it has taken, which
 * session it works on, and how to reach that session from the dashboard.
 *
 * Pure, so the rules are unit-tested without a browser; the run view, the status cards
 * and the approval inbox all read a run through these and never decide it twice.
 */
import { jobStatus } from "./job-view";
import { factsOf } from "./approval-facts";
import { approvalOptionLabel, approvalWords, type ApprovalFact, HANDOFF_TYPE, handoffMessage, REPEAT_TYPE, sessionNodeOf, WORKFLOW_NODE_TYPES, type GridCell, type WorkflowDefinition } from "@pdmux/core";
import { FOLDER_TRUST_DECLARES } from "@pdmux/protocol";
import { fmt } from "#lib/i18n/index.js";
import { waitsToLookAgain } from "./step-pending";
import { STOP_SAID } from "./stop-view";
import type { ApprovalAnswerView, ApprovalOption, ApprovalRemindersView, GrantSessionView, WorkflowCleanupStatus, WorkflowRunStatus, WorkflowRunView, WorkflowStepView } from "./types";

/** Runs that have not finished: the status tab lists these. */
export const ACTIVE_RUN_STATUSES: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];

/**
 * Runs read per active status, and cards drawn at most: more unfinished runs than this is a
 * list, not a glance. The list page counts with the same cap, so its badge and the board agree.
 */
export const STATUS_BOARD_LIMIT = 24;

const ACTIVE_STEP_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "waiting", "needs-attention"]);

/** The cap on the timeline: a long-lived run with retries keeps its newest steps on screen. */
export const TIMELINE_LIMIT = 100;

/** The nodes whose whole work is one command on the host: while it runs, the step is under way. */
const COMMAND_TYPES: ReadonlySet<string> = new Set(["host.exec", "agent.judge"]);

export function isRunActive(status: string): boolean {
  return (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export function isStepActive(status: string): boolean {
  return ACTIVE_STEP_STATUSES.has(status);
}

/**
 * Whether a step's code and message tell how the attempt before went: the engine keeps them while the next one is under
 * way and writes them again only when that one ends. Before it is taken up again they say why it waits.
 * A step that waits to look again at its command (`step-pending.ts`) keeps the last look's: nothing went wrong there either.
 */
export function tellsEarlierAttempt(step: Pick<WorkflowStepView, "status" | "startedAt"> & Partial<Pick<WorkflowStepView, "pending">>): boolean {
  if (waitsToLookAgain(step)) return true;
  return step.startedAt !== null && step.status !== "needs-attention" && isStepActive(step.status);
}

/** How a step's status is drawn: one tone per meaning, always beside the status word. */
export function stepTone(status: string | undefined): "active" | "bad" | "done" | "quiet" | null {
  if (status === undefined) return null;
  if (status === "failed" || status === "needs-attention") return "bad";
  if (status === "running" || status === "waiting" || status === "queued") return "active";
  if (status === "succeeded") return "done";
  return "quiet";
}

/**
 * The status word a step is drawn with. A hand-over step that ran says what it did, the run's
 * own word, rather than "succeeded": its card, its timeline row and its detail agree with the run.
 */
export function stepShownStatus(status: string, nodeType: string | undefined, branch?: string | null, step?: Pick<WorkflowStepView, "nodeType" | "status" | "output" | "waitingFor"> & Partial<Pick<WorkflowStepView, "pending">>): string {
  // Between two looks nothing runs, whatever the engine calls the step meanwhile.
  if (waitsToLookAgain(step)) return "waiting";
  // Claude or a detached command works on its host, or is being stopped there, while the engine waits for its job.
  const job = step ? jobStatus(step) : null;
  if (job) return job;
  if (nodeType === HANDOFF_TYPE && status === "succeeded") return "handed-over";
  // A repeat group that left by its out-of-passes branch did not succeed at what it repeated: it says so, in the
  // branch's own word. The run's state, not this chip, is what calls a person.
  if (nodeType === REPEAT_TYPE && status === "succeeded" && branch === "exhausted") return "out-of-passes";
  // The engine waits for the answer; the command runs. In line for a place or the next try, such a step is "queued".
  if (status === "waiting" && nodeType !== undefined && COMMAND_TYPES.has(nodeType)) return "running";
  return status;
}

/** A repeat group's pass and its most passes, from its step's output; null for any other step. */
export function repeatPassOf(step: Pick<WorkflowStepView, "nodeType" | "output"> | undefined): { pass: number; max: number } | null {
  if (step?.nodeType !== REPEAT_TYPE) return null;
  const { pass, max } = step.output ?? {};
  return typeof pass === "number" && typeof max === "number" && pass > 0 ? { pass, max } : null;
}

/** The newest step of each node — a retry or a second pass makes more than one. Steps arrive oldest first. */
export function latestSteps(steps: readonly WorkflowStepView[]): Map<string, WorkflowStepView> {
  const latest = new Map<string, WorkflowStepView>();
  // A step in a repeat group has a row per pass: its card shows the latest pass, whatever the order.
  for (const step of steps) if ((step.pass ?? 0) >= (latest.get(step.nodeId)?.pass ?? 0)) latest.set(step.nodeId, step);
  return latest;
}

function time(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * How long a step has taken, or has been taking. A step that waited in line before it
 * started counts from when it was created: the person reading "3 minutes" is asking how
 * long this node has held the run up. `runEnd`: when the run ended. A step that was left for
 * a person then stops with it: nothing closes such a step, and it held nothing up after that.
 */
export function stepElapsedMs(step: Pick<WorkflowStepView, "status" | "createdAt" | "firstStartedAt" | "startedAt" | "finishedAt">, now: number, runEnd: string | null = null): number | null {
  const start = step.firstStartedAt ?? step.startedAt ?? step.createdAt;
  if (!start) return null;
  const ended = step.finishedAt ?? (step.status === "needs-attention" ? runEnd : null);
  const end = ended ? time(ended) : isStepActive(step.status) ? now : null;
  if (end === null) return null;
  return Math.max(0, end - time(start));
}

export function runElapsedMs(run: Pick<WorkflowRunView, "createdAt" | "startedAt" | "finishedAt">, now: number): number {
  const start = time(run.startedAt ?? run.createdAt);
  const end = run.finishedAt ? time(run.finishedAt) : now;
  return Math.max(0, end - start);
}

export interface NodeRunState {
  status: string;
  /** Present once the step has started or waited; absent for a node the run has not reached. */
  elapsedMs: number | null;
  attempt: number;
}

/** What each node's card shows on a run's graph. Nodes the run never reached are absent. */
export function nodeStates(steps: readonly WorkflowStepView[], now: number, runEnd: string | null = null): Map<string, NodeRunState> {
  const states = new Map<string, NodeRunState>();
  for (const [nodeId, step] of latestSteps(steps)) states.set(nodeId, { status: jobStatus(step) ?? step.status, elapsedMs: stepElapsedMs(step, now, runEnd), attempt: step.attempt });
  return states;
}

/** The steps a run is on right now, oldest first: what "which node is it at" answers. */
export function currentSteps(steps: readonly WorkflowStepView[]): WorkflowStepView[] {
  return [...latestSteps(steps).values()].filter((step) => isStepActive(step.status)).sort((a, b) => time(a.createdAt) - time(b.createdAt));
}

/**
 * The run's own steps and its clean-up's, apart: the timeline lists the first, and the
 * clean-up's group under it the second.
 */
export function splitCleanupSteps(steps: readonly WorkflowStepView[]): { main: WorkflowStepView[]; cleanup: WorkflowStepView[] } {
  const main: WorkflowStepView[] = [];
  const cleanup: WorkflowStepView[] = [];
  for (const step of steps) (step.cleanup ? cleanup : main).push(step);
  return { main, cleanup };
}

/**
 * How the clean-up's outcome reads. Only one that did not finish its work is a problem a
 * person must look at: failed or cut short by its time limit. Stopped by a person, done, or
 * running is quiet.
 */
export function cleanupTone(status: WorkflowCleanupStatus): "bad" | "quiet" {
  return status === "failed" || status === "timed-out" ? "bad" : "quiet";
}

/** The timeline, oldest first, keeping the newest `limit` steps and saying how many were left out. */
export function timeline(steps: readonly WorkflowStepView[], limit = TIMELINE_LIMIT): { entries: WorkflowStepView[]; dropped: number } {
  const dropped = Math.max(0, steps.length - limit);
  return { entries: steps.slice(dropped), dropped };
}

/** The session a `session.pick` took, as its output records it. */
export interface RunSession {
  hostId: string;
  hostLabel: string;
  backend: "native" | "tmux";
  /** The native session's id or the tmux session's id, by `backend`. */
  sessionKey: string;
  sessionName: string;
}

export function sessionFromOutput(output: Record<string, unknown> | null): RunSession | null {
  if (!output) return null;
  const { hostId, hostLabel, backend, sessionKey, sessionName } = output;
  if (typeof hostId !== "string" || typeof sessionKey !== "string" || sessionKey.length === 0) return null;
  if (backend !== "native" && backend !== "tmux") return null;
  return {
    hostId,
    hostLabel: typeof hostLabel === "string" ? hostLabel : hostId,
    backend,
    sessionKey,
    sessionName: typeof sessionName === "string" && sessionName.length > 0 ? sessionName : sessionKey,
  };
}

/**
 * The session a node works on in this run: a pick's own, or — for a session node — the
 * pick it works on (`sessionNodeOf`, the engine's rule). Null for a node that touches no
 * session, and for one whose pick has not chosen yet.
 */
export function sessionOfNode(definition: Pick<WorkflowDefinition, "nodes" | "edges">, steps: readonly WorkflowStepView[], nodeId: string): RunSession | null {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return null;
  const pickId = node.type === "session.pick" ? node.id : WORKFLOW_NODE_TYPES[node.type]?.session ? sessionNodeOf(definition, node) : null;
  if (!pickId) return null;
  return sessionFromOutput(latestSteps(steps).get(pickId)?.output ?? null);
}

/**
 * Output keys a step's detail does not repeat. A hand-over's `message` is the sentence the run
 * page already says above its steps. A session check's verdicts are drawn as sentences of their
 * own. The engine's own keys (a hand-over's `from`, a check's raw `check`, a task's `promptId`)
 * are decided in one place, `engine-output-keys.ts`.
 */
export function hiddenOutputKeys(nodeType: string): readonly string[] {
  if (nodeType === HANDOFF_TYPE) return ["message"];
  // A check's verdicts are said as one sentence per rule (`checkLines`), not as raw JSON.
  if (nodeType === "session.check") return ["verdicts", "passed"];
  // Said as sentences (`issueStepSentence`) and as facts of the repository it chose (`issue-project-result.ts`).
  if (nodeType === "issue.find") return ["attemptsReset", "enabledAt", "recentMinutes", "reopened", "newComments", "newCommentCount", "count", "countMore", "repository", "projectErrors", "projectsNotLooked", "lastProject"];
  if (nodeType === "issue.update") return ["unassigned"];
  // Why a judge gave no usable answer, its answers when it asks several times, and its earlier attempts have their own part (`judge-attempts.svelte`).
  if (nodeType === "agent.judge") return ["failure", "previousAttempts", "votes", "unanswered"];
  return [];
}

/**
 * Output keys a step's detail shows whole, wrapped at any character, never cut: the CLI's
 * conversation id and its transcript's path, which a person copies into a command. A path
 * has no spaces to wrap at, and a cut one is no path at all.
 */
export const WHOLE_OUTPUT_KEYS: readonly string[] = ["conversationId", "transcriptPath"];

/**
 * What a whole value may not draw as it is: controls, separators and format characters (U+202E
 * turns the rest of a path around, a zero-width one hides a part of it), everything else that
 * draws nothing (the filler letters U+115F, U+1160, U+3164, U+FFA0, which look like a blank;
 * U+2800, the blank braille cell; every default-ignorable character), and the combining marks
 * that draw over the character before them (U+0334 to U+0338 and the other overlays).
 */
const HIDDEN_IN_WHOLE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u0334-\u0338\u1cd4\u1ce2-\u1ce8\u20d2\u20d3\u20d8-\u20da\u20e5\u20e6\u20ea\u20eb\u{10a39}\u{16af0}-\u{16af4}\u{1bc9e}\u{1d167}-\u{1d169}]/u;
const WHOLE_JOINER = /^\u200d$/u;
const WHOLE_SELECTOR = /^[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]$/u;
/** What may stand between an emoji and the joiner after it: a selector, a skin tone. */
const WHOLE_EMOJI_TAIL = /^[\ufe00-\ufe0f\u{e0100}-\u{e01ef}\p{Emoji_Modifier}]$/u;
const WHOLE_EMOJI = /^\p{Extended_Pictographic}$/u;

/**
 * A whole output value as a person reads it: each character of `HIDDEN_IN_WHOLE` shown as its
 * code (`[U+202E]`), so what is drawn is what is there. The contract refuses controls and
 * format characters in a new transcript path, and a step stored before it may still hold one;
 * the blank-looking letters and the overlays it takes. Only what is shown changes, never the
 * stored value. A zero-width joiner between two emoji, and a variation selector right after
 * one, are part of an emoji (a family, a heart on fire) and are drawn as they are; anywhere
 * else they are shown as their codes, so `/a` and `/` + U+200D + `a` never look the same.
 */
export function shownWhole(text: string): string {
  if (!HIDDEN_IN_WHOLE.test(text)) return text;
  const chars = Array.from(text);
  const emoji = (char: string | undefined): boolean => char !== undefined && WHOLE_EMOJI.test(char);
  // The character before `index`, past the selector and the skin tone an emoji may carry.
  const before = (index: number): string | undefined => {
    let at = index - 1;
    while (at >= 0 && WHOLE_EMOJI_TAIL.test(chars[at] ?? "")) at -= 1;
    return chars[at];
  };
  return chars
    .map((char, index) => {
      if (!HIDDEN_IN_WHOLE.test(char)) return char;
      if (WHOLE_JOINER.test(char) && emoji(before(index)) && emoji(chars[index + 1])) return char;
      if (WHOLE_SELECTOR.test(char) && emoji(chars[index - 1])) return char;
      return `[U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`;
    })
    .join("");
}

/** A text of lines as `shownWhole` shows one line: its line ends and tabs stay. */
export function shownLines(text: string): string {
  return text.split(/\r\n|\n/).map((line) => line.split("\t").map(shownWhole).join("\t")).join("\n");
}

/** What a handed-over run's page says about the hand-over. */
export interface HandoffView {
  nodeId: string;
  /** The author's message in the reader's language; empty when it rendered to nothing. */
  message: string;
  /** The steps whose edges led to the hand-over, and the branch each took. */
  from: Array<{ nodeId: string; when: string }>;
  /** The session the work was on, for a person to pick it up; null when the run held none. */
  session: RunSession | null;
}

/**
 * The hand-over that ended `run`, read off its step: the engine wrote the message, its
 * translations and where it came from into the step's output. Null for any other run.
 *
 * The session is the one the step that led there worked on, else the one pick before the
 * hand-over. The run gave it back untouched, so it is where a person continues.
 */
export function handoffOf(
  run: { status: string; steps: readonly WorkflowStepView[] },
  definition: Pick<WorkflowDefinition, "nodes" | "edges"> | null,
  locale: string,
): HandoffView | null {
  if (run.status !== "handed-over") return null;
  const step = run.steps.findLast((candidate) => !candidate.cleanup && !candidate.carriedFromRunId && candidate.nodeType === HANDOFF_TYPE && candidate.status === "succeeded");
  if (!step) return null;
  const raw = Array.isArray(step.output?.from) ? (step.output.from as unknown[]) : [];
  const from = raw.flatMap((entry) => {
    const edge = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    return typeof edge.nodeId === "string" && typeof edge.when === "string" ? [{ nodeId: edge.nodeId, when: edge.when }] : [];
  });
  let session: RunSession | null = null;
  if (definition) {
    for (const edge of from) {
      session = sessionOfNode(definition, run.steps, edge.nodeId);
      if (session) break;
    }
    const node = definition.nodes.find((candidate) => candidate.id === step.nodeId);
    const pickId = !session && node ? sessionNodeOf(definition, node) : null;
    if (pickId) session = sessionFromOutput(latestSteps(run.steps).get(pickId)?.output ?? null);
  }
  return { nodeId: step.nodeId, message: handoffMessage(step.output, locale).trim(), from, session };
}

/** The session a run holds most recently, for a status card: the newest pick that chose one. */
export function runSession(steps: readonly WorkflowStepView[]): RunSession | null {
  for (let at = steps.length - 1; at >= 0; at--) {
    const step = steps[at];
    if (step?.nodeType !== "session.pick") continue;
    const session = sessionFromOutput(step.output);
    if (session) return session;
  }
  return null;
}

/** The picker target that attaches to a run's session — what a dashboard cell or a window opens. */
export function sessionSlotTarget(session: RunSession): { hostId: string; kind: "attach"; session: string; backend: "native" | "tmux"; sessionId?: string; tmuxId?: string } {
  return {
    hostId: session.hostId,
    kind: "attach",
    session: session.sessionName,
    backend: session.backend,
    ...(session.backend === "native" ? { sessionId: session.sessionKey } : { tmuxId: session.sessionKey }),
  };
}

/**
 * The dashboard cell already showing this session, or -1. Matched by the session's id
 * first; a cell saved before its id was resolved is matched by host, backend and name.
 */
export function findSessionPane(slots: readonly GridCell[], session: RunSession): number {
  const byKey = slots.findIndex((slot) => slot?.hostId === session.hostId && (session.backend === "native" ? slot.sessionId === session.sessionKey : slot.tmuxId === session.sessionKey));
  if (byKey >= 0) return byKey;
  return slots.findIndex((slot) =>
    slot?.hostId === session.hostId && slot.kind !== "shell" && slot.session === session.sessionName && (slot.backend ?? "tmux") === session.backend && !slot.sessionId && !slot.tmuxId);
}

export interface ElapsedCopy {
  seconds: string;
  minutes: string;
  hours: string;
}

/** "45s", "3m 05s", "2h 03m" — in the reader's words. */
export function formatElapsed(ms: number, copy: ElapsedCopy): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return fmt(copy.hours, { h: hours, m: String(minutes).padStart(2, "0") });
  if (minutes > 0) return fmt(copy.minutes, { m: minutes, s: String(seconds).padStart(2, "0") });
  return fmt(copy.seconds, { s: seconds });
}

/** A question a run waits on, in the shape the approval card draws — from the inbox or from a step. */
export interface PendingApproval {
  stepId: string;
  runId: string;
  workflowId?: string;
  workflowName?: string | null;
  kind: "start" | "step";
  title: string;
  message: string;
  options: ApprovalOption[];
  localized?: Record<string, { title?: string; message?: string }>;
  trigger?: string;
  grantsTo?: GrantSessionView;
  createdAt: string;
  deadlineAt: string | null;
  timeLimit?: true;
  reminders?: ApprovalRemindersView;
  /** Short lines from earlier steps, filled when it opened; absent when it lists none. */
  facts?: ApprovalFact[];
  /** Whether the reader may answer it, and who may, as the run's server said; absent where it did not say. */
  answer?: ApprovalAnswerView;
}

/**
 * A question the step handed to a person and still waits on: an `agent.task` or `agent.wait` that is waiting with
 * `output.desk.held` set (`ask-desk.ts`). It waits for a person as an approval does, so it is worded as one
 * (`waitingFor.approval`); answered in the terminal or through pdmux, the desk clears `held` and this is null again.
 */
export function heldQuestionOf(step: Pick<WorkflowStepView, "status" | "nodeType" | "output">): { why: string; since: number | null } | null {
  if (step.status !== "waiting" || (step.nodeType !== "agent.task" && step.nodeType !== "agent.wait")) return null;
  const desk = step.output?.desk;
  if (typeof desk !== "object" || desk === null) return null;
  const held = (desk as { held?: unknown }).held;
  if (typeof held !== "object" || held === null) return null;
  const { why, since } = held as { why?: unknown; since?: unknown };
  if (typeof why !== "string") return null;
  return { why, since: typeof since === "number" && Number.isFinite(since) ? since : null };
}

/** What a waiting step waits for, in `runView.waitingFor`'s keys: a held question waits for a person's answer, like an approval. */
export function stepWaitingFor(step: Pick<WorkflowStepView, "status" | "nodeType" | "output" | "waitingFor">): string | null {
  return heldQuestionOf(step) ? "approval" : step.waitingFor;
}

/**
 * The approval a step is waiting on, read from the step itself: the engine records the
 * rendered title, message and options as the waiting step's output. Null for any step
 * that is not an unanswered approval.
 */
export function approvalOfStep(step: WorkflowStepView, run: Pick<WorkflowRunView, "id" | "workflowId" | "workflowName">): PendingApproval | null {
  if (step.status !== "waiting" || step.waitingFor !== "approval" || step.decision !== null) return null;
  const output = step.output ?? {};
  const options = Array.isArray(output.options)
    ? output.options.flatMap((option: unknown) => {
        if (typeof option !== "object" || option === null) return [];
        const { id, label, labels, grants } = option as { id?: unknown; label?: unknown; labels?: unknown; grants?: unknown };
        if (typeof id !== "string") return [];
        const base: ApprovalOption = { id, label: typeof label === "string" && label.length > 0 ? label : id };
        if (labels !== null && typeof labels === "object") base.labels = labels as Record<string, string>;
        const names = namesOf(grants);
        if (names.length > 0) base.grants = names;
        return [base];
      })
    : [];
  const localized = output.localized !== null && typeof output.localized === "object" ? (output.localized as PendingApproval["localized"]) : undefined;
  return {
    stepId: step.id,
    runId: run.id,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    kind: output.start === true ? "start" : "step",
    title: typeof output.title === "string" ? output.title : step.nodeId,
    message: typeof output.message === "string" ? output.message : "",
    options,
    ...(localized ? { localized } : {}),
    ...(typeof output.trigger === "string" ? { trigger: output.trigger } : {}),
    ...(sessionOf(output.grantsTo) ? { grantsTo: sessionOf(output.grantsTo) as GrantSessionView } : {}),
    createdAt: step.createdAt,
    deadlineAt: step.deadlineAt,
    ...(output.timeLimit === true ? { timeLimit: true as const } : {}),
    ...(remindersOf(output) ? { reminders: remindersOf(output) as ApprovalRemindersView } : {}),
    ...(factsOf(output.facts).length > 0 ? { facts: factsOf(output.facts) } : {}),
    ...(step.answer ? { answer: step.answer } : {}),
  };
}

/**
 * The sentence an approval card shows instead of its buttons to a reader who may not answer it:
 * the people the server named, then a fleet administrator, in the reader's language. Null when the
 * reader may answer, or when the server did not say (the answer itself still decides).
 */
export function approvalAnswerersText(approval: Pick<PendingApproval, "answer">, locale: string, copy: { othersAnswer: string; administrator: string }): string | null {
  if (!approval.answer || approval.answer.yours) return null;
  const who = new Intl.ListFormat(locale, { type: "disjunction" }).format([...approval.answer.who, copy.administrator]);
  return copy.othersAnswer.replace("{who}", who);
}

/** How many reminders an approval's step sent, of how many; null when it has none to send. */
export function remindersOf(output: WorkflowStepView["output"]): ApprovalRemindersView | null {
  const record = output?.reminders;
  if (typeof record !== "object" || record === null) return null;
  const { sent, of } = record as { sent?: unknown; of?: unknown };
  return typeof sent === "number" && typeof of === "number" && Number.isInteger(sent) && Number.isInteger(of) && sent >= 0 && of > 0 ? { sent, of } : null;
}

export interface ApprovalTimeCopy {
  /** `{time}`: when an approval without its own time limit fails unanswered. */
  expires: string;
  /** `{time}`: when an approval with a time limit stops waiting and goes on without an answer. */
  waitsUntil: string;
  /** `{sent}`, `{of}`: the reminders that went out. */
  remindersSent: string;
  /** Nobody answered within the time limit: no answer was chosen. */
  timedOut: string;
}

/**
 * The quiet lines under an approval's question: until when an answer is awaited, and how many
 * reminders went out once any did. `time` formats an instant in the site's time zone.
 */
export function approvalWaitNotes(approval: Pick<PendingApproval, "deadlineAt" | "timeLimit" | "reminders">, copy: ApprovalTimeCopy, time: (iso: string) => string): string[] {
  const notes: string[] = [];
  if (approval.deadlineAt) notes.push(fmt(approval.timeLimit ? copy.waitsUntil : copy.expires, { time: time(approval.deadlineAt) }));
  if (approval.reminders && approval.reminders.sent > 0) notes.push(fmt(copy.remindersSent, { sent: approval.reminders.sent, of: approval.reminders.of }));
  return notes;
}

/**
 * What an approval's time settings did, as the run's record says it: the reminders that went out,
 * and that it ran out of time. Nothing for a step that did neither.
 */
export function approvalTimeText(output: WorkflowStepView["output"], copy: ApprovalTimeCopy): { reminded: string | null; timedOut: string | null } {
  const reminders = remindersOf(output);
  return {
    reminded: reminders && reminders.sent > 0 ? fmt(copy.remindersSent, { sent: reminders.sent, of: reminders.of }) : null,
    timedOut: output?.timedOut === true ? copy.timedOut : null,
  };
}

/** The words pdmux says for its own start approval, which stores English words of the engine's. */
export interface StartApprovalCopy {
  startApprove: string;
  startReject: string;
  startTitle: string;
  startBy: Record<string, string>;
}

/**
 * What a reader of `locale` reads on an option: pdmux's words on the engine's start approval, else
 * the author's label in that language when they wrote one, else the label as written.
 */
export function optionText(option: { id: string; label?: unknown; labels?: unknown }, locale: string, start: boolean, copy: StartApprovalCopy): string {
  if (start && option.id === "approve") return copy.startApprove;
  if (start && option.id === "reject") return copy.startReject;
  return approvalOptionLabel(option, locale);
}

/** An approval's title, message and answers as a reader of `locale` reads them. */
export function approvalShown(
  approval: Pick<PendingApproval, "kind" | "title" | "message" | "options" | "localized" | "trigger" | "workflowName">,
  locale: string,
  copy: StartApprovalCopy,
): { title: string; message: string; options: Array<{ id: string; label: string; grants?: string[] }> } {
  const options = approval.options.map((option) => ({
    id: option.id,
    label: optionText(option, locale, approval.kind === "start", copy),
    ...(option.grants && option.grants.length > 0 ? { grants: option.grants } : {}),
  }));
  if (approval.kind === "start") {
    // A start approval written before the engine kept its trigger keeps the words it was asked with.
    const by = approval.trigger ? copy.startBy[approval.trigger] : undefined;
    return {
      title: approval.workflowName ? fmt(copy.startTitle, { workflow: approval.workflowName }) : approval.title,
      message: by ?? approval.message,
      options,
    };
  }
  const words = approvalWords(approval, locale);
  return { title: words.title ?? approval.title, message: words.message, options };
}

/**
 * The label the person chose, from the options the approval asked with (its output), in the
 * reader's language. A decision stores the option's id, which is the branch's name and not
 * something the person read.
 */
function optionLabelOf(output: WorkflowStepView["output"], option: string, locale: string, copy: StartApprovalCopy | null): string {
  const options = Array.isArray(output?.options) ? output.options : [];
  for (const candidate of options) {
    if (typeof candidate !== "object" || candidate === null || !("id" in candidate) || candidate.id !== option) continue;
    if (copy) return optionText(candidate as { id: string }, locale, output?.start === true, copy);
    return approvalOptionLabel(candidate, locale);
  }
  return option;
}

/** Grant names as the engine stores them; anything else is no names. */
function namesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string" && name.length > 0) : [];
}

/** A session an approval's grants go to, as the engine records it; null when the record is not one. */
function sessionOf(value: unknown): GrantSessionView | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const { hostId, hostLabel, sessionKey, sessionName } = record;
  if (typeof hostId !== "string" || typeof sessionKey !== "string") return null;
  return {
    hostId,
    hostLabel: typeof hostLabel === "string" && hostLabel ? hostLabel : hostId,
    backend: record.backend === "native" ? "native" : "tmux",
    sessionKey,
    sessionName: typeof sessionName === "string" && sessionName ? sessionName : sessionKey,
  };
}

/** What an answered approval granted, from its step's output; null when it granted nothing. */
export function grantedOf(output: WorkflowStepView["output"]): { names: string[]; session: GrantSessionView } | null {
  const granted = output?.granted;
  if (typeof granted !== "object" || granted === null) return null;
  const names = namesOf((granted as Record<string, unknown>).names);
  const session = sessionOf((granted as Record<string, unknown>).session);
  return names.length > 0 && session ? { names, session } : null;
}

export interface GrantCopy {
  /** `{option}`, `{grants}`, `{session}`, `{host}`: what choosing an answer attaches, and where. */
  optionGrants: string;
  /** The same before the run holds a lease the card can name. */
  optionGrantsUnnamed: string;
  /** `{grants}`, `{session}`, `{host}`: what an answer attached, as the run's record says it. */
  granted: string;
}

/** The sentence an approval card says under an answer that grants something. */
export function optionGrantText(option: { label: string; grants: readonly string[] }, session: GrantSessionView | undefined, copy: GrantCopy): string {
  const grants = option.grants.join(", ");
  if (!session) return fmt(copy.optionGrantsUnnamed, { option: option.label, grants });
  return fmt(copy.optionGrants, { option: option.label, grants, session: session.sessionName, host: session.hostLabel });
}

/** The sentence the run's record says for a step whose answer granted something. */
export function grantedText(granted: { names: readonly string[]; session: GrantSessionView }, copy: GrantCopy): string {
  return fmt(copy.granted, { grants: granted.names.join(", "), session: granted.session.sessionName, host: granted.session.hostLabel });
}

export interface DecisionCopy {
  decision: string;
  decisionViaKey: string;
  decisionViaTelegram: string;
  decisionViaLink: string;
}

/**
 * Who answered an approval, and where when it was not on the run's pages: through which key
 * over MCP, or with a notification's button. A key answers for the person who made it, so the
 * person is named first and the path after: "by whom" is the answer a reader looks for,
 * "where" is how they tell a person on this page from their automation or their phone.
 */
export function decisionText(
  decision: NonNullable<WorkflowStepView["decision"]>,
  copy: DecisionCopy,
  output: WorkflowStepView["output"] = null,
  locale = "",
  start: StartApprovalCopy | null = null,
): string {
  const words = { option: optionLabelOf(output, decision.option, locale, start), name: decision.byName };
  switch (decision.via?.kind) {
    case "mcp":
    case "api":
      return fmt(copy.decisionViaKey, { ...words, key: decision.via.keyName });
    case "telegram":
      return fmt(copy.decisionViaTelegram, words);
    case "link":
      return fmt(copy.decisionViaLink, words);
    default:
      return fmt(copy.decision, words);
  }
}

export interface AcceptedCopy {
  acceptedFolderTrust: string;
  /** The same, naming the folder (`{folder}`), for a record that has it (`trustedFolder`). */
  acceptedFolderTrustIn: string;
  acceptedBypassWarning: string;
  /** A start asked for `auto` that the CLI did not take (`autoModeOff`). */
  autoModeOff: string;
  /** A start that sent no mode flag and found the CLI in auto, its own default (`autoModeByDefault`). */
  autoModeByDefault: string;
}

/**
 * A sentence that may name a host folder: the folder is drawn apart from the words around it,
 * its direction isolated (`<bdi dir="ltr">`), so a path in another script cannot reorder them.
 * `folder` is null for a sentence that names none; `after` then is empty.
 */
export interface FolderSentence {
  before: string;
  folder: string | null;
  after: string;
}

/** `template` filled in from `values`, split where it names `{folder}`. */
function withFolder(template: string, values: Record<string, string>, folder: string | null): FolderSentence {
  const filled = fmt(template, values);
  if (folder === null) return { before: filled, folder: null, after: "" };
  const at = filled.indexOf("{folder}");
  if (at < 0) return { before: filled, folder: null, after: "" };
  return { before: filled.slice(0, at), folder, after: filled.slice(at + "{folder}".length) };
}

/** The whole sentence as one string, for a test or a line with no room to draw the folder apart. */
export function sentenceText(sentence: FolderSentence): string {
  return `${sentence.before}${sentence.folder ?? ""}${sentence.after}`;
}

/**
 * What an agent.start step's output says about the CLI's start questions: what it accepted for
 * its owner, the folder, why it left the folder's question to a person, and what a dry run
 * found. The run view says them in words, never as rows: `folderTrustWhy` in particular is a
 * word for the code, not for a person.
 */
export const ACCEPTED_KEYS = [
  "folderTrustAccepted",
  "trustedFolder",
  "folderTrustDeclares",
  "folderTrustWhy",
  "folderTrustFolder",
  "folderTrustHeld",
  "dryRunStart",
  "startConsentFloor",
  "bypassWarningAccepted",
  "autoModeOff",
  "autoModeByDefault",
] as const;

const folderOf = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * The questions an agent.start step answered for its workflow's owner under the workflow's
 * `allowBypass` (`setting` is that switch's name on screen), as sentences in the order the CLI
 * asks them: the folder first, naming it when the record has it (`trustedFolder`, the folder
 * the agent judged with every link resolved), then the warning. Nothing when the output does
 * not say so.
 */
export function acceptedText(output: WorkflowStepView["output"], copy: AcceptedCopy, setting: string): FolderSentence[] {
  if (!output) return [];
  const sentences: FolderSentence[] = [];
  if (output.folderTrustAccepted === true) {
    const folder = folderOf(output.trustedFolder);
    sentences.push(folder !== null ? withFolder(copy.acceptedFolderTrustIn, { setting }, folder) : withFolder(copy.acceptedFolderTrust, { setting }, null));
  }
  if (output.bypassWarningAccepted === true) sentences.push(withFolder(copy.acceptedBypassWarning, { setting }, null));
  if (output.autoModeOff === true) sentences.push(withFolder(copy.autoModeOff, {}, null));
  if (output.autoModeByDefault === true) sentences.push(withFolder(copy.autoModeByDefault, {}, null));
  return sentences;
}

export interface TrustWaitCopy {
  asked: string;
  /** `{folder}`. */
  askedIn: string;
  mayAsk: string;
  /** `{what}`. */
  declaresHere: string;
  /** `{what}`. */
  declaresBelow: string;
  home: string;
  /** Another user can change the folder or a folder in it (`shared`). */
  shared: string;
  unlooked: string;
  held: string;
  noCause: string;
  /**
   * A start that waits with no cause the record names (`START_WAITING` alone): true of each
   * thing that ends there, a question no profile knows, one the agent could not tell was the
   * CLI's, keys that did not land, or a question in a start sent no consent.
   */
  leftAtStart: string;
  answerInSession: string;
  trustParent: string;
  dryWouldAnswer: string;
  dryWouldWait: string;
  dryWarning: string;
  dryCouldNotTell: string;
  dryStops: string;
  /** `{version}`: the host's agent was older than it, and was sent no consent. */
  olderAgent: string;
}

export interface RefusedCopy {
  trustWait: TrustWaitCopy;
  declaresSettings: string;
  declaresHooks: string;
  declaresMcp: string;
}

/** The cause of a wait the output names, in the reader's words; null when it names none. */
function waitCause(output: Record<string, unknown>, copy: RefusedCopy): string | null {
  const words = Array.isArray(output.folderTrustDeclares) ? output.folderTrustDeclares : [];
  const named: Record<string, string> = { settings: copy.declaresSettings, hooks: copy.declaresHooks, mcp: copy.declaresMcp };
  const what = FOLDER_TRUST_DECLARES.filter((word) => words.includes(word)).map((word) => named[word]).join(", ");
  const why = output.folderTrustWhy;
  if (why === "below" && what !== "") return fmt(copy.trustWait.declaresBelow, { what });
  if (what !== "") return fmt(copy.trustWait.declaresHere, { what });
  if (why === "home") return copy.trustWait.home;
  if (why === "shared") return copy.trustWait.shared;
  if (why === "unlooked") return copy.trustWait.unlooked;
  // `below` with no word this page knows, `other`, or a word a newer server adds.
  if (typeof why === "string" || words.length > 0) return copy.trustWait.noCause;
  return null;
}

/**
 * Why an agent.start step waits at the CLI's start questions, and what a person can do, in the
 * reader's words in place of the agent's English message: the folder the agent judged (drawn
 * apart), why it left the question (`waitCause`), or what a dry run found a run would do
 * (`dryRunStart`). `named: false` leaves the folder out, for a line too short to draw it apart.
 * Null for any other step, and for a record that says none of it.
 */
export function startWaitingText(output: WorkflowStepView["output"], copy: RefusedCopy, named = true, code: string | null = null): FolderSentence | null {
  // A wait the record names no cause for is still said in the reader's words: never the
  // agent's English line and its code.
  const left = code === "START_WAITING" ? withFolder(copy.trustWait.leftAtStart, {}, null) : null;
  if (!output) return left;
  const words = copy.trustWait;
  const folder = named ? folderOf(output.folderTrustFolder) : null;
  const asked = (rest: string[]): FolderSentence =>
    folder !== null ? withFolder(`${words.askedIn} ${rest.join(" ")}`, {}, folder) : withFolder([words.asked, ...rest].join(" "), {}, null);
  const cause = waitCause(output, copy);
  const dry = output.dryRunStart;
  // The host's agent was too old to look at the folder and was sent no consent: that is the
  // whole reason, in a run and in a dry run alike. Only a release number is drawn.
  const floor = typeof output.startConsentFloor === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(output.startConsentFloor) ? output.startConsentFloor : null;
  if (floor !== null) {
    return withFolder([words.mayAsk, fmt(words.olderAgent, { version: floor }), dry !== undefined ? words.dryStops : words.trustParent].join(" "), {}, null);
  }
  if (dry === "would-answer") {
    // A folder named is the folder's question; none, the warning's (`bypassWarningWouldAccept`).
    return folderOf(output.folderTrustFolder) !== null
      ? asked([words.dryWouldAnswer, words.dryStops, words.trustParent])
      : withFolder([words.dryWarning, words.dryStops].join(" "), {}, null);
  }
  if (dry === "would-wait") {
    if (output.folderTrustHeld === true) return asked([words.held, words.dryWouldWait, words.dryStops, words.trustParent]);
    return asked([cause ?? words.noCause, words.dryWouldWait, words.dryStops, words.trustParent]);
  }
  if (dry === "could-not-tell") return withFolder([words.dryCouldNotTell, words.dryStops].join(" "), {}, null);
  if (cause !== null) return asked([cause, words.answerInSession, words.trustParent]);
  if (output.folderTrustHeld === true) return withFolder([words.mayAsk, words.held, words.answerInSession, words.trustParent].join(" "), {}, null);
  return left;
}
/**
 * Whether a step waits for something that comes by itself: a time, a free session or place, its command, an answer from
 * a server, the next look at a command that is not ready. Read from what it waits for, never from its type. A person's
 * answer, an approval's or a held question's, does not; nor does a wait that does not say for what.
 */
export function waitsByItself(step: (Pick<WorkflowStepView, "status" | "nodeType" | "output" | "waitingFor"> & Partial<Pick<WorkflowStepView, "pending">>) | undefined): boolean {
  if (!step) return false;
  if (waitsToLookAgain(step)) return true;
  const what = stepWaitingFor(step);
  return step.status === "waiting" && what !== null && what !== "approval";
}

/** The chip of a step: its status's, but a wait that nobody has to answer is work under way, not a call for a person. */
export function stepKind(status: string, byItself: boolean): ReturnType<typeof statusKind> {
  return byItself && status === "waiting" ? "info" : statusKind(status);
}

/**
 * Which status chip a run or a step wears (docs/DESIGN.md "Status"). A person is waiting to be
 * asked (`pending`, `waiting`), has paused it, or was handed the run (`handed-over`): warning.
 * Under way: info. Failed or stopped for a person to look at: danger. Done: success. Cancelled
 * and skipped are quiet.
 *
 * ⚠ A HAND-OVER IS NEITHER DONE NOR FAILED. The run ended on purpose, and a person takes it
 * from here: the attention hue, never the success or the danger one.
 */
export function statusKind(status: string | undefined): "success" | "warning" | "danger" | "info" | "idle" {
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "needs-attention") return "danger";
  if (status === "pending" || status === "waiting" || status === "paused" || status === "handed-over") return "warning";
  if (status === "running" || status === "queued") return "info";
  return "idle";
}

export interface ClaimRunCopy {
  /** `{repo}`, `{details}`: a claim the run set on its session. */
  claimed: string;
  /** `{repo}`, `{details}`: a claim the session had before the run, which the run updated and leaves. */
  claimedFound: string;
  /** `{session}`, `{host}`, `{repo}`, `{details}`: one claim that overlaps. */
  overlap: string;
  /** `{n}`: overlapping claims the sentences above leave out. */
  overlapMore: string;
  clear: string;
  /** `{repos}`: the repositories the session's own claims are on, for a check that names none. */
  holds: string;
  holdsNone: string;
  /** `{repo}`: a claim the run released. */
  released: string;
  releasedNone: string;
  /** `{n}`: claims on the session the run did not set, which a release leaves. */
  kept: string;
}

const CLAIM_STEP_TYPES: ReadonlySet<string> = new Set(["claim.set", "claim.check", "claim.release"]);

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item)) : [];
}

/** A claim's issue, branch and stage, as a run's sentences name them. */
function claimDetails(record: Record<string, unknown>, stages: Readonly<Record<string, string>>): string {
  return [textOf(record.issue), textOf(record.branch), stages[textOf(record.stage)] ?? textOf(record.stage)].filter(Boolean).join(", ");
}

/**
 * What a claim step did, as sentences: what it claimed, released or found, and which claims it
 * overlaps, never its output's JSON. The timeline passes a smaller `overlaps` and counts the
 * rest; the step's own detail names every overlap the step kept.
 */
export function claimLines(nodeType: string, output: WorkflowStepView["output"], copy: ClaimRunCopy, stages: Readonly<Record<string, string>>, overlaps = Number.POSITIVE_INFINITY): string[] {
  if (!CLAIM_STEP_TYPES.has(nodeType) || !output) return [];
  // A dry run held the set or the release back: its own sentence says so (`heldBackWords`), and only what was read is said here.
  const held = output.sent === false;
  if (nodeType === "claim.release") {
    if (held) return [];
    const released = recordsOf(output.released).map((claim) => fmt(copy.released, { repo: textOf(claim.repo) }));
    const kept = countOf(output.kept);
    return [...(released.length > 0 ? released : [copy.releasedNone]), ...(kept > 0 ? [fmt(copy.kept, { n: kept })] : [])];
  }
  const lines: string[] = [];
  if (nodeType === "claim.set") {
    if (!held) lines.push(fmt(output.adopted === true ? copy.claimedFound : copy.claimed, { repo: textOf(output.repo), details: claimDetails(output, stages) }));
  } else if (output.repo === null) {
    const repos = recordsOf(output.claims).map((claim) => textOf(claim.repo)).filter(Boolean);
    lines.push(repos.length > 0 ? fmt(copy.holds, { repos: repos.join(", ") }) : copy.holdsNone);
  }
  const listed = recordsOf(output.overlaps);
  const shown = listed.slice(0, Math.max(0, overlaps));
  for (const claim of shown) {
    lines.push(fmt(copy.overlap, { session: textOf(claim.session), host: textOf(claim.host), repo: textOf(claim.repo), details: claimDetails(claim, stages) }));
  }
  const more = countOf(output.overlapCount) - shown.length;
  if (more > 0) lines.push(fmt(copy.overlapMore, { n: more }));
  if (listed.length === 0) lines.push(copy.clear);
  return lines;
}

const CLAIM_SAID: ReadonlySet<string> = new Set(["overlaps", "claims", "released"]);
const LOST_SAID: ReadonlySet<string> = new Set(["lostAnswers"]);
const NOTHING_SAID: ReadonlySet<string> = new Set();

/** Output keys a step's sentences already say, which its detail does not list again as JSON. */
export function saidKeys(nodeType: string): ReadonlySet<string> {
  if (nodeType === "agent.stop") return STOP_SAID;
  if (nodeType === "host.exec") return LOST_SAID;
  return CLAIM_STEP_TYPES.has(nodeType) ? CLAIM_SAID : NOTHING_SAID;
}
