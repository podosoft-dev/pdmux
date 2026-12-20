import type { Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import { GROUP_NOTICE_MINUTES, GROUP_WAIT_MINUTES, workflowGroup, type WorkflowDefinition, type WorkflowGroup, type WorkflowGroupMode } from "@pdmux/core";

import { AppException } from "../common/app-exception";
import { readDrain } from "./drain-switch";
import { changeOne, hasPlace, noPlace, noPlaceRefusal, oneStartAtATime, type StartLimits } from "./run-places";
import { heldBack, LINE_LEFT, OUT_OF_LINE } from "./workflow-pause";
import type { WorkflowRun } from "./workflow.entity";

/**
 * The lock group runs of different workflows share (`concurrency.group`): `shared` runs go together, an
 * `exclusive` one alone.
 *
 * ⚠ THE RUN IS THE LOCK. A run holds its group from `lockTakenAt` until it, and its clean-up, has ended, which is
 * read from the run's own row. The write that ends the run is the write that lets go, so no lock can outlive its
 * run: not after a failure, a cancel, or a server that was restarted.
 *
 * ⚠ THE LINE IS WHAT KEEPS AN EXCLUSIVE RUN FROM WAITING FOR EVER. A run that could start but for its group stands
 * in line (`lockWaiting`), in the order it first did (`lockWaitSince`). A shared run goes behind an exclusive one
 * that is already waiting. A run held back by anything else is not in line: it would hold up runs that can start. It
 * keeps its place for when it comes back, and its wait is then counted from that moment (`lockLineSince`).
 */

/** A line longer than this is woken a part at a time. */
const LINE_WOKEN = 100;
/** How many of the runs in the way an answer names. */
export const BLOCKERS_NAMED = 10;

/** What a run asks of its group. */
export interface GroupUse {
  name: string;
  mode: WorkflowGroupMode;
}

/** Whether the run is judged by its place in line, or as the last of it (a run that opens again). */
type Place = "in-line" | "last";

/** True of a row `g` that holds the group. */
const HOLDS = `"g"."lockTakenAt" IS NOT NULL AND ${hasPlace("g")}`;
/** True of a row `g` that stands in the group's line. */
const IN_LINE = `"g"."status" = 'queued' AND "g"."lockWaiting"`;

/**
 * True of a row `g` that keeps a run using the group as `mode` from starting: a holder it may not run beside, or
 * one ahead of it in line. `self` is the alias of the run's own row. Only an exclusive run matters to a shared one.
 */
function inTheWay(mode: WorkflowGroupMode, place: Place, self: string): string {
  const ahead = place === "last" ? "" : ` AND ("g"."lockWaitSince" < "${self}"."lockWaitSince" OR ("g"."lockWaitSince" = "${self}"."lockWaitSince" AND "g"."id" < "${self}"."id"))`;
  const only = mode === "shared" ? ` AND "g"."lockMode" = 'exclusive'` : "";
  return `((${HOLDS}) OR (${IN_LINE}${ahead}))${only}`;
}

/** What the run was recorded with; null for a run of no group. */
export function groupUseOf(run: Pick<WorkflowRun, "lockGroup" | "lockMode">): GroupUse | null {
  return run.lockGroup && run.lockMode ? { name: run.lockGroup, mode: run.lockMode } : null;
}

/** The condition of the statement that starts a run: nothing in its group is in its way. Null for a run of no group. */
export function groupFree(organizationId: string, use: GroupUse | null, place: Place): NonNullable<StartLimits["group"]> | null {
  if (!use) return null;
  return {
    sql: `NOT EXISTS (SELECT 1 FROM "workflow_runs" "g" WHERE "g"."organizationId" = :groupOrg AND "g"."lockGroup" = :groupName AND "g"."id" <> :id AND ${inTheWay(use.mode, place, "workflow_runs")})`,
    parameters: { groupOrg: organizationId, groupName: use.name },
  };
}

/** Since when a run in line has waited for its group. One that got in line before this was written down has only its place to go by. */
export function waitingSince(run: Pick<WorkflowRun, "lockLineSince" | "lockWaitSince" | "createdAt">): Date {
  return run.lockLineSince ?? run.lockWaitSince ?? run.createdAt;
}

type Queued = Pick<WorkflowRun, "id" | "organizationId" | "workflowId" | "lockWaiting" | "lockWaitSince"> & { revision: number };

/**
 * How a queued run's try to start ended. `limit`: its workflow has no place free, and it is not in line. `in-line`:
 * it waits for its group. `busy`: the group is taken and it may not wait. `off`: its workflow is switched off and holds
 * it, or the server drains; it is out of the line. `moved-on`: the run is not where it was.
 */
export type StartAttempt = "started" | "limit" | "in-line" | "busy" | "off" | "moved-on";

/**
 * Starts a queued run in its group, or puts it in the group's line: one turn under the organization's start lock.
 *
 * The run is in line before it is tried, so that it has a place to be judged by; a run that is then held back by its
 * workflow leaves again. ⚠ THE CALLER WAKES THE GROUP AFTER `limit`, `busy` AND `off`: on SQLite another start
 * can have run between the statements and have seen this run ahead of it.
 */
export async function startInGroup(
  runs: Repository<WorkflowRun>, run: Queued, limits: StartLimits, group: Pick<WorkflowGroup, "name" | "mode" | "waitMinutes">, patch: QueryDeepPartialEntity<WorkflowRun>, now: Date,
): Promise<StartAttempt> {
  return oneStartAtATime(runs, run.organizationId, async (manager) => {
    const own = manager.getRepository(runs.target);
    const here = { id: run.id, status: "queued" as const, revision: run.revision };
    const entered = await own.update({ ...here, lockWaiting: false }, { lockWaiting: true, lockWaitSince: run.lockWaitSince ?? now, lockLineSince: now });
    if (!entered.affected && !(await own.existsBy({ ...here, lockWaiting: true }))) return "moved-on";
    if (await changeOne(manager, runs, run, here, { ...limits, group: groupFree(run.organizationId, group, "in-line") }, { ...patch, lockWaiting: false, lockTakenAt: now })) return "started";
    // ⚠ ASKED BEFORE THE GROUP: a run that may not wait for its group would otherwise end as `busy` because of the drain.
    const leaves = (await heldBack(own, run.id)) ? OUT_OF_LINE : limits.server && (await readDrain(manager)).on ? LINE_LEFT : null;
    if (leaves) return (await own.update(here, leaves)).affected ? "off" : "moved-on";
    const full = await noPlace(own, run, limits);
    if (!full && group.waitMinutes > 0) return "in-line";
    const left = await own.update(here, { lockWaiting: false });
    if (!left.affected) return "moved-on";
    return full ? "limit" : "busy";
  });
}

/** The runs in a run's way: those that hold the group first, then those ahead in line; oldest first in each. */
export async function blockersOf(runs: Repository<WorkflowRun>, run: Pick<WorkflowRun, "id" | "organizationId">, use: GroupUse, place: Place, take = BLOCKERS_NAMED): Promise<WorkflowRun[]> {
  // The run's own row is joined for its place in line; a tick that has no run yet is judged as the last.
  const way = inTheWay(use.mode, place, "self");
  const builder = runs.createQueryBuilder("g")
    .where(`g.organizationId = :org AND g.lockGroup = :name AND g.id <> :id AND ${place === "last" ? way : `EXISTS (SELECT 1 FROM "workflow_runs" "self" WHERE "self"."id" = :id AND ${way})`}`, { org: run.organizationId, name: use.name, id: run.id })
    .orderBy("CASE WHEN g.lockTakenAt IS NULL THEN 1 ELSE 0 END", "ASC").addOrderBy("COALESCE(g.lockTakenAt, g.lockWaitSince)", "ASC").addOrderBy("g.id", "ASC");
  return builder.limit(take).getMany();
}

/** The id no run has: a schedule's tick asks whether a run it has not made could start. */
export const NO_RUN = "00000000-0000-0000-0000-000000000000";

/**
 * The runs of a group's line that can start now, in order: the exclusive one at the front, or every shared one before
 * the first exclusive. None while a holder is in their way.
 *
 * ⚠ READ UNDER THE START LOCK. A run that found the group taken commits its place in line under it; read beside it,
 * a holder that ended in between would find nobody to wake, and that run would wait for the minute's sweep.
 */
export async function frontOfLine(runs: Repository<WorkflowRun>, organizationId: string, name: string): Promise<WorkflowRun[]> {
  return oneStartAtATime(runs, organizationId, async (manager) => {
    const own = manager.getRepository(runs.target);
    const line = await own.find({ where: { organizationId, lockGroup: name, status: "queued", lockWaiting: true }, order: { lockWaitSince: "ASC", id: "ASC" }, take: LINE_WOKEN });
    const first = line[0];
    if (!first) return [];
    const held = await own.createQueryBuilder("g").where(`g.organizationId = :org AND g.lockGroup = :name AND ${HOLDS}`, { org: organizationId, name })
      .andWhere(first.lockMode === "shared" ? `"g"."lockMode" = 'exclusive'` : "1 = 1").getCount();
    if (held > 0) return [];
    if (first.lockMode !== "shared") return [first];
    const until = line.findIndex((run) => run.lockMode !== "shared");
    return until < 0 ? line : line.slice(0, until);
  });
}

/** The groups that have a line, for the minute's sweep. */
export async function groupsInLine(runs: Repository<WorkflowRun>): Promise<Array<{ organizationId: string; name: string }>> {
  return runs.createQueryBuilder("g").select("g.organizationId", "organizationId").addSelect("g.lockGroup", "name").distinct(true)
    .where(`"g"."lockGroup" IS NOT NULL AND ${IN_LINE}`).getRawMany<{ organizationId: string; name: string }>();
}

/**
 * Why an ended run cannot open again now: its group is taken, or somebody waits for it. Null when it is free. Names
 * the runs in the way, as `noPlaceRefusal` does.
 */
async function groupBusyRefusal(runs: Repository<WorkflowRun>, run: WorkflowRun): Promise<AppException | null> {
  const use = groupUseOf(run);
  if (!use) return null;
  const blockers = await blockersOf(runs, run, use, "last");
  if (blockers.length === 0) return null;
  return new AppException(
    "GROUP_BUSY",
    `Another run holds the lock group ${use.name}, or waits for it; try again once it has ended: ${blockers.map((blocker) => blocker.id).join(", ")}`,
    409,
    { revision: run.revision, group: use.name, runs: blockers.map((blocker) => ({ runId: blocker.id, workflowId: blocker.workflowId, status: blocker.status, mode: blocker.lockMode })) },
  );
}

/** Why an ended run cannot open again now: no place in its workflow, or its group is taken. Null when it can. */
export async function noRoomRefusal(runs: Repository<WorkflowRun>, run: WorkflowRun, limits: StartLimits): Promise<AppException | null> {
  return (await noPlaceRefusal(runs, run, limits)) ?? groupBusyRefusal(runs, run);
}

/**
 * Starts a run that stands in line without waiting for its group (a person's choice). Its workflow's own limit still
 * holds. Answers the runs it went past, or null when nothing was written. From then on the run holds the group as any.
 */
export async function startPastLine(
  runs: Repository<WorkflowRun>, run: Queued, use: GroupUse, limits: StartLimits, patch: (ahead: string[]) => QueryDeepPartialEntity<WorkflowRun>, now: Date,
): Promise<string[] | null> {
  return oneStartAtATime(runs, run.organizationId, async (manager) => {
    const ahead = (await blockersOf(manager.getRepository(runs.target), run, use, "in-line")).map((blocker) => blocker.id);
    const from = { status: "queued" as const, revision: run.revision, lockWaiting: true as const };
    const moved = await changeOne(manager, runs, run, from, limits, { ...patch(ahead), lockWaiting: false, lockTakenAt: now });
    return moved ? ahead : null;
  });
}

/** The group columns of a run about to be recorded: what its version's definition asks of which group. */
export function lockOf(definition: Pick<WorkflowDefinition, "concurrency">): { lockGroup: string | null; lockMode: WorkflowGroupMode | null } {
  const group = workflowGroup(definition);
  return { lockGroup: group?.name ?? null, lockMode: group?.mode ?? null };
}

/**
 * The group a recorded run is in, with how long it waits. The name and the mode are the row's; a definition that no
 * longer reads leaves the waits at their defaults, so that its run still leaves the line one day.
 *
 * ⚠ A RUN THE DRAIN HELD BACK (recorded by `heldUntil`) WAITS AT LEAST THE DEFAULT, whatever its workflow says. Webhooks that
 * came hours apart start together once the drain ends: a workflow that does not wait for its group would run the first of them
 * and cancel the rest, which without the drain would each have run.
 */
export function groupOfRun(run: Pick<WorkflowRun, "lockGroup" | "lockMode" | "createdAt">, definition: Pick<WorkflowDefinition, "concurrency"> | null, heldUntil: Date | null = null): WorkflowGroup | null {
  const use = groupUseOf(run);
  if (!use) return null;
  const said = definition ? workflowGroup(definition) : null;
  const waitMinutes = said?.waitMinutes ?? GROUP_WAIT_MINUTES;
  const held = heldUntil !== null && run.createdAt.getTime() <= heldUntil.getTime();
  return { ...use, waitMinutes: held ? Math.max(waitMinutes, GROUP_WAIT_MINUTES) : waitMinutes, noticeMinutes: said?.noticeMinutes ?? GROUP_NOTICE_MINUTES };
}
