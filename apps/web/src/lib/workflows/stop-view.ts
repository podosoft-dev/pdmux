import { BUILTIN_PROGRAM_HINTS } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { WorkflowStepView } from "./types";

/** The words an `agent.stop` step's run page says. */
export interface StopRunCopy {
  ended: string;
  alreadyStopped: string;
  interrupted: string;
}

/** Said as sentences (`stopLines`), so a step's detail does not list them again. */
export const STOP_SAID: ReadonlySet<string> = new Set(["alreadyStopped", "interrupted"]);

/**
 * What an `agent.stop` did, as sentences: that it stopped a turn under way first, and how the session
 * came to its shell. Why one failed is its code's sentence.
 */
export function stopLines(step: Pick<WorkflowStepView, "nodeType" | "status" | "output">, copy: StopRunCopy): string[] {
  const { nodeType, status, output } = step;
  if (nodeType !== "agent.stop" || !output) return [];
  const id = typeof output.program === "string" ? output.program : "";
  const program = (Object.hasOwn(BUILTIN_PROGRAM_HINTS, id) ? BUILTIN_PROGRAM_HINTS[id]?.label : undefined) ?? id;
  return [
    ...(output.interrupted === true ? [copy.interrupted] : []),
    ...(status === "succeeded" ? [output.alreadyStopped === true ? copy.alreadyStopped : fmt(copy.ended, { program })] : []),
  ];
}
