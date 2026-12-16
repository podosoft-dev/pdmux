/**
 * A workflow that switched itself off (`pauseOn`), in words: why, which run did it, and what waits for it to be on.
 */
import { pausesOn, WORKFLOW_PAUSE_ENDS, type WorkflowDefinition, type WorkflowPauseEnd } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { shownWhole } from "./run-model";
import type { WorkflowDetail, WorkflowRunDetail, WorkflowSummary } from "./types";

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

/** Where a run that waits only because its workflow is switched off says so, and the page that has the switch; null for any other run. */
export function heldRunNote(run: Pick<WorkflowRunDetail, "status" | "held" | "workflowId">, copy: Copy): { text: string; href: string } | null {
  return run.held && run.status === "queued" ? { text: copy.selfPause.runHeld, href: `/workflows/${encodeURIComponent(run.workflowId)}` } : null;
}

type Switched = Pick<WorkflowDetail, "id" | "enabled" | "enabledAt" | "paused" | "heldRuns">;

/** `detail` with the switch as `read` has it: an open editor keeps its draft, its name and its version. */
export function withSwitch(detail: WorkflowDetail, read: Switched): WorkflowDetail {
  return { ...detail, enabled: read.enabled, enabledAt: read.enabledAt, paused: read.paused, heldRuns: read.heldRuns };
}

/**
 * Keeps an open workflow page, or the list of them, at what the switch says: a run can pause a workflow, and somebody else
 * can switch it. One read at a time, and a change during a read is read after it. An answer is dropped when the page went
 * to another workflow, or when something newer came (its own switch was pressed, the list was loaded), while it was out.
 */
export function followSwitch<Read = Switched>(page: { id: () => string; read: (id: string) => Promise<Read>; show: (read: Read) => void }): { changed: () => Promise<void>; pressed: () => void } {
  let reading = false;
  let again = false;
  let presses = 0;
  return {
    pressed: () => void (presses += 1),
    async changed() {
      again = true;
      if (reading) return;
      reading = true;
      try {
        while (again) {
          again = false;
          const id = page.id();
          const before = presses;
          const read = await page.read(id).catch(() => null);
          if (read && id === page.id() && before === presses) page.show(read);
        }
      } finally {
        reading = false;
      }
    },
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
