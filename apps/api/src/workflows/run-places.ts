import type { EntityManager, Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import { AppException } from "../common/app-exception";
import { DRAIN_LOCK } from "./drain-switch";
import { mayStart } from "./workflow-pause";
import type { WorkflowRun, WorkflowRunStatus } from "./workflow.entity";

/**
 * Who has a place among a workflow's open runs (`concurrency.maxRuns`), and how a run takes one.
 *
 * ⚠ THE CHECK AND THE START ARE ONE STATEMENT. Counting first and starting after let two start jobs that
 * overlapped both count the same free place. The update that starts the run carries the count in its own
 * `WHERE`, so a run that finds no place changes nothing.
 */

/** The statuses of a run that keeps its place: under way, paused by a person, or waiting on one. */
const PLACED_RUN: readonly WorkflowRunStatus[] = ["running", "paused", "needs-attention"];
/** How many of the runs in the way a refusal names. */
const HOLDERS_NAMED = 10;

/**
 * The runs with a job on a host (`agent.run`, and a `host.exec` that runs detached) that is not over: in an ended run, one that is being stopped. The step leaves these
 * statuses when its host says the job is gone, or when that could not be confirmed (`AgentRunJobs.close`), so nobody waits for ever.
 * ⚠ NOT TIED TO THE OUTER ROW: the database reads it once, not once for every run a workflow ever had.
 */
export const WITH_JOB = `SELECT "j"."runId" FROM "workflow_steps" "j" WHERE "j"."status" IN ('queued', 'running', 'waiting') AND "j"."nodeType" IN ('agent.run', 'host.exec') AND "j"."dispatchId" IS NOT NULL`;

/**
 * True of a row that has a place. A run in clean-up has one too: it is undoing what it did on the same host. So has an ended one whose
 * job is still being stopped: it may be writing in the folder the next run works in. A run of one node
 * (`onlyNodeId`) has none: a person trying a prompt must not make a schedule's run wait, or be skipped.
 */
export function hasPlace(alias: string): string {
  return `("${alias}"."onlyNodeId" IS NULL AND ("${alias}"."status" IN (${PLACED_RUN.map((status) => `'${status}'`).join(", ")}) OR "${alias}"."cleanupStatus" = 'running' OR "${alias}"."id" IN (${WITH_JOB})))`;
}

/** The same of a row in hand. */
export function hasPlaceNow(run: Pick<WorkflowRun, "status" | "cleanupStatus">): boolean {
  return PLACED_RUN.includes(run.status) || run.cleanupStatus === "running";
}

/** The text every start in an organization takes the same advisory lock by. */
export function startLockKey(organizationId: string): string {
  return `workflow-start|${organizationId}`;
}

/**
 * Runs `work` with no other start of the organization beside it.
 *
 * ⚠ ON POSTGRESQL ONE STATEMENT IS NOT ENOUGH: it does not see a row another transaction has not committed, so
 * two starts would each count without the other. The lock is taken by the transaction's first statement and held
 * until it commits; at READ COMMITTED (named here, whatever the server's default is) every later statement then
 * reads what the previous holder committed. One lock for the organization, so there is no order to take two in.
 * ⚠ `work` uses only the manager it is given: a query through another connection would wait on the pool while
 * this one holds the lock. SQLite has one connection, and there the statement alone is atomic.
 * ⚠ THE DRAIN'S LOCK IS TAKEN SHARED IN THE SAME STATEMENT (`drain-switch.ts`): starts do not wait for each other by it,
 * only for the moment in which somebody turns the drain, which takes no other lock.
 */
export async function oneStartAtATime<T>(runs: Repository<WorkflowRun>, organizationId: string, work: (manager: EntityManager) => Promise<T>): Promise<T> {
  const { manager } = runs;
  if (manager.connection.options.type !== "postgres") return work(manager);
  return manager.transaction("READ COMMITTED", async (transaction) => {
    await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0)), pg_advisory_xact_lock_shared(hashtextextended($2, 0))", [startLockKey(organizationId), DRAIN_LOCK]);
    return work(transaction);
  });
}

/** What a run must find free to start: a place among its workflow's, when that has a limit, and its lock group. */
export interface StartLimits {
  maxRuns: number | null;
  /** Its group's condition (`groupFree`). */
  group?: { sql: string; parameters: Record<string, unknown> } | null;
  /** The server's own condition, true while it starts runs (`NOT_DRAINING`); absent where nothing drains it. */
  server?: string | null;
}

interface From {
  status: WorkflowRunStatus;
  revision: number;
  lockWaiting?: true;
}

/** The one statement: writes `patch` onto the run if it is still where `from` says and everything in `limits` is free. */
export async function changeOne(
  manager: EntityManager, runs: Repository<WorkflowRun>, run: Pick<WorkflowRun, "id" | "organizationId" | "workflowId">, from: From, limits: StartLimits, patch: QueryDeepPartialEntity<WorkflowRun>,
): Promise<boolean> {
  const builder = manager.createQueryBuilder().update(runs.target).set(patch)
    .where('"id" = :id AND "status" = :from AND "revision" = :revision', { id: run.id, from: from.status, revision: from.revision });
  if (from.lockWaiting) builder.andWhere('"lockWaiting"');
  // ⚠ IN THE STATEMENT, like the count: a workflow that switches itself off does it in the write that ends its run,
  // and that is the write that frees the place this run takes. A run that opens again is a person's own choice.
  if (from.status === "queued") builder.andWhere(mayStart("workflow_runs"));
  if (limits.server) builder.andWhere(limits.server);
  if (limits.maxRuns !== null) {
    builder.andWhere(
      `(SELECT COUNT(*) FROM "workflow_runs" "other" WHERE "other"."workflowId" = :workflow AND "other"."id" <> :id AND ${hasPlace("other")}) < :maxRuns`,
      { workflow: run.workflowId, maxRuns: limits.maxRuns },
    );
  }
  if (limits.group) builder.andWhere(limits.group.sql, limits.group.parameters);
  return ((await builder.execute()).affected ?? 0) > 0;
}

/**
 * Writes `patch` onto the run if it is still where `from` says and there is a place for it. False when nothing
 * was written: the run moved on, or no place is free.
 */
export async function takePlace(
  runs: Repository<WorkflowRun>,
  run: Pick<WorkflowRun, "id" | "organizationId" | "workflowId">,
  from: { status: WorkflowRunStatus; revision: number },
  limits: StartLimits,
  patch: QueryDeepPartialEntity<WorkflowRun>,
): Promise<boolean> {
  return oneStartAtATime(runs, run.organizationId, (manager) => changeOne(manager, runs, run, from, limits, patch));
}

/** Whether the run's workflow has no place free for it. */
export async function noPlace(runs: Repository<WorkflowRun>, run: Pick<WorkflowRun, "id" | "workflowId">, limits: StartLimits): Promise<boolean> {
  return limits.maxRuns !== null && (await placeHolders(runs, run.workflowId, run.id)).length >= limits.maxRuns;
}

/** The runs of a workflow that have a place, oldest first, at most `take`; not `except`. */
export async function placeHolders(runs: Repository<WorkflowRun>, workflowId: string, except: string | null, take?: number): Promise<WorkflowRun[]> {
  const builder = runs.createQueryBuilder("run").where(`run.workflowId = :workflowId AND ${hasPlace("run")}`, { workflowId }).orderBy("run.createdAt", "ASC");
  if (except !== null) builder.andWhere("run.id <> :except", { except });
  if (take !== undefined) builder.take(take);
  return builder.getMany();
}

/**
 * Why an ended run cannot open again now: its workflow's places are all taken. Null when one is free.
 * The refusal names the runs that have them, so a person knows which to wait for.
 */
export async function noPlaceRefusal(runs: Repository<WorkflowRun>, run: WorkflowRun, limits: StartLimits): Promise<AppException | null> {
  if (limits.maxRuns === null) return null;
  const holders = await placeHolders(runs, run.workflowId, run.id);
  if (holders.length < limits.maxRuns) return null;
  const named = holders.slice(0, HOLDERS_NAMED);
  return new AppException(
    "RUN_LIMIT_REACHED",
    `This workflow already has as many open runs as it may have (${limits.maxRuns}); try again once one of them has ended: ${named.map((holder) => holder.id).join(", ")}`,
    409,
    { revision: run.revision, maxRuns: limits.maxRuns, runs: named.map((holder) => ({ runId: holder.id, status: holder.status, createdAt: holder.createdAt.toISOString() })) },
  );
}
