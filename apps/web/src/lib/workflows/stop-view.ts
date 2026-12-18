import { BUILTIN_PROGRAM_HINTS } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { WorkflowStepView } from "./types";

/** The words an `agent.stop` step's run page says. */
export interface StopRunCopy {
  ended: string;
  alreadyStopped: string;
  interrupted: string;
  /** `{tool}`: what the question the stop key refused asked to use (`STOP_QUESTION_REFUSED`). */
  refusedTool: string;
  /** `{program}`: the CLI a step that did not see it end set out to end. */
  program: string;
}

/** Said as sentences (`stopLines`), so a step's detail does not list them again. */
export const STOP_SAID: ReadonlySet<string> = new Set(["alreadyStopped", "interrupted", "program", "refusedTool"]);

/**
 * What an `agent.stop` did, as sentences: which CLI it set out to end, that it stopped a turn under way
 * first, and how the session came to its shell. The CLI is in the end's sentence when it ended, and in
 * a sentence of its own while it runs or when it failed. A session already at its shell when the step
 * looked ended no CLI, so a CLI an earlier look named is not said then. Why one failed is its code's
 * sentence; after `STOP_QUESTION_REFUSED`, one more says what the refused question was about, when the
 * CLI's hook named the tool.
 */
export function stopLines(step: Pick<WorkflowStepView, "nodeType" | "status" | "output">, copy: StopRunCopy): string[] {
  const { nodeType, status, output } = step;
  if (nodeType !== "agent.stop" || !output) return [];
  const id = typeof output.program === "string" ? output.program : "";
  const program = (Object.hasOwn(BUILTIN_PROGRAM_HINTS, id) ? BUILTIN_PROGRAM_HINTS[id]?.label : undefined) ?? id;
  const ended = status === "succeeded" && output.alreadyStopped !== true;
  return [
    ...(status !== "succeeded" && id !== "" ? [fmt(copy.program, { program })] : []),
    ...(output.interrupted === true ? [copy.interrupted] : []),
    ...(status === "succeeded" ? [ended ? fmt(copy.ended, { program }) : copy.alreadyStopped] : []),
    ...(status === "failed" && typeof output.refusedTool === "string" && output.refusedTool !== "" ? [fmt(copy.refusedTool, { tool: output.refusedTool })] : []),
  ];
}
