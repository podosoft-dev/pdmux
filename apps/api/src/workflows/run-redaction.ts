import type { KeyBackedSession } from "../auth/key-surface";
import { withoutWrittenNames } from "../issue-trackers/issue-save-write";
import type { PausedView } from "./workflow-pause";
import type { ApprovalView, StepView } from "./workflows.service";

/**
 * What a read-tier key gets of a workflow run: its status and nothing that came from a host
 * or from outside.
 *
 * Kept: the run's state, ending and sentence; the run's definition and its recorded changes
 * (who edited a run, and how: written by people, not by a host); each step's kind, title,
 * state, times, branch taken, failure code and sentence. Left out: each step's output and its
 * hook note (what it fell back on, read from the host),
 * (captured screen lines, command output, the trigger's content, an approval's rendered
 * text), the sessions a person typed into (`stopped`, `typedSinceEnd`) and the run's inputs. A step's output is where a host's text lands, so the whole
 * output goes, not a field of it. The sentence of a judge that gave no usable answer goes too, and the
 * names of the attachments a save wrote before it stopped, from the step, its group and the run
 * (`failureForReadKey`).
 */
export function isReadKey(session: KeyBackedSession): boolean {
  return session.apiKey?.tier === "read";
}

/**
 * A run's or a step's failure for a read-tier key. Most sentences are the server's own. A judge's is what the CLI on the
 * host printed, so it is left out and the code says what happened. A save that stopped partway names the attachments it
 * had written, which the tracker named: the sentence keeps how many.
 */
export function failureForReadKey<T extends { code: string | null; message: string | null }>(row: T): T {
  return row.code === "JUDGE_FAILED" || row.code === "JUDGE_NO_ANSWER" ? { ...row, message: null } : row.message === null ? row : { ...row, message: withoutWrittenNames(row.message) };
}

/** A page of runs as its reader gets it: a read-tier key without those sentences. */
export function runsForReader<T extends { runs: Array<{ code: string | null; message: string | null }> }>(page: T, readKey: boolean): T {
  return readKey ? { ...page, runs: page.runs.map(failureForReadKey) } : page;
}

/** The same run, without anything a host or an outside caller wrote into it. */
export function runForReadKey<T extends { inputs: Record<string, unknown>; steps: StepView[]; code?: string | null; message?: string | null; stopped?: unknown[]; typedSinceEnd?: unknown[] }>(run: T): T {
  return {
    ...run,
    ...("message" in run ? { message: failureForReadKey({ code: run.code ?? null, message: run.message ?? null }).message } : {}),
    inputs: {},
    steps: run.steps.map(stepForReadKey),
    // What the steps reported is withheld, and so is the sum of it.
    ...("judgeCostUsd" in run ? { judgeCostUsd: null } : {}),
    // Which session somebody typed into, and how, came from a host.
    ...("stopped" in run ? { stopped: [] } : {}),
    ...("typedSinceEnd" in run ? { typedSinceEnd: [] } : {}),
  };
}

/** A workflow for a read-tier key: that it paused itself, when and by which run; not why, which a host may have written. */
export function workflowForReadKey<T extends { paused: PausedView | null }>(workflow: T): T {
  return workflow.paused ? { ...workflow, paused: { ...workflow.paused, reason: null } } : workflow;
}

function stepForReadKey(step: StepView): StepView {
  // Who may answer names people: like the output, it is not a read-tier key's.
  const { answer: _answer, ...rest } = step;
  return { ...failureForReadKey(rest), output: null, hookNote: null };
}

/**
 * A pending approval for a read-tier key: the workflow's name and the step's name, and
 * nothing rendered. The title and the message are filled from step outputs (a template may
 * name a host's output), so both are left out, and so are their translations.
 */
export function approvalForReadKey<T extends { title: string; message: string; nodeId: string; localized?: ApprovalView["localized"]; facts?: ApprovalView["facts"] }>(approval: T): T {
  // Its facts are filled from step outputs as well.
  const { localized: _dropped, facts: _facts, ...rest } = approval;
  return { ...rest, title: approval.nodeId, message: "" } as T;
}
