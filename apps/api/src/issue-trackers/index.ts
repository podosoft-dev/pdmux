/**
 * The tracker client a connection's kind calls for. A plain (`http`) connection is not a
 * tracker: the `issue.*` nodes refuse it, since the server would not know which API it is.
 */
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
import { githubClient } from "./github";
import { jiraClient } from "./jira";
import { trackerRequester, type IssueTrackerClient } from "./tracker";

export { TrackerFailure, type IssueChange, type IssueQuery, type IssueTrackerClient, type IssueUpdateResult } from "./tracker";

export function issueTrackerClient(connection: ResolvedConnection, send: EgressSender, timeoutMs: number): IssueTrackerClient | null {
  const request = trackerRequester(connection, send, timeoutMs);
  if (connection.kind === "github") return githubClient(request);
  if (connection.kind === "jira") return jiraClient(request, connection);
  return null;
}
