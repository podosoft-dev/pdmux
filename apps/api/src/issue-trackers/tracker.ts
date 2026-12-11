/**
 * What the `issue.*` nodes ask of a tracker, and the one way they reach it.
 *
 * Every request goes through the named connection exactly as an `http.request` does: the
 * connection's origin and base path (`connectionRequestUrl`), its methods, its secret
 * headers, and the egress sender that refuses private addresses unless the connection is
 * internal. A tracker client only chooses paths, and every value in a path is encoded.
 */
import { connectionRequestUrl, type IssueFindOrder, type TrackedIssue } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { EgressError, type EgressSender } from "../http-connections/http-egress";

/** What `issue.find` looks for. Which fields a tracker accepts is the tracker client's to say. */
export interface IssueQuery {
  project: string | null;
  labels: string[];
  author: string | null;
  jql: string | null;
  order: IssueFindOrder;
}

/** What `issue.update` changes, in the order it is applied: labels, status, comment. */
export interface IssueChange {
  addLabels: string[];
  removeLabels: string[];
  status: string | null;
  /** Empty or absent: no comment. */
  comment: string | null;
}

export interface IssueUpdateResult {
  key: string;
  url: string | null;
  added: string[];
  removed: string[];
  status: { from: string | null; to: string; transition: string | null } | null;
  comment: { id: string; url: string | null } | null;
}

export interface IssueTrackerClient {
  find(query: IssueQuery): Promise<TrackedIssue | null>;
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
function refusal(json: unknown): string {
  if (typeof json !== "object" || json === null) return "";
  const record = json as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.message === "string") parts.push(record.message);
  if (Array.isArray(record.errorMessages)) parts.push(...record.errorMessages.filter((item): item is string => typeof item === "string"));
  if (typeof record.errors === "object" && record.errors !== null && !Array.isArray(record.errors)) {
    for (const [field, text] of Object.entries(record.errors)) if (typeof text === "string") parts.push(`${field}: ${text}`);
  }
  return parts.join("; ").replace(/\s+/g, " ").slice(0, 300);
}

/** A request bound to one connection, for one step. */
export function trackerRequester(connection: ResolvedConnection, send: EgressSender, timeoutMs: number): (call: TrackerCall) => Promise<TrackerAnswer> {
  return async (call) => {
    if (!connection.methods.includes(call.method)) {
      throw new TrackerFailure("HTTP_METHOD_NOT_ALLOWED", `The connection ${connection.name} does not allow ${call.method}`, "never");
    }
    const target = connectionRequestUrl(connection.target, call.path);
    if (!target.ok) throw new TrackerFailure(target.code, target.message, "never");
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);
    let response;
    try {
      response = await send({
        url: target.url,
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
    if (status === 408 || status === 425 || status === 429 || status >= 500) throw new TrackerFailure("ISSUE_TRACKER_UNAVAILABLE", `The tracker answered ${status}${suffix}`, "policy", status);
    throw new TrackerFailure("ISSUE_TRACKER_REFUSED", `The tracker refused the request (${status})${suffix}`, "never", status);
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
