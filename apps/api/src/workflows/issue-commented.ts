/**
 * `issue.find` with `lastCommentBy` or `quietMinutes`: which issues their last comment lets through. No tracker can be asked for
 * it, so the comments of each issue that nothing else leaves out are read, a bounded number of times.
 *
 * ⚠ "NONE" AFTER THE READS RAN OUT IS NOT "NOTHING TO DO": the search stops there and the output says so (`skipped.boundReached`).
 * What was read is remembered while an issue does not change (`TrackerMemory`), so the next search gets further.
 */
import { ISSUE_LAST_COMMENT_BY, ISSUE_LAST_COMMENT_LIMITS, type IssueLastCommentBy, type TrackedCommentHead, type TrackedLastComment } from "@pdmux/core";

import { TrackerFailure, type IssueTrackerClient, type ListedIssue, type PassOver, type ReadBudget } from "../issue-trackers";
import { lastCommentOutput } from "../issue-trackers/comment-author";
import { isoTime } from "../issue-trackers/issue-detail";

export interface CommentRule {
  by: IssueLastCommentBy | null;
  quietMinutes: number | null;
}

/** The node's rule about the last comment, or null when it has none. */
export function commentRuleOf(config: Record<string, unknown>): CommentRule | null {
  const by = ISSUE_LAST_COMMENT_BY.find((value) => value === config.lastCommentBy) ?? null;
  const quietMinutes = typeof config.quietMinutes === "number" ? config.quietMinutes : null;
  return by === null && quietMinutes === null ? null : { by, quietMinutes };
}

/** Whether an issue with this last comment is one the rule asks for. An issue without a comment is not: there is nobody who wrote last. */
export function commentFits(last: TrackedCommentHead | null, rule: CommentRule, now: number): boolean {
  if (last === null) return false;
  // ⚠ `null` IS NEITHER: whose it is could not be said.
  if (rule.by !== null && last.byConnection !== (rule.by === "connection")) return false;
  if (rule.quietMinutes === null) return true;
  const at = isoTime(last.createdAt);
  return at !== null && now - Date.parse(at) >= rule.quietMinutes * 60_000;
}

/** One search's reading of last comments. */
export class CommentedIssues {
  /** The issues looked at that the rule left out. */
  filtered = 0;
  /** The search stopped because no more comments are read in one step. */
  stopped = false;
  private readonly reads: ReadBudget = { left: ISSUE_LAST_COMMENT_LIMITS.reads };
  private readonly fitting = new Map<string, TrackedCommentHead>();
  private connectionAccount: string | null = null;

  constructor(private readonly client: Pick<IssueTrackerClient, "account" | "lastComment">, private readonly rule: CommentRule, private readonly now: () => number) {}

  static of(config: Record<string, unknown>, client: IssueTrackerClient, now: () => number): CommentedIssues | null {
    const rule = commentRuleOf(config);
    return rule ? new CommentedIssues(client, rule, now) : null;
  }

  /** ⚠ BEFORE THE SEARCH: without the account no comment can be told from the connection's own, and "none" would be a guess. */
  async ready(): Promise<void> {
    const account = await this.client.account();
    this.connectionAccount = account.id;
    if (account.id === null && this.rule.by !== null) {
      throw new TrackerFailure("ISSUE_ACCOUNT_UNKNOWN", `The connection cannot say which account it is, so whose a comment is cannot be told: ${account.why}`, account.retry);
    }
  }

  /** For `CandidateOptions.passOver`, after everything that needs no request. */
  async passOver(issue: ListedIssue): Promise<PassOver> {
    const last = await this.client.lastComment(issue, this.reads);
    if (last === "unread") {
      this.stopped = true;
      return "stop";
    }
    if (last !== null && commentFits(last, this.rule, this.now())) {
      this.fitting.set(issue.key, last);
      return false;
    }
    this.filtered += 1;
    return true;
  }

  /** What the output says of an issue that was let through. */
  foundOutput(key: string): { lastComment: TrackedLastComment; connectionAccount: string | null } {
    return { lastComment: lastCommentOutput(this.fitting.get(key) ?? null), connectionAccount: this.connectionAccount };
  }
}
