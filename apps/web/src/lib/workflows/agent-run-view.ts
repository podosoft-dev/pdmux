/**
 * An `agent.run` step for a person: what it waits for, how long Claude has worked, that it is being stopped, and what it ended
 * with (docs/WORKFLOWS.md §3.21). The output is another machine's and a model's: each value is read by its type and drawn as text.
 */
import { readConversation, type Conversation, type WorkflowNode } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { LivePart } from "./live-output";
import { goneText, jobDoing, jobTime, stoppingWords, type JobDoing } from "./job-view";
import { shownLines } from "./run-model";
import type { WorkflowStepView } from "./types";

type Output = Record<string, unknown>;
type Copy = Messages["workflows"];
type Step = Pick<WorkflowStepView, "nodeType" | "status" | "output" | "waitingFor">;

const record = (value: unknown): Output | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Output) : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** What such a step is doing while it has not ended. */
export type AgentRunDoing = "offline" | "earlier" | "busy" | "place" | "unsent" | JobDoing;

export function agentRunDoing(step: Step): AgentRunDoing | null {
  if (step.nodeType !== "agent.run" || !UNDER_WAY.has(step.status)) return null;
  const doing = jobDoing(step);
  if (doing) return doing;
  if (step.waitingFor === "slot") return "place";
  const held = text(step.output?.heldFor);
  // A pause let go of a job its host never had: none is there, and the next is made when the run goes on.
  if (held === "" && step.status === "waiting" && step.output?.unsent === true) return "unsent";
  if (held === "" || step.status !== "waiting") return null;
  return held === "offline" || held === "earlier" ? held : "busy";
}

/** Which earlier step's conversation the step goes on with, as the run's definition has it; null for a conversation of its own. */
export function resumedText(node: Pick<WorkflowNode, "type" | "config"> | null | undefined, titleOf: (nodeId: string) => string, copy: Copy): string | null {
  const resume = node?.type === "agent.run" ? text(node.config.resume) : "";
  return resume === "" ? null : fmt(copy.runView.agentRun.resumed, { name: titleOf(resume) });
}

/** What there is to say of it beside its code, one sentence each. `runStatus`: whether its run waits for a person, and a step whose Claude has ended with it. */
export function agentRunLines(step: Step, config: Readonly<Output> | null | undefined, host: string | null, now: number, copy: Copy, locale: string, runStatus: string | null = null): string[] {
  if (step.nodeType !== "agent.run") return [];
  const words = copy.runView.agentRun;
  const on = host ?? words.theHost;
  const doing = agentRunDoing(step);
  if (doing === null) {
    const gone = goneText(step, host, copy, locale);
    return gone === null ? [] : [gone];
  }
  if (doing === "stopping") return [fmt(words[stoppingWords(step)], { host: on })];
  if (doing === "ended" && runStatus !== "paused" && runStatus !== "needs-attention") return [fmt(words.endedNow, { host: on })];
  const { passed, limit } = jobTime(step, config, now, copy);
  if (doing !== "working") return [fmt(limit === null && (doing === "offline" || doing === "busy") ? words[`${doing}NoLimit`] : words[doing], { host: on, limit: limit ?? "" })];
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
  /** Where it worked: a step that goes on with another has no folder of its own to read it from. */
  cwd: string;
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
  const [conversationId, transcriptPath, cwd] = [text(output.conversationId), text(output.transcriptPath), text(output.cwd)];
  const nothing = facts.length === 0 && [answer, stderr, conversationId, transcriptPath, cwd].every((one) => one === "");
  return nothing ? null : { answer, answerCut: output.answerCut === true, facts, stderr, conversationId, transcriptPath, cwd };
}

/** Claude's output so far, read as the conversation it is. The line that is still being written is not a broken one. */
export function liveConversation(stdout: readonly LivePart[]): Conversation | null {
  return stdout.some((part) => part.text.trim() !== "") ? readConversation(stdout, { growing: true }) : null;
}

/** What the step's own parts say, and the engine's: never again as raw rows. */
export const AGENT_RUN_SAID: readonly string[] = [
  "answer", "answerCut", "turns", "costUsd", "totalCostUsd", "apiKeySource", "durationMs", "exitCode", "timedOut", "stderr", "previousAttempts", "goneAt", "jobId", "command", "startedAt", "endedAt", "conversationId", "transcriptPath", "cwd", "reportProblem", "unsent",
];
