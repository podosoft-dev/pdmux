/**
 * An `agent.run` step for a person: what it waits for, how long Claude has worked, that it is being stopped, and what it ended
 * with (docs/WORKFLOWS.md §3.21). The output is another machine's and a model's: each value is read by its type and drawn as text.
 */
import { readConversation, type Conversation } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { LivePart } from "./live-output";
import { formatElapsed, shownLines } from "./run-model";
import { formatFlowDateTime } from "./time";
import type { WorkflowStepView } from "./types";

type Output = Record<string, unknown>;
type Copy = Messages["workflows"];
type Step = Pick<WorkflowStepView, "nodeType" | "status" | "output" | "waitingFor">;

const record = (value: unknown): Output | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Output) : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** What such a step is doing while it has not ended. */
export type AgentRunDoing = "offline" | "earlier" | "busy" | "place" | "sent" | "working" | "stopping" | "ended";

export function agentRunDoing(step: Step): AgentRunDoing | null {
  if (step.nodeType !== "agent.run" || !UNDER_WAY.has(step.status)) return null;
  const job = record(step.output?.job);
  // ⚠ ITS END CAN BE THERE BEFORE THE STEP'S: a step is settled when its run goes on, and a run that waits for a person does not.
  const stop = record(job?.stop);
  // Of a run that is over the step is settled at once, and until then it is what it was: being stopped.
  if (job && record(job.end)) return stop?.why === "ended" ? "stopping" : "ended";
  if (job) return stop ? "stopping" : job.seen === true ? "working" : "sent";
  if (step.waitingFor === "slot") return "place";
  const held = text(step.output?.heldFor);
  if (held === "" || step.status !== "waiting") return null;
  return held === "offline" || held === "earlier" ? held : "busy";
}

/** The status word of a step whose job is on its host: the engine waits, Claude works or is being stopped. Null for any other. */
export function agentRunStatus(step: Step): "running" | "stopping" | null {
  const doing = agentRunDoing(step);
  return doing === "stopping" ? "stopping" : doing === "working" || doing === "sent" ? "running" : null;
}

/** A stop that could not be confirmed, and then the host said that Claude is gone: "not known whether it stopped" is over. */
export function stoppedSince(step: Pick<WorkflowStepView, "nodeType" | "code" | "output">): boolean {
  return step.nodeType === "agent.run" && step.code === "JOB_STOP_UNCONFIRMED" && text(step.output?.goneAt) !== "";
}

/** What there is to say of it beside its code, one sentence each. `runStatus`: whether its run waits for a person, and a step whose Claude has ended with it. */
export function agentRunLines(step: Step, config: Readonly<Output> | null | undefined, host: string | null, now: number, copy: Copy, locale: string, runStatus: string | null = null): string[] {
  if (step.nodeType !== "agent.run") return [];
  const words = copy.runView.agentRun;
  const on = host ?? words.theHost;
  const gone = text(step.output?.goneAt);
  const doing = agentRunDoing(step);
  if (doing === null) return gone === "" ? [] : [fmt(words.gone, { host: on, time: formatFlowDateTime(gone, locale) })];
  const job = record(step.output?.job);
  if (doing === "stopping") {
    const why = text(record(job?.stop)?.why);
    return [fmt(why === "timeout" ? words.stoppingLate : why === "host-removed" ? words.stoppingRemoved : words.stopping, { host: on })];
  }
  if (doing === "ended" && runStatus !== "paused" && runStatus !== "needs-attention") return [fmt(words.endedNow, { host: on })];
  const minutes = config?.timeLimitMinutes;
  const limit = typeof minutes === "number" ? formatElapsed(minutes * 60_000, copy.elapsed) : null;
  if (doing !== "working") return [fmt(limit === null && (doing === "offline" || doing === "busy") ? words[`${doing}NoLimit`] : words[doing], { host: on, limit: limit ?? "" })];
  const since = Date.parse(text(job?.startedAt));
  const passed = Number.isFinite(since) ? formatElapsed(now - since, copy.elapsed) : null;
  return [passed === null || limit === null ? fmt(words.workingPlain, { host: on }) : fmt(words.working, { host: on, passed, limit })];
}

export interface AgentRunResult {
  answer: string;
  answerCut: boolean;
  facts: { key: string; label: string; value: string }[];
  stderr: string;
  /** Claude's conversation, to go on from it on the host: its id, and where it is kept. Empty where it is not known, or withheld. */
  conversationId: string;
  transcriptPath: string;
}

/** The codes of a step whose Claude pdmux stopped. */
const STOPPED: readonly (string | null)[] = ["AGENT_RUN_STOPPED", "AGENT_RUN_TIMEOUT", "AGENT_RUN_HOST_REMOVED"];

/** What an ended step is shown with; null where there is nothing of it. */
export function agentRunResult(step: Pick<WorkflowStepView, "nodeType" | "status" | "output" | "code">, copy: Copy, locale: string): AgentRunResult | null {
  const { output } = step;
  if (step.nodeType !== "agent.run" || !output || UNDER_WAY.has(step.status) || output.sent === false) return null;
  const words = copy.runView;
  const failed = step.status !== "succeeded";
  const facts: AgentRunResult["facts"] = [];
  if (typeof output.turns === "number") facts.push({ key: "turns", label: words.agentRun.turns, value: output.turns.toLocaleString(locale) });
  // ⚠ ONLY OF A FAILURE OF ITS OWN. What pdmux stopped ends with the signal's code (143, or -1), which reads like an error.
  const stopped = step.status === "cancelled" || output.timedOut === true || STOPPED.includes(step.code);
  if (failed && !stopped && typeof output.exitCode === "number" && output.exitCode >= 0) facts.push({ key: "exit", label: words.rows.exitCode, value: String(output.exitCode) });
  const answer = shownLines(text(output.answer).trim());
  const stderr = failed ? text(output.stderr).trim() : "";
  const [conversationId, transcriptPath] = [text(output.conversationId), text(output.transcriptPath)];
  const nothing = facts.length === 0 && [answer, stderr, conversationId, transcriptPath].every((one) => one === "");
  return nothing ? null : { answer, answerCut: output.answerCut === true, facts, stderr, conversationId, transcriptPath };
}

/** Claude's output so far, read as the conversation it is. The line that is still being written is not a broken one. */
export function liveConversation(stdout: readonly LivePart[]): Conversation | null {
  return stdout.some((part) => part.text.trim() !== "") ? readConversation(stdout, { growing: true }) : null;
}

/** What the step's own parts say, and the engine's: never again as raw rows. */
export const AGENT_RUN_SAID: readonly string[] = [
  "answer", "answerCut", "turns", "costUsd", "apiKeySource", "durationMs", "exitCode", "timedOut", "stderr", "previousAttempts", "goneAt", "jobId", "command", "startedAt", "endedAt", "conversationId", "transcriptPath",
];
