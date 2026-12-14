/**
 * What the `issue.*` nodes ask of a tracker, and the one way they reach it.
 *
 * Every request goes through the named connection exactly as an `http.request` does: the
 * connection's origin and base path (`connectionRequestUrl`), its methods, its secret
 * headers, and the egress sender that refuses private addresses unless the connection is
 * internal. A tracker client only chooses paths, and every value in a path is encoded.
 */
import { cutText } from "../common/text-cut";
import { connectionRequestUrl, ISSUE_RATE_LIMIT_WAIT_MAX_MS, type IssueFindOrder, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { EgressError, type EgressResponse, type EgressSender } from "../http-connections/http-egress";

/** What `issue.find` looks for. Which fields a tracker accepts is the tracker client's to say. */
export interface IssueQuery {
  project: string | null;
  labels: string[];
  author: string | null;
  jql: string | null;
  order: IssueFindOrder;
}

/** What `issue.get` reads. */
export interface IssueRead {
  /** How many of the latest comments; 0 reads none. */
  comments: number;
  attachments: boolean;
}

/** What `issue.update` changes, in the order it is applied: labels, assignee, status, comment. */
export interface IssueChange {
  addLabels: string[];
  removeLabels: string[];
  /** An account identifier, or `@me`; null leaves the assignee alone. */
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
  /** The account the issue is now assigned to, as the tracker knows it; null when not asked. */
  assignee: string | null;
  status: { from: string | null; to: string; transition: string | null } | null;
  comment: { id: string; url: string | null } | null;
}

/**
 * The issues a query matches, in the order `find` would take them, for a caller that may pass
 * some over (`issue.find`'s `skip`). `issues` reads lazily: GitHub asks for the next page only
 * when the caller has used the last, and neither tracker yields more than `limit`.
 * `leftOut` is how many of `exclude` the tracker was asked to leave out of the query itself (Jira);
 * a tracker that cannot leave keys out (GitHub) says 0 and yields them for the caller to skip.
 */
export interface IssueCandidates {
  issues: AsyncIterable<TrackedIssue>;
  leftOut: number;
}

export interface IssueTrackerClient {
  find(query: IssueQuery): Promise<TrackedIssue | null>;
  candidates(query: IssueQuery, options: { limit: number; exclude: readonly string[] }): IssueCandidates;
  get(key: string, read: IssueRead): Promise<TrackedIssueDetail>;
  update(key: string, change: IssueChange): Promise<IssueUpdateResult>;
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
  ) {
    super(message);
  }
}

export interface TrackerAnswer {
  status: number;
  json: unknown;
}

export interface TrackerCall {
  method: string;
  /** Under the connection's base path, values already encoded. */
  path: string;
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

  async function sendOnce(call: TrackerCall, url: URL, body: string | undefined): Promise<EgressResponse> {
    if (deadlineAt !== null && clock.now() >= deadlineAt) {
      throw new TrackerFailure("ISSUE_STEP_TIME_UP", "The step's time ran out before this call was sent", "policy");
    }
    try {
      return await send({
        url,
        method: call.method,
        headers: {
          accept: "application/json",
          "user-agent": "pdmux-workflow",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...connection.headers,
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
      const asked = limit.waitMs === null ? "without saying when to come back" : `asking for ${Math.ceil(limit.waitMs / 1000)} s`;
      if (attempt > 0 || limit.waitMs === null || waited + limit.waitMs > ISSUE_RATE_LIMIT_WAIT_MAX_MS) {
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
      return { status, json };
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
