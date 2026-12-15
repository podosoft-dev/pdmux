import type { Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import { cutText } from "../common/text-cut";
import type { WorkflowRun, WorkflowRunStatus } from "./workflow.entity";

/** The periods a workflow list counts over, in days; 30 is how long runs are kept. */
export const OUTCOME_PERIODS = [1, 7, 30] as const;
export type OutcomePeriod = (typeof OUTCOME_PERIODS)[number];
export const DEFAULT_OUTCOME_PERIOD: OutcomePeriod = 7;

/** How a workflow's runs ended over a period, and the median time those that ran took. */
export interface WorkflowOutcomes {
  days: OutcomePeriod;
  succeeded: number;
  failed: number;
  cancelled: number;
  handedOver: number;
  /**
   * The median of finish minus start over the runs that ended succeeded, failed or handed over,
   * in milliseconds; null when none ended in the period (never 0). The time a run waited for a
   * person is in it.
   */
  medianDurationMs: number | null;
}

/** The period asked for: absent means the default; anything but 1, 7 or 30 is refused with a sentence. */
export function outcomePeriod(value: unknown): OutcomePeriod {
  if (value === undefined || value === null || value === "") return DEFAULT_OUTCOME_PERIOD;
  const days = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  const period = OUTCOME_PERIODS.find((candidate) => candidate === days);
  if (period === undefined) throw new AppException("VALIDATION_ERROR", `The period is 1, 7 or 30 days, not ${cutText(String(value), 20).text}`, 400);
  return period;
}

export function emptyOutcomes(days: OutcomePeriod): WorkflowOutcomes {
  return { days, succeeded: 0, failed: 0, cancelled: 0, handedOver: 0, medianDurationMs: null };
}

const FINAL: WorkflowRunStatus[] = ["succeeded", "failed", "cancelled", "handed-over"];

/**
 * How many runs of each workflow ended each way over the period, and their median duration: TWO grouped
 * queries for all workflows, not a read of each one's runs. A run counts by when it ended, so a run still
 * open counts nowhere. ⚠ THE RUNS THE LISTS SHOW, no others: dry runs and runs that only checked are left out
 * (the latter are deleted after a day, so counting them would make the numbers swing with the sweep).
 * The median leaves out cancelled runs as well: they stopped, they did not take that long to do something.
 */
export async function workflowOutcomes(runs: Repository<WorkflowRun>, ids: readonly string[], days: OutcomePeriod, now: number): Promise<Map<string, WorkflowOutcomes>> {
  const byWorkflow = new Map<string, WorkflowOutcomes>();
  if (ids.length === 0) return byWorkflow;
  const since = new Date(now - days * 24 * 60 * 60_000);
  const counted = (): ReturnType<Repository<WorkflowRun>["createQueryBuilder"]> => runs
    .createQueryBuilder("run")
    .where("run.workflowId IN (:...ids)", { ids })
    .andWhere("run.status IN (:...final)", { final: FINAL })
    .andWhere("run.finishedAt > :since", { since })
    .andWhere("NOT run.dryRun")
    .andWhere("run.checkOnly = :quiet", { quiet: false });

  const rows: Array<{ workflowId: string; status: WorkflowRunStatus; count: number | string }> = await counted()
    .select("run.workflowId", "workflowId")
    .addSelect("run.status", "status")
    .addSelect("COUNT(*)", "count")
    .groupBy("run.workflowId")
    .addGroupBy("run.status")
    .getRawMany();
  for (const row of rows) {
    const counts = byWorkflow.get(row.workflowId) ?? emptyOutcomes(days);
    const count = Number(row.count);
    if (row.status === "succeeded") counts.succeeded = count;
    else if (row.status === "failed") counts.failed = count;
    else if (row.status === "cancelled") counts.cancelled = count;
    else if (row.status === "handed-over") counts.handedOver = count;
    byWorkflow.set(row.workflowId, counts);
  }

  // The median in the database: the middle one or two of each workflow's durations, by row number, which
  // both engines have (a percentile function is Postgres only). A run that never recorded a start counts from its creation.
  const sqlite = runs.manager.connection.options.type === "better-sqlite3";
  const length = sqlite
    ? "(julianday(run.finishedAt) - julianday(COALESCE(run.startedAt, run.createdAt))) * 86400000.0"
    : "EXTRACT(EPOCH FROM (run.finishedAt - COALESCE(run.startedAt, run.createdAt))) * 1000";
  const inner = counted()
    .andWhere("run.status <> :stopped", { stopped: "cancelled" })
    .select("run.workflowId", "workflowId")
    .addSelect(length, "length")
    .addSelect(`ROW_NUMBER() OVER (PARTITION BY run.workflowId ORDER BY ${length})`, "place")
    .addSelect("COUNT(*) OVER (PARTITION BY run.workflowId)", "total");
  const middles: Array<{ workflowId: string; median: number | string | null }> = await runs.manager
    .createQueryBuilder()
    .select('t."workflowId"', "workflowId")
    .addSelect('AVG(t."length")', "median")
    .from(`(${inner.getQuery()})`, "t")
    .where('t."place" IN ((t."total" + 1) / 2, (t."total" + 2) / 2)')
    .groupBy('t."workflowId"')
    .setParameters(inner.getParameters())
    .getRawMany();
  for (const row of middles) {
    if (row.median === null) continue;
    const counts = byWorkflow.get(row.workflowId) ?? emptyOutcomes(days);
    counts.medianDurationMs = Math.max(0, Math.round(Number(row.median)));
    byWorkflow.set(row.workflowId, counts);
  }
  return byWorkflow;
}
