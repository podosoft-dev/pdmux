/**
 * The runs that are open: what `status=open` lists, so that somebody who waits for a workflow to be quiet asks one
 * question instead of one per status.
 */
import { In, type FindOptionsWhere } from "typeorm";
import type { WorkflowRun, WorkflowRunStatus } from "./workflow.entity";

/** The statuses of a run that has not ended. */
export const OPEN_RUNS: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];

/** What a list of runs may be narrowed to: one status, or every run that is open. */
export type RunStatusFilter = WorkflowRunStatus | "open";

/**
 * The condition for a list narrowed by status. ⚠ A RUN IN CLEAN-UP IS OPEN, WHATEVER ITS STATUS SAYS: it has failed,
 * was cancelled or was handed over, and its clean-up steps still run commands and hold its place.
 */
export function runsWhere(base: FindOptionsWhere<WorkflowRun>, status: RunStatusFilter | undefined): FindOptionsWhere<WorkflowRun> | FindOptionsWhere<WorkflowRun>[] {
  if (status === undefined) return base;
  if (status !== "open") return { ...base, status };
  return [{ ...base, status: In([...OPEN_RUNS]) }, { ...base, cleanupStatus: "running" }];
}
