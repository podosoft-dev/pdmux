/**
 * What the `issue.*` nodes ask of a tracker, and the one way they reach it.
 *
 * Every request goes through the named connection exactly as an `http.request` does: the
 * connection's origin and base path (`connectionRequestUrl`), its methods, its secret
 * headers, and the egress sender that refuses private addresses unless the connection is
 * internal. A tracker client only chooses paths, and every value in a path is encoded.
 */
import { cutText } from "../common/text-cut";
import type { RawComment } from "./issue-detail";
import { connectionRequestUrl, ISSUE_RATE_LIMIT_WAIT_MAX_MS, type IssueFindOrder, type IssueStage, type TrackedCommentHead, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { sendOver } from "../http-connections/connection-send";
import { EgressError, type EgressResponse, type EgressSender } from "../http-connections/http-egress";

/** What `issue.find` looks for. Which fields a tracker accepts is the tracker client's to say. */
export interface IssueQuery {
  /** Only the selected stages. The caller rechecks each issue against the whole mapping. */
  stages?: readonly IssueStage[];
  project: string | null;
  labels: string[];
  /** An issue that carries any of them is left out; absent or empty, none is. */
  withoutLabels?: string[];
  author: string | null;
  /** Only issues the repository's owner or a member of its organization opened. GitHub alone knows; Jira refuses the query. */
  fromMembers?: boolean;
  jql: string | null;
  order: IssueFindOrder;
  /**
   * Issues made at this time or later; null or absent, however old. Read by `candidates` alone, and coarse: a tracker may
   * answer with an issue from a little before, so the caller looks at `createdAt` too.
   */
  createdAfter?: { at: Date; minutesAgo: number } | null;
}

/** What `issue.get` reads. */
export interface IssueRead {
  /** How many of the latest comments; 0 reads none. */
  comments: number;
  attachments: boolean;
}

/** What `issue.update` changes, in the order it is applied: labels, assignee, status, comment. */
export interface IssueChange {
  /** All stages, including those only people may move issues to. */
  stages?: readonly IssueStage[];
  addLabels: string[];
  removeLabels: string[];
  /** An account identifier, `@me`, or `@none` to clear it; null leaves the assignee alone. */
  assignee?: string | null;
  status: string | null;
  /** Empty or absent: no comment. */
  comment: string | null;
}

export interface IssueUpdateResult {
  key: string;
  url: string | null;
  added: string[];
  removed: string[];
  /** The account the issue is now assigned to, as the tracker knows it; null when not asked, or cleared. */
  assignee: string | null;
  /** The assignee was cleared, which the tracker's own answer showed. Absent when nobody asked for that. */
  unassigned?: true;
  status: { from: string | null; to: string; transition: string | null } | null;
  comment: { id: string; url: string | null } | null;
}

/** What is known of an issue before it is read in full. `commentCount`: where the list says it (GitHub). */
export type ListedIssue = Pick<TrackedIssue, "key" | "createdAt" | "updatedAt"> & { commentCount?: number | null };

/** An issue whose last comment is asked for. With `updatedAt`, an answer from before is used again while that time stays the same. */
export type IssueToRead = Pick<ListedIssue, "key" | "commentCount"> & { updatedAt?: string | null };

/** How many requests for comments may still be sent. */
export interface ReadBudget {
  left: number;
}

/** The account a connection's credentials belong to, or why that is not known and whether asking again may help. */
export type AccountAnswer = { id: string } | { id: null; why: string; retry: "policy" | "never" };

/** Whether a caller passes an issue over; `stop` ends the search there, as if there were no more. */
export type PassOver = boolean | "stop";

/** What a caller that passes issues over asks of `candidates`. */
export interface CandidateOptions {
  /** The most issues looked at (GitHub), or read in full (Jira, which lists them first). */
  limit: number;
  /**
   * Whether the caller passes this issue over; it is then not yielded, nor read. Asked once for each, in order.
   * ⚠ THE TRACKER IS NOT TOLD THE KEYS. Jira refuses a query that names the key of an issue that is gone (400 for
   * `key = X`; for a list of keys it is not measured), and the keys are those of runs remembered for 30 days: one
   * deleted issue could fail every find of its workflow for as long.
   */
  passOver(issue: ListedIssue): PassOver | Promise<PassOver>;
}

/**
 * The issues a query matches, in the order `find` would take them, for a caller that may pass
 * some over (`issue.find`'s `skip`). `issues` reads lazily: the next page is asked for only when
 * the caller has used the last.
 */
export interface IssueCandidates {
  issues: AsyncIterable<TrackedIssue>;
  /** Whether `issues` ended at its own bound and not because there was no more; asked after it ended. */
  bounded(): boolean;
  /** How many of the issues looked at the query's own conditions left out (`withoutLabels`, `fromMembers`), where the tracker could not be asked for them; asked after it ended. */
  filtered(): number;
}

/** A stretch of time that ends now, as a tracker that takes times and one that takes "so long ago" need it. */
export interface RecentWindow {
  since: Date;
  minutes: number;
}

export interface IssueStageSnapshot {
  stage: string | null;
  assigneeId: string | null;
  url: string | null;
  updatedAt: string | null;
}

export interface IssueTrackerClient {
  /** Recently commented issues, narrowed to issues this workflow has handled. Reads only. */
  replies(query: IssueQuery, window: RecentWindow, known: (key: string, updatedAt?: string | null) => boolean): AsyncIterable<{
    key: string;
    comments: RawComment[];
    /** The GitHub feed has only a key. Read the issue only if a new human reply is quiet. */
    read: () => Promise<TrackedIssue | null>;
  }>;
  stageOf?(key: string, stages: readonly IssueStage[]): Promise<IssueStageSnapshot>;
  /** A null assignee leaves the assignment alone. */
  moveStage?(key: string, stages: readonly IssueStage[], to: string, assignee: string | null, comment: string | null): Promise<IssueUpdateResult>;
  /**
   * ⚠ NULL MAY BE "NONE AMONG THE FIRST ONES": when the search ended at its bound and the query's own conditions left issues
   * out of it, `bounded` is told how many, before null is answered.
   */
  find(query: IssueQuery, bounded?: (filtered: number) => void): Promise<TrackedIssue | null>;
  /**
   * An open issue of the query that became something to do inside the window: made, opened again, or (GitHub) given a label the
   * query asks for; on Jira, whose status changed. Null only when there is none. ⚠ A TRACKER THAT COULD NOT BE READ BACK TO THE
   * WINDOW'S START IS `ISSUE_RECENT_UNKNOWN`, NOT NULL: the caller does something because nothing happened.
   */
  recent(query: IssueQuery, window: RecentWindow): Promise<TrackedIssue | null>;
  candidates(query: IssueQuery, options: CandidateOptions): IssueCandidates;
  get(key: string, read: IssueRead): Promise<TrackedIssueDetail>;
  update(key: string, change: IssueChange): Promise<IssueUpdateResult>;
  /** The account the credentials belong to, written as `authorId` is. It does not fail: a tracker that does not say is an answer. */
  account(): Promise<AccountAnswer>;
  /**
   * The newest comment that is not an app's, one of the connection's own account included (`TrackedIssueDetail.lastComment`);
   * null when there is none among the newest few. `unread`: `reads` did not allow the requests it takes, so nothing is known.
   */
  lastComment(issue: IssueToRead, reads?: ReadBudget): Promise<TrackedCommentHead | null | "unread">;
}

/**
 * A failure a step reports. `retry: never` is an answer that will not change (a refusal, a
 * missing issue, a bad setting); `policy` is the node's retry policy's to decide.
 */
export class TrackerFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retry: "policy" | "never",
    readonly status: number | null = null,
    /** A transition was acknowledged before a later write failed. */
    readonly appliedStage?: string,
    /** What the failed step's output says beside the code: which repositories a find could not read. */
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface TrackerAnswer {
  status: number;
  json: unknown;
  /** Only the cursor is reused. A tracker cannot choose where a follow-up goes. */
  after?: string;
}

export type TrackerRequest = (call: TrackerCall) => Promise<TrackerAnswer>;

function afterCursor(link: string | null): string | undefined {
  for (const part of link?.split(",") ?? []) {
    if (!part.includes('rel="next"')) continue;
    const href = part.trim().split(">")[0];
    if (href?.startsWith("<") && URL.canParse(href.substring(1))) {
      const cursor = new URL(href.substring(1)).searchParams.get("after");
      if (cursor) return cursor;
    }
    throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "The project's pagination link is invalid", "never");
  }
  return undefined;
}

export interface TrackerCall {
  method: string;
  /** Under the connection's base path, values already encoded. */
  path: string;
  projectV2?: boolean;
  body?: unknown;
  /** Statuses the caller reads itself instead of failing on, such as a 404 that means "already gone". */
  accept?: readonly number[];
}

/** The most of an answer read: a page of issues with their bodies, not a download. */
const TRACKER_RESPONSE_MAX = 2 * 1024 * 1024;

/** The words a tracker gives for a refusal, without anything else it sent. */
export function refusal(json: unknown): string {
  if (typeof json !== "object" || json === null) return "";
  const record = json as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.message === "string") parts.push(record.message);
  if (Array.isArray(record.errorMessages)) parts.push(...record.errorMessages.filter((item): item is string => typeof item === "string"));
  if (typeof record.errors === "object" && record.errors !== null && !Array.isArray(record.errors)) {
    for (const [field, text] of Object.entries(record.errors)) if (typeof text === "string") parts.push(`${field}: ${text}`);
  }
  return cutText(parts.join("; ").replace(/\s+/g, " "), 300).text;
}

/** Time, so a test can wait without waiting. */
export interface TrackerClock {
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Whether a call the tracker limits may wait now; without it, it may. A find that has another repository to look at does not. */
  mayWait?(): boolean;
  /** When the look that is under way has to be over (epoch ms), if that is before the step's time is up: no call is sent after it. */
  until?(): number;
}

export const systemClock: TrackerClock = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: () => Date.now() };

/** The header's first value, lower-cased names as Node gives them. */
function header(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const value = headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
}

/**
 * How long a tracker that is limiting the caller asks to wait, in milliseconds, or null when
 * the answer is not a limit or says nothing about when to come back.
 *
 * - 429 is a limit; so is 403 with `Retry-After` or `X-RateLimit-Remaining: 0` (GitHub's
 *   primary and secondary limits answer 403 or 429), and a 503 that carries `Retry-After`
 *   (Jira's way of asking for time).
 * - `Retry-After` is seconds or an HTTP date; GitHub's `X-RateLimit-Reset` is epoch seconds.
 */
export function rateLimitWait(status: number, headers: Record<string, string | string[] | undefined>, now: number): { limited: boolean; waitMs: number | null } {
  const retryAfter = header(headers, "retry-after");
  const remaining = header(headers, "x-ratelimit-remaining");
  const limited = status === 429 || ((status === 403 || status === 503) && retryAfter !== null) || (status === 403 && remaining === "0");
  if (!limited) return { limited: false, waitMs: null };
  if (retryAfter !== null) {
    const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : (Date.parse(retryAfter) - now) / 1000;
    if (Number.isFinite(seconds)) return { limited: true, waitMs: Math.max(0, Math.ceil(seconds * 1000)) };
  }
  const reset = header(headers, "x-ratelimit-reset");
  if (reset !== null && /^\d+$/.test(reset)) return { limited: true, waitMs: Math.max(0, Number(reset) * 1000 - now) + 1000 };
  return { limited: true, waitMs: null };
}

/**
 * A request bound to one connection, for one step.
 *
 * ⚠ A LIMITED CALLER WAITS AS LONG AS THE TRACKER ASKS, ONCE PER CALL, AND NOT MORE THAN
 * `ISSUE_RATE_LIMIT_WAIT_MAX_MS` IN ALL FOR THE STEP: a step holds a worker's time. Past that,
 * or when the tracker does not say when to come back, the call fails with
 * `ISSUE_TRACKER_RATE_LIMITED`, which the node's retry settings decide on. A call that was
 * limited changed nothing, so trying it again is safe.
 */
export function trackerRequester(
  connection: ResolvedConnection,
  send: EgressSender,
  timeoutMs: number,
  clock: TrackerClock = systemClock,
  /** When the step's time is up (epoch ms); no call is sent after it. The step has been judged by then, and a late call would act on an issue nobody is waiting for. */
  deadlineAt: number | null = null,
): (call: TrackerCall) => Promise<TrackerAnswer> {
  let waited = 0;
  const endsAt = (): number | null => {
    const until = clock.until?.();
    return until === undefined ? deadlineAt : Math.min(until, deadlineAt ?? until);
  };

  async function sendOnce(call: TrackerCall, url: URL, body: string | undefined): Promise<EgressResponse> {
    const ends = endsAt();
    if (ends !== null && clock.now() >= ends) {
      throw new TrackerFailure("ISSUE_STEP_TIME_UP", "The step's time ran out before this call was sent", "policy");
    }
    try {
      return await sendOver(connection, send, {
        url,
        method: call.method,
        headers: {
          accept: call.projectV2 ? "application/vnd.github+json" : "application/json",
          ...(call.projectV2 ? { "x-github-api-version": "2026-03-10" } : {}),
          "user-agent": "pdmux-workflow",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        timeoutMs,
        maxBytes: TRACKER_RESPONSE_MAX,
        allowPrivate: connection.internal,
      });
    } catch (error) {
      if (error instanceof EgressError) throw new TrackerFailure(error.code, error.message, error.code === "HTTP_PRIVATE_ADDRESS" ? "never" : "policy");
      throw new TrackerFailure("HTTP_FAILED", error instanceof Error ? error.message : String(error), "policy");
    }
  }

  return async (call) => {
    if (!connection.methods.includes(call.method)) {
      throw new TrackerFailure("HTTP_METHOD_NOT_ALLOWED", `The connection ${connection.name} does not allow ${call.method}`, "never");
    }
    const target = connectionRequestUrl(connection.target, call.path);
    if (!target.ok) throw new TrackerFailure(target.code, target.message, "never");
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);
    let response = await sendOnce(call, target.url, body);
    for (let attempt = 0; ; attempt++) {
      const limit = rateLimitWait(response.status, response.headers, clock.now());
      if (!limit.limited) break;
      const ends = endsAt();
      const asked = limit.waitMs === null ? "without saying when to come back" : `asking for ${Math.ceil(limit.waitMs / 1000)} s`;
      if (attempt > 0 || limit.waitMs === null || clock.mayWait?.() === false || waited + limit.waitMs > ISSUE_RATE_LIMIT_WAIT_MAX_MS ||
        (ends !== null && clock.now() + limit.waitMs >= ends)) {
        throw new TrackerFailure("ISSUE_TRACKER_RATE_LIMITED", `The tracker is limiting this connection (${response.status}), ${asked}; the step waited at most ${ISSUE_RATE_LIMIT_WAIT_MAX_MS / 1000} s`, "policy", response.status);
      }
      waited += limit.waitMs;
      await clock.sleep(limit.waitMs);
      response = await sendOnce(call, target.url, body);
    }
    const text = response.body.toString("utf8");
    let json: unknown = null;
    if (text.trim() !== "") {
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        json = null;
      }
    }
    const status = response.status;
    if ((status >= 200 && status < 300) || call.accept?.includes(status)) {
      if (response.truncated) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_TOO_LARGE", "The tracker's answer was larger than a step reads", "never", status);
      return { status, json, ...(call.projectV2 ? { after: afterCursor(header(response.headers, "link")) } : {}) };
    }
    if (status >= 300 && status < 400) throw new TrackerFailure("HTTP_REDIRECT_NOT_FOLLOWED", `The tracker answered ${status}; redirects are not followed`, "never", status);
    const said = refusal(json);
    const suffix = said ? `: ${said}` : "";
    if (status === 401 || status === 403) throw new TrackerFailure("ISSUE_TRACKER_DENIED", `The tracker refused the connection's credentials (${status})${suffix}`, "never", status);
    if (status === 404) throw new TrackerFailure("ISSUE_NOT_FOUND", `The tracker has no such issue or project, or the credentials cannot see it (404)${suffix}`, "never", status);
    if (status === 408 || status === 425 || status >= 500) throw new TrackerFailure("ISSUE_TRACKER_UNAVAILABLE", `The tracker answered ${status}${suffix}`, "policy", status);
    throw new TrackerFailure("ISSUE_TRACKER_REFUSED", `The tracker refused the request (${status})${suffix}`, "never", status);
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
