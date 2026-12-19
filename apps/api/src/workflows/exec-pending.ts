import { cutTextEnd, textLength, type ExecPending } from "@pdmux/core";

import { EXEC_ATTEMPT_TAIL, keptExecAttempts, launchedAt } from "./exec-attempts";
import { keptLost } from "./exec-lost";
import { sumCosts } from "./reported-cost";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * A `host.exec` that waits for what it asks after to be finished (`retry.pending`): the command answered with a code that says
 * "not yet", and runs again after a fixed time. The wait is one object on the step's own output, replaced at each answer: a call
 * a minute for four hours writes 240 times and leaves one.
 *
 * ⚠ NOT AN ATTEMPT THAT FAILED. The step keeps no code and no sentence of it, its attempt number stays, and none of these
 * calls is in the list of earlier attempts. What each of them cost still counts.
 */

type Output = Record<string, unknown>;

const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);

/** The wait as it stands on an output. The whole object, with `last`, only while the step has no result of its own. */
function heldPending(output: Output | null | undefined): Output | null {
  return isOutput(output?.pending) ? output.pending : null;
}

/** The wait, to be carried onto what replaces `output`. Nothing when the step never waited. */
export function keptPending(output: Output | null | undefined): { pending?: Output } {
  const pending = heldPending(output);
  return pending ? { pending } : {};
}

/** The wait once an answer ended it: how long it took stays, what the last of its calls printed does not. */
function endedPending(output: Output | null | undefined): { pending?: Output } {
  const { last: _last, ...pending } = heldPending(output) ?? {};
  return Object.keys(pending).length > 0 ? { pending } : {};
}

/** How an attempt ends, with how long the step waited before. */
export function withPendingKept<T extends { kind: string }>(end: T, held: Output | null | undefined): T {
  if (!("output" in end) || !isOutput(end.output)) return end;
  return { ...end, output: { ...end.output, ...endedPending(held) } };
}

/** The step of a run whose attempts are counted, and the changes persons made to the run. */
export interface CountedStep {
  run: Pick<WorkflowRun, "changes">;
  step: Pick<WorkflowStep, "nodeId" | "pass">;
}

/** The attempt that a person's last "try again" of this step, in this pass, began; 0 when nobody tried it again. */
function triedAgainAt({ run, step }: CountedStep): number {
  const last = (run.changes ?? []).filter((change) => change.action === "retry" && change.nodeId === step.nodeId && (change.pass ?? 0) === step.pass).at(-1);
  return last?.attempt ?? 0;
}

/**
 * How many attempts of the step are settled, so that they are not counted against its retries. Two things settle them: a
 * "not yet", which says that host and command were well, and a person who read how the step ended and tried it again.
 * ⚠ WITHOUT THE FIRST a few short absences of a host over four hours would end the wait, and without the second the first
 * absence after a person's retry ended the run at once. The attempts keep their numbers: only what they count against starts again.
 */
export function settledAttempts(of: CountedStep, output: Output | null | undefined): number {
  const attempt = heldPending(output)?.attempt;
  return Math.max(typeof attempt === "number" ? attempt : 0, triedAgainAt(of));
}

/** Whether an attempt lost its answer and neither a "not yet" nor a person's retry has come since: nobody knows what that command did. */
export function lostUnsettled(of: CountedStep, output: Output | null | undefined): boolean {
  const settled = settledAttempts(of, output);
  return (keptLost(output).lostAnswers ?? []).some((lost) => isOutput(lost) && typeof lost.attempt === "number" && lost.attempt > settled);
}

/** One answer that says "not yet", with what the step held when it came. */
export interface PendingCall {
  step: { nodeType: string; attempt: number; output: Output | null; startedAt: Date | null };
  /** The command's result as the step would end with it (`awaitExec`), and what it reported. */
  ended: Output;
  pending: ExecPending;
  now: number;
}

/**
 * What the step holds until the next call, and when that is; null once the limit is over, when this answer is the last word.
 *
 * ⚠ COUNTED FROM THE FIRST CALL, BY THE CLOCK. A pause, a host that was away and a server that was down take from it. But the
 * step never gives up unasked: the last call is at the limit, or as soon after it as the step can run.
 */
export function nextPendingCall({ step, ended, pending, now }: PendingCall): { at: Date; output: Output } | null {
  const before = heldPending(step.output);
  const sent = launchedAt(step) ?? step.startedAt ?? new Date(now);
  const since = typeof before?.since === "string" ? Date.parse(before.since) : sent.getTime();
  const until = since + pending.limitMinutes * 60_000;
  if (now >= until) return null;
  const { launchedAt: _sent, earlierCostUsd, firstStartedAt, ...attempts } = keptExecAttempts(step.output);
  const stdout = typeof ended.stdout === "string" ? ended.stdout : "";
  const stderr = typeof ended.stderr === "string" ? ended.stderr : "";
  const cost = sumCosts([earlierCostUsd, ended.costUsd]);
  const held: Output = {
    ...attempts,
    ...(cost !== null ? { earlierCostUsd: cost } : {}),
    firstStartedAt: firstStartedAt ?? sent.toISOString(),
    ...keptLost(step.output),
    // Where the conversation of the AI it ran is, and what it reported that could not be read: of the last call, as ever.
    ...(ended.transcriptPath !== undefined ? { transcriptPath: ended.transcriptPath } : {}),
    ...(ended.reportProblem !== undefined ? { reportProblem: ended.reportProblem } : {}),
  };
  // ⚠ NEVER SERVED AS A PART OF THE OUTPUT: `pendingView` takes it out, so no page has to know this key.
  held.pending = {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    calls: (typeof before?.calls === "number" ? before.calls : 0) + 1,
    lastAt: new Date(now).toISOString(),
    attempt: step.attempt,
    last: {
      exitCode: ended.exitCode ?? null,
      stdout: cutTextEnd(stdout, EXEC_ATTEMPT_TAIL),
      stderr: cutTextEnd(stderr, EXEC_ATTEMPT_TAIL),
      truncated: ended.truncated === true || textLength(stdout) > EXEC_ATTEMPT_TAIL || textLength(stderr) > EXEC_ATTEMPT_TAIL,
    },
  };
  return { at: new Date(Math.min(now + pending.everySec * 1_000, until)), output: held };
}

/** The wait of a step as its reader gets it: since when, until when at the latest, how often it was asked, and when next. */
export interface PendingView {
  /** When the first call that said "not finished yet" was sent. */
  since: string;
  /** When the step gives up, if the command still says so then. */
  until: string;
  /** How many calls have said so. */
  calls: number;
  /** When the last of them answered. */
  lastAt: string;
  /** When the command runs again; null while it runs, waits for a place on its host or for a retry, and once the step is over. */
  nextAt: string | null;
}

/**
 * A step's output and its wait as they are served. The wait is a field of the step, not a part of what the command gave. While
 * the step has no result of its own, what the last call printed is shown as its output, so whoever may not read outputs gets none of it.
 */
export function pendingView(step: { status: string; code: string | null; wakeKind: string | null; wakeAt: Date | null; output: Output | null }): { output: Output | null; pending?: PendingView } {
  const held = heldPending(step.output);
  if (!step.output || !held) return { output: step.output };
  const { pending: _held, ...output } = step.output;
  const { since, until, calls, lastAt, last } = held;
  const goesOn = step.status === "queued" || step.status === "running" || step.status === "waiting";
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const asksAgain = step.status === "queued" && step.wakeKind === null && step.code === null && step.wakeAt !== null;
  return {
    output: { ...(goesOn && isOutput(last) ? last : {}), ...output },
    pending: { since: text(since), until: text(until), calls: typeof calls === "number" ? calls : 0, lastAt: text(lastAt), nextAt: asksAgain ? (step.wakeAt?.toISOString() ?? null) : null },
  };
}
