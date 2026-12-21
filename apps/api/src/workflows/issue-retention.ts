import { ISSUE_SKIP_COUNT_STATUSES, type WorkflowDefinition } from "@pdmux/core";
import { In, type EntityManager, type FindOptionsWhere, type Repository } from "typeorm";

import { beforeReset, skipRuleOf, type RunMemory } from "./issue-queue";
import { IssueMemoryFailure, lockIssueSpace, WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord, WorkflowRun, WorkflowVersion, type FoldedTries } from "./workflow.entity";

function later(left: string | null, right: Date): string {
  const time = right.toISOString();
  return left && left > time ? left : time;
}

/** Oldest first, including the run that reset the count. Count every ending separately so a later rule can choose its own. */
export function addTry(previous: FoldedTries | null, row: RunMemory, from: Date | null): FoldedTries | null {
  const end = row.finishedAt;
  const status = ISSUE_SKIP_COUNT_STATUSES.find((value) => value === row.status);
  if (!end || !status || (from && end < from) || (previous?.reset && beforeReset(row, previous.reset))) return previous;
  const counts: FoldedTries = previous && !row.subjectReset ? { ...previous } : {
    succeeded: 0, failed: 0, cancelled: 0, "handed-over": 0, lastEndAt: null, lastWriteAt: null,
  };
  if (row.subjectReset) counts.reset = { createdAt: row.createdAt.toISOString(), id: row.id };
  counts[status] += 1;
  counts.lastEndAt = later(counts.lastEndAt, end);
  counts.lastWriteAt = later(counts.lastWriteAt, row.cleanupStatus !== "none" && row.updatedAt > end ? row.updatedAt : end);
  return counts;
}

/** Retention follows the workflow's current setting at the time of deletion. */
async function remembering(manager: EntityManager, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const versions = await manager.getRepository(WorkflowVersion).createQueryBuilder("v")
    .innerJoin("v.workflow", "w", "w.currentVersion = v.version")
    .where("v.workflowId IN (:...ids)", { ids })
    .select(["v.workflowId", "v.definition"])
    .getMany();
  return new Set(versions.filter((version) => {
    const definition = JSON.parse(version.definition) as WorkflowDefinition;
    return definition.nodes.some((node) => node.type === "issue.find" && skipRuleOf(node.config.skip)?.remember);
  }).map((version) => version.workflowId));
}

/** The workflow lock covers new rows, including any eviction. Existing rows stay locked through the matching deletion. */
async function fold(manager: EntityManager, workflowId: string, subjectKey: string, runs: WorkflowRun[], now: number): Promise<boolean> {
  const repo = manager.getRepository(WorkflowIssueRecord);
  const where = { workflowId, subjectKey };
  const row = await repo.findOne({ where, ...(manager.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {}) });
  const tries = runs.reduce<FoldedTries | null>((counts, run) => addTry(counts, run, row?.triesFrom ?? null), row?.tries ?? null);
  if (!tries || row?.tries === tries) return true;
  const updatedAt = new Date(now);
  const last = runs.at(-1);
  if (!last) return true;
  if (row) {
    await repo.update(where, { tries, updatedAt, revision: row.revision + 1 });
  } else {
    try {
      await new WorkflowIssueMemory(repo, () => now).makeRoom(workflowId);
    } catch (error) {
      // Retain the run itself if there is no space. Other workflows must still get a turn.
      if (error instanceof IssueMemoryFailure) return false;
      throw error;
    }
    await repo.insert({ ...where, organizationId: last.organizationId, subjectUrl: last.subjectUrl, state: {}, tries, triesFrom: null, revision: 1, createdAt: updatedAt, updatedAt });
  }
  return true;
}

/**
 * Each bounded batch locks the candidate runs, folds the selected tries, and deletes just those ids in one transaction.
 * A second sweeper sees the deletion after waiting for the row locks. An interrupted sweep leaves both sides unchanged.
 */
export async function expireRuns(repo: Repository<WorkflowRun>, where: FindOptionsWhere<WorkflowRun>, now: number): Promise<number> {
  const size = 500;
  let retained = 0;
  for (;;) {
    const batch = await repo.manager.transaction(async (manager) => {
      const query = manager.getRepository(WorkflowRun).createQueryBuilder("r").setFindOptions({ where })
        .select(["r.id", "r.workflowId", "r.organizationId", "r.subjectKey", "r.subjectUrl", "r.subjectReset", "r.status", "r.dryRun", "r.finishedAt", "r.createdAt", "r.updatedAt", "r.cleanupStatus"])
        .orderBy("r.createdAt", "ASC").addOrderBy("r.id", "ASC").offset(retained).limit(size);
      if (manager.connection.options.type === "postgres") query.setLock("pessimistic_write");
      const rows = await query.getMany();
      const groups = new Map<string, Map<string, WorkflowRun[]>>();
      for (const run of rows) {
        if (run.dryRun || !run.subjectKey) continue;
        const subjects = groups.get(run.workflowId) ?? new Map<string, WorkflowRun[]>();
        groups.set(run.workflowId, subjects);
        const runs = subjects.get(run.subjectKey) ?? [];
        runs.push(run);
        subjects.set(run.subjectKey, runs);
      }
      const remove = new Set(rows.map(({ id }) => id));
      const keep = await remembering(manager, [...groups.keys()]);
      for (const id of [...keep].sort()) {
        await lockIssueSpace(manager, id);
        for (const [key, runs] of groups.get(id) ?? []) {
          if (!await fold(manager, id, key, runs, now)) for (const run of runs) remove.delete(run.id);
        }
      }
      if (remove.size) {
        const deleted = await manager.getRepository(WorkflowRun).delete({ id: In([...remove]) });
        if (deleted.affected !== remove.size) throw new Error("Expired run count changed during retention");
      }
      return { count: rows.length, held: rows.length - remove.size };
    });
    retained += batch.held;
    if (batch.count < size) return retained;
  }
}
