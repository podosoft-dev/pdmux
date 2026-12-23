import { findOnlyLooks, type WorkflowDefinition } from "@pdmux/core";
import { In, IsNull, Like, Not, type Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import { oneStartAtATime, ownerOpen, placeHolders } from "./run-places";
import { mayStart } from "./workflow-pause";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * `fill` of a `trigger.schedule`: a run that has its issue and its session starts the next one of the same firing.
 *
 * ⚠ A FIRING ALWAYS ENDS. Its runs follow one another, each made by the one before, and none is made
 * - by a run that found no issue or got no session;
 * - past `maxRuns` runs in the firing, also when the earlier ones have ended: runs that end at once would otherwise go on for ever;
 * - where the workflow or its owner has no place free now: no run is left waiting in line;
 * - after a run whose issue an earlier run of the firing had. A find with a `skip` block passes those over (`QueueMemory`).
 */

/** One run's place in what one minute of a schedule started. */
export interface Firing {
  minute: string;
  /** 1 for the run the schedule itself starts. */
  turn: number;
}

const DELIVERY = /^schedule:([^Z]+Z)(?::(\d+))?$/;

/** ⚠ THE FIRST KEEPS THE ID IT ALWAYS HAD: two servers of different versions that fire together still make one run. */
export function firingId({ minute, turn }: Firing): string {
  return turn === 1 ? `schedule:${minute}` : `schedule:${minute}:${turn}`;
}

/** The firing a run belongs to; null for a run that a schedule did not start. */
export function firingOf(run: Pick<WorkflowRun, "trigger" | "deliveryId">): Firing | null {
  const [, minute, turn] = (run.trigger === "schedule" && DELIVERY.exec(run.deliveryId ?? "")) || [];
  return minute ? { minute, turn: turn ? Number(turn) : 1 } : null;
}

/** Whether `row` is of the firing of `minute`. */
export function ofFiring(row: Pick<WorkflowRun, "trigger" | "deliveryId">, minute: string): boolean {
  return firingOf(row)?.minute === minute;
}

/**
 * Whether `step`, which has just succeeded, is what the run's next one waited for: the run has an issue and, where its definition
 * picks a session, one of those too. ⚠ TRUE ONCE IN A RUN: a later pick, or a find in another pass, starts nothing more.
 */
export async function readyForNext(runs: Repository<WorkflowRun>, steps: Repository<WorkflowStep>, definition: Pick<WorkflowDefinition, "nodes">, step: Pick<WorkflowStep, "runId" | "nodeType">): Promise<boolean> {
  const row = await runs.findOne({ where: { id: step.runId }, select: { id: true, subjectKey: true } });
  if (!row?.subjectKey) return false;
  const took = new Set(definition.nodes.filter((node) => node.type === "issue.find" && !findOnlyLooks(node.config)).map(({ id }) => id));
  const done = await steps.find({ where: { runId: step.runId, status: "succeeded", cleanup: false, nodeType: In(["issue.find", "session.pick"]) }, select: { id: true, nodeId: true, nodeType: true, output: true } });
  const picks = done.filter(({ nodeType }) => nodeType === "session.pick");
  const finds = done.filter(({ nodeId, output }) => took.has(nodeId) && output?.found === true);
  if (finds.length === 0) return false;
  if (step.nodeType === "session.pick") return picks.length === 1;
  return finds.length === 1 && (picks.length > 0 || !definition.nodes.some(({ type }) => type === "session.pick"));
}

/** Whether an earlier run of the firing had this run's issue: one of the workflow's finds may have no `skip`. */
export async function hadBefore(runs: Repository<WorkflowRun>, run: Pick<WorkflowRun, "id" | "workflowId">, minute: string): Promise<boolean> {
  const { subjectKey } = await runs.findOneOrFail({ where: { id: run.id }, select: { id: true, subjectKey: true } });
  return subjectKey !== null && runs.existsBy({ workflowId: run.workflowId, trigger: "schedule", deliveryId: Like(`${firingId({ minute, turn: 1 })}%`), subjectKey, id: Not(run.id) });
}

/** No run was made: the workflow or its owner has no place free for one. */
export class NoRoom extends Error {}

/**
 * Records `row` if its workflow and its owner each have a place for one more, counting what waits as well as what goes, and
 * throws `NoRoom` if not. ⚠ COUNTED AND WRITTEN UNDER THE LOCK THE STARTS TAKE: two firings that go on at the same moment do
 * not both take the last place.
 */
export async function recordIfRoom(runs: Repository<WorkflowRun>, row: Partial<WorkflowRun> & Pick<WorkflowRun, "organizationId" | "workflowId" | "ownerId">, limits: { maxRuns: number; owner: number }): Promise<void> {
  const { organizationId, workflowId, ownerId } = row;
  await oneStartAtATime(runs, organizationId, async (manager) => {
    const there = manager.getRepository<WorkflowRun>(runs.target);
    const open = (await placeHolders(there, workflowId, null)).length + (await there.count({ where: { workflowId, status: In(["pending", "queued"]), onlyNodeId: IsNull() } }));
    if (open >= limits.maxRuns) throw new NoRoom(`its ${limits.maxRuns} places are taken`);
    // One its switched-off workflow holds back may wait for weeks, and is in nobody's way.
    const waiting = await there.createQueryBuilder("run").where(`run.organizationId = :organizationId AND run.ownerId = :ownerId AND run.status = 'queued' AND run.onlyNodeId IS NULL AND ${mayStart("run")}`, { organizationId, ownerId }).getCount();
    if ((await ownerOpen(there, { organizationId, ownerId })) + waiting >= limits.owner) throw new NoRoom(`its owner's ${limits.owner} places are taken`);
    await there.insert(row as QueryDeepPartialEntity<WorkflowRun>);
  });
}
