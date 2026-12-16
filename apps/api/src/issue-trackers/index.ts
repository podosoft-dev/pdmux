/**
 * The tracker client a connection's kind calls for. A plain (`http`) connection is not a
 * tracker: the `issue.*` nodes refuse it, since the server would not know which API it is.
 */
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
import { githubClient, githubWebOrigin } from "./github";
import { jiraClient } from "./jira";
import { systemClock, trackerRequester, type IssueTrackerClient, type TrackerClock } from "./tracker";

export { systemClock, TrackerFailure, type CandidateOptions, type IssueCandidates, type IssueChange, type IssueQuery, type IssueRead, type TrackerClock, type IssueTrackerClient, type IssueUpdateResult } from "./tracker";

export function issueTrackerClient(connection: ResolvedConnection, send: EgressSender, timeoutMs: number, clock: TrackerClock = systemClock, deadlineAt: number | null = null): IssueTrackerClient | null {
  const request = trackerRequester(connection, send, timeoutMs, clock, deadlineAt);
  if (connection.kind === "github") return githubClient(request, githubWebOrigin(connection.target));
  if (connection.kind === "jira") return jiraClient(request, connection);
  return null;
}
