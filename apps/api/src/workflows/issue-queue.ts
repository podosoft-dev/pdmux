/**
 * What `issue.find` may pass over, and how a run takes an issue: the part of the issue queue
 * that is decided from the runs the organization already has.
 *
 * The memory is the runs themselves. A run that is about an issue carries its key (`subjectKey`),
 * so "held by an open run", "tried three times" and "ended ten minutes ago" are all questions
 * about those rows. They live 30 days, which is how long a workflow remembers an issue.
 */
import {
  ISSUE_SKIP_LIMITS,
  type IssueSkipHeld,
  type IssueSkipped,
  type IssueSkipReason,
  type RunSubject,
  RUN_SUBJECT_KEY_MAX,
  RUN_SUBJECT_URL_MAX,
  textLength,
} from "@pdmux/core";

import type { WorkflowRunStatus } from "./workflow.entity";

const OPEN: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];

/** A node's `skip` block with its defaults filled in; null when the node has none, which skips nothing. */
export interface SkipRule {
  held: IssueSkipHeld;
  maxAttempts: number | null;
  cooldownMinutes: number;
}

export function skipRuleOf(config: unknown): SkipRule | null {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const block = config as Record<string, unknown>;
  return {
    held: block.held === "workflow" || block.held === "any" ? block.held : "off",
    maxAttempts: typeof block.maxAttempts === "number" ? block.maxAttempts : null,
    cooldownMinutes: typeof block.cooldownMinutes === "number" ? block.cooldownMinutes : 0,
  };
}

/** Whether the rule can skip anything: with `held: off`, no attempts and no cool-down it is a node that looks at nothing. */
export function skipIsActive(rule: SkipRule): boolean {
  return rule.held !== "off" || rule.maxAttempts !== null || rule.cooldownMinutes > 0;
}

/** The part of a run `skipReasons` reads. */
export interface RunMemory {
  id: string;
  workflowId: string;
  subjectKey: string | null;
  status: WorkflowRunStatus;
  finishedAt: Date | null;
}

/**
 * Why each issue the runs remember is to be skipped by `run`, by key: `held` first, then
 * `attempts`, then `cooldown`. An issue that is the run's own subject is never in it: a run
 * started by hand with the subject, or continued, is somebody's decision to try it again.
 */
export function skipReasons(
  memory: readonly RunMemory[],
  rule: SkipRule,
  context: { workflowId: string; runId: string; ownKey: string | null; now: number },
): Map<string, IssueSkipReason> {
  const byKey = new Map<string, { held: boolean; attempts: number; lastEnd: number }>();
  for (const row of memory) {
    const key = row.subjectKey;
    if (key === null || key === context.ownKey || row.id === context.runId) continue;
    const entry = byKey.get(key) ?? { held: false, attempts: 0, lastEnd: 0 };
    byKey.set(key, entry);
    if (OPEN.includes(row.status)) {
      if (rule.held === "any" || (rule.held === "workflow" && row.workflowId === context.workflowId)) entry.held = true;
    } else if (row.workflowId === context.workflowId) {
      entry.attempts += 1;
      entry.lastEnd = Math.max(entry.lastEnd, row.finishedAt?.getTime() ?? 0);
    }
  }
  const reasons = new Map<string, IssueSkipReason>();
  for (const [key, entry] of byKey) {
    if (entry.held) reasons.set(key, "held");
    else if (rule.maxAttempts !== null && entry.attempts >= rule.maxAttempts) reasons.set(key, "attempts");
    else if (rule.cooldownMinutes > 0 && entry.attempts > 0 && context.now - entry.lastEnd < rule.cooldownMinutes * 60_000) reasons.set(key, "cooldown");
  }
  return reasons;
}

/** What `issue.find` says it passed over, counted and with up to `reportedKeys` keys. */
export class SkipReport {
  private readonly counts: Record<IssueSkipReason, number> = { held: 0, attempts: 0, cooldown: 0, subject: 0 };
  private readonly named: Array<{ key: string; reason: IssueSkipReason }> = [];
  private total = 0;

  private bound = false;

  constructor(private readonly leftOut: number) {}

  /** The search ended at its bound, not because there was no more to look at. */
  reachedBound(): void {
    // Passing over issues that are not the run's own subject says nothing about the search's bound: the run was never looking.
    if (this.counts.held + this.counts.attempts + this.counts.cooldown > 0) this.bound = true;
  }

  add(key: string, reason: IssueSkipReason): void {
    this.total += 1;
    this.counts[reason] += 1;
    if (this.named.length < ISSUE_SKIP_LIMITS.reportedKeys) this.named.push({ key, reason });
  }

  /** The output's `skipped`, or nothing when nothing was passed over or left out. */
  toOutput(): { skipped: IssueSkipped } | Record<string, never> {
    if (this.total === 0 && this.leftOut === 0 && !this.bound) return {};
    return { skipped: { total: this.total, reasons: { ...this.counts }, keys: [...this.named], leftOut: this.leftOut, ...(this.bound ? { boundReached: true } : {}) } };
  }
}

/** A subject as a run stores it: a key and a URL that fit their columns, or nothing. */
export function cleanSubject(subject: { key?: unknown; url?: unknown } | null | undefined): RunSubject | null {
  const key = typeof subject?.key === "string" ? subject.key.trim() : "";
  if (key === "" || textLength(key) > RUN_SUBJECT_KEY_MAX) return null;
  const url = typeof subject?.url === "string" && subject.url.length > 0 && subject.url.length <= RUN_SUBJECT_URL_MAX ? subject.url : null;
  return { key, url };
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
