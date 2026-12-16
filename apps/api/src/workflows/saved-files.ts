/**
 * The files `issue.get` saved with `save.keep: "untilSucceeded"`: which of a run's steps have some to remove once the run has
 * succeeded, one try at removing them, and when the next try is (`docs/WORKFLOWS.md` §3.4). The engine queues the tries.
 */
import type { IssueSaved } from "@pdmux/core";
import type { Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import type { AuditEntry } from "../audit/audit-events";
import { removeSavedFiles, type HostFileRemover } from "../issue-trackers/issue-save-remove";
import { isRecord } from "../issue-trackers/tracker";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** How long after a try that did not finish the next one is; after the last of them the files are left where they are. */
export const SAVED_RETRY_MS: readonly number[] = [60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];

/** Where a save that wrote to a host put its files, or null for a step that wrote none (a dry run's save says `sent: false`). */
function savedOf(step: WorkflowStep): IssueSaved | null {
  if (step.nodeType !== "issue.get" || step.status !== "succeeded" || step.output?.sent === false) return null;
  return isRecord(step.output?.saved) ? (step.output.saved as unknown as IssueSaved) : null;
}

/**
 * The run's own saves whose files go when it succeeds. ⚠ NOT A STEP CARRIED OVER FROM AN EARLIER RUN: that run wrote the
 * files and did not succeed, and another run continued from it may be reading them.
 */
function goesOnSuccess(step: WorkflowStep): IssueSaved | null {
  const saved = step.carriedFromRunId === null ? savedOf(step) : null;
  return saved?.keep === "untilSucceeded" ? saved : null;
}

export function removesSaved(status: WorkflowRun["status"], steps: readonly WorkflowStep[]): boolean {
  return status === "succeeded" && steps.some((step) => goesOnSuccess(step) !== null);
}

/** The carried step whose files a run that succeeded has removed, or is about to: nothing may be continued on top of it. */
export function removedWithRun(from: Pick<WorkflowRun, "status">, kept: readonly WorkflowStep[]): WorkflowStep | null {
  return from.status === "succeeded" ? (kept.find((step) => goesOnSuccess(step) !== null) ?? null) : null;
}

/**
 * One try at removing what a run that succeeded saved. A step whose files are gone says so in its output, and so does one
 * whose files are left after the last try. Returns when to try again, or null when there is nothing more to do.
 */
export async function removeSavedOf(
  steps: Repository<WorkflowStep>,
  files: HostFileRemover | null,
  run: Pick<WorkflowRun, "id" | "workflowId" | "organizationId" | "ownerId" | "ownerName" | "status">,
  attempt: number,
  audit: (entry: AuditEntry) => void,
): Promise<number | null> {
  if (run.status !== "succeeded") return null;
  const next = SAVED_RETRY_MS[attempt] ?? null;
  let waiting = false;
  for (const step of await steps.find({ where: { runId: run.id, nodeType: "issue.get" } })) {
    const saved = goesOnSuccess(step);
    if (!saved || saved.removed || saved.left) continue;
    const removal = files && step.hostId ? await removeSavedFiles(files, run.organizationId, step.hostId, saved) : { done: false as const };
    if (!removal.done && next !== null) {
      waiting = true;
      continue;
    }
    const after = removal.done ? { removed: true, ...(removal.folderKept ? { folderKept: true } : {}) } : { left: true };
    await steps.update({ id: step.id }, { output: { ...step.output, saved: { ...saved, ...after } } } as QueryDeepPartialEntity<WorkflowStep>);
    // ⚠ COUNTS AND IDS ONLY: the folder may be named after the issue, and the files are.
    audit({
      action: removal.done ? "workflow.saved.removed" : "workflow.saved.left",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow-run",
      targetId: run.id,
      metadata: { workflowId: run.workflowId, stepId: step.id, hostId: step.hostId, files: saved.files.length + 1 },
    });
  }
  return waiting ? next : null;
}
