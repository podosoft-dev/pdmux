import { randomBytes } from "node:crypto";
import { QUESTIONS_REPEAT_LIMIT, readQuestions, type QuestionsConfig } from "@pdmux/core";
import { muxAskSchema, type ExecResult, type MuxActivity, type MuxAsk } from "@pdmux/protocol";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import { personAnswerOutput } from "./person-answer";
import { viewClock, type HostClock } from "../hosts/host-clock";
import { allowedSubject, answeredByPerson, askKey, askKind, askLine, askPress, askUnjudgeable, decideStdin, OUTSIDE_REASON, outsideWords, OWN_FILE_REASON, OWN_REFUSALS, ownRefusal, ownResultFile, partialRefusal, fenced, judgeExec, readDecision, withDecision, type ApproveKind, type AskAct, type AskDecision, type AskHeld, type AskPress, type AskVerdict, type OwnRefusal } from "./ask-decide";
import { maskedAsk, maskValues } from "./ask-mask";
import { JUDGE_DEFAULT_TIMEOUT_SEC } from "./judge";
import { verdictOn } from "./judge-let-go";
import { withAnswer, type JudgeApiKey } from "./judge-login";
import { stands } from "./pause-stand";

/**
 * The engine side of `questions: { by: "ai" }` (`ask-decide.ts` is the pure side). It wraps an
 * `agent.task` or `agent.wait`: when the turn it waits for stops at a question the agent holds
 * (`ask`), the step runs the judge on the session's host, presses the answer through the same
 * dispatch as `agent.answer` under the run's lease, and goes back to waiting for the turn.
 *
 * ⚠ ONE ROW, ITS OWN SMALL STATE. What it is doing lives on the step's output under `desk`
 * (`turn`, `judge`, `answer`, `feedback`), written BEFORE each request leaves, as the task's own
 * state is: a server that restarts finds the request's id on the step and reads its outcome, and
 * never presses an answer twice. A judge whose answer was lost with the process runs out its time
 * and the question goes to a person.
 *
 * ⚠ AN ANSWER IS PRESSED ONLY ON THE OCCURRENCE IT WAS JUDGED FOR. The agent gives every ask an
 * id of its own, new each time, also when the CLI asks the same again; the answer names it
 * (`askId`) and the agent refuses (`ASK_CHANGED`) and presses nothing once another is open. An
 * agent that sends no id is never sent an AI answer.
 *
 * ⚠ IN `auto` MODE A PERMISSION IS NEVER ALLOWED BY THE AI. The CLI's own classifier asks only
 * for what it blocked or must not decide; the AI may refuse it or give it to a person.
 */

export type DeskPhase = "turn" | "judge" | "answer" | "feedback";

interface DeskState {
  phase: DeskPhase;
  ask: MuxAsk | null;
  judgeUntil: number | null;
  press: AskPress | null;
  verdict: { reason: string; costUsd: number | null; durationMs: number | null; by?: "pdmux"; refused?: OwnRefusal } | null;
  /** Judge calls in this step (`max`), failed ones too. */
  judged: number;
  /** How often each question or plan came, and how often each permission was refused, by `askKey`. */
  seen: Record<string, number>;
  refused: Record<string, number>;
  /** The permissions the judge allowed in this step, by `askKey`: the same again is allowed without it. */
  allowedKeys: string[];
  /**
   * The question handed to a person while it is open: its occurrence, why, when (ms) and its kind.
   * Null again once the session no longer shows it (answered in the terminal or through pdmux).
   */
  /** `key`: the ask's `askKey` when its agent gives it no id, so another question without one is a new hold. */
  held: { id: string; why: AskHeld; since?: number; kind?: AskDecision["kind"]; key?: string } | null;
  /** Why the last question went to a person, kept once it was answered (`deskPublic`). */
  heldWhy?: AskHeld | null;
  decisions: AskDecision[];
  costUsd: number;
  /** How the judge was signed in over the answers `costUsd` sums; absent when that is not known of every one. */
  judgeApiKey?: JudgeApiKey;
  since: DeskSince | null;
  /** When the turn first showed a question with no report from the CLI's hooks (ms); null while there is none (`unreported`). */
  noAskSince?: number | null;
  /** pdmux's own refusals in this step, of a command its dialog showed only in part and of a write outside the folder (`OWN_REFUSALS` each). */
  partial?: number;
  outside?: number;
  /** An answer that was ready while the run was paused: it goes in after the pause if its question is still open (`answer`). */
  kept?: { ask: MuxAsk; press: AskPress; verdict: NonNullable<DeskState["verdict"]>; since: number } | null;
  /** The occurrence whose answer the agent refused once (`moved`): it is taken up again once, then it is a person's. */
  moved?: string | null;
}

/** The desk's last press: when it went in, when it was done, and the occurrence it answered (`askId`). */
export interface DeskSince {
  sentAt: number;
  doneAt: number;
  askId?: string;
}

/**
 * How long after the step's last request a reading may still show a wait that the step cannot take
 * up as new (it began before that request, and asks nothing the step has not just answered) before
 * it is a person's question. A press is done once the agent has pressed and looked; the agent then
 * reports the CLI moving within its next pass, and a reading is sent every few seconds (fleet default
 * 5 s). 20 s is several readings past that, and well inside any step's time limit.
 */
export const ASK_UNSEEN_MS = 20_000;
/** What `awaitTurn` sets on a `waiting` result it settles by `ASK_UNSEEN_MS`, for the desk to hand over. */
export const ASK_UNSEEN_MARK = "askUnseen";

/** What `awaitTurn` asks of a step with questions. */
export interface AskGate {
  /** `desk`: this step answers it; `branch`: it is a person's (the `waiting` branch, or wait as today). */
  settle(activity: MuxActivity): "desk" | "branch";
  /** The desk's last request to the session, which the turn now answers to. */
  since: DeskSince | null;
  /** Each reading of the session the turn makes, before it decides: how the desk sees a held question go. */
  seen?(activity: MuxActivity, clock: HostClock): void;
}

/**
 * The step's own time limit stays its limit. ⚠ A REQUEST THE DESK WAITS FOR (the judge's command)
 * HAS A SHORTER ONE OF ITS OWN, and a wait's `deadlineAt` is stored as the step's: the judge's 2
 * minutes and its grace became the step's limit, and a question held after it ended the step 3
 * minutes after the judge started (2026-12-15, a 2-hour step). A shorter limit becomes a wake time.
 */
export function keepStepLimit(result: DeskResult, deadline: Date): DeskResult {
  if (result.kind !== "wait") return result;
  const own = result.deadlineAt;
  if (!own || own.getTime() >= deadline.getTime()) return { ...result, deadlineAt: deadline };
  const wakeAt = result.wakeAt && result.wakeAt.getTime() < own.getTime() ? result.wakeAt : own;
  return { ...result, deadlineAt: deadline, wakeAt };
}

/** Structural copies of the engine's own types, so this file does not import the engine. */
type Retry = "auto" | "policy" | "never";
export type DeskResult =
  | { kind: "done"; status: "succeeded" | "failed" | "skipped"; branch?: string; output?: Record<string, unknown>; code?: string; message?: string; retry?: Retry; audits?: unknown[] }
  | { kind: "wait"; wakeKind: string; wakeKey?: string | null; hostId?: string | null; deadlineAt?: Date | null; wakeAt?: Date | null; output?: Record<string, unknown> }
  | { kind: "blocked"; wakeKey: string; hostId: string }
  | { kind: "attention"; code: string; message: string; output?: Record<string, unknown>; audits?: unknown[] };

export interface DeskStep {
  id: string;
  dispatchId: string | null;
  output: Record<string, unknown> | null;
}

export interface DeskContext<Run, Step extends DeskStep, Session> {
  run: Run & { id: string; dryRun: boolean };
  definition: WorkflowDefinition;
  node: WorkflowNode;
  step: Step;
  session: Session & { hostId: string };
  deadline: Date;
}

/** What the desk needs of the engine. */
export interface DeskPort<Run, Step extends DeskStep, Session> {
  now(): number;
  /** Whether nothing may be sent for the run now: it, or the organization's automation, is paused. */
  holds(run: Run): Promise<boolean>;
  agentCanMatch(run: Run, hostId: string): Promise<boolean>;
  /** Writes the step's output (and lets go of its request id) while it runs; false when another loop changed it. */
  save(step: Step, output: Record<string, unknown>): Promise<boolean>;
  purpose(run: Run, definition: WorkflowDefinition, node: WorkflowNode, session: Session): Promise<string>;
  /**
   * The author's rules filled in from the run, each filled-in value passed through `encode` (fenced as data);
   * `missing` names the first value the run does not have.
   */
  rules(run: Run, text: string, encode: (value: string) => string): Promise<{ ok: true; text: string } | { ok: false; missing: string }>;
  launchJudge(run: Run, step: Step, hostId: string, command: string, args: string[], stdin: string, timeoutMs: number, read: (result: ExecResult) => AskVerdict): Promise<DeskResult>;
  send(run: Run, step: Step, session: Session, action: "keys" | "send", request: { keys?: string[]; text: string; submit: boolean; askId?: string; answer?: AskPress["answer"] }): Promise<DeskResult>;
  /** Lets go of a judge whose time is over, unless its answer is there: the step as it is then (`judge-let-go.ts`). Null when another loop has it. */
  letJudgeGo(step: Step): Promise<Pick<DeskStep, "dispatchId" | "output"> | null>;
  awaitDispatch(run: Run, step: Step, session: Session, action: "keys" | "send"): Promise<DeskResult>;
  allowed(run: Run, step: Step, hostId: string, entry: { decision: "allow-once" | "refuse"; subject: string; by: "ai" | "pdmux" }): void;
  /**
   * A question went to a person and the step goes on waiting for the terminal: tell the people who
   * may answer it as they are told of an approval, once per question. A step whose `waiting` branch
   * leaves at once (no `personMinutes`) does not: what that branch leads to tells them.
   */
  heldForPerson?(run: Run, step: Step, held: { id: string; kind: AskDecision["kind"] }): void;
  hasBranch(definition: WorkflowDefinition, node: WorkflowNode, branch: string): boolean;
  /** Whether the host reported the CLI's hooks absent for this session's program (`stepHookNote`). */
  hooksAbsent?(run: Run, node: WorkflowNode, session: Session): Promise<boolean>;
  /** The file pdmux itself told the CLI to write this step's result to (`~/…`), or null. */
  resultFile?(run: Run, node: WorkflowNode, step: Step): string | null;
}

/** Tools whose ask names only a path: the judge never saw what they write, so an allow is never remembered. */
const NO_MEMORY_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/;

/**
 * How long a question the screen shows waits for its report from the CLI's hooks, once the hooks of
 * this session have reported one in this step. Measured on Claude Code 2.1.347 (r4 recordings,
 * 2026-12-15): from the dialog on the screen to its ask on the step, 0.07 to 9.17 s over 36 asks,
 * most under 2.5 s; the agent's heartbeat is 5 s. Below the 20 s of `unseen`.
 */
export const ASK_REPORT_WAIT_MS = 10_000;

/** A judge's answer may arrive this long after its own time limit (the exec's grace). */
const JUDGE_GRACE_MS = 15_000;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function deskState(output: Record<string, unknown> | null): DeskState {
  const saved = record(output?.desk);
  const fresh: DeskState = { phase: "turn", ask: null, judgeUntil: null, press: null, verdict: null, judged: 0, seen: {}, refused: {}, allowedKeys: [], held: null, decisions: [], costUsd: 0, since: null };
  return saved ? { ...fresh, ...(saved as Partial<DeskState>) } : fresh;
}

/** Whether a step that is in line waits for a place to run its judge, with none asked yet (`launch`). */
export function judgeUnsent(output: Record<string, unknown> | null): boolean {
  return record(output?.desk)?.phase === "judge";
}

/** What a later step, the run page and the run's detail read: the decisions, their cost and why the last went to a person. */
export function deskPublic(desk: DeskState): Record<string, unknown> {
  if (desk.decisions.length === 0 && desk.costUsd === 0) return {};
  const why = desk.held?.why ?? desk.heldWhy ?? null;
  return { decisions: desk.decisions, costUsd: desk.costUsd, ...(desk.judgeApiKey ? { judgeApiKey: desk.judgeApiKey } : {}), ...(why ? { held: why } : {}) };
}

/** The session as the turn last saw it, and its host's clock. */
interface DeskReading {
  last: MuxActivity | null;
  clock: HostClock;
}

function gateOf(desk: DeskState, reading: DeskReading): AskGate {
  return {
    settle: (activity) => (desk.held?.id === occurrence(activity.ask ?? null) ? "branch" : "desk"),
    since: desk.since,
    seen: (activity, clock) => {
      reading.last = activity;
      reading.clock = clock;
    },
  };
}

/** Whether the session still shows the held question: the same occurrence, still waiting. */
function stillHeld(held: { id: string }, activity: MuxActivity): boolean {
  return activity.state === "waiting" && occurrence(activity.ask ?? null) === held.id;
}

/** The kind of a held question in a reason, before "question": a permission or a plan; a question is a question already. */
const KIND_WORD: Record<AskDecision["kind"], string> = { permission: "permission", question: "", plan: "plan", other: "" };

/** An ask's occurrence: the id its agent gave it; "none" for no ask or an agent that gives none. */
function occurrence(ask: MuxAsk | null): string {
  return ask?.id ?? "none";
}

/**
 * Which plan row approves: a row that switches the session's mode only when the run started the
 * session in that mode and the workflow may use it (`allowBypass` for bypass); else the row that
 * keeps asking before edits.
 */
export function approveKind(definition: WorkflowDefinition, node: WorkflowNode): ApproveKind {
  const start = definition.nodes.find((candidate) => candidate.type === "agent.start" && candidate.config.session === node.config.session);
  const mode = start?.config.permissionMode;
  if (mode === "planBypass") return definition.allowBypass === true ? "bypass" : "manual";
  if (mode === "acceptEdits") return "acceptEdits";
  if (mode === "auto") return "auto";
  return "manual";
}

/** Keeps a count map small: the newest entries win. */
function bump(counts: Record<string, number>, key: string): Record<string, number> {
  const next = { ...counts, [key]: (counts[key] ?? 0) + 1 };
  const keys = Object.keys(next);
  return keys.length > 100 ? Object.fromEntries(keys.slice(-100).map((name) => [name, next[name] ?? 0])) : next;
}

/**
 * Runs `inner` (the task or the wait) with questions answered by the judge. Without `questions`
 * the step is exactly what it was.
 */
export async function withQuestions<Run, Step extends DeskStep, Session>(
  port: DeskPort<Run, Step, Session>,
  context: DeskContext<Run, Step, Session>,
  inner: (gate: AskGate | undefined, step: Step) => Promise<DeskResult>,
): Promise<DeskResult> {
  const questions = readQuestions(context.node.config);
  if (!questions) return inner(undefined, context.step);
  return new Desk(port, context, questions, inner).go();
}

class Desk<Run, Step extends DeskStep, Session> {
  private step: Step;
  private desk: DeskState;

  constructor(
    private readonly port: DeskPort<Run, Step, Session>,
    private readonly context: DeskContext<Run, Step, Session>,
    private readonly questions: QuestionsConfig,
    private readonly inner: (gate: AskGate | undefined, step: Step) => Promise<DeskResult>,
  ) {
    this.step = context.step;
    this.desk = deskState(context.step.output);
  }

  async go(): Promise<DeskResult> {
    switch (this.desk.phase) {
      case "judge":
        return this.judging();
      case "answer":
        return this.answering();
      case "feedback":
        return this.feedback();
      default:
        return this.turn();
    }
  }

  /** Writes the desk onto the step, letting go of the step's request id so the next request can be recorded. */
  private async save(next: Partial<DeskState>, extra: Record<string, unknown> = {}): Promise<boolean> {
    this.desk = { ...this.desk, ...next };
    const output = { ...(this.step.output ?? {}), ...extra, desk: this.desk };
    if (!(await this.port.save(this.step, output))) return false;
    this.step = { ...this.step, output, dispatchId: null };
    return true;
  }

  private conflict(): DeskResult {
    return { kind: "done", status: "failed", code: "STEP_CONFLICT", message: "Another loop changed this step", retry: "never" };
  }

  /** The turn, through the task or the wait; a question it stops at comes back here. */
  private async turn(): Promise<DeskResult> {
    const reading: DeskReading = { last: null, clock: viewClock({}) };
    const result = await this.inner(gateOf(this.desk, reading), this.step);
    // ⚠ THE 10 S CLOCK IS ONE QUESTION'S. A reading that is not `waiting` (a person answered in the terminal
    // before the hook's report) ends it, or the next question would be handed over at once as `unreported`.
    if ((this.desk.noAskSince ?? null) !== null && !(result.kind === "done" && result.status === "succeeded" && result.branch === "waiting")) {
      if (result.kind === "wait" && result.output) this.desk = { ...this.desk, noAskSince: null };
      else if (!this.step.dispatchId && !(await this.save({ noAskSince: null }))) return this.conflict();
    }
    // Answered in the terminal or through pdmux: the question is no longer a person's, and the run goes on.
    // Its record becomes the person's, at the time the agent saw their keys, else now.
    if (this.desk.held && reading.last && !stillHeld(this.desk.held, reading.last)) {
      const at = personAnswerOutput(reading.last, this.desk.held.since ?? null, reading.clock).humanAnswerAt ?? new Date(this.port.now()).toISOString();
      if (!(await this.save({ held: null, heldWhy: this.desk.held.why, decisions: answeredByPerson(this.desk.decisions, at) }))) return this.conflict();
    }
    // ⚠ AN ANSWER KEPT IN A PAUSE IS FOR ITS OWN QUESTION: once that is gone, a person's answer or the CLI's way on stands.
    if (this.desk.kept && reading.last && !stillHeld({ id: occurrence(this.desk.kept.ask) }, reading.last)) {
      const { ask, verdict, since } = this.desk.kept;
      const at = personAnswerOutput(reading.last, since, reading.clock).humanAnswerAt ?? new Date(this.port.now()).toISOString();
      const entry = { ...this.decision(askKind(ask), askLine(ask), "held", "", HELD_REASON.moved, { costUsd: verdict.costUsd, durationMs: verdict.durationMs }), why: "moved" as const };
      if (!(await this.save({ kept: null, decisions: answeredByPerson(withDecision(this.desk.decisions, entry), at) }))) return this.conflict();
    }
    const open = this.desk.held ? this.whileHeld(this.desk.held, result) : null;
    if (open) return open;
    if (result.kind === "wait") return result.output ? { ...result, output: { ...withoutValues(result.output), desk: this.desk } } : result;
    if (result.kind === "done" && result.status === "succeeded" && result.branch === "waiting") {
      const ask = askOf(result.output?.ask);
      if (this.desk.held?.id !== occurrence(ask)) {
        const { [ASK_UNSEEN_MARK]: unseen, ...output } = result.output ?? {};
        if (unseen === true) return this.hold(ask, "unseen", HELD_REASON.unseen, undefined, { ...result, output });
        if (!ask) {
          const reported = await this.unreported(result);
          if (reported) return reported;
        } else if ((this.desk.noAskSince ?? null) !== null && !(await this.save({ noAskSince: null }))) return this.conflict();
        return this.asked(ask, result);
      }
    }
    return this.finish(result);
  }

  /**
   * A question on the screen with no report from the hooks yet. ⚠ `no-hooks` ONLY WHEN TRUE: when the
   * host says the hooks are absent, or this session's hooks reported no question in this step. Else
   * the screen was read before the hook's report arrived: the step waits for it (`ASK_REPORT_WAIT_MS`)
   * and takes it up when it comes; after that the question is a person's, saying so (`unreported`).
   * Null: hand it over as `no-hooks` (`asked`).
   */
  private async unreported(settled: DeskResult): Promise<DeskResult | null> {
    // ⚠ ALSO THE STEP'S FIRST QUESTION: its report can be behind the screen as any later one's can.
    if ((await this.port.hooksAbsent?.(this.context.run, this.context.node, this.context.session)) === true) return null;
    const now = this.port.now();
    const first = this.desk.noAskSince ?? now;
    if (now - first >= ASK_REPORT_WAIT_MS) return this.hold(null, "unreported", HELD_REASON.unreported, undefined, settled);
    if (this.desk.noAskSince == null && !(await this.save({ noAskSince: first }))) return this.conflict();
    const hostId = this.context.session.hostId;
    return { kind: "wait", wakeKind: "session", wakeKey: hostId, hostId, deadlineAt: this.context.deadline, wakeAt: new Date(first + ASK_REPORT_WAIT_MS) };
  }

  /**
   * A question a person has not answered yet: the step waits for the session until the question's
   * time (`personMinutes`, else the step's own limit), then leaves by `waiting` or fails saying nobody
   * answered. Null: the result is not about the held question.
   */
  private whileHeld(held: NonNullable<DeskState["held"]>, result: DeskResult): DeskResult | null {
    const minutes = this.questions.personMinutes;
    const branch = this.port.hasBranch(this.context.definition, this.context.node, "waiting");
    const atBranch = result.kind === "done" && result.status === "succeeded" && result.branch === "waiting" && occurrence(askOf(result.output?.ask)) === held.id;
    const timedOut = result.kind === "done" && result.status === "failed" && result.code === "WAIT_TIMEOUT";
    // ⚠ WITHOUT `personMinutes` A `waiting` BRANCH LEAVES AT ONCE, as it always did.
    if (atBranch && minutes === null) return null;
    if (result.kind !== "wait" && !atBranch && !timedOut) return null;
    const limit = this.context.deadline.getTime();
    const ends = minutes === null ? limit : Math.min(limit, (held.since ?? this.port.now()) + minutes * 60_000);
    if (timedOut || this.port.now() >= ends) {
      if (branch) return this.finish(atBranch ? result : { kind: "done", status: "succeeded", branch: "waiting", output: { ask: null } });
      const kind = held.kind ? KIND_WORD[held.kind] : "";
      const words = kind ? `Nobody answered the CLI's ${kind} question` : "Nobody answered the CLI's question";
      const when = minutes !== null && ends < limit ? `in ${minutes} minutes` : "before the step's time limit";
      return this.finish({ kind: "done", status: "failed", code: "QUESTION_UNANSWERED", message: `${words} ${when}`, retry: "never", output: result.kind === "done" ? result.output : {} });
    }
    const hostId = this.context.session.hostId;
    const wakeAt = new Date(ends);
    if (result.kind === "wait") {
      const sooner = result.wakeAt && result.wakeAt.getTime() < ends ? result.wakeAt : wakeAt;
      return { ...result, wakeAt: sooner, ...(result.output ? { output: { ...withoutValues(result.output), desk: this.desk } } : {}) };
    }
    return { kind: "wait", wakeKind: "session", wakeKey: hostId, hostId, deadlineAt: this.context.deadline, wakeAt };
  }

  /** A result that ends the step: what was decided goes on its output; the desk's own state does not. */
  private finish(result: DeskResult): DeskResult {
    if (result.kind !== "done" && result.kind !== "attention") return result;
    const { desk: _state, ...output } = withoutValues({ ...(result.output ?? {}) });
    return { ...result, output: { ...output, ...deskPublic(this.desk) } };
  }

  private decision(kind: AskDecision["kind"], question: string, by: AskDecision["by"], answer: string, reason: string, cost: { costUsd: number | null; durationMs: number | null }): AskDecision {
    // ⚠ WITHOUT VALUES: the judge's reason and the refusal's words can repeat a token of the command.
    return { at: new Date(this.port.now()).toISOString(), kind, question, answer: maskValues(answer), reason: maskValues(reason), by, ...cost };
  }

  /** A question this step will not answer: a person's, by the `waiting` branch where the step has it, else as an open question always was. */
  private async hold(ask: MuxAsk | null, why: AskHeld, reason: string, cost: { costUsd: number | null; durationMs: number | null } = { costUsd: null, durationMs: null }, settled?: DeskResult, detail?: string): Promise<DeskResult> {
    // ⚠ HELD, NOT ANSWERED: nobody has answered yet. A person's answer turns it into theirs (`turn`).
    // ⚠ THE CODE, NOT ONLY THE ENGLISH: a page words pdmux's own reasons in its reader's language; the AI's stay its own.
    const own = why === "judge" && reason !== HELD_REASON.judge;
    const entry = { ...this.decision(askKind(ask), ask ? askLine(ask) : "", "held", "", reason, cost), ...(own ? {} : { why }), ...(detail ? { detail: maskValues(detail) } : {}) };
    const { held, fresh } = this.heldOf(ask, why, entry.kind);
    if (!(await this.save({ phase: "turn", ask: null, held, decisions: withDecision(this.desk.decisions, entry), press: null, verdict: null, judgeUntil: null, noAskSince: null }))) return this.conflict();
    if (this.port.hasBranch(this.context.definition, this.context.node, "waiting") && this.questions.personMinutes === null) {
      if (settled?.kind === "done") return this.finish(settled);
      return this.finish({ kind: "done", status: "succeeded", branch: "waiting", output: { ask } });
    }
    if (fresh) this.tell(held, entry.kind);
    return this.turn();
  }

  /**
   * A question held for a person, as every hold keeps it, `hold` or `moved`: the person's time starts
   * when it is first held and stays (`whileHeld` ends the step on it), and only a new question is fresh.
   */
  private heldOf(ask: MuxAsk | null, why: AskHeld, kind: AskDecision["kind"]): { held: NonNullable<DeskState["held"]>; fresh: boolean } {
    // ⚠ AN ASK WITHOUT AN ID: every one has the occurrence "none", so its words tell one from the next.
    const key = ask && ask.id === undefined ? askKey(ask) : undefined;
    const fresh = this.desk.held?.id !== occurrence(ask) || this.desk.held?.key !== key;
    const since = fresh ? this.port.now() : (this.desk.held?.since ?? this.port.now());
    return { held: { id: occurrence(ask), why, since, kind, ...(key ? { key } : {}) }, fresh };
  }

  /** Told once per question: a question without an id is named by its hold, which starts once for it. */
  private tell(held: NonNullable<DeskState["held"]>, kind: AskDecision["kind"]): void {
    this.port.heldForPerson?.(this.context.run, this.context.step, { id: held.key ? `none-${held.since}` : held.id, kind });
  }

  private async asked(ask: MuxAsk | null, settled: DeskResult): Promise<DeskResult> {
    const why = askUnjudgeable(ask);
    if (why || !ask) return this.hold(ask, why ?? "no-hooks", HELD_REASON[why ?? "no-hooks"], undefined, settled);
    if (!ask.id) return this.hold(ask, "agent-too-old", HELD_REASON["agent-too-old"], undefined, settled);
    if (this.context.run.dryRun) return this.hold(ask, "dry-run", HELD_REASON["dry-run"], undefined, settled);
    if (await this.port.holds(this.context.run)) return this.stand();
    const kept = this.desk.kept;
    if (kept && occurrence(kept.ask) === ask.id) return this.answer(kept.ask, kept.press, kept.verdict);
    const key = askKey(ask);
    const auto = ask.kind === "permission" && ask.mode === "auto";
    const resultFile = this.port.resultFile?.(this.context.run, this.context.node, this.step) ?? null;
    if (ownResultFile(ask, resultFile) && resultFile) {
      // ⚠ PDMUX'S OWN FILE: no judge, no cost, not counted towards `max`. The agent checks the path itself.
      if (auto) return this.hold(ask, "auto-mode", HELD_REASON["auto-mode"], undefined, settled);
      if (!(await this.port.agentCanMatch(this.context.run, this.context.session.hostId))) return this.hold(ask, "agent-too-old", HELD_REASON["agent-too-old"], undefined, settled);
      const allow = askPress({ kind: "allow" }, ask, "manual");
      const press = { ...allow, answer: { ...allow.answer, resultFile } };
      return this.answer(ask, press, { reason: OWN_FILE_REASON, costUsd: null, durationMs: null, by: "pdmux" });
    }
    if (ask.kind === "permission") {
      if ((this.desk.refused[key] ?? 0) + 1 >= QUESTIONS_REPEAT_LIMIT) return this.hold(ask, "repeated", HELD_REASON.repeated, undefined, settled);
      if (!auto && !NO_MEMORY_TOOLS.test(ask.tool ?? "") && this.desk.allowedKeys.includes(key)) {
        if (!(await this.port.agentCanMatch(this.context.run, this.context.session.hostId))) return this.hold(ask, "agent-too-old", HELD_REASON["agent-too-old"], undefined, settled);
        return this.answer(ask, askPress({ kind: "allow" }, ask, "manual"), { reason: "The AI allowed the same permission earlier in this step", costUsd: null, durationMs: null });
      }
    } else {
      const seen = bump(this.desk.seen, key);
      if (!(await this.save({ seen }))) return this.conflict();
      if ((seen[key] ?? 0) >= QUESTIONS_REPEAT_LIMIT) return this.hold(ask, "repeated", HELD_REASON.repeated, undefined, settled);
    }
    if (this.desk.judged >= this.questions.max) return this.hold(ask, "max", HELD_REASON.max, undefined, settled);
    if (!(await this.port.agentCanMatch(this.context.run, this.context.session.hostId))) return this.hold(ask, "agent-too-old", HELD_REASON["agent-too-old"], undefined, settled);
    const until = Math.min(this.port.now() + JUDGE_DEFAULT_TIMEOUT_SEC * 1000, this.context.deadline.getTime());
    if (!(await this.save({ phase: "judge", ask, judgeUntil: until, judged: this.desk.judged + 1, press: null, verdict: null }))) return this.conflict();
    return this.launch();
  }

  /**
   * The question stays open while the run is paused: no judge is asked and nothing is pressed. ⚠ THE STEP GOES ON
   * LOOKING, unlike one that would only send: a person may answer, and the turn may end. Its time limit stands (`goOn`).
   */
  private stand(): DeskResult {
    const hostId = this.context.session.hostId;
    const output = { ...(this.step.output ?? {}), desk: this.desk };
    return { kind: "wait", wakeKind: "session", wakeKey: hostId, hostId, deadlineAt: this.context.deadline, output: stands(output, this.port.now()) ?? output };
  }

  /** Answers the question: the press goes out, or is kept while the run is paused and the turn is heard (`asked`). */
  private async answer(ask: MuxAsk, press: AskPress, verdict: NonNullable<DeskState["verdict"]>, counted: Partial<DeskState> = {}): Promise<DeskResult> {
    if (await this.port.holds(this.context.run)) {
      if (!(await this.save({ phase: "turn", ask: null, press: null, verdict: null, judgeUntil: null, kept: { ask, press, verdict, since: this.port.now() }, ...counted }))) return this.conflict();
      return this.turn();
    }
    if (!(await this.save({ phase: "answer", ask, press, verdict, judgeUntil: null, kept: null, ...counted }))) return this.conflict();
    return this.press(ask, press);
  }

  /** A judge that was not started before the pause is not asked in it: the question is taken up anew after it, as if it had not been counted. */
  private async unasked(ask: MuxAsk | null): Promise<DeskResult> {
    const key = ask && ask.kind !== "permission" ? askKey(ask) : null;
    const seen = key ? { ...this.desk.seen, [key]: Math.max(0, (this.desk.seen[key] ?? 0) - 1) } : this.desk.seen;
    if (!(await this.save({ phase: "turn", ask: null, judgeUntil: null, judged: Math.max(0, this.desk.judged - 1), seen }))) return this.conflict();
    return this.turn();
  }

  private async launch(): Promise<DeskResult> {
    const ask = this.desk.ask;
    if (!ask) return this.hold(null, "no-hooks", HELD_REASON["no-hooks"]);
    const nonce = randomBytes(8).toString("hex");
    const rulesText = this.questions.rules;
    const [purpose, filled] = await Promise.all([
      this.port.purpose(this.context.run, this.context.definition, this.context.node, this.context.session),
      rulesText ? this.port.rules(this.context.run, rulesText, (value) => fenced(nonce, value)) : Promise.resolve(null),
    ]);
    // ⚠ RULES THAT CANNOT BE FILLED IN ARE NOT DROPPED: no judge decides without the author's rules.
    if (filled && !filled.ok) return this.hold(ask, "rules", `${HELD_REASON.rules}: ${filled.missing}`, undefined, undefined, filled.missing);
    const rules = filled?.ok ? filled.text : null;
    const resultFile = this.port.resultFile?.(this.context.run, this.context.node, this.step) ?? null;
    const stdin = decideStdin({ purpose, rules, ask, history: this.desk.decisions, nonce, resultFile, refusedOutside: (this.desk.outside ?? 0) > 0 });
    if (stdin === null) return this.hold(ask, "judge-failed", "The question and the task were too long to send to the judge");
    const timeoutMs = Math.max(1_000, (this.desk.judgeUntil ?? this.port.now()) - this.port.now());
    const exec = judgeExec(ask, this.questions.model, timeoutMs);
    const launched = await this.port.launchJudge(this.context.run, this.step, this.context.session.hostId, exec.command, exec.args, stdin, timeoutMs, (result) => readDecision(result, ask));
    return launched.kind === "wait" ? { ...launched, wakeAt: this.judgeEnd() } : launched;
  }

  /** When a judge that has not answered is given up: its own end and grace, which the step wakes for (no later wake it had). */
  private judgeEnd(): Date {
    return new Date((this.desk.judgeUntil ?? this.port.now()) + JUDGE_GRACE_MS);
  }

  private async judging(): Promise<DeskResult> {
    const ask = this.desk.ask;
    // Recorded, but its slot or its send never came: launch it (again) while there is time.
    if (!this.step.dispatchId) {
      if (await this.port.holds(this.context.run)) return this.unasked(ask);
      if ((this.desk.judgeUntil ?? 0) <= this.port.now()) return this.hold(ask, "judge-failed", "The judge did not answer in time");
      return this.launch();
    }
    const verdict = verdictOn(this.step);
    if (!verdict) {
      if ((this.desk.judgeUntil ?? 0) + JUDGE_GRACE_MS > this.port.now()) {
        return { kind: "wait", wakeKind: "exec", wakeKey: this.step.dispatchId, hostId: this.context.session.hostId, deadlineAt: this.judgeEnd(), wakeAt: this.judgeEnd() };
      }
      const left = await this.port.letJudgeGo(this.step);
      if (!left) return this.conflict();
      this.step = { ...this.step, ...left };
      // Its answer came in the last moment: it counts as any other.
      if (left.dispatchId) return this.judging();
      return this.hold(ask, "judge-failed", "The judge did not answer in time");
    }
    // A failed judge's cost counts as much as an answering one's.
    this.desk = withAnswer(this.desk, verdict);
    // Read: the judge's raw words leave the step with the next save; its decision keeps them masked.
    const { deskResult: _read, ...unread } = this.step.output ?? {};
    this.step = { ...this.step, output: unread };
    if (!verdict.ok) return this.hold(ask, "judge-failed", `The judge could not answer: ${verdict.message}`, { costUsd: verdict.costUsd, durationMs: null }, undefined, verdict.said ?? verdict.message);
    const cost = { costUsd: verdict.costUsd, durationMs: verdict.durationMs };
    if (verdict.act.kind === "person" || !ask) return this.hold(ask, "judge", verdict.reason || HELD_REASON.judge, cost);
    if (verdict.act.kind === "allow" && ask.mode === "auto") return this.hold(ask, "auto-mode", HELD_REASON["auto-mode"], cost);
    const press = askPress(verdict.act as Exclude<AskAct, { kind: "person" }>, ask, approveKind(this.context.definition, this.context.node));
    return this.answer(ask, press, { reason: maskValues(verdict.reason), ...cost });
  }

  private press(ask: MuxAsk, press: AskPress): Promise<DeskResult> {
    return this.port.send(this.context.run, this.step, this.context.session, "keys", { keys: [], text: press.text, submit: false, askId: ask.id, answer: press.answer });
  }

  private async answering(): Promise<DeskResult> {
    const ask = this.desk.ask;
    const press = this.desk.press;
    // A pause took the press back before the agent had it: it is kept for after the pause, or goes out now that it is over.
    if (!this.step.dispatchId && ask && press && this.desk.verdict) return this.answer(ask, press, this.desk.verdict);
    const delivered = await this.port.awaitDispatch(this.context.run, this.step, this.context.session, "keys");
    if (delivered.kind === "wait" || delivered.kind === "blocked") return delivered;
    const cost = { costUsd: this.desk.verdict?.costUsd ?? null, durationMs: this.desk.verdict?.durationMs ?? null };
    if (delivered.kind === "done" && delivered.status === "failed" && (delivered.code === "ASK_CHANGED" || delivered.code === "NOT_WAITING")) {
      // A person answered meanwhile, or the CLI moved on. `NOT_WAITING` says that nothing was pressed.
      // `ASK_CHANGED` may come behind the answer's own Enter, when that took another row.
      return this.moved(ask, cost, delivered.code, delivered.message);
    }
    // The Escape of a refusal went in and its words could not follow: refused all the same, with a note.
    const wordless = delivered.kind === "done" && delivered.status === "failed" && delivered.code === REFUSED_NO_WORDS && press?.answer.act === "refuse";
    // ⚠ ONLY AFTER AN ALLOW: a refusal the agent would not press is a person's, never sent again.
    const refusal = delivered.kind === "done" && delivered.status === "failed" && press?.answer.act === "allow" ? ownRefusal(delivered.code) : null;
    if (refusal && ask) return this.refuse(refusal, ask, cost);
    if (delivered.kind === "done" && delivered.status === "failed" && /^(ANSWER_|PERSON_TYPING)/.test(delivered.code ?? "")) {
      // The agent did not recognise what it saw, or a person is at the keys: theirs from here.
      return this.hold(ask, "not-pressed", `${HELD_REASON["not-pressed"]}: ${delivered.message ?? delivered.code ?? ""}`, cost);
    }
    if (delivered.kind !== "done" || (delivered.status !== "succeeded" && !wordless) || !ask || !press) return this.finish(delivered);
    const reason = this.desk.verdict?.reason ?? "";
    const by = this.desk.verdict?.by ?? "ai";
    const refusedWhy = this.desk.verdict?.refused;
    const entry = { ...this.decision(askKind(ask), askLine(ask), by, press.answerText, wordless ? `${reason} (${NO_WORDS_NOTE})`.trim() : reason, cost), ...(refusedWhy ? { refused: refusedWhy } : {}) };
    const next: Partial<DeskState> = { decisions: withDecision(this.desk.decisions, entry), press: null, ask: null };
    if (ask.kind === "permission") {
      const refused = press.answer.act === "refuse";
      this.port.allowed(this.context.run, this.step, this.context.session.hostId, { decision: refused ? "refuse" : "allow-once", subject: allowedSubject(ask), by });
      const key = askKey(ask);
      if (refused) next.refused = bump(this.desk.refused, key);
      else if (!this.desk.allowedKeys.includes(key)) next.allowedKeys = [...this.desk.allowedKeys, key].slice(-50);
    }
    const sentAt = typeof delivered.output?.sentAt === "string" ? Date.parse(delivered.output.sentAt) : this.port.now();
    const since: DeskSince = { sentAt, doneAt: this.port.now(), ...(ask.id ? { askId: ask.id } : {}) };
    if (!(await this.save({ ...next, phase: "turn", since }, { sawWork: false }))) return this.conflict();
    return this.turn();
  }

  /**
   * A person answered (or the CLI moved on) before the AI's answer was confirmed.
   * ⚠ NEVER ANSWERED AGAIN BY ITSELF ON `ASK_CHANGED`: the AI's keys may be in, with another answer.
   * ⚠ A PERSON'S ANSWER KEEPS THE RUN. The step goes back to waiting for the turn, never out by the
   * `waiting` branch with an ask that is gone.
   * ⚠ `NOT_WAITING` ON THE SAME OCCURRENCE IS TAKEN UP AGAIN ONCE. The agent also says so when its look
   * fell between two events of the CLI (another tool call of the same message starting or ending while
   * the dialog stays open): if the same occurrence is still open, the question is judged again, or
   * pressed again, by the usual rules (`asked`). Refused a second time, it is a person's (`held`).
   * `ASK_CHANGED` names another occurrence: the one answered is a person's at once.
   */
  private async moved(ask: MuxAsk | null, cost: { costUsd: number | null; durationMs: number | null }, code?: string, message?: string): Promise<DeskResult> {
    const entry = { ...this.decision(askKind(ask), ask ? askLine(ask) : "", "held", "", message ? `${HELD_REASON.moved}: ${message}` : HELD_REASON.moved, cost), why: "moved" as const };
    const id = occurrence(ask);
    const again = code === "NOT_WAITING" && Boolean(ask?.id) && this.desk.moved !== id;
    // ⚠ HELD AS EVERY HOLD IS (`heldOf`): told once, its person's time started once. Saved without a
    // start, it was told to nobody and its time began again at every look, until the step's own limit.
    const hold = again ? null : this.heldOf(ask, "moved", entry.kind);
    // Taken up again, the question is judged once more and gets that record: none here that would wait for nobody.
    const decisions = again ? this.desk.decisions : withDecision(this.desk.decisions, entry);
    if (!(await this.save({ phase: "turn", ask: null, held: hold?.held ?? null, moved: again ? id : (this.desk.moved ?? null), decisions, press: null, verdict: null, judgeUntil: null }))) return this.conflict();
    if (hold?.fresh) this.tell(hold.held, entry.kind);
    return this.turn();
  }

  /**
   * The agent did not press what the AI allowed, for a reason pdmux can tell the CLI itself: the dialog shows only
   * the end of the command or of what is written to a file (`ANSWER_PARTIAL`), or the file is outside the working folder (`ANSWER_OUTSIDE`). pdmux
   * refuses it with its own words, no judge, by `pdmux`, and the turn goes on. ⚠ A REFUSAL IS ALL IT SENDS: the
   * agent's check stands, and nothing here allows what it kept back. After `OWN_REFUSALS` of that kind in this step
   * the question is a person's, saying why. The count is saved before the refusal leaves.
   */
  private async refuse(why: OwnRefusal, ask: MuxAsk, cost: { costUsd: number | null; durationMs: number | null }): Promise<DeskResult> {
    const count = (this.desk[why] ?? 0) + 1;
    if (count > OWN_REFUSALS) return this.hold(ask, why, HELD_REASON[why], cost);
    const resultFile = this.port.resultFile?.(this.context.run, this.context.node, this.step) ?? null;
    const own =
      why === "partial"
        ? { ...partialRefusal(ask, resultFile), counted: { partial: count } }
        : { words: outsideWords(resultFile), reason: OUTSIDE_REASON, counted: { outside: count } };
    const press = askPress({ kind: "refuse", words: own.words }, ask, "manual");
    return this.answer(ask, press, { reason: own.reason, costUsd: null, durationMs: null, by: "pdmux", refused: why }, own.counted);
  }

  /** An older desk's refusal words waiting to be sent: the agent sends them itself now, so this only goes back to the turn. */
  private async feedback(): Promise<DeskResult> {
    if (!(await this.save({ phase: "turn", press: null }))) return this.conflict();
    return this.turn();
  }
}

/** The agent's code for a refusal whose Escape went in and whose words could not follow. */
const REFUSED_NO_WORDS = "REFUSED_NO_WORDS";
const NO_WORDS_NOTE = "refused; the words to the CLI could not follow";

/** A step output whose `ask` (the CLI's own words, kept on the run) is masked (`maskedAsk`). */
function withoutValues(output: Record<string, unknown>): Record<string, unknown> {
  if (!("ask" in output) || output.ask === null) return output;
  return { ...output, ask: maskedAsk(askOf(output.ask)) };
}

function askOf(value: unknown): MuxAsk | null {
  const parsed = muxAskSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The reason a decision record gives when the question went to a person without a judge's words. */
export const HELD_REASON: Record<AskHeld, string> = {
  "no-hooks": "The CLI's hooks are not installed on this host, so the question could not be read; a person answers it",
  unreported: "The CLI's hooks did not report the question on the screen within 10 s, so a person answers it",
  multi: "A question that takes several answers at once goes to a person",
  truncated: "The question was too long to read whole, so a person answers it",
  shape: "This kind of question cannot be answered by the AI",
  judge: "The AI said a person has to decide",
  "judge-failed": "The AI could not decide",
  repeated: "The same question, or a permission refused twice already, came a third time in this step",
  max: "This step asked the AI as many times as it may",
  "agent-too-old": "The host's agent is too old to name each question it holds; update it from the dashboard",
  moved: "A person answered in the terminal, or the CLI went on, before the AI's answer was confirmed",
  partial: "The CLI's dialog again showed only a part of the command or of what it writes to a file, after pdmux refused that twice in this step, so a person answers",
  outside: "The AI allowed a write outside the session's working folder again after pdmux refused such writes twice in this step, so a person answers",
  "not-pressed": "The agent did not press the answer, or could not confirm that it went in",
  "auto-mode": "In auto mode a permission the CLI still asks for is a person's; the AI may not allow it",
  "dry-run": "A dry run: the AI would answer this, and no judge was run",
  rules: "The author's rules name a value this run does not have, so no judge was run",
  unseen: "The CLI kept waiting after the last answer and the step could not tell what it asks now, so a person answers it",
};
