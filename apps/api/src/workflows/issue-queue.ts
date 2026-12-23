/**
 * What `issue.find` may pass over, and how a run takes an issue: the part of the issue queue
 * that is decided from the runs the organization already has.
 *
 * The memory is the runs themselves. A run that is about an issue carries its key (`subjectKey`),
 * so "held by an open run", "tried three times" and "ended ten minutes ago" are all questions
 * about those rows. With remember: always, expired runs also count through workflow_issues.
 */
import {
  ISSUE_CREATED_BEFORE_ENABLED,
  ISSUE_SKIP_COUNT_STATUSES,
  ISSUE_SKIP_LIMITS,
  type IssueSkipCountStatus,
  type IssueSkipHeld,
  type IssueSkipped,
  type IssueSkipReason,
  type TrackedIssue,
} from "@pdmux/core";

import type { IssueQuery, IssueTrackerClient } from "../issue-trackers";
import type { CommentedIssues } from "./issue-commented";
import { ofFiring } from "./schedule-fill";
import type { WorkflowIssueRecord, WorkflowRun, WorkflowRunStatus } from "./workflow.entity";

const OPEN: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];

/** A node's `skip` block with its defaults filled in; null when the node has none, which skips nothing. */
export interface SkipRule {
  held: IssueSkipHeld;
  remember: boolean;
  maxAttempts: number | null;
  /** The endings `maxAttempts` counts. */
  countStatuses: readonly IssueSkipCountStatus[];
  /** Count from the start again once the issue changed after the last run about it ended. */
  resetOnChange: boolean;
  cooldownMinutes: number;
  /** Pass over the issues made before the workflow was last switched on. */
  createdAfterEnabled: boolean;
}

export function skipRuleOf(config: unknown): SkipRule | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const block = config as Record<string, unknown>;
  const named = Array.isArray(block.countStatuses) ? ISSUE_SKIP_COUNT_STATUSES.filter((status) => (block.countStatuses as unknown[]).includes(status)) : [];
  return {
    remember: block.remember === "always",
    held: block.held === "workflow" || block.held === "any" ? block.held : "off",
    maxAttempts: typeof block.maxAttempts === "number" ? block.maxAttempts : null,
    countStatuses: named.length > 0 ? named : ISSUE_SKIP_COUNT_STATUSES,
    resetOnChange: block.resetOnChange === true,
    cooldownMinutes: typeof block.cooldownMinutes === "number" ? block.cooldownMinutes : 0,
    createdAfterEnabled: block.createdBefore === ISSUE_CREATED_BEFORE_ENABLED,
  };
}

/** Whether the rule can skip anything: with `held: off`, no attempts, no cool-down and no age it is a node that passes nothing over. */
export function skipIsActive(rule: SkipRule): boolean {
  return rule.held !== "off" || rule.maxAttempts !== null || rule.cooldownMinutes > 0 || rule.createdAfterEnabled;
}

/** The part of a run `QueueMemory` reads. */
export type RunMemory = Pick<WorkflowRun, "id" | "createdAt" | "workflowId" | "subjectKey" | "subjectReset" | "status" | "finishedAt" | "updatedAt" | "cleanupStatus"> & Partial<Pick<WorkflowRun, "trigger" | "deliveryId">>;

/**
 * How long after a run's end (its clean-up's, when it had one) a change to the issue is still the run's own: its last write,
 * a tracker's rule answering that write, and two servers' clocks that differ. Chosen, not measured.
 */
export const RESET_GRACE_MS = 60_000;

/** Compare starts just as the queue orders its database pages, with id breaking ties. */
export function beforeReset(row: Pick<WorkflowRun, "createdAt" | "id">, reset: { createdAt: string; id: string }): boolean {
  const started = row.createdAt.toISOString();
  return started < reset.createdAt || (started === reset.createdAt && row.id < reset.id);
}

/** What the runs say about one issue. */
interface Remembered {
  held: boolean;
  /** Runs that count, from the newest back to the one that started the count again. */
  attempts: number;
  /** The run that started the count again was met: what is older no longer counts. */
  counted: boolean;
  /** When this workflow's last run about the issue ended: the cool-down's start. 0 when none did. */
  lastEnd: number;
  /** The same, with the clean-up that followed it: a change after this is somebody else's. */
  lastWrite: number;
  /** A clean-up about the issue still runs, and may change it at any moment. */
  cleaning: boolean;
}

/** Passed over for a reason, or free to take; `reset`: taking it starts the count of tries again. */
export type SkipVerdict = { reason: IssueSkipReason; changedWithinGrace?: true } | { reason: null; reset: boolean };

/**
 * What the organization's runs remember of the issues they were about, and what `rule` makes of it for `run`: `created` first
 * (it stays true however long one waits), then `held`, `attempts` and `cooldown`. An issue that is the run's own subject is never in it: a run started by hand with the
 * subject, or continued, is somebody's decision to try it again.
 *
 * `memory` is newest first: a run that started the count again ends it for everything older.
 */
export class QueueMemory {
  private readonly byKey = new Map<string, Remembered>();
  /** The issues that runs of this run's own firing were about (`schedule-fill.ts`): ended or not, no later one takes them again. */
  private readonly firing = new Set<string>();

  constructor(
    memory: readonly RunMemory[],
    private readonly rule: SkipRule,
    private readonly context: { workflowId: string; runId: string; ownKey: string | null; now: number; /** With `createdAfterEnabled`: when the workflow was switched on; null when it never was. */ createdAfter?: number | null; /** The minute of the schedule's firing that the run belongs to. */ firing?: string | null },
    private readonly stored = new Map<string, Pick<WorkflowIssueRecord, "tries" | "triesFrom"> & Partial<Pick<WorkflowIssueRecord, "ownWriteAt">>>(),
  ) {
    this.add(memory);
  }

  /** Consume another page from the same database snapshot, newest first. */
  add(memory: readonly RunMemory[]): void {
    const { context, rule } = this;
    for (const row of memory) {
      const key = row.subjectKey;
      if (key === null || key === context.ownKey || row.id === context.runId) continue;
      if (context.firing && row.workflowId === context.workflowId && ofFiring({ trigger: row.trigger ?? "manual", deliveryId: row.deliveryId ?? null }, context.firing)) this.firing.add(key);
      const prior = this.stored.get(key);
      if (row.workflowId === context.workflowId && row.finishedAt && prior?.triesFrom && row.finishedAt < prior.triesFrom) continue;
      const reset = rule.remember && prior?.tries?.reset;
      if (reset && row.workflowId === context.workflowId && row.finishedAt && beforeReset(row, reset)) continue;
      const entry = this.byKey.get(key) ?? { held: false, attempts: 0, counted: false, lastEnd: 0, lastWrite: 0, cleaning: false };
      this.byKey.set(key, entry);
      const own = row.workflowId === context.workflowId;
      if (OPEN.includes(row.status)) {
        if (rule.held === "any" || (rule.held === "workflow" && own)) entry.held = true;
      } else if (own) {
        if (!entry.counted && (rule.countStatuses as readonly string[]).includes(row.status)) entry.attempts += 1;
        const end = row.finishedAt?.getTime() ?? 0;
        entry.lastEnd = Math.max(entry.lastEnd, end);
        entry.lastWrite = Math.max(entry.lastWrite, end, prior?.ownWriteAt?.getTime() ?? 0, row.cleanupStatus === "none" ? 0 : row.updatedAt.getTime());
        if (row.cleanupStatus === "running") entry.cleaning = true;
      }
      if (own && row.subjectReset) entry.counted = true;
    }
  }

  /** Add only what has expired. A retained run that reset the counter ends the search. */
  finish(): void {
    if (!this.rule.remember) return;
    for (const [key, { tries, ownWriteAt }] of this.stored) {
      if (key === this.context.ownKey || !tries) continue;
      const entry = this.byKey.get(key) ?? { held: false, attempts: 0, counted: false, lastEnd: 0, lastWrite: 0, cleaning: false };
      if (!entry.counted) for (const status of this.rule.countStatuses) entry.attempts += tries[status];
      if (tries.lastEndAt) entry.lastEnd = Math.max(entry.lastEnd, Date.parse(tries.lastEndAt));
      if (tries.lastWriteAt) entry.lastWrite = Math.max(entry.lastWrite, Date.parse(tries.lastWriteAt));
      if (ownWriteAt) entry.lastWrite = Math.max(entry.lastWrite, ownWriteAt.getTime());
      this.byKey.set(key, entry);
    }
  }

  /** The times are the tracker's. One it did not say (null) reads as not changed, and as made before the workflow was switched on. */
  judge(issue: { key: string; createdAt: string | null; updatedAt: string | null }): SkipVerdict {
    if (this.tooOld(issue)) return { reason: "created" };
    const entry = this.byKey.get(issue.key);
    if (entry?.held) return { reason: "held" };
    if (this.firing.has(issue.key)) return { reason: "cooldown" };
    const change = entry && entry.attempts > 0 ? this.change(entry, issue.updatedAt) : "none";
    const reset = change === "later";
    if (entry && !reset && this.rule.maxAttempts !== null && entry.attempts >= this.rule.maxAttempts) {
      return change === "early" ? { reason: "attempts", changedWithinGrace: true } : { reason: "attempts" };
    }
    // ⚠ AFTER EVERY RUN THAT ENDED, counted as a try or not: a run that does not count would otherwise be followed by another at once.
    if (entry && entry.lastEnd > 0 && this.context.now - entry.lastEnd < this.rule.cooldownMinutes * 60_000) return { reason: "cooldown" };
    // With a hold rule the run works on its own subject and no other (`takeSubject`), so another is not read either.
    if (this.context.ownKey !== null && this.rule.held !== "off" && issue.key !== this.context.ownKey) return { reason: "subject" };
    return { reason: null, reset };
  }

  private tooOld(issue: { key: string; createdAt: string | null }): boolean {
    const { createdAfter, ownKey } = this.context;
    if (createdAfter === undefined || issue.key === ownKey) return false;
    return createdAfter === null || issue.createdAt === null || Date.parse(issue.createdAt) < createdAfter;
  }

  /** Compare tracker time with the same write boundary for both reporting and resetting. */
  private change(entry: Remembered, updatedAt: string | null): "none" | "early" | "later" {
    if (!this.rule.resetOnChange || entry.lastWrite === 0 || entry.cleaning || updatedAt === null) return "none";
    const elapsed = Date.parse(updatedAt) - entry.lastWrite;
    if (!Number.isFinite(elapsed) || elapsed <= 0) return "none";
    return elapsed <= RESET_GRACE_MS ? "early" : "later";
  }
}

/** What `issue.find` says it passed over, counted and with up to `reportedKeys` keys. */
export class SkipReport {
  private readonly counts: Record<IssueSkipReason, number> = { held: 0, attempts: 0, cooldown: 0, subject: 0, created: 0 };
  private readonly named: IssueSkipped["keys"] = [];
  private total = 0;

  private bound = false;
  private filtered = 0;

  /** The search ended at its bound, not because there was no more to look at. `filtered`: how many the node's own conditions left out. */
  reachedBound(filtered = 0): void {
    // Passing over issues that are not the run's own subject says nothing about the search's bound: the run was never looking.
    const looking = this.counts.held + this.counts.attempts + this.counts.cooldown + this.counts.created > 0 || (filtered > 0 && this.counts.subject === 0);
    if (!looking) return;
    this.bound = true;
    this.filtered = filtered;
  }

  add(key: string, reason: IssueSkipReason, changedWithinGrace?: true): void {
    this.total += 1;
    this.counts[reason] += 1;
    if (this.named.length < ISSUE_SKIP_LIMITS.reportedKeys) this.named.push(changedWithinGrace ? { key, reason, changedWithinGrace } : { key, reason });
  }

  /** The output's `skipped`, or nothing when nothing was passed over. */
  toOutput(): { skipped: IssueSkipped } | Record<string, never> {
    if (this.total === 0 && !this.bound) return {};
    return { skipped: { total: this.total, reasons: { ...this.counts }, keys: [...this.named], leftOut: 0, ...(this.bound ? { boundReached: true } : {}), ...(this.filtered > 0 ? { filtered: this.filtered } : {}) } };
  }
}

/** How a find asks about last comments, and the most issues it then looks at. */
export interface AskedComments {
  commented: CommentedIssues;
  limit: number;
}

/** The first issue a query matches, for a find that passes none over, and the step's output: with none, whether there may be more than was looked at. */
export async function findFirst(client: Pick<IssueTrackerClient, "find" | "candidates">, query: IssueQuery, asked: AskedComments | null = null): Promise<{ issue: TrackedIssue | null; output: Record<string, unknown> }> {
  const report = new SkipReport();
  if (asked) {
    const { commented, limit } = asked;
    const search = client.candidates(query, { limit, passOver: (issue) => commented.passOver(issue) });
    for await (const issue of search.issues) return { issue, output: { found: true, ...issue, ...commented.foundOutput(issue.key) } };
    if (commented.stopped || search.bounded()) report.reachedBound(search.filtered() + commented.filtered);
    return { issue: null, output: { found: false, ...report.toOutput() } };
  }
  const issue = await client.find(query, (filtered) => report.reachedBound(filtered));
  return { issue, output: issue ? { found: true, ...issue } : { found: false, ...report.toOutput() } };
}

/**
 * The text two runs about one issue take the same advisory lock by. ⚠ NO NUL IN IT: Postgres refuses a
 * text parameter holding one ("invalid byte sequence for encoding UTF8: 0x00"), and every `issue.find` with a
 * hold rule failed on a real database for that. The organisation id has no `|`, so the first one ends it.
 * A NUL a tracker puts in a key is dropped, as a stored key has none.
 */
export function subjectLockKey(organizationId: string, key: string): string {
  return `${organizationId}|${key.replaceAll("\u0000", "")}`;
}
