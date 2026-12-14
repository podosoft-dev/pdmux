/**
 * GitHub's REST API, for the `issue.*` nodes.
 *
 * - The issues list returns pull requests too (GitHub treats every pull request as an
 *   issue); they carry a `pull_request` key and are skipped.
 * - Removing a label the issue does not have answers 404 "Label does not exist": that is
 *   the state asked for, not a failure, so a retried step does not fail on its own work.
 * - Closing takes a reason: `closed` is completed, `closed:not_planned` is not planned.
 *   https://docs.github.com/en/rest/issues/issues
 */
import { cutText } from "../common/text-cut";
import { GITHUB_ISSUE_STATUSES, GITHUB_REPO_PATTERN, ISSUE_BODY_MAX, parseIssueKey, type TrackedIssue } from "@pdmux/core";
import { isRecord, stringOf, TrackerFailure, type IssueChange, type IssueQuery, type IssueTrackerClient, type IssueUpdateResult, type TrackerAnswer, type TrackerCall } from "./tracker";

/** Pages of the list read before deciding there is no issue, only pull requests. */
const PAGES = 3;
const PER_PAGE = 30;

function issueOf(owner: string, repo: string, item: Record<string, unknown>): TrackedIssue {
  const body = stringOf(item.body);
  const labels = Array.isArray(item.labels) ? item.labels.map((label) => (isRecord(label) ? stringOf(label.name) : stringOf(label))).filter(Boolean) : [];
  const number = typeof item.number === "number" ? item.number : 0;
  return {
    kind: "github",
    key: `${owner}/${repo}#${number}`,
    number,
    title: stringOf(item.title),
    body: cutText(body, ISSUE_BODY_MAX).text,
    bodyTruncated: body.length > ISSUE_BODY_MAX,
    url: stringOf(item.html_url) || null,
    labels,
    state: stringOf(item.state),
    author: isRecord(item.user) ? stringOf(item.user.login) || null : null,
  };
}

export function githubClient(request: (call: TrackerCall) => Promise<TrackerAnswer>): IssueTrackerClient {
  return {
    async find(query: IssueQuery): Promise<TrackedIssue | null> {
      if (!query.project || !GITHUB_REPO_PATTERN.test(query.project)) {
        throw new TrackerFailure("ISSUE_PROJECT_REQUIRED", "A GitHub connection needs project as owner/repo", "never");
      }
      if (query.jql) throw new TrackerFailure("ISSUE_QUERY_UNSUPPORTED", "jql is for a Jira connection; GitHub filters by project, labels and author", "never");
      const [owner = "", repo = ""] = query.project.split("/");
      const params = [
        "state=open",
        ...(query.labels.length > 0 ? [`labels=${query.labels.map(encodeURIComponent).join(",")}`] : []),
        ...(query.author ? [`creator=${encodeURIComponent(query.author)}`] : []),
        "sort=created",
        `direction=${query.order === "newest" ? "desc" : "asc"}`,
        `per_page=${PER_PAGE}`,
      ];
      for (let page = 1; page <= PAGES; page++) {
        const answer = await request({ method: "GET", path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.join("&")}&page=${page}` });
        if (!Array.isArray(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with a list of issues", "never", answer.status);
        const issue = answer.json.find((item): item is Record<string, unknown> => isRecord(item) && !("pull_request" in item));
        if (issue) return issueOf(owner, repo, issue);
        if (answer.json.length < PER_PAGE) return null;
      }
      return null;
    },

    async update(key: string, change: IssueChange): Promise<IssueUpdateResult> {
      const parsed = parseIssueKey("github", key);
      if (!parsed || parsed.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", `${key.slice(0, 120)} is not a GitHub issue key (owner/repo#123)`, "never");
      if (change.status !== null && !(GITHUB_ISSUE_STATUSES as readonly string[]).includes(change.status)) {
        throw new TrackerFailure("ISSUE_STATUS_INVALID", `A GitHub issue's status is one of ${GITHUB_ISSUE_STATUSES.join(", ")}`, "never");
      }
      const issuePath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;
      let url: string | null = null;
      if (change.addLabels.length > 0) {
        await request({ method: "POST", path: `${issuePath}/labels`, body: { labels: change.addLabels } });
      }
      const removed: string[] = [];
      for (const label of change.removeLabels) {
        const answer = await request({ method: "DELETE", path: `${issuePath}/labels/${encodeURIComponent(label)}`, accept: [404] });
        if (answer.status === 404) {
          // A missing label is the state asked for; a missing issue is not.
          if (!isRecord(answer.json) || answer.json.message !== "Label does not exist") {
            throw new TrackerFailure("ISSUE_NOT_FOUND", `GitHub has no issue ${key}, or the credentials cannot see it`, "never", 404);
          }
          continue;
        }
        removed.push(label);
      }
      let status: IssueUpdateResult["status"] = null;
      if (change.status !== null) {
        const [state = "open", reason] = change.status.split(":");
        const body = state === "closed" ? { state, state_reason: reason === "not_planned" ? "not_planned" : "completed" } : { state };
        const answer = await request({ method: "PATCH", path: issuePath, body });
        if (isRecord(answer.json)) url = stringOf(answer.json.html_url) || url;
        status = { from: null, to: change.status, transition: null };
      }
      let comment: IssueUpdateResult["comment"] = null;
      if (change.comment !== null && change.comment.trim() !== "") {
        const answer = await request({ method: "POST", path: `${issuePath}/comments`, body: { body: change.comment } });
        const record = isRecord(answer.json) ? answer.json : {};
        comment = { id: String(record.id ?? ""), url: stringOf(record.html_url) || null };
        url = url ?? (comment.url ? comment.url.split("#")[0] ?? null : null);
      }
      return { key, url, added: [...change.addLabels], removed, status, comment };
    },
  };
}
