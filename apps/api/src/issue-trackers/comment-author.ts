/**
 * Whose an issue's comments are: the account the connection is, and the last comment that is not an app's.
 *
 * ⚠ NOT KNOWING THE ACCOUNT IS NOT "SOMEBODY ELSE". A GitHub App's installation token cannot read `/user` and a narrow Jira
 * token may not read `/myself`: every comment would then look like a stranger's, the connection's own above all, and a
 * workflow that answers strangers would answer itself. So an account that is not known is said as null, with why.
 *
 * Nothing here holds what a comment says: ids, names and times only.
 */
import { createHash } from "node:crypto";
import { ISSUE_LAST_COMMENT_LIMITS, type TrackedCommentHead, type TrackedLastComment } from "@pdmux/core";

import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { RawComment } from "./issue-detail";
import { TrackerFailure, type AccountAnswer, type IssueToRead, type ReadBudget } from "./tracker";

/** A comment as far as who wrote it and when. */
export type RawHead = Omit<RawComment, "body">;

const ACCOUNT_KEPT_MS = 10 * 60_000;
/** A refusal is asked again sooner: somebody may be widening the token's permissions at that moment. */
const REFUSAL_KEPT_MS = 60_000;
/** An issue that changed this lately is read again: a tracker writes whole seconds (GitHub), so a comment may follow without moving the time. */
const SETTLED_MS = 60_000;
const ACCOUNTS_KEPT = 500;
const ISSUES_KEPT = 5_000;

/** Puts an entry at the end and lets the oldest go past `most`. */
function keep<T>(map: Map<string, T>, key: string, value: T, most: number): void {
  map.delete(key);
  map.set(key, value);
  const oldest = map.size > most ? map.keys().next().value : undefined;
  if (oldest !== undefined) map.delete(oldest);
}

/** What one server remembers between steps, so that a search every few minutes does not read the same comments again. Never stored. */
export class TrackerMemory {
  private readonly accounts = new Map<string, { answer: AccountAnswer; until: number }>();
  private readonly issues = new Map<string, { updatedAt: string; commentCount: number | null; heads: RawHead[] }>();

  account(connection: string, now: number): AccountAnswer | null {
    const known = this.accounts.get(connection);
    return known && known.until > now ? known.answer : null;
  }

  keepAccount(connection: string, answer: AccountAnswer, now: number): void {
    // An outage says nothing about the account: the next step asks again.
    if (answer.id === null && answer.retry === "policy") return;
    keep(this.accounts, connection, { answer, until: now + (answer.id === null ? REFUSAL_KEPT_MS : ACCOUNT_KEPT_MS) }, ACCOUNTS_KEPT);
  }

  /** What was read, while the issue is as it was then: its time, and its comment count where the list says it, for a deleted comment may not move the time. */
  heads(connection: string, issue: IssueToRead): RawHead[] | null {
    const known = this.issues.get(`${connection} ${issue.key}`);
    return known && known.updatedAt === issue.updatedAt && known.commentCount === (issue.commentCount ?? null) ? known.heads : null;
  }

  keepHeads(connection: string, issue: IssueToRead, heads: RawHead[], now: number): void {
    if (!issue.updatedAt || now - Date.parse(issue.updatedAt) < SETTLED_MS) return;
    keep(this.issues, `${connection} ${issue.key}`, { updatedAt: issue.updatedAt, commentCount: issue.commentCount ?? null, heads }, ISSUES_KEPT);
  }
}

/**
 * A connection as `TrackerMemory` knows it. ⚠ WITH ITS CREDENTIALS, hashed: a token replaced by another person's is another
 * account at once, not ten minutes later.
 */
export function connectionKey(connection: Pick<ResolvedConnection, "id" | "target" | "headers" | "kind" | "deployment">): string {
  const what = JSON.stringify([connection.target.origin, connection.target.basePath, connection.kind, connection.deployment, Object.entries(connection.headers).sort(([a], [b]) => (a < b ? -1 : 1))]);
  return `${connection.id}:${createHash("sha256").update(what).digest("hex")}`;
}

/** Whether the connection's own account wrote it; null when that cannot be said. */
export function byConnection(comment: Pick<RawHead, "author" | "authorId">, account: string | null): boolean | null {
  if (account === null) return null;
  // A comment without any author (a deleted account, an anonymous one) is not an account's that just answered.
  if (comment.authorId === null) return comment.author === null ? false : null;
  return comment.authorId.toLowerCase() === account.toLowerCase();
}

/** A tracker's comment id, which grows with each comment: the longer one of two numbers is the later, and then the greater. */
export function laterId(a: string, b: string): number {
  return /^\d+$/.test(a) && /^\d+$/.test(b) ? a.length - b.length || (a < b ? -1 : a > b ? 1 : 0) : 0;
}

/**
 * Comments from the newest on. ⚠ TWO OF ONE MOMENT GO BY THEIR ID: Jira is asked for the newest first and does not say what it does
 * with a tie, and a person's answer to a step's own comment may come in the same moment.
 */
export function newestFirst<T extends Pick<RawHead, "id" | "createdAt">>(raw: readonly T[]): T[] {
  const time = (comment: T): number => Date.parse(comment.createdAt ?? "") || 0;
  return [...raw].sort((a, b) => time(b) - time(a) || laterId(b.id, a.id));
}

/** The first of `fromNewest` that is not an app's; one of the connection's own account counts, for that account may be an app. */
export function lastCommentOf(fromNewest: readonly RawHead[], account: string | null): TrackedCommentHead | null {
  for (const head of fromNewest.slice(0, ISSUE_LAST_COMMENT_LIMITS.looked)) {
    const own = byConnection(head, account);
    if (!head.byApp || own === true) return { id: head.id, author: head.author, authorId: head.authorId, byApp: head.byApp, byConnection: own, createdAt: head.createdAt };
  }
  return null;
}

/** The last comment as a step's output says it: an object with every part null where there is none. */
export function lastCommentOutput(last: TrackedCommentHead | null): TrackedLastComment {
  return last ?? { id: null, author: null, authorId: null, byApp: null, byConnection: null, createdAt: null };
}

/** Whether the newest comments read so far are enough: one that is not an app's is among them, or as many as are looked at. */
export function enoughHeads(fromNewest: readonly RawHead[]): boolean {
  return fromNewest.length >= ISSUE_LAST_COMMENT_LIMITS.looked || fromNewest.some((head) => !head.byApp);
}

/** What a tracker's client reads for `authorship`. */
export interface AuthorshipSource {
  /** The account the credentials belong to, as the tracker names it in a comment's author. Fails where the tracker does not say. */
  whoAmI(): Promise<string>;
  /** The newest comments, newest first, until `enoughHeads`; `sending` is called before each request. */
  newest(issue: IssueToRead, sending: () => void): Promise<RawHead[]>;
  /** The most requests `newest` sends for this issue. */
  most(issue: IssueToRead): number;
}

export interface AuthorshipContext {
  memory: TrackerMemory;
  /** `connectionKey`. */
  connection: string;
  now: () => number;
}

export interface Authorship {
  account(): Promise<AccountAnswer>;
  lastComment(issue: IssueToRead, reads?: ReadBudget): Promise<TrackedCommentHead | null | "unread">;
}

/** The two questions a tracker's client answers the same way for GitHub and Jira, from what each reads (`source`). */
export function authorship(source: AuthorshipSource, context: AuthorshipContext): Authorship {
  const { memory, connection, now } = context;
  /** ⚠ ONCE FOR A CLIENT, WHICH LIVES FOR ONE STEP: an account that cannot be read now is not asked for again with every issue. */
  let answered: AccountAnswer | null = null;

  async function account(): Promise<AccountAnswer> {
    answered ??= memory.account(connection, now());
    if (answered) return answered;
    try {
      answered = { id: await source.whoAmI() };
    } catch (error) {
      if (!(error instanceof TrackerFailure)) throw error;
      answered = { id: null, why: error.message, retry: error.retry };
    }
    memory.keepAccount(connection, answered, now());
    return answered;
  }

  return {
    account,
    async lastComment(issue, reads) {
      let heads = issue.commentCount === 0 ? [] : memory.heads(connection, issue);
      if (heads === null) {
        if (reads && reads.left < source.most(issue)) return "unread";
        const read = await source.newest(issue, () => {
          if (reads) reads.left -= 1;
        });
        // No more than the first that is not an app's, and no words: thousands of issues are kept.
        const person = read.findIndex((head) => !head.byApp);
        heads = read.slice(0, person < 0 ? ISSUE_LAST_COMMENT_LIMITS.looked : person + 1).map(({ id, author, authorId, byApp, createdAt }) => ({ id, author, authorId, byApp, createdAt }));
        memory.keepHeads(connection, issue, heads, now());
      }
      return heads.length === 0 ? null : lastCommentOf(heads, (await account()).id);
    },
  };
}
