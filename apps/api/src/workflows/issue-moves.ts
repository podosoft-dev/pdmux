import { randomUUID } from "node:crypto";
import { giveBackOn, type IssueStage } from "@pdmux/core";
import { In, IsNull, LessThan, Not, type EntityManager } from "typeorm";
import { TrackerFailure, type IssueStageSnapshot, type IssueTrackerClient } from "../issue-trackers";
import { WorkflowIssueMove, type IssueClaim } from "./issue-move.entity";
import { subjectLockKey } from "./issue-queue";
import { lockIssueSpace, WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord, type WorkflowRun } from "./workflow.entity";

type Scope = Pick<WorkflowRun, "workflowId" | "organizationId" | "id" | "dryRun">;
type Snapshot = IssueStageSnapshot;
type Output = Record<string, unknown>;
export interface MoveInput {
  nodeId: string;
  stepId: string;
  cleanup?: boolean;
  key: string;
  connection: string;
  from: string[];
  to: string;
  assignee: string | null;
  comment: string | null;
  giveBack: unknown;
  expected?: Pick<Snapshot, "stage" | "assigneeId">;
  replay?: Pick<Snapshot, "stage" | "assigneeId">;
}

export async function accountId(client: IssueTrackerClient): Promise<string> {
  const answer = await client.account();
  if (answer.id === null) throw new TrackerFailure("ISSUE_ACCOUNT_UNKNOWN", answer.why, answer.retry);
  return answer.id;
}

export class IssueMoves {
  constructor(
    private readonly db: EntityManager, private readonly now: () => number, private readonly run: Scope,
    readonly stages: readonly IssueStage[], readonly client: IssueTrackerClient,
  ) {}

  private keys(subjectKey: string) {
    return { organizationId: this.run.organizationId, workflowId: this.run.workflowId, subjectKey };
  }

  async read(key: string): Promise<Snapshot> {
    if (!this.client.stageOf) throw new TrackerFailure("STAGE_NOT_MAPPED", "This connection does not support issue stages", "never");
    return this.client.stageOf(key, this.stages);
  }

  async held(key: string): Promise<boolean> {
    return this.db.existsBy(WorkflowIssueRecord, { organizationId: this.run.organizationId, subjectKey: key, claimRunId: Not(this.run.id) });
  }

  /** A transient reservation while sending a normal move is not a claim for work. */
  async claimedCount(keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return this.db.countBy(WorkflowIssueRecord, {
      organizationId: this.run.organizationId, subjectKey: In(keys), claimRunId: Not(IsNull()), claim: Not(IsNull()),
    });
  }

  private async record(manager: EntityManager, key: string, snapshot: Snapshot): Promise<WorkflowIssueRecord> {
    const keys = this.keys(key);
    const rows = manager.getRepository(WorkflowIssueRecord);
    await lockIssueSpace(manager, keys.workflowId);
    const row = await rows.findOneBy(keys);
    if (row) return row;
    await new WorkflowIssueMemory(rows, this.now).makeRoom(keys.workflowId);
    const at = new Date(this.now());
    await rows.insert({ ...keys, subjectUrl: snapshot.url, state: {}, revision: 1, createdAt: at, updatedAt: at });
    return rows.findOneByOrFail(keys);
  }

  async observe(key: string, snapshot: Snapshot): Promise<void> {
    if (this.run.dryRun) return;
    await this.db.transaction(async (m) => {
      const row = await this.record(m, key, snapshot);
      const at = new Date(this.now());
      const keys = this.keys(key);
      const changed = await m.update(WorkflowIssueRecord, { ...keys, revision: row.revision }, {
        stage: snapshot.stage, stageSeenAt: at, updatedAt: at, revision: row.revision + 1, subjectUrl: snapshot.url ?? row.subjectUrl,
      });
      if (changed.affected && row.stageSeenAt && row.stage !== snapshot.stage) {
        await m.insert(WorkflowIssueMove, {
          ...keys, id: randomUUID(), runId: this.run.id, kind: "seen", status: "done", fromStage: row.stage,
          toStage: snapshot.stage, assigneeAfter: snapshot.assigneeId, createdAt: at, endedAt: at,
        });
        await this.trim(m, key);
      }
    });
  }

  private async trim(m: EntityManager, key: string): Promise<void> {
    const repo = m.getRepository(WorkflowIssueMove);
    const past = { ...this.keys(key), status: Not("sending" as const) };
    const expired = await repo.find({ where: past, select: { id: true }, order: { createdAt: "DESC", id: "DESC" }, skip: 50 });
    if (expired.length) await repo.delete(expired.map((row) => row.id));
    await repo.delete({ ...past, createdAt: LessThan(new Date(this.now() - 365 * 86_400_000)) });
  }

  /** The reservation and the intent commit together, before the first external write. */
  private async reserve(input: MoveInput, before: Snapshot, claim: IssueClaim): Promise<WorkflowIssueMove | "claimed" | "stage" | "assignee"> {
    const keys = this.keys(input.key);
    return this.db.transaction(async (m) => {
      if (m.connection.options.type === "postgres") {
        await m.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [subjectLockKey(keys.organizationId, input.key)]);
      }
      if (await m.existsBy(WorkflowIssueRecord, { organizationId: keys.organizationId, subjectKey: input.key, claimRunId: Not(this.run.id) })) return "claimed";
      const row = await this.record(m, input.key, before);
      if (await m.existsBy(WorkflowIssueMove, { ...keys, status: "sending" })) return "claimed";
      if (!input.cleanup && row.claimRunId === this.run.id && row.claim) {
        if (before.stage !== row.claim.to) return "stage";
        if (before.assigneeId !== row.claim.assigneeAfter) return "assignee";
      }
      const at = new Date(this.now());
      const holding = claim.giveBack.length > 0;
      const changed = await m.update(WorkflowIssueRecord, { ...keys, revision: row.revision }, {
        claimRunId: this.run.id, claim: holding ? claim : row.claim, stage: before.stage, stageSeenAt: at,
        updatedAt: at, revision: row.revision + 1,
      });
      if (!changed.affected) return "claimed";
      const move = m.create(WorkflowIssueMove, {
        ...keys, id: claim.moveId, stepId: input.stepId, runId: this.run.id, kind: holding ? "claim" : "move",
        status: "sending", fromStage: before.stage, toStage: input.to, assigneeBefore: before.assigneeId,
        assigneeAfter: claim.assigneeAfter, createdAt: at,
      });
      await m.insert(WorkflowIssueMove, move);
      return move;
    });
  }

  /** A restart can use the same acknowledgement without replaying a write or its comment. */
  async confirm(move: WorkflowIssueMove, after: Snapshot, error: string | null = null, cleanup = false, appliedStage?: string): Promise<boolean> {
    const matches = after.stage === move.toStage && after.assigneeId === move.assigneeAfter;
    // A failed request alone is no evidence that this run changed the issue. Jira confirms
    // the transition separately. Only compensate the exact intermediate state it wrote.
    const partial = !matches && move.kind === "claim" && appliedStage === move.toStage && move.fromStage !== move.toStage &&
      after.stage === move.toStage && after.assigneeId === move.assigneeBefore;
    const at = new Date(this.now());
    await this.db.transaction(async (m) => {
      const changed = await m.update(WorkflowIssueMove, { id: move.id, status: "sending" }, {
        status: matches ? "done" : error ? "refused" : "left", code: partial ? "ISSUE_PARTIAL" : error ?? (matches ? null : "ISSUE_ELSEWHERE"), endedAt: at,
      });
      if (!changed.affected) return;
      const where = { ...this.keys(move.subjectKey), claimRunId: move.runId ?? IsNull() };
      const row = await m.findOneBy(WorkflowIssueRecord, where);
      if (!row) return;
      const part = partial && row.claim?.moveId === move.id ? { ...row.claim, assigneeAfter: after.assigneeId } : null;
      const keep = matches ? move.kind === "claim" || (cleanup && row.claim !== null) : row.claim !== null && (part || row.claim.moveId !== move.id);
      await m.update(WorkflowIssueRecord, where, {
        stage: after.stage, stageSeenAt: at, updatedAt: at, subjectUrl: after.url ?? row.subjectUrl,
        revision: () => '"revision" + 1',
        ...(matches || part ? { ownWriteAt: at } : {}),
        ...(part ? { claim: part } : {}),
        ...(matches && !cleanup ? { giveBackCode: null, giveBackDueAt: null, giveBackTries: 0 } : {}),
        ...(!keep ? { claim: null, claimRunId: null } : {}),
      });
      await this.trim(m, move.subjectKey);
    });
    return matches;
  }

  async move(input: MoveInput): Promise<Output> {
    const { key, from, to, assignee, comment } = input;
    // Replaying a take after clean-up still owes the original return. Compare the live issue
    // with the clean-up receipt, even if someone has since moved it back to the original state.
    const expected = input.replay ?? input.expected;
    const before = await this.read(key);
    const elsewhere = (reason: string, at = before) => ({ key, stage: at.stage, assigneeId: at.assigneeId, reason });
    if (await this.held(key)) return elsewhere("claimed");
    const source = this.stages.find((stage) => stage.id === before.stage);
    const target = this.stages.find((stage) => stage.id === to);
    if (!source || !target) throw new TrackerFailure("STAGE_NOT_MAPPED", "The issue does not match a configured stage", "never");
    const origin = input.replay ? input.expected : undefined;
    const fromStage = origin?.stage ?? source.id;
    if (source.peopleOnly || target.peopleOnly || (from.length && !from.includes(fromStage)) || (expected && expected.stage !== source.id)) return elsewhere("stage");
    if (expected && expected.assigneeId !== before.assigneeId) return elsewhere("assignee");
    const answer = (after: Snapshot, posted: unknown) => ({
      key, url: after.url, from: source.id, to, moved: source.id !== to, assignee: { from: before.assigneeId, to: after.assigneeId }, comment: posted,
    });
    if (this.run.dryRun) return { ...answer(before, null), sent: false, wouldSend: { kind: "issue-move", key, from: source.id, to, assignee, comment } };
    if (!this.client.moveStage) throw new TrackerFailure("STAGE_NOT_MAPPED", "This connection cannot move issues", "never");
    const afterId = assignee === "@me" ? await accountId(this.client) : assignee === "@none" ? null : assignee ?? before.assigneeId;
    const giveBack = giveBackOn(input.giveBack);
    const unchanged = source.id === to && before.assigneeId === afterId && !comment;
    if (unchanged && !giveBack.length && !await this.db.existsBy(WorkflowIssueRecord, { ...this.keys(key), claimRunId: this.run.id })) {
      await this.observe(key, before);
      return answer(before, null);
    }
    const move = await this.reserve(input, before, {
      nodeId: input.nodeId, moveId: randomUUID(), from: fromStage, to, connection: input.connection,
      assigneeBefore: origin ? origin.assigneeId : before.assigneeId, assigneeAfter: afterId, giveBack,
    });
    if (typeof move === "string") return elsewhere(move);
    let posted = null;
    try {
      if (!unchanged) posted = (await this.client.moveStage(key, this.stages, to, assignee === "@me" ? afterId : assignee, comment)).comment;
    } catch (error) {
      const code = error instanceof TrackerFailure ? error.code : "ISSUE_UNCONFIRMED";
      const appliedStage = error instanceof TrackerFailure ? error.appliedStage : undefined;
      const observed = await this.read(key).catch(() => null);
      if (observed) await this.confirm(move, observed, code, input.cleanup, appliedStage);
      else if (appliedStage) await this.confirm(move, { ...before, stage: appliedStage }, code, input.cleanup, appliedStage);
      if (code === "ISSUE_ELSEWHERE" && observed) return elsewhere(observed.stage !== source.id ? "stage" : "assignee", observed);
      throw new TrackerFailure(code, error instanceof TrackerFailure ? error.message : "The issue change was not confirmed", "never");
    }
    // Once the tracker accepted the write, only the receipt can be retried. The sweep reads it later.
    const after = unchanged ? before : await this.read(key).catch(() => {
      throw new TrackerFailure("ISSUE_UNCONFIRMED", "The tracker accepted the change but its new state could not be read", "never");
    });
    if (!(await this.confirm(move, after, null, input.cleanup))) return elsewhere(after.stage !== to ? "stage" : "assignee", after);
    return answer(after, posted);
  }
}
