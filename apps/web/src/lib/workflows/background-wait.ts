/**
 * What a run page says of a step that waits for an AI CLI's background work (`waitBackground`):
 * that the turn is over and what is left, or that the host never said so nothing was waited for.
 * The engine keeps the counts on the step's output while it waits (`background`), and the output
 * of a step that ended holds them too, null when the host did not say.
 */
import { waitBackground, type WorkflowNode } from "@pdmux/core";

import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { WorkflowStepView } from "./types";

/** The counts on a step's output: what is left, `null` when the host did not say, `undefined` when the step says nothing of it. */
function countsOf(output: WorkflowStepView["output"]): { agents: number; others: number } | null | undefined {
  const background = output?.background;
  if (background === undefined || background === null) return background;
  if (typeof background !== "object") return undefined;
  const { agents, others } = background as { agents?: unknown; others?: unknown };
  return typeof agents === "number" && typeof others === "number" ? { agents, others } : undefined;
}

/** One sentence about background work for the step's detail, or null when there is nothing to say. */
export function backgroundWaitText(step: Pick<WorkflowStepView, "status" | "branch" | "code" | "output">, node: Pick<WorkflowNode, "type" | "config"> | null | undefined, copy: Messages["workflows"]): string | null {
  if (!node || (node.type !== "agent.wait" && node.type !== "agent.task")) return null;
  const wait = waitBackground(node.config);
  if (wait === "none") return null;
  const words = copy.runView.background;
  const counts = countsOf(step.output);
  const left = counts ? counts.agents + (wait === "all" ? counts.others : 0) : 0;
  if (step.status === "waiting") return left > 0 ? fmt(words.waiting, { count: left }) : null;
  if (step.status === "failed") return step.code === "WAIT_TIMEOUT" && left > 0 ? fmt(words.timedOut, { count: left }) : null;
  // Only a turn that ended by itself waits for what it left: not a question, a person's typing or an interrupted turn.
  const ended = step.output?.ended;
  const settled = step.status === "succeeded" && step.output?.state === "idle" && step.branch !== "intervened" && ended !== "interrupt" && ended !== "failure";
  return settled && counts === null ? words.unknown : null;
}
