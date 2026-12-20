import { In, type EntityManager, type Repository, type SelectQueryBuilder } from "typeorm";

import { cutText, pausesOn, type WorkflowDefinition } from "@pdmux/core";

import { Workflow, WorkflowRun, type WorkflowRunStatus } from "./workflow.entity";

/**
 * A workflow that is off: by a person, or by the end of one of its own runs (`pauseOn`).
 *
 * ⚠ OFF ALSO HOLDS THE RUNS THAT WERE WAITING. Turning the triggers off alone let a run that was already in the queue
 * start when the one before it ended, which after a failed deploy is the very run nobody wants. It stays queued and
 * goes on when a person switches the workflow on. A run a person starts by hand while it is off does start: that is
 * how somebody tries what they fixed.
 */

/** What is kept at most of why a workflow switched itself off, in code points; `cutText` also takes out what PostgreSQL refuses. */
const REASON_KEPT = 500;

/**
 * True of a queued run `alias` that its workflow lets start. Off without a time (switched off before one was kept,
 * or saved switched off) holds all but the runs a person started. Of the very millisecond
 * it was switched off, a run counts as one that waited: held it is seen, and started it would be the next deploy.
 */
export function mayStart(alias: string): string {
  const since = `"w"."pausedAt" IS NULL OR "w"."pausedAt" < "${alias}"."createdAt"`;
  return `EXISTS (SELECT 1 FROM "workflows" "w" WHERE "w"."id" = "${alias}"."workflowId" AND ("w"."enabled" OR ("${alias}"."trigger" IN ('manual', 'continue') AND (${since}))))`;
}

/** The queued runs that can be woken, oldest first: not those in a lock group's line, and none its workflow holds. */
export function wakeable(runs: Repository<WorkflowRun>): SelectQueryBuilder<WorkflowRun> {
  return runs.createQueryBuilder("run").where(`"run"."status" = 'queued' AND NOT "run"."lockWaiting" AND ${mayStart("run")}`).orderBy("run.createdAt", "ASC");
}

/** Whether the run's workflow holds it: it is off, and this is not a run a person started since. */
export async function heldBack(runs: Repository<WorkflowRun>, runId: string): Promise<boolean> {
  return (await runs.createQueryBuilder("run").where(`run.id = :runId AND NOT ${mayStart("run")}`, { runId }).getCount()) > 0;
}

/** What a run the server's drain holds back gives up of its lock group's line: its wait is counted anew, and its place (`lockWaitSince`) stays its own. */
export const LINE_LEFT = { lockWaiting: false, lockLineSince: null, lockNoticeAt: null } as const;
/** What a run its workflow holds gives up of the line: its place too. */
export const OUT_OF_LINE = { ...LINE_LEFT, lockWaitSince: null } as const;

/**
 * Takes every run its workflow holds out of its lock group's line, for the minute's sweep. `switchOff` does it at once;
 * this is for one that got in line in another process while that was being written.
 */
export async function leaveHeldLines(runs: Repository<WorkflowRun>): Promise<void> {
  await runs.createQueryBuilder().update().set(OUT_OF_LINE).where(`"status" = 'queued' AND "lockWaiting" AND NOT ${mayStart("workflow_runs")}`).execute();
}

/** Which run switched the workflow off, and why; null when a person did. */
export type PausedBy = { runId: string; reason: string | null } | null;

/**
 * Switches a workflow off if it is on, and takes its waiting runs out of their lock groups' lines, so that none holds
 * up another workflow or runs out of time while nobody lets it start. Answers the groups whose lines moved, or null
 * when it was off already: what it says about why then stays. The caller runs it in a transaction.
 */
export async function switchOff(manager: EntityManager, workflowId: string, by: PausedBy, at: Date): Promise<string[] | null> {
  const moved = await manager.getRepository(Workflow).update({ id: workflowId, enabled: true }, {
    enabled: false, pausedAt: at, pauseReason: by?.reason ?? null, pausedByRunId: by?.runId ?? null, updatedAt: at,
    // It stays what it was. One that is on without a time reads its last change as that time (`switchedOnAt`), and this moves the last change.
    enabledAt: () => 'COALESCE("enabledAt", "updatedAt")',
  });
  if (!moved.affected) return null;
  const runs = manager.getRepository(WorkflowRun);
  const lined = await runs.createQueryBuilder("run")
    .where(`run.workflowId = :workflowId AND "run"."status" = 'queued' AND "run"."lockWaitSince" IS NOT NULL AND NOT ${mayStart("run")}`, { workflowId }).getMany();
  if (lined.length > 0) await runs.update({ id: In(lined.map((run) => run.id)), status: "queued" }, OUT_OF_LINE);
  return [...new Set(lined.flatMap((run) => (run.lockWaiting && run.lockGroup ? [run.lockGroup] : [])))];
}

/** Switches a workflow on and forgets why it was off. `enabledAt`: the time it counts as switched on from (`enabledAtAfter`). */
export async function switchOn(workflows: Repository<Workflow>, workflowId: string, at: Date, enabledAt: Date | null): Promise<void> {
  await workflows.update({ id: workflowId }, { enabled: true, enabledAt, pausedAt: null, pauseReason: null, pausedByRunId: null, updatedAt: at });
}

/** How a run ended, for its workflow's `pauseOn`. */
export interface RunEnd {
  status: WorkflowRunStatus;
  message: string | null;
  /** The step that ended it. */
  nodeId?: string | undefined;
  /** What a hand-over says to the person who takes over. */
  handedOver?: unknown;
}

/**
 * Why a run's end switches its workflow off, for a person to read: the hand-over's own words, or the failed step's
 * name and what it said. ⚠ TEXT FROM OUTSIDE (a step's message can quote a host): it goes to the workflow's page and
 * the API's answers, and into no template, prompt, notice or audit entry.
 */
export function pauseReason(definition: Pick<WorkflowDefinition, "nodes">, end: RunEnd): string | null {
  if (end.status === "handed-over") return typeof end.handedOver === "string" && end.handedOver !== "" ? cutText(end.handedOver, REASON_KEPT) : null;
  if (!end.message) return null;
  const { nodeId, message } = end;
  const name = definition.nodes.find((node) => node.id === nodeId)?.name;
  const said = nodeId !== undefined && name && message.startsWith(`${nodeId}: `) ? `${name}: ${message.slice(nodeId.length + 2)}` : message;
  return cutText(said, REASON_KEPT);
}

/**
 * Whether this run's end switches its workflow off. Not a dry run's, which changes nothing outside itself, and not the
 * end of a run that never started (refused at its start approval, cancelled while it waited): it did nothing.
 */
export function pausesAfter(run: Pick<WorkflowRun, "dryRun" | "startedAt">, definition: Pick<WorkflowDefinition, "pauseOn">, status: WorkflowRunStatus): boolean {
  return !run.dryRun && run.startedAt !== null && pausesOn(definition, status);
}

/** Why a workflow switched itself off, as the API shows it; null while it is on, and when a person switched it off. */
export interface PausedView {
  at: string;
  runId: string;
  /** Text from the run. Null when it said nothing, and for a read-tier key. */
  reason: string | null;
}

export function pausedOf(workflow: Pick<Workflow, "enabled" | "pausedAt" | "pausedByRunId" | "pauseReason">): PausedView | null {
  if (workflow.enabled || !workflow.pausedAt || !workflow.pausedByRunId) return null;
  return { at: workflow.pausedAt.toISOString(), runId: workflow.pausedByRunId, reason: workflow.pauseReason };
}

/** How many runs of each workflow wait for it to be switched on. */
export async function heldRuns(runs: Repository<WorkflowRun>, rows: ReadonlyArray<Pick<Workflow, "id" | "enabled">>): Promise<Map<string, number>> {
  const off = rows.filter((row) => !row.enabled).map((row) => row.id);
  if (off.length === 0) return new Map();
  const counted = await runs.createQueryBuilder("run").select("run.workflowId", "workflowId").addSelect("COUNT(*)", "held")
    .where(`run.workflowId IN (:...off) AND "run"."status" = 'queued' AND NOT ${mayStart("run")}`, { off }).groupBy("run.workflowId").getRawMany<{ workflowId: string; held: number | string }>();
  return new Map(counted.map((row) => [row.workflowId, Number(row.held)]));
}
