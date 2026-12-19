/**
 * What became something to do in a GitHub repository lately, for `issue.find`'s `recentMinutes`.
 *
 * New issues are in the list of issues by when they were made. An older one that was opened again, or given a label the node
 * asks for, is only in the repository's events: `updated_at` moves for a comment too, which is nothing new to do.
 *
 * - List repository issues (`since` is about the last change): https://docs.github.com/en/rest/issues/issues#list-repository-issues
 * - List issue events for a repository, newest first: https://docs.github.com/en/rest/issues/events#list-issue-events-for-a-repository
 */
import type { TrackedIssue } from "@pdmux/core";
import { labelNames, leftOut } from "./github-conditions";
import { isRecord, stringOf, TrackerFailure, type IssueQuery, type RecentWindow, type TrackerAnswer, type TrackerCall } from "./tracker";

const PAGE = 100;
const PAGES = 3;
/** Older issues read in full to see whether they still match; more than this in one window is not looked through. */
const READS = 10;

export interface GithubRecent {
  request: (call: TrackerCall) => Promise<TrackerAnswer>;
  /** `/repos/<owner>/<repo>`, encoded. */
  base: string;
  /** The query's conditions GitHub's list of issues takes: state, labels, creator. The others are read off each issue (`leftOut`). */
  filters: readonly string[];
  issueOf: (item: Record<string, unknown>) => TrackedIssue;
}

const timeOf = (value: unknown): number => Date.parse(stringOf(value));

export async function githubRecent({ request, base, filters, issueOf }: GithubRecent, query: IssueQuery, window: RecentWindow): Promise<TrackedIssue | null> {
  // GitHub writes whole seconds.
  const start = Math.floor(window.since.getTime() / 1_000) * 1_000;
  /** Reads a list that is newest first until it reaches the window's start; false when it did not within the pages. */
  const read = async (path: string, params: readonly string[], each: (item: Record<string, unknown>) => void): Promise<boolean> => {
    for (let page = 1; page <= PAGES; page++) {
      const answer = await request({ method: "GET", path: `${path}?${[...params, `per_page=${PAGE}`, `page=${page}`].join("&")}` });
      if (!Array.isArray(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with a list", "never", answer.status);
      let reached = false;
      for (const item of answer.json) {
        if (!isRecord(item)) continue;
        if (timeOf(item.created_at) < start) reached = true;
        else if (timeOf(item.created_at) >= start) each(item);
      }
      if (reached || answer.json.length < PAGE) return true;
    }
    return false;
  };

  const made: TrackedIssue[] = [];
  const all = await read(`${base}/issues`, [...filters, "sort=created", "direction=desc", `since=${encodeURIComponent(new Date(start).toISOString())}`], (item) => {
    if (!("pull_request" in item) && !leftOut(item, query)) made.push(issueOf(item));
  });
  if (made.length > 0) return (query.order === "newest" ? made[0] : made.at(-1)) ?? null;

  const asked = new Set(query.labels.map((label) => label.toLowerCase()));
  const again = new Set<number>();
  const told = await read(`${base}/issues/events`, [], (event) => {
    const label = isRecord(event.label) ? stringOf(event.label.name).toLowerCase() : "";
    if (event.event !== "reopened" && !(event.event === "labeled" && asked.has(label))) return;
    if (isRecord(event.issue) && typeof event.issue.number === "number" && !("pull_request" in event.issue)) again.add(event.issue.number);
  });
  const numbers = query.order === "newest" ? [...again] : [...again].reverse();
  for (const number of numbers.slice(0, READS)) {
    // The event says what happened to it then; whether it is still open and the node's is read now.
    const answer = await request({ method: "GET", path: `${base}/issues/${number}`, accept: [404, 410] });
    if (answer.status < 400 && isRecord(answer.json) && matches(answer.json, query, asked)) return issueOf(answer.json);
  }
  if (!all || !told || numbers.length > READS) {
    throw new TrackerFailure("ISSUE_RECENT_UNKNOWN", `GitHub had more to read than this step looks through, so it is not known whether anything new came in the last ${window.minutes} minutes`, "policy");
  }
  return null;
}

function matches(item: Record<string, unknown>, query: IssueQuery, asked: ReadonlySet<string>): boolean {
  if (item.state !== "open" || "pull_request" in item) return false;
  const author = isRecord(item.user) ? stringOf(item.user.login) : "";
  if (query.author && author.toLowerCase() !== query.author.toLowerCase()) return false;
  if (leftOut(item, query)) return false;
  const has = labelNames(item);
  return [...asked].every((label) => has.has(label));
}
