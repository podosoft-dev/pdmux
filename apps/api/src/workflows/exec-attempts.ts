import { cutText, cutTextEnd } from "@pdmux/core";
import { withoutReportedPlaces } from "./exec-report";
import type { AttemptEnd } from "./judge-attempts";
import { sumCosts } from "./reported-cost";

/**
 * The earlier attempts of a `host.exec` step, on the step's own output, as a judge's are (`judge-attempts.ts`). A command that
 * is tried again until something is ready ends with one exit code; without these nobody could say when the first try began,
 * how often it was tried, or what the tries before had printed.
 */

type Output = Record<string, unknown>;

const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);

/** The most attempts kept, the newest ones, as of a judge. What is dropped is counted (`earlierAttempts`). */
export const EXEC_ATTEMPTS_KEPT = 10;

/** How much of each stream an earlier attempt keeps, in characters (code points): its end, where a command says how it went. */
export const EXEC_ATTEMPT_TAIL = 2 * 1024;

/** What a command that reports says of itself (`exec-report.ts`), on its own output or on an earlier attempt. */
const REPORTED = ["costUsd", "conversationId", "totalCostUsd", "transcriptPath", "reportProblem"] as const;

function reportedOf(output: Output): Output {
  return Object.fromEntries(REPORTED.flatMap((key) => (output[key] === undefined ? [] : [[key, output[key]]])));
}

/**
 * A command step's output as its command is sent: from here on the attempt counts, not from when the step got in line for a free place.
 * Why it stood there is over (`heldFor`).
 */
export function launchedOutput(output: Output | null | undefined, at: Date): Output {
  const { heldFor: _inLine, ...rest } = output ?? {};
  return { ...rest, launchedAt: at.toISOString() };
}

/** When the command of the attempt a step is on was sent; null before that, and on any other step. */
export function launchedAt(step: { nodeType: string; output: Output | null | undefined }): Date | null {
  const at = step.nodeType === "host.exec" && typeof step.output?.launchedAt === "string" ? Date.parse(step.output.launchedAt) : Number.NaN;
  return Number.isFinite(at) ? new Date(at) : null;
}

/**
 * What a command step's output holds beside the command's own result, to be carried onto what replaces it: when the command was
 * sent, and the attempts before it, if there were any.
 */
export function keptExecAttempts(output: Output | null | undefined): { launchedAt?: string; previousAttempts?: unknown[]; earlierAttempts?: number; earlierCostUsd?: number; firstStartedAt?: string } {
  return {
    ...(typeof output?.launchedAt === "string" ? { launchedAt: output.launchedAt } : {}),
    ...(Array.isArray(output?.previousAttempts) && output.previousAttempts.length > 0 ? { previousAttempts: output.previousAttempts } : {}),
    ...(typeof output?.earlierAttempts === "number" ? { earlierAttempts: output.earlierAttempts } : {}),
    ...(typeof output?.earlierCostUsd === "number" ? { earlierCostUsd: output.earlierCostUsd } : {}),
    ...(typeof output?.firstStartedAt === "string" ? { firstStartedAt: output.firstStartedAt } : {}),
  };
}

/** How a command step ends, with what `held` (its output until then) has beside the command's result: what it reported, and the attempts before. */
export function withExecKept<T extends { kind: string }>(end: T, held: Output | null | undefined): T {
  if (!held || !("output" in end) || !isOutput(end.output)) return end;
  return { ...end, output: { ...end.output, ...reportedOf(held), ...keptExecAttempts(held) } };
}

/**
 * One attempt that is over. `output` is what the step ended with, or what it held when no answer had come (`result`).
 *
 * ⚠ A COMMAND THAT DID NOT RUN, OR WHOSE ANSWER WAS LOST, HAS ITS TIMES, ITS CODE AND ITS SENTENCE ONLY: the host was offline,
 * refused it, did not know it or went silent. -1 and two empty streams there are the absence of a result, and shown as one they
 * would read like a command that failed.
 */
function execAttempt(output: Output, end: AttemptEnd): Output {
  const result = isOutput(output.result) ? output.result : output;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const exitCode = typeof result.exitCode === "number" ? result.exitCode : null;
  // An agent that went silent is put down as a timeout too, with the same -1: nobody knows how that command ended.
  const timedOut = result.timedOut === true && end.code !== "EXEC_UNCONFIRMED";
  const ran = exitCode !== null && (exitCode >= 0 || timedOut || stdout !== "" || stderr !== "" || end.code === "EXIT_NONZERO");
  // One that never came as far as that has the engine's own start.
  const started = launchedAt({ nodeType: "host.exec", output }) ?? end.startedAt ?? null;
  return {
    startedAt: started?.toISOString() ?? null,
    at: end.at.toISOString(),
    code: end.code ?? null,
    message: end.message ? cutText(end.message, 512) : null,
    ...(ran
      ? {
          exitCode,
          timedOut,
          durationMs: started ? Math.max(0, end.at.getTime() - started.getTime()) : null,
          stdout: cutTextEnd(stdout, EXEC_ATTEMPT_TAIL),
          stderr: cutTextEnd(stderr, EXEC_ATTEMPT_TAIL),
        }
      : {}),
    ...reportedOf(output),
    // Its answer may still come: what it reports to have cost is found by this (`withLateCost`).
    ...(end.commandId && exitCode === null ? { commandId: end.commandId } : {}),
  };
}

/**
 * What a command step begins its next attempt with: the attempts before it, oldest first, the one that just ended last. Of those
 * that are dropped because there are too many, how many they were and what they cost stays, and when the first one began.
 */
export function nextExecOutput(output: Output | null | undefined, end: AttemptEnd): Output {
  const kept = keptExecAttempts(output);
  const attempt = execAttempt(output ?? {}, end);
  const attempts = [...(kept.previousAttempts ?? []), attempt];
  const dropped = attempts.slice(0, -EXEC_ATTEMPTS_KEPT);
  const earlierAttempts = (kept.earlierAttempts ?? 0) + dropped.length;
  const earlierCostUsd = sumCosts([kept.earlierCostUsd, ...dropped.map((one) => (isOutput(one) ? one.costUsd : null))]);
  const firstStartedAt = kept.firstStartedAt ?? attempt.startedAt;
  // ⚠ NOT `launchedAt`: the next attempt is not sent yet.
  return {
    previousAttempts: attempts.slice(-EXEC_ATTEMPTS_KEPT),
    ...(earlierAttempts > 0 ? { earlierAttempts } : {}),
    ...(earlierCostUsd !== null ? { earlierCostUsd } : {}),
    ...(firstStartedAt ? { firstStartedAt } : {}),
  };
}

/**
 * When a judge's first attempt began, as far as it is known: its oldest kept attempt says when it ended and how long its CLI ran.
 * ⚠ THE CLI'S OWN NUMBER, so never from before the step was made, nor from before the end on a step that was made again after it
 * (carried over by a run that continues another).
 */
function judgeBegan(step: { output: Output | null; createdAt: Date }): Date | null {
  const first: unknown = Array.isArray(step.output?.previousAttempts) ? step.output.previousAttempts[0] : null;
  const ended = isOutput(first) && typeof first.at === "string" ? Date.parse(first.at) : Number.NaN;
  if (!isOutput(first) || !Number.isFinite(ended)) return null;
  const took = typeof first.durationMs === "number" && first.durationMs >= 0 ? first.durationMs : 0;
  return new Date(Math.max(Math.min(step.createdAt.getTime(), ended), ended - took));
}

/**
 * When a step's first attempt began. A command keeps it. Of any other step that was tried more than once it is the earliest start
 * that is known: a judge's from its attempts, else the last attempt's. ⚠ NEVER WHEN THE STEP WAS MADE: it may have stood in line
 * for hours since, behind a pause.
 */
export function firstStartedAt(step: { nodeType: string; output: Output | null; createdAt: Date; startedAt: Date | null }): string | null {
  const kept = step.nodeType === "host.exec" ? keptExecAttempts(step.output).firstStartedAt : undefined;
  if (kept !== undefined) return kept;
  const judged = step.nodeType === "agent.judge" ? judgeBegan(step) : null;
  return (judged ?? launchedAt(step) ?? step.startedAt)?.toISOString() ?? null;
}

/** A part of an output without the places its report lines name, whichever step wrote them down. */
function withoutPlaces(value: unknown): unknown {
  if (typeof value === "string") return withoutReportedPlaces(value);
  if (Array.isArray(value)) return value.map(withoutPlaces);
  if (!isOutput(value)) return value;
  // Of what a command printed the end is kept. A step says whether more was cut off; an earlier attempt is cut to one length.
  const cut = (stdout: string): boolean => (typeof value.truncated === "boolean" ? value.truncated : stdout.length >= EXEC_ATTEMPT_TAIL);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "stdout" && typeof item === "string" ? withoutReportedPlaces(item, cut(item)) : withoutPlaces(item)]));
}

/** A job's folder, and its end, which stays under `job` until its step is settled: a run that waits for a person puts that off. */
function withoutJobPlace(output: Output): Output {
  if (!isOutput(output.job)) return output;
  const { cwd: _folder, ...job } = output.job;
  if (!isOutput(job.end) || !isOutput(job.end.said)) return { ...output, job };
  const { transcriptPath: _path, ...said } = job.end.said;
  return { ...output, job: { ...job, end: { ...job.end, said } } };
}

/** What of an attempt says where its conversation is kept, by the kind of step. A command's line does not even say which one it was. */
const PLACES: Readonly<Record<string, readonly string[]>> = { "host.exec": ["transcriptPath", "conversationId"], "agent.run": ["transcriptPath", "cwd"] };

function withoutConversation(attempt: Output, nodeType: string | undefined): Output {
  const places = PLACES[nodeType ?? ""] ?? ["transcriptPath"];
  return Object.fromEntries(Object.entries(attempt).filter(([key]) => !places.includes(key)));
}

/**
 * A step's output without where an AI's conversation is kept on the host: not as the step's own value or an earlier attempt's, and
 * not in the line a command reported it with (`withoutReportedPlaces`). `nodeType` is the step's.
 */
export function withoutTranscripts(output: Output, nodeType?: string): Output {
  const held = withoutConversation(withoutPlaces(output) as Output, nodeType);
  // The folder a dry run of `agent.run` would have worked in.
  const rest: Output = isOutput(held.wouldSend) && held.wouldSend.kind === "agent-run" ? { ...held, wouldSend: { ...held.wouldSend, cwd: null } } : withoutJobPlace(held);
  if (!Array.isArray(rest.previousAttempts)) return rest;
  return {
    ...rest,
    previousAttempts: rest.previousAttempts.map((attempt: unknown) => (isOutput(attempt) ? withoutConversation(attempt, nodeType) : attempt)),
  };
}
