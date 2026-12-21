/**
 * `issue.find` with `peek`: whether there is an issue, without making it the run's. Nothing holds it, so the workflow whose
 * work it is still takes it, and a run that only looked stays one that only looked.
 */
import type { IssueQuery, IssueTrackerClient } from "../issue-trackers";
import { findFirst, type AskedComments } from "./issue-queue";

/** The step's output. `recentMinutes` is said again when nothing was found: "nothing new" means nothing without the stretch it is about. */
export async function peekAt(client: IssueTrackerClient, query: IssueQuery, recentMinutes: unknown, now: number, asked: AskedComments | null = null): Promise<Record<string, unknown>> {
  if (typeof recentMinutes !== "number") return (await findFirst(client, query, asked)).output;
  const issue = await client.recent(query, { since: new Date(now - recentMinutes * 60_000), minutes: recentMinutes });
  return issue ? { found: true, ...issue } : { found: false, recentMinutes };
}
