/**
 * The tracker client a connection's kind calls for. A plain (`http`) connection is not a
 * tracker: the `issue.*` nodes refuse it, since the server would not know which API it is.
 */
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
import { connectionKey, TrackerMemory } from "./comment-author";
import { githubClient, githubWebOrigin } from "./github";
import { jiraClient } from "./jira";
import { systemClock, trackerRequester, type IssueTrackerClient, type TrackerClock } from "./tracker";

export { TrackerMemory } from "./comment-author";
export type { IssueStageSnapshot } from "./tracker";
export { systemClock, TrackerFailure, type CandidateOptions, type IssueCandidates, type IssueChange, type IssueQuery, type IssueRead, type TrackerClock, type IssueTrackerClient, type IssueUpdateResult, type ListedIssue, type PassOver, type ReadBudget } from "./tracker";

/** `memory`: what this server remembers between steps; without one, nothing is remembered past this client. */
export function issueTrackerClient(connection: ResolvedConnection, send: EgressSender, timeoutMs: number, clock: TrackerClock = systemClock, deadlineAt: number | null = null, memory: TrackerMemory = new TrackerMemory()): IssueTrackerClient | null {
  const request = trackerRequester(connection, send, timeoutMs, clock, deadlineAt);
  const context = { memory, connection: connectionKey(connection), now: () => clock.now() };
  if (connection.kind === "github") return githubClient(request, githubWebOrigin(connection.target), context);
  if (connection.kind === "jira") return jiraClient(request, connection, context);
  return null;
}
