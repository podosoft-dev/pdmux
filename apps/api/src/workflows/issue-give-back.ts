import { randomUUID } from "node:crypto";
import { giveBackOn, ISSUE_ASSIGNEE_NONE, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { IsNull, LessThanOrEqual, Not, type EntityManager } from "typeorm";

import { AppException } from "../common/app-exception";
import { TrackerFailure, type IssueStageSnapshot, type IssueTrackerClient } from "../issue-trackers";
import { WorkflowIssueMove, type IssueClaim } from "./issue-move.entity";
import { WorkflowIssueRecord, WorkflowRun, WorkflowStep, type WorkflowRunStatus } from "./workflow.entity";

const MINUTE = 60_000;
const TRIES_AFTER_END = [1, 10, 60, 360, 1440];
export const RETURN_BUDGET = 30_000;
type Outcome = "done" | "left" | "later" | "";
export interface GiveBackView {
  state: "done" | "left" | "waiting" | "kept";
  code: string | null;
}

export function canGiveBack(definition: WorkflowDefinition): boolean {
  return definition.nodes.some((node) => node.type === "issue.move" && node.config.giveBack !== undefined);
}

/** Mark the obligation in the transaction that closes the run. Even a worker that stops here leaves a due row. */
export async function markReturns(db: EntityManager, run: WorkflowRun, status: WorkflowRunStatus, cleaning: boolean, now: Date): Promise<boolean> {
  if (run.dryRun) return false;
  const rows = db.getRepository(WorkflowIssueRecord);
  const moves = db.getRepository(WorkflowIssueMove);
  const where = { workflowId: run.workflowId, claimRunId: run.id };
  const claims = await rows.find({ where, ...(db.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {}) });
  let due = false;
  for (const { claim, subjectKey } of claims) {
    if (!claim || !claim.giveBack.some((end) => end === status)) {
      if (claim) await moves.update({ id: claim.moveId, runId: run.id, status: "done" }, { code: "ISSUE_KEPT", fromStage: claim.from, assigneeBefore: claim.assigneeBefore });
      if (!cleaning) await rows.update({ ...where, subjectKey }, { claim: null, claimRunId: null, updatedAt: now, revision: () => '"revision" + 1' });
      continue;
    }
    await moves.insert({
      id: randomUUID(), workflowId: run.workflowId, organizationId: run.organizationId, subjectKey, runId: run.id,
      kind: "give-back", fromStage: claim.to, toStage: claim.from, assigneeBefore: claim.assigneeAfter, assigneeAfter: claim.assigneeBefore,
      status: "sending", createdAt: now,
    });
    await rows.update({ ...where, subjectKey }, {
      giveBackDueAt: now, giveBackTries: 0, giveBackCode: null, updatedAt: now, revision: () => '"revision" + 1',
    });
    due = true;
  }
  if (due && cleaning) await db.getRepository(WorkflowRun).update({ id: run.id }, { cleanupDeadlineAt: null, updatedAt: now });
  return due;
}

export async function releaseReturned(db: EntityManager, run: Pick<WorkflowRun, "id" | "workflowId">, at: Date): Promise<void> {
  await db.getRepository(WorkflowIssueRecord).update({ workflowId: run.workflowId, claimRunId: run.id, giveBackDueAt: IsNull() }, {
    claimRunId: null, claim: null, revision: () => '"revision" + 1', updatedAt: at,
  });
}

export async function giveBackView(db: EntityManager, run: WorkflowRun): Promise<GiveBackView | null> {
  if (run.dryRun || (!run.finishedAt && !run.continuedFromRunId)) return null;
  const moves = await db.getRepository(WorkflowIssueMove).find({
    where: [
      { workflowId: run.workflowId, runId: run.id, kind: "give-back" },
      { workflowId: run.workflowId, runId: run.id, kind: "claim", code: "ISSUE_KEPT" },
      { workflowId: run.workflowId, runId: run.id, kind: "claim", code: "ISSUE_NOT_RECLAIMED" },
    ],
    select: { kind: true, status: true, code: true },
  });
  const left = moves.find((move) => move.status === "left");
  if (left) return { state: "left", code: left.code };
  const waiting = moves.find((move) => move.status === "sending");
  if (waiting) return { state: "waiting", code: waiting.code };
  if (moves.some((move) => move.kind === "give-back")) return { state: "done", code: null };
  return moves.length ? { state: "kept", code: null } : null;
}

interface Ports {
  db: EntityManager;
  now(): number;
  client(run: WorkflowRun, node: WorkflowNode, connection: string, deadline: number): Promise<IssueTrackerClient>;
  warn(run: WorkflowRun, code: string, moveId: string): void;
  changed(run: WorkflowRun, move: WorkflowIssueMove, code: string | null): void;
}

/** No request or response content is kept on a move or sent in a notice. */
interface Attempt {
  code: string | null;
  retry: boolean;
  seen: IssueStageSnapshot | null;
}

/** Re-read even on a retry. An interrupted send which already arrived must not be sent twice. */
async function attempt(ports: Ports, run: WorkflowRun, definition: WorkflowDefinition, claim: IssueClaim, move: WorkflowIssueMove, recovering: boolean, deadline: number): Promise<Attempt> {
  const stages = definition.issues?.stages ?? [];
  const node = definition.nodes.find((candidate) => candidate.id === claim.nodeId && candidate.type === "issue.move");
  const { subjectKey, fromStage, toStage, assigneeBefore, assigneeAfter } = move;
  let seen: IssueStageSnapshot | null = null;
  const elsewhere = (): Attempt => ({ code: "ISSUE_ELSEWHERE", retry: false, seen });
  const arrived = (snapshot: IssueStageSnapshot): boolean => snapshot.stage === toStage && snapshot.assigneeId === assigneeAfter;
  if (!node || !toStage || run.dryRun) return elsewhere();
  try {
    const client = await ports.client(run, node, claim.connection, deadline);
    if (!client.stageOf || !client.moveStage) throw new TrackerFailure("CONNECTION_NOT_TRACKER", "This connection cannot move an issue", "never");
    seen = await client.stageOf(subjectKey, stages);
    if (recovering && arrived(seen)) return { code: null, retry: false, seen };
    if (seen.stage !== fromStage || seen.assigneeId !== assigneeBefore) return elsewhere();
    if (!arrived(seen)) {
      const assignee = assigneeBefore === assigneeAfter ? null : assigneeAfter ?? ISSUE_ASSIGNEE_NONE;
      await client.moveStage(subjectKey, stages, toStage, assignee, null);
      seen = await client.stageOf(subjectKey, stages);
      if (!arrived(seen)) return elsewhere();
    }
    return { code: null, retry: false, seen };
  } catch (error) {
    if (error instanceof TrackerFailure) return { code: error.code, retry: error.retry === "policy", seen };
    return { code: "HTTP_FAILED", retry: true, seen };
  }
}

export class IssueReturns {
  constructor(private readonly ports: Ports) {}

  /** Take the due row for one minute. No transaction or database lock spans a tracker request. */
  async send(run: WorkflowRun, definition: WorkflowDefinition, row: WorkflowIssueRecord, deadline: number): Promise<void> {
    const { db, now } = this.ports;
    const { claim, subjectKey, workflowId, giveBackDueAt, giveBackTries } = row;
    if (!giveBackDueAt || !claim || giveBackDueAt.getTime() > now() || run.dryRun) return;
    const key = { workflowId, subjectKey, claimRunId: run.id };
    const lease = new Date(now() + MINUTE);
    const reserved = await db.getRepository(WorkflowIssueRecord).update({ ...key, giveBackDueAt, giveBackTries }, {
      giveBackDueAt: lease, giveBackTries: giveBackTries + 1, updatedAt: new Date(now()), revision: () => '"revision" + 1',
    });
    if (!reserved.affected) return;
    const move = await db.getRepository(WorkflowIssueMove).findOneByOrFail({ workflowId, subjectKey, runId: run.id, kind: "give-back", status: "sending" });
    const { code, retry, seen } = await attempt(this.ports, run, definition, claim, move, giveBackTries > 0, deadline);
    const after = TRIES_AFTER_END.slice(giveBackTries).find((minutes) => move.createdAt.getTime() + minutes * MINUTE > now());
    const later = retry && after ? new Date(move.createdAt.getTime() + after * MINUTE) : null;
    const at = new Date(now());
    const written = await db.transaction(async (manager) => {
      // Lock in the same order as endCleanup. Whichever ends last releases the claim.
      const current = await manager.getRepository(WorkflowRun).findOne({
        where: { id: run.id }, select: { id: true, cleanupStatus: true },
        ...(manager.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {}),
      });
      const result = await manager.getRepository(WorkflowIssueRecord).update({ ...key, giveBackDueAt: lease, giveBackTries: giveBackTries + 1 }, {
        giveBackCode: code, giveBackDueAt: later, updatedAt: at, revision: () => '"revision" + 1',
        ...(seen ? { stage: seen.stage, stageSeenAt: at } : {}),
        ...(!code ? { ownWriteAt: at } : {}),
        ...(!later && current?.cleanupStatus !== "running" ? { claim: null, claimRunId: null } : {}),
      });
      if (!result.affected) return false;
      await manager.getRepository(WorkflowIssueMove).update({ id: move.id }, {
        status: later ? "sending" : code ? "left" : "done", endedAt: later ? null : at, code,
      });
      return true;
    });
    if (!written) return;
    this.ports.changed(run, move, code);
    if (code && code !== "ISSUE_ELSEWHERE" && !later) this.ports.warn(run, code, move.id);
  }

  async due(runId?: string): Promise<WorkflowIssueRecord[]> {
    return this.ports.db.getRepository(WorkflowIssueRecord).find({
      where: { claimRunId: runId ?? Not(IsNull()), giveBackDueAt: LessThanOrEqual(new Date(this.ports.now())) },
      order: { giveBackDueAt: "ASC" }, take: 50,
    });
  }

  /** Null means another worker is still taking the first look. */
  async forCleanup(run: WorkflowRun): Promise<Outcome | null> {
    const { db } = this.ports;
    const rows = await db.getRepository(WorkflowIssueRecord).findBy({ claimRunId: run.id });
    if (rows.some((row) => row.giveBackDueAt && row.giveBackTries === 0)) return null;
    const view = await giveBackView(db, run);
    if (view?.state === "waiting" && !view.code) return null;
    if (!view || view.state === "kept" || view.code === "ISSUE_NOT_RECLAIMED") return "";
    return view.state === "waiting" ? "later" : view.state;
  }

  /** A missing return is distinct from one attempted but left alone or scheduled for later. */
  async reason(run: WorkflowRun, outcome: unknown): Promise<string> {
    if (outcome) return "";
    const claims = await this.ports.db.getRepository(WorkflowIssueMove).find({
      where: { workflowId: run.workflowId, runId: run.id, kind: "claim" },
      select: { status: true, code: true, stepId: true }, order: { createdAt: "DESC" },
    });
    const [last] = claims;
    if (!last) return "never-held";
    if (last.status === "done") return "released";
    return last.stepId ? "take-failed" : "not-reclaimed";
  }

  private async cleanupSource(definition: WorkflowDefinition, back: WorkflowIssueMove, connection: string) {
    const { db } = this.ports;
    if (!back.runId || !back.endedAt) return;
    const last = await db.getRepository(WorkflowIssueMove).findOne({
      where: { workflowId: back.workflowId, subjectKey: back.subjectKey, runId: back.runId, kind: "move", status: "done" },
      order: { endedAt: "DESC", createdAt: "DESC" },
    });
    if (!last?.stepId || !last.toStage || !last.endedAt || last.endedAt < back.endedAt) return;
    const cleanup = await db.findOneBy(WorkflowStep, { id: last.stepId, runId: back.runId, cleanup: true, status: "succeeded" });
    if (cleanup && definition.nodes.some((n) => n.id === cleanup.nodeId && n.config.connection === connection)) {
      return { stage: last.toStage, assigneeId: last.assigneeAfter };
    }
    return undefined;
  }

  /** Only replace a carried read with a verified later write by that same run, on the same issue and take. */
  async replaySource(run: WorkflowRun, definition: WorkflowDefinition, node: WorkflowNode, subjectKey: string, to: string,
    read: { stage: string; assigneeId: string | null }) {
    const { db } = this.ports;
    const runId = run.continuedFromRunId;
    if (!runId || run.dryRun || node.config.giveBack === undefined) return;
    const back = await db.findOneBy(WorkflowIssueMove, {
      runId, subjectKey, workflowId: run.workflowId, kind: "give-back", status: "done", fromStage: to, toStage: read.stage,
    });
    if (!back || back.assigneeAfter !== read.assigneeId) return;
    const prior = await db.findOneBy(WorkflowStep, { runId, nodeId: node.id, cleanup: false, status: "succeeded", branch: "moved" });
    if (prior?.output?.key !== subjectKey || prior.output.to !== to) return;
    return this.cleanupSource(definition, back, String(node.config.connection));
  }

  /** A continuation can be approved or queued for some time. Only take the issue once it can actually start. */
  async reclaim(run: WorkflowRun, definition: WorkflowDefinition): Promise<"ready" | "waiting" | "elsewhere"> {
    if (!run.continuedFromRunId || run.dryRun || !canGiveBack(definition)) return "ready";
    const { db, now } = this.ports;
    const moves = db.getRepository(WorkflowIssueMove);
    const steps = db.getRepository(WorkflowStep);
    // If the claiming step is going to execute again, let it compare the carried read and
    // make the single write. Running a second take before that step would invalidate the read.
    const carried = await steps.findBy({ runId: run.id, carriedFromRunId: run.continuedFromRunId, nodeType: "issue.move", status: "succeeded" });
    if (!carried.length) return "ready";
    const owner = { workflowId: run.workflowId, runId: run.continuedFromRunId };
    const previous = await moves.find({ where: [
      { ...owner, kind: "give-back" },
      { ...owner, kind: "claim", status: "done", code: "ISSUE_KEPT" },
    ] });
    for (const back of previous) {
      const handed = back.kind === "claim";
      if (handed && !await db.existsBy(WorkflowRun, { id: owner.runId, workflowId: owner.workflowId, status: "handed-over" })) continue;
      const { workflowId, subjectKey, organizationId } = back;
      const where = { workflowId, subjectKey };
      const prior = handed ? back : await moves.findOne({
        where: { ...where, runId: owner.runId, kind: "claim", status: "done", toStage: back.fromStage ?? IsNull() },
        order: { createdAt: "DESC" },
      });
      const source = prior?.stepId ? await steps.findOneBy({ id: prior.stepId, runId: owner.runId }) : null;
      const to = handed ? back.toStage : back.fromStage;
      const from = handed ? back.fromStage : back.toStage;
      const take = carried.find((step) => step.output?.key === subjectKey && step.output.to === to &&
        (!source || step.nodeId === source.nodeId) && definition.nodes.some((n) => n.id === step.nodeId && n.config.giveBack !== undefined));
      if (!take) continue;
      if (back.status !== "done" || !from || !to) return "elsewhere";
      const node = definition.nodes.find((n) => n.id === take.nodeId && n.type === "issue.move");
      if (!node) return "elsewhere";
      const latest = await moves.findOneBy({ ...where, runId: run.id, kind: "claim", stepId: IsNull() });
      if (latest?.status === "done" || latest?.code === "ISSUE_NOT_RECLAIMED") continue;
      if (latest && latest.status !== "sending") return "elsewhere";
      const at = new Date(now());
      const claim: IssueClaim = {
        nodeId: node.id, moveId: latest?.id ?? randomUUID(), connection: String(node.config.connection),
        giveBack: giveBackOn(node.config.giveBack), from, to,
        assigneeBefore: handed ? back.assigneeBefore : back.assigneeAfter, assigneeAfter: handed ? back.assigneeAfter : back.assigneeBefore,
      };
      const move = latest ?? moves.create({
        ...where, id: claim.moveId, organizationId, runId: run.id, kind: "claim", status: "sending", createdAt: at,
        fromStage: claim.from, toStage: claim.to, assigneeBefore: claim.assigneeBefore, assigneeAfter: claim.assigneeAfter,
      });
      const rows = db.getRepository(WorkflowIssueRecord);
      // Replaying a lost advance waits for any in-flight move to finish before it may try again.
      if (latest && latest.createdAt.getTime() + MINUTE > now()) return "waiting";
      try {
        const reserved = await db.transaction(async (manager) => {
          const running = await manager.getRepository(WorkflowRun).findOne({
            where: { id: run.id, status: "running" }, select: { id: true },
            ...(manager.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {}),
          });
          if (!running) return false;
          if (latest) {
            const took = await manager.getRepository(WorkflowIssueMove).update({ id: move.id, status: "sending", createdAt: latest.createdAt }, { createdAt: at });
            return Boolean(took.affected);
          }
          const took = await manager.getRepository(WorkflowIssueRecord).update({ ...where, claimRunId: IsNull() }, {
            claimRunId: run.id, claim, giveBackCode: null, giveBackTries: 0, updatedAt: at, revision: () => '"revision" + 1',
          });
          if (!took.affected) return false;
          await manager.getRepository(WorkflowIssueMove).insert(move);
          return true;
        });
        if (!reserved) return (await rows.findOneBy(where))?.claimRunId === run.id ? "waiting" : "elsewhere";
      } catch (error) {
        if (await rows.countBy({ organizationId, subjectKey, claimRunId: Not(IsNull()) })) return "elsewhere";
        throw error;
      }
      // A handover only adopts an unchanged issue. A return followed by a clean-up move
      // has a different expected source, but the claim still owes the original return.
      let expected = move;
      if (handed) {
        expected = { ...move, fromStage: claim.to, assigneeBefore: claim.assigneeAfter };
      } else {
        const source = await this.cleanupSource(definition, back, claim.connection);
        if (source) expected = { ...move, fromStage: source.stage, assigneeBefore: source.assigneeId };
      }
      const result = await attempt(this.ports, run, definition, claim, expected, Boolean(latest), now() + RETURN_BUDGET);
      const { seen } = result;
      const code = handed && result.code === "ISSUE_ELSEWHERE" ? "ISSUE_NOT_RECLAIMED" : result.code;
      const endedAt = new Date(now());
      await db.transaction(async (manager) => {
        await manager.getRepository(WorkflowIssueMove).update({ id: move.id, status: "sending" }, { status: code ? "left" : "done", code, endedAt });
        await manager.getRepository(WorkflowIssueRecord).update({ ...where, claimRunId: run.id, giveBackDueAt: IsNull() }, {
          ...(code ? { claimRunId: null, claim: null } : handed ? {} : { ownWriteAt: endedAt }),
          ...(seen ? { stage: seen.stage, stageSeenAt: endedAt } : {}),
          updatedAt: endedAt, revision: () => '"revision" + 1',
        });
      });
      this.ports.changed(run, move, code);
      if (code && code !== "ISSUE_NOT_RECLAIMED") return "elsewhere";
    }
    return "ready";
  }
}

export async function refuseIssueRetry(db: EntityManager, run: WorkflowRun): Promise<void> {
  if (!run.finishedAt || run.dryRun) return;
  if (await db.getRepository(WorkflowIssueMove).existsBy({ workflowId: run.workflowId, runId: run.id, kind: "give-back" })) {
    throw new AppException("ISSUE_GIVEN_BACK", "The run released its issue. Continue from a step to take the issue again", 409, { revision: run.revision });
  }
}
