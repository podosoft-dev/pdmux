/**
 * A command step's result and the attempts before it, for a person to look back at (`previousAttempts` in the engine,
 * docs/WORKFLOWS.md §3.16.1). What the command printed is another program's: it is read by its type and drawn as text.
 */
import { AGENT_RUN_SAID } from "./agent-run-view";
import { failureWords } from "./error-words";
import { judgeCostText } from "./outcome-period";
import { shortReason } from "./run-end";

type Output = Record<string, unknown>;

export interface ExecAttemptView {
  /** Which try it was, from 1, those no longer kept counted. */
  number: number;
  at: string | null;
  elapsedMs: number | null;
  exitCode: number | null;
  timedOut: boolean;
  /** Why it did not run, or did not end by itself: the short reason for its line and the whole sentence; null when its exit code says it all. */
  reason: { short: string; text: string } | null;
  stdout: string;
  stderr: string;
  /** Whether the command ran, so that no output means it printed none. */
  ran: boolean;
  cost: string | null;
  /** The cost is the CLI's estimate (`agent.run`), not what a command said of itself. */
  estimated: boolean;
}

const record = (value: unknown): Output | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Output) : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** No result came for it: the engine stopped waiting. It may have run or not, so nothing is said of how it ended. */
const UNCONFIRMED = "EXEC_UNCONFIRMED";

export interface ExecResultView {
  /** Whether it ran at all. ⚠ -1 and two empty streams of a command that never left are the absence of a result, not one. */
  ran: boolean;
  /** Whether how it ended is known, so that its exit code says something. */
  ended: boolean;
  exitCode: number;
  timedOut: boolean;
  /** What is kept is the end of a longer output. */
  truncated: boolean;
  stdout: string;
  stderr: string;
}

/** How the command a step shows ended; null where no result is recorded. The engine's own rule for "it ran" (`execAttempt`). */
export function execResult(step: { nodeType: string; code: string | null; output: Output | null }): ExecResultView | null {
  const exitCode = number(step.output?.exitCode);
  if (step.nodeType !== "host.exec" || !step.output || exitCode === null) return null;
  const { output } = step;
  const stdout = text(output.stdout);
  const stderr = text(output.stderr);
  const timedOut = output.timedOut === true;
  const unknown = step.code === UNCONFIRMED;
  const ran = (!unknown && (exitCode >= 0 || timedOut || step.code === "EXIT_NONZERO")) || stdout !== "" || stderr !== "";
  return { ran, ended: ran && !unknown, exitCode, timedOut, truncated: output.truncated === true, stdout, stderr };
}

/** The attempts before the one the step shows, oldest first, and how many older ones are no longer kept. */
export function execAttempts(
  step: { nodeType: string; output: Output | null },
  copy: { noReason: string; codes: Readonly<Record<string, string>> },
  locale: string,
): { kept: ExecAttemptView[]; older: number } {
  const stored: unknown = step.nodeType === "host.exec" || step.nodeType === "agent.run" ? step.output?.previousAttempts : null;
  const list = (Array.isArray(stored) ? stored : []).map(record).filter((attempt) => attempt !== null);
  const older = list.length === 0 ? 0 : Math.max(0, number(step.output?.earlierAttempts) ?? 0);
  const kept = list.map((attempt, index): ExecAttemptView => {
    const exitCode = number(attempt.exitCode);
    const code = text(attempt.code) || null;
    const unknown = code === UNCONFIRMED;
    const timedOut = attempt.timedOut === true && !unknown;
    const began = text(attempt.startedAt) || null;
    const ended = text(attempt.at) || null;
    // "It exited with 75" beside its exit code says the same twice.
    const plain = exitCode !== null && !timedOut && (code === null || code === "EXIT_NONZERO");
    const words = plain ? null : failureWords({ message: text(attempt.message) || null, code }, copy.noReason, {}, copy.codes).text;
    return {
      number: older + index + 1,
      at: began ?? ended,
      elapsedMs: number(attempt.durationMs) ?? (began && ended ? Math.max(0, Date.parse(ended) - Date.parse(began)) : null),
      exitCode,
      timedOut,
      reason: words === null ? null : { short: shortReason(words), text: words },
      stdout: text(attempt.stdout),
      stderr: text(attempt.stderr),
      ran: exitCode !== null && !unknown,
      cost: judgeCostText(number(attempt.costUsd), locale),
      estimated: step.nodeType === "agent.run",
    };
  });
  return { kept, older };
}

/** Output keys the step's detail says in their own places, so never again as raw rows. */
export function saidElsewhere(nodeType: string, output: Output | null): ReadonlySet<string> {
  if (nodeType === "host.exec") {
    const always = ["previousAttempts", "earlierAttempts", "costUsd", "conversationId", "totalCostUsd", "transcriptPath", "reportProblem", "goneAt"];
    return new Set(number(output?.exitCode) === null ? always : [...always, "exitCode", "timedOut", "truncated", "stdout", "stderr"]);
  }
  if (nodeType === "agent.run") return new Set(AGENT_RUN_SAID);
  if (nodeType === "agent.judge") return new Set(["costUsd", "apiKeySource"]);
  if (nodeType === "agent.task" || nodeType === "agent.wait") return new Set(["costUsd", "judgeApiKey"]);
  return new Set();
}
