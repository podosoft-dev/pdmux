/**
 * A reply reopens work on the run's subject, without moving the issue on its tracker.
 * The bookmark belongs to the workflow and advances in the transaction that ends a run.
 */
import { ISSUE_GET_LIMITS, type IssueStage, type TrackedIssue, type WorkflowDefinition } from "@pdmux/core";
import { In, IsNull, Not, type EntityManager } from "typeorm";

import { TrackerFailure, type IssueQuery, type IssueTrackerClient } from "../issue-trackers";
import { byConnection, laterId, newestFirst } from "../issue-trackers/comment-author";
import { capComments, isoTime } from "../issue-trackers/issue-detail";
import { isRecord } from "../issue-trackers/tracker";
import type { CommentedIssues } from "./issue-commented";
import type { QueueMemory } from "./issue-queue";
import { WorkflowIssueRecord, WorkflowRun, WorkflowStep } from "./workflow.entity";
import { IssueMemoryFailure, lockIssueSpace, WorkflowIssueMemory } from "./workflow-issues";

interface Bookmark {
  at: number;
  id: string | null;
}

function newer(value: Bookmark, prior: Bookmark): boolean {
  if (value.at !== prior.at) return value.at > prior.at;
  return !!value.id && !!prior.id && laterId(value.id, prior.id) > 0;
}

function bookmark(time: unknown, id?: unknown): Bookmark | null {
  const at = isoTime(time);
  return at ? { at: Date.parse(at), id: typeof id === "string" ? id : null } : null;
}

function seen(row: WorkflowIssueRecord | null): Bookmark | null {
  return row?.seenCommentAt ? { at: row.seenCommentAt.getTime(), id: row.seenCommentId } : null;
}

/** A later issue.get can advance the bookmark only with a comment it read. Its issue timestamp could cover unseen replies. */
function through(steps: WorkflowStep[]): Bookmark | null {
  let latest: Bookmark | null = null;
  for (const { output, nodeType } of steps) {
    if (!output) continue;
    const comments: unknown = nodeType === "issue.find" ? output.newComments : output.comments;
    const values: unknown[] = Array.isArray(comments) ? [...comments] : [];
    values.push(output.lastComment);
    if (!latest) latest = bookmark(output.updatedAt);
    for (const value of values) {
      if (!isRecord(value)) continue;
      const point = bookmark(value.createdAt, value.id);
      if (point && (!latest || newer(point, latest) || (point.at === latest.at && latest.id === null))) latest = point;
    }
  }
  return latest;
}

export async function acknowledgeReplies(manager: EntityManager, run: WorkflowRun, definition: WorkflowDefinition, now: Date): Promise<void> {
  if (run.dryRun || !run.subjectKey || !definition.nodes.some((node) => node.type === "issue.find" && node.config.reopen)) return;
  const steps = await manager.getRepository(WorkflowStep).find({
    where: { runId: run.id, nodeType: In(["issue.find", "issue.get"]), status: "succeeded" },
    select: { nodeId: true, nodeType: true, output: true },
    order: { finishedAt: "ASC", id: "ASC" },
  });
  const peeks = new Set(definition.nodes.filter((node) => node.type === "issue.find" && node.config.peek).map((node) => node.id));
  const point = through(steps.filter((step) => !peeks.has(step.nodeId) && step.output?.key === run.subjectKey));
  if (!point) return;

  const repo = manager.getRepository(WorkflowIssueRecord);
  const where = { workflowId: run.workflowId, subjectKey: run.subjectKey };
  await lockIssueSpace(manager, run.workflowId);
  const row = await repo.findOne({ where, ...(manager.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {}) });
  const prior = seen(row);
  if (prior && !newer(point, prior)) return;
  const change = { seenCommentAt: new Date(point.at), seenCommentId: point.id, updatedAt: now };
  if (row) {
    await repo.update(where, { ...change, revision: row.revision + 1 });
    return;
  }
  try {
    await new WorkflowIssueMemory(repo, () => now.getTime()).makeRoom(run.workflowId);
  } catch (error) {
    // A full ledger must not prevent the run from ending. Its successful end remains the fallback for older issues.
    if (error instanceof IssueMemoryFailure) return;
    throw error;
  }
  await repo.insert({ ...where, ...change, organizationId: run.organizationId, subjectUrl: run.subjectUrl, state: {}, revision: 1, createdAt: now });
}

interface Prior extends Bookmark {
  /** Checked again under the hold lock, after waiting for the tracker. */
  revision: number | null;
}

/** For issues handled before the workflow started watching replies, fall back to the run's end. Never backfill the ledger. */
async function watched(manager: EntityManager, run: WorkflowRun): Promise<Map<string, Prior>> {
  const result = new Map<string, Prior>();
  const workflowId = run.workflowId;
  const stored = await manager.getRepository(WorkflowIssueRecord).find({
    where: { workflowId },
    select: { subjectKey: true, seenCommentAt: true, seenCommentId: true, revision: true, tries: true },
  });
  for (const row of stored) {
    const point = seen(row) ?? bookmark(row.tries?.lastEndAt);
    if (point) result.set(row.subjectKey, { ...point, revision: row.seenCommentAt ? row.revision : null });
  }
  const prior = await manager.getRepository(WorkflowRun).find({
    where: { workflowId, subjectKey: Not(IsNull()), dryRun: false, status: In(["succeeded", "handed-over"]) },
    select: { subjectKey: true, finishedAt: true },
  });
  for (const { subjectKey, finishedAt } of prior) {
    if (!subjectKey || !finishedAt) continue;
    const point = result.get(subjectKey);
    if (!point || (point.revision === null && point.at < finishedAt.getTime())) {
      result.set(subjectKey, { at: finishedAt.getTime(), id: null, revision: null });
    }
  }
  return result;
}

/** A failed attempt leaves its reply unread. Reset the queue only once per reply, or maxAttempts can never be reached. */
async function firstAttempt(manager: EntityManager, workflowId: string, subjectKey: string, latest: string): Promise<boolean> {
  const prior = await manager.getRepository(WorkflowRun).findOne({
    where: { workflowId, subjectKey, dryRun: false, subjectReset: true, status: In(["failed", "cancelled"]) },
    order: { createdAt: "DESC", id: "DESC" }, select: { id: true },
  });
  if (!prior) return true;
  const steps = await manager.getRepository(WorkflowStep).find({ where: { runId: prior.id, nodeType: "issue.find" }, select: { output: true } });
  return !steps.some(({ output }) => output?.reopened === true && Array.isArray(output.newComments) && output.newComments.some((entry: unknown) => isRecord(entry) && entry.id === latest));
}

interface Search {
  manager: EntityManager;
  run: WorkflowRun;
  client: IssueTrackerClient;
  query: IssueQuery;
  stages: readonly IssueStage[];
  reopen: Record<string, unknown>;
  assignee: unknown;
  now: number;
  commented: CommentedIssues | null;
  queue: () => Promise<QueueMemory>;
  take: (issue: TrackedIssue, reset: boolean, revision: number | null) => Promise<boolean>;
}

export async function findReopened({ manager, run, client, query, stages, reopen, assignee, now, commented, queue, take }: Search): Promise<Record<string, unknown> | null> {
  if (!client.stageOf) throw new TrackerFailure("STAGE_NOT_MAPPED", "This tracker cannot reopen issues", "never");
  const selected = stages.filter((s) => Array.isArray(reopen.stages) && reopen.stages.includes(s.id));
  const account = await client.account();
  if (account.id === null) throw new TrackerFailure("ISSUE_ACCOUNT_UNKNOWN", "The connection cannot tell which comments are its own", account.retry);
  const watchedIssues = await watched(manager, run);
  if (!watchedIssues.size) return null;
  let oldest = now;
  for (const { at } of watchedIssues.values()) oldest = Math.min(oldest, at);
  const window = { since: new Date(oldest - 1_000), minutes: Math.ceil((now - oldest) / 60_000) + 1 };
  const known = (key: string, updated?: string | null): boolean => {
    const prior = watchedIssues.get(key);
    return !!prior && (!run.subjectKey || run.subjectKey === key) && (!updated || Date.parse(updated) >= prior.at);
  };
  const memory = await queue();
  for await (const { key, comments, read } of client.replies({ ...query, stages: selected }, window, known)) {
    const prior = watchedIssues.get(key);
    if (!prior) continue;
    const { reason } = memory.judge({ key, updatedAt: null, createdAt: null });
    if (reason && reason !== "attempts" && reason !== "cooldown") continue;
    const recent = newestFirst(comments).filter((comment) => !comment.byApp && comment.authorId);
    const last = bookmark(recent[0]?.createdAt);
    if (!last || now - last.at < Number(reopen.quietMinutes) * 60_000) continue;
    const replies = recent.filter((comment) => {
      const point = bookmark(comment.createdAt, comment.id);
      return !!point && newer(point, prior) && byConnection(comment, account.id) === false;
    });
    const latest = replies[0];
    if (!latest) continue;
    const issue = await read();
    if (!issue || await commented?.passOver(issue)) continue;
    const current = await client.stageOf(issue.key, stages);
    if (!selected.some((s) => s.id === current.stage)) continue;
    const wanted = assignee === "@me" ? account.id : assignee === "@none" ? null : assignee;
    if (wanted !== undefined && wanted !== current.assigneeId) continue;
    const reset = await firstAttempt(manager, run.workflowId, issue.key, latest.id);
    if ((!reset && reason) || !(await take(issue, reset, prior.revision))) continue;
    const capped = capComments(replies, ISSUE_GET_LIMITS.comments.max, account.id);
    const newComments = capped.comments.map(({ id, author, authorId, createdAt, body, bodyTruncated }) => ({ id, author, authorId, createdAt, body, bodyTruncated }));
    return {
      found: true, ...issue, stage: current.stage, assigneeId: current.assigneeId, ...commented?.foundOutput(issue.key), ...(reset ? { attemptsReset: true } : {}),
      reopened: true, newComments, newCommentCount: replies.length,
    };
  }
  return null;
}
