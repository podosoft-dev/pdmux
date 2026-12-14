/**
 * GitHub's REST API, for the `issue.*` nodes.
 *
 * - The issues list returns pull requests too (GitHub treats every pull request as an
 *   issue); they carry a `pull_request` key and are skipped.
 * - Removing a label the issue does not have answers 404 "Label does not exist": that is
 *   the state asked for, not a failure, so a retried step does not fail on its own work.
 * - Closing takes a reason: `closed` is completed, `closed:not_planned` is not planned.
 *   https://docs.github.com/en/rest/issues/issues
 * - Assigning replaces the assignees (`assignees: [login]`). GitHub answers 200 and drops a
 *   login that cannot be assigned, so the answer is read back: a login that is not in it is
 *   a refusal (`ISSUE_ASSIGNEE_REFUSED`), not a success.
 * - `issue.get`: comments come oldest first and are paged, so the latest N are read from
 *   the last page(s) by the issue's comment count. GitHub has no attachment list; the
 *   uploaded files are links in the text (`attachmentsIn`).
 */
import { cutText } from "../common/text-cut";
import { GITHUB_ISSUE_STATUSES, GITHUB_REPO_PATTERN, ISSUE_ASSIGNEE_PATTERN, ISSUE_ASSIGNEE_SELF, ISSUE_BODY_MAX, ISSUE_GET_LIMITS, parseIssueKey, type TrackedAttachment, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import { capAttachments, capComments, descriptionOf, type RawComment } from "./issue-detail";
import { isRecord, refusal, stringOf, TrackerFailure, type IssueChange, type IssueQuery, type IssueRead, type IssueTrackerClient, type IssueUpdateResult, type TrackerAnswer, type TrackerCall } from "./tracker";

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

/** Hosts whose URLs are uploaded files or images, besides the instance's own `/user-attachments/` and `/<owner>/<repo>/files/` paths. */
const UPLOAD_HOSTS = new Set(["user-images.githubusercontent.com", "private-user-images.githubusercontent.com"]);

/**
 * The uploaded files linked in a piece of GitHub markup, in order, each once.
 * `origin` is the instance's web origin (`https://github.com`, or a GitHub Enterprise Server's):
 * only links to it, and to GitHub's image hosts, count. A link to anywhere else is a link.
 */
export function attachmentsIn(text: string, origin: string | null, source: "description" | "comment", commentId: string | null): TrackedAttachment[] {
  const labels = new Map<string, string>();
  for (const match of text.matchAll(/!?\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s)>]+)/g)) {
    const [, label = "", url = ""] = match;
    if (label.trim() !== "" && !labels.has(url)) labels.set(url, label.trim());
  }
  const found: TrackedAttachment[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s)"'<>\]]+/g)) {
    const url = match[0].replace(/[.,;:!?]+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const own = origin !== null && parsed.origin === origin && (/^\/user-attachments\/(?:files|assets)\/[^/]+/.test(parsed.pathname) || /^\/[^/]+\/[^/]+\/files\/\d+\/[^/]+/.test(parsed.pathname));
    if (!own && !(parsed.protocol === "https:" && UPLOAD_HOSTS.has(parsed.hostname))) continue;
    const last = parsed.pathname.split("/").filter(Boolean).pop() ?? "attachment";
    let segment = last;
    try {
      segment = decodeURIComponent(last);
    } catch {
      // A name that is not valid percent-encoding is kept as it was written.
    }
    found.push({ name: labels.get(url) ?? segment, size: null, mediaType: null, ref: url, source, commentId });
  }
  return found;
}

function loginOf(value: unknown): string | null {
  return isRecord(value) ? stringOf(value.login) || null : null;
}

export function githubClient(request: (call: TrackerCall) => Promise<TrackerAnswer>): IssueTrackerClient {
  /** The login the connection's credentials belong to. */
  async function ownLogin(): Promise<string> {
    const answer = await request({ method: "GET", path: "/user" });
    const login = loginOf(answer.json);
    if (!login) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not say which account the connection is", "never", answer.status);
    return login;
  }

  /** The latest `wanted` comments of an issue with `total`, oldest first. */
  async function latestComments(issuePath: string, total: number, wanted: number): Promise<RawComment[]> {
    const rows = (json: unknown): RawComment[] =>
      (Array.isArray(json) ? json : []).filter(isRecord).map((item) => ({
        id: String(item.id ?? ""),
        author: loginOf(item.user),
        createdAt: stringOf(item.created_at) || null,
        body: stringOf(item.body),
      }));
    // Pages of at most `commentPage` comments, so one answer stays well under what a step reads
    // (a comment may be 65,536 characters). Read from the last page back until there are enough.
    const size = Math.min(wanted, ISSUE_GET_LIMITS.commentPage);
    const page = (number: number) => request({ method: "GET", path: `${issuePath}/comments?per_page=${size}&page=${number}` });
    let collected: RawComment[] = [];
    for (let number = Math.ceil(total / size); number >= 1 && collected.length < wanted; number--) {
      collected = [...rows((await page(number)).json), ...collected];
    }
    return collected.slice(-wanted);
  }

  return {
    async get(key: string, read: IssueRead): Promise<TrackedIssueDetail> {
      const parsed = parseIssueKey("github", key);
      if (!parsed || parsed.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", `${key.slice(0, 120)} is not a GitHub issue key (owner/repo#123)`, "never");
      const issuePath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;
      const answer = await request({ method: "GET", path: issuePath });
      if (!isRecord(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with an issue", "never", answer.status);
      const item = answer.json;
      const issue = issueOf(parsed.owner, parsed.repo, item);
      const total = typeof item.comments === "number" ? item.comments : 0;
      const raw = read.comments > 0 && total > 0 ? await latestComments(issuePath, total, read.comments) : [];
      const { comments, omitted } = capComments(raw, read.comments);
      const shown = new Set(comments.map((comment) => comment.id));
      let origin: string | null = null;
      try {
        origin = new URL(issue.url ?? "").origin;
      } catch {
        origin = null;
      }
      const found = read.attachments
        ? [
            ...attachmentsIn(stringOf(item.body), origin, "description", null),
            ...raw.filter((comment) => shown.has(comment.id)).flatMap((comment) => attachmentsIn(comment.body, origin, "comment", comment.id)),
          ]
        : null;
      const capped = found ? capAttachments(found) : null;
      return {
        ...issue,
        ...descriptionOf(stringOf(item.body)),
        assignee: loginOf(item.assignee) ?? (Array.isArray(item.assignees) ? loginOf(item.assignees[0]) : null),
        commentCount: typeof item.comments === "number" ? item.comments : null,
        comments,
        commentsOmitted: omitted,
        attachments: capped?.attachments ?? null,
        attachmentsOmitted: capped?.omitted ?? 0,
      };
    },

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
      let assignee: string | null = null;
      if (change.assignee != null) {
        const login = change.assignee === ISSUE_ASSIGNEE_SELF ? await ownLogin() : change.assignee;
        if (!ISSUE_ASSIGNEE_PATTERN.test(login)) throw new TrackerFailure("ISSUE_ASSIGNEE_INVALID", "An assignee is a GitHub login or @me", "never");
        const answer = await request({ method: "PATCH", path: issuePath, body: { assignees: [login] }, accept: [422] });
        if (answer.status === 422) {
          throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `GitHub refused ${login} as the assignee${refusal(answer.json) ? `: ${refusal(answer.json)}` : ""}`, "never", 422);
        }
        const assigned = isRecord(answer.json) && Array.isArray(answer.json.assignees) ? answer.json.assignees.map(loginOf) : [];
        if (!assigned.some((name) => name?.toLowerCase() === login.toLowerCase())) {
          throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `GitHub did not assign ${login}: the account cannot be assigned to ${parsed.owner}/${parsed.repo}`, "never", answer.status);
        }
        if (isRecord(answer.json)) url = stringOf(answer.json.html_url) || url;
        assignee = login;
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
      return { key, url, added: [...change.addLabels], removed, assignee, status, comment };
    },
  };
}
