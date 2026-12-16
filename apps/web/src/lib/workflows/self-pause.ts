/**
 * A workflow that switched itself off (`pauseOn`), in words: why, which run did it, and what waits for it to be on.
 */
import { pausesOn, WORKFLOW_PAUSE_ENDS, type WorkflowDefinition, type WorkflowPauseEnd } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { shownWhole } from "./run-model";
import type { WorkflowSummary } from "./types";

type Copy = Messages["workflows"];

export interface PauseNote {
  /** Set when one of its own runs switched it off. */
  paused: { at: string; reason: string; runHref: string } | null;
  /** The runs that wait for it to be switched on, also when a person switched it off. */
  held: string | null;
}

/**
 * What a list row and the workflow's page say about a workflow that is off; null when there is nothing to say.
 *
 * ⚠ THE REASON IS TEXT FROM A RUN, and may quote a host: it is shown as plain text, with every character that hides
 * or turns the text as its code. Its line breaks are line breaks.
 */
export function pauseNote(workflow: Pick<WorkflowSummary, "enabled" | "paused" | "heldRuns">, copy: Copy): PauseNote | null {
  if (workflow.enabled) return null;
  const { paused } = workflow;
  const held = workflow.heldRuns ? fmt(copy.selfPause.held, { count: workflow.heldRuns }) : null;
  if (!paused && !held) return null;
  return {
    paused: paused
      ? { at: paused.at, reason: paused.reason ? paused.reason.split(/\r\n|\n/).map(shownWhole).join("\n") : copy.selfPause.noReason, runHref: `/workflows/runs/${encodeURIComponent(paused.runId)}` }
      : null,
    held,
  };
}

/** The definition's `pauseOn` after one end is chosen or taken away, in one order; undefined when none is left. */
export function withPauseEnd(now: readonly WorkflowPauseEnd[] | undefined, end: WorkflowPauseEnd, on: boolean): WorkflowPauseEnd[] | undefined {
  const next = WORKFLOW_PAUSE_ENDS.filter((known) => (known === end ? on : now?.includes(known)));
  return next.length > 0 ? next : undefined;
}

/** What a trace, or a dry run's page, says beside an end that pauses the workflow when a real run ends so; null otherwise. */
export function pauseAtEnd(definition: Pick<WorkflowDefinition, "pauseOn"> | null, end: string, copy: Copy, dryRun = false): string | null {
  if (!definition || !pausesOn(definition, end)) return null;
  return dryRun ? copy.selfPause.dryEnd : copy.selfPause.atEnd;
}
