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
 * - Read from this product's own public repository (2026-12-20): `GET /user` answers `login` and `type`, a comment's `user`
 *   the same, an app's with `type: "Bot"` and a login that ends in `[bot]`; a page past the last one is an empty list. Not
 *   read: what an installation token of a GitHub App gets for `/user` (refused, as far as is known).
 */
import { cutText } from "../common/text-cut";
import { GITHUB_ISSUE_STATUSES, GITHUB_REPO_PATTERN, ISSUE_ASSIGNEE_PATTERN, githubWebOrigin as webOriginOf, ISSUE_ASSIGNEE_NONE, ISSUE_ASSIGNEE_SELF, ISSUE_GET_LIMITS, ISSUE_LAST_COMMENT_LIMITS, parseIssueKey, type TrackedAttachment, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import { authorship, enoughHeads, lastCommentOf, lastCommentOutput, TrackerMemory, type AuthorshipContext } from "./comment-author";
import { bodyOf, capAttachments, capComments, cleanName, descriptionOf, isoTime, ISSUE_FIELD_MAX, safeRef, short, shortOrNull, shortUrl, type RawComment } from "./issue-detail";
import { isRecord, refusal, stringOf, TrackerFailure, type CandidateOptions, type IssueCandidates, type IssueChange, type IssueQuery, type IssueRead, type IssueToRead, type IssueTrackerClient, type IssueUpdateResult, type RecentWindow, type TrackerAnswer, type TrackerCall } from "./tracker";
import { labelNames, leftOut } from "./github-conditions";
import { githubStages } from "./github-stages";
import { githubRecent } from "./github-recent";

/** Pages of the list read before deciding there is no issue, only pull requests. */
const PAGES = 3;
const PER_PAGE = 30;

function issueOf(owner: string, repo: string, item: Record<string, unknown>): TrackedIssue {
  const body = stringOf(item.body);
  const labels = Array.isArray(item.labels)
    ? item.labels.slice(0, ISSUE_FIELD_MAX.labels).map((label) => short(isRecord(label) ? stringOf(label.name) : stringOf(label), ISSUE_FIELD_MAX.label)).filter(Boolean)
    : [];
  const number = typeof item.number === "number" ? item.number : 0;
  return {
    kind: "github",
    key: `${owner}/${repo}#${number}`,
    number,
    title: short(stringOf(item.title), ISSUE_FIELD_MAX.title),
    ...bodyOf(body),
    url: shortUrl(stringOf(item.html_url)),
    labels,
    state: short(stringOf(item.state), ISSUE_FIELD_MAX.state),
    author: isRecord(item.user) ? shortOrNull(stringOf(item.user.login), ISSUE_FIELD_MAX.person) : null,
    createdAt: isoTime(item.created_at),
    updatedAt: isoTime(item.updated_at),
  };
}

/** Hosts whose URLs are uploaded files or images, besides the instance's own `/user-attachments/` and `/<owner>/<repo>/files/` paths. */
const UPLOAD_HOSTS = new Set(["user-images.githubusercontent.com", "private-user-images.githubusercontent.com"]);

/** Trailing `. , ; : ! ?` taken off an address; one pass back from the end (a pattern anchored at `$` re-reads a long run from each start). */
function withoutTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && ".,;:!?".includes(url.charAt(end - 1))) end -= 1;
  return url.slice(0, end);
}

/**
 * The label of each markdown link `[label](address)` or `![label](address)` whose address is an `http(s)` one, by address, the
 * first label for an address winning. ⚠ LINEAR BY CONSTRUCTION: the text comes from anyone who can comment on an issue, and the
 * pattern this replaces (`!?\[([^\]\n]*)\]\(…`) restarted at every `[` and read to the end of the text each time, so 64 KiB of `[` held the
 * server for ten seconds. Here the next `]` and the next newline are found once for the whole text, a `[` is answered from them in
 * constant time, and what follows a `](` is read once however many `[` lead to it.
 */
export function linkLabels(text: string): Map<string, string> {
  const labels = new Map<string, string>();
  const length = text.length;
  // closeAfter[i]: the index of the first `]` at or after i (length when none); newlineAfter likewise for `\n`.
  const closeAfter = new Int32Array(length + 1);
  const newlineAfter = new Int32Array(length + 1);
  closeAfter[length] = length;
  newlineAfter[length] = length;
  for (let index = length - 1; index >= 0; index -= 1) {
    const char = text.charCodeAt(index);
    closeAfter[index] = char === 93 ? index : closeAfter[index + 1]!;
    newlineAfter[index] = char === 10 ? index : newlineAfter[index + 1]!;
  }
  let tail: { close: number; url: string | null; end: number } | null = null;
  let index = 0;
  while (index < length) {
    if (text.charCodeAt(index) !== 91) {
      index += 1;
      continue;
    }
    const close = closeAfter[index + 1]!;
    // The label runs to the first `]` and holds no newline; a `[` inside it is part of it.
    if (close >= length || newlineAfter[index + 1]! < close || text.charCodeAt(close + 1) !== 40) {
      index += 1;
      continue;
    }
    if (tail === null || tail.close !== close) tail = { close, ...addressAfter(text, close + 2) };
    if (tail.url === null) {
      index += 1;
      continue;
    }
    const label = text.slice(index + 1, close).trim();
    if (label !== "" && !labels.has(tail.url)) labels.set(tail.url, label);
    index = tail.end;
  }
  return labels;
}

/** The address after a `(`: optional white space, an optional `<`, then `http://` or `https://` and the characters up to a space, `)` or `>`. */
function addressAfter(text: string, from: number): { url: string | null; end: number } {
  let at = from;
  while (at < text.length && /\s/.test(text.charAt(at))) at += 1;
  if (text.charAt(at) === "<") at += 1;
  if (!/^https?:\/\//.test(text.slice(at, at + 8))) return { url: null, end: from };
  const start = at;
  at += text.charAt(at + 4) === "s" ? 8 : 7;
  const first = at;
  while (at < text.length && !/[\s)>]/.test(text.charAt(at))) at += 1;
  return at > first ? { url: text.slice(start, at), end: at } : { url: null, end: from };
}

/**
 * The uploaded files linked in a piece of GitHub markup, in order, each once.
 * `origin` is the instance's web origin (`https://github.com`, or a GitHub Enterprise Server's):
 * only links to it, and to GitHub's image hosts, count. A link to anywhere else is a link.
 */
export function attachmentsIn(text: string, origin: string | null, source: "description" | "comment", commentId: string | null): TrackedAttachment[] {
  const labels = linkLabels(text);
  const found: TrackedAttachment[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s)"'<>\]]+/g)) {
    const url = withoutTrailingPunctuation(match[0]);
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
    // The parsed, normalised address, https only; a name is for display and never a path (`cleanName`).
    const ref = safeRef(url);
    if (ref === null) continue;
    found.push({ name: cleanName(labels.get(url) ?? segment), size: null, mediaType: null, ref, source, commentId });
  }
  return found;
}

function loginOf(value: unknown): string | null {
  return isRecord(value) ? shortOrNull(stringOf(value.login), ISSUE_FIELD_MAX.person) : null;
}

/**
 * The web origin of the GitHub a connection reaches, from the connection and never from an address in an answer:
 * the rule is `@pdmux/core`'s, which the issue templates follow too.
 */
export function githubWebOrigin(target: { origin: string }): string {
  return webOriginOf(target.origin);
}

/** An open issue as the list answered with it, and how many comments it said there are. */
interface Listed {
  issue: TrackedIssue;
  commentCount: number | null;
}

const commentCountOf = (item: Record<string, unknown>): number | null => (typeof item.comments === "number" ? item.comments : null);

/** Reads to the end, then gives the last first. */
async function reversed(issues: AsyncIterable<Listed>): Promise<Listed[]> {
  const read: Listed[] = [];
  for await (const issue of issues) read.push(issue);
  return read.reverse();
}

export function githubClient(request: (call: TrackerCall) => Promise<TrackerAnswer>, webOrigin: string | null = null, context: AuthorshipContext = { memory: new TrackerMemory(), connection: "", now: () => Date.now() }): IssueTrackerClient {
  /** The login the connection's credentials belong to. */
  async function ownLogin(): Promise<string> {
    const answer = await request({ method: "GET", path: "/user" });
    const login = loginOf(answer.json);
    if (!login) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not say which account the connection is", "never", answer.status);
    return login;
  }

  const rows = (json: unknown): RawComment[] =>
    (Array.isArray(json) ? json : []).filter(isRecord).map((item) => ({
      id: short(String(item.id ?? ""), ISSUE_FIELD_MAX.id),
      author: loginOf(item.user),
      authorId: loginOf(item.user),
      byApp: isRecord(item.user) && item.user.type === "Bot",
      createdAt: shortOrNull(stringOf(item.created_at), ISSUE_FIELD_MAX.time),
      body: stringOf(item.body),
    }));

  const pathOf = (key: string): string => {
    const parsed = parseIssueKey("github", key);
    if (!parsed || parsed.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", `${cutText(key, 120).text} is not a GitHub issue key (owner/repo#123)`, "never");
    return `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;
  };

  /** Two pages at most: the last holds one comment or more, and the one before it fills up what is looked at. */
  const PAGES_OF_LAST = 2;
  const pagesOf = (total: number): number => Math.min(PAGES_OF_LAST, Math.ceil(total / ISSUE_LAST_COMMENT_LIMITS.looked));
  const whose = authorship(
    {
      whoAmI: ownLogin,
      most: (issue) => (issue.commentCount == null ? PAGES_OF_LAST : pagesOf(issue.commentCount)),
      async newest(issue: IssueToRead, sending): Promise<RawComment[]> {
        const path = pathOf(issue.key);
        let total = issue.commentCount ?? null;
        if (total === null) {
          const read = await request({ method: "GET", path });
          total = isRecord(read.json) ? (commentCountOf(read.json) ?? 0) : 0;
        }
        const size = ISSUE_LAST_COMMENT_LIMITS.looked;
        const last = Math.ceil(total / size);
        const found: RawComment[] = [];
        for (let page = last; page > last - pagesOf(total) && !enoughHeads(found); page--) {
          sending();
          // Oldest first in a page, so the page is turned round.
          found.push(...rows((await request({ method: "GET", path: `${path}/comments?per_page=${size}&page=${page}` })).json).reverse());
        }
        return found;
      },
    },
    context,
  );

  /** The latest `wanted` comments of an issue with `total`, oldest first. */
  async function latestComments(issuePath: string, total: number, wanted: number): Promise<RawComment[]> {
    // Pages of at most `commentPage` comments, so one answer stays well under what a step reads
    // (a comment may be 65,536 characters). Read from the last page back until there are enough.
    const size = Math.min(wanted, ISSUE_GET_LIMITS.commentPage);
    const page = (number: number) => request({ method: "GET", path: `${issuePath}/comments?per_page=${size}&page=${number}` });
    // ⚠ BOUNDED BY WHAT WAS ASKED, NOT BY WHAT THE TRACKER SAYS: its comment count is its own claim, so
    // at most the pages `wanted` needs (and one more, for a count that moved) are read, and an empty page is skipped, within that bound.
    const pages = Math.ceil(wanted / size) + 1;
    let collected: RawComment[] = [];
    for (let number = Math.ceil(total / size), read = 0; number >= 1 && collected.length < wanted && read < pages; number--, read++) {
      const got = rows((await page(number)).json);
      // An empty page is a count that moved (a comment was deleted since): the page before it has the latest ones.
      if (got.length === 0) continue;
      collected = [...got, ...collected];
    }
    return collected.slice(-wanted);
  }

  /**
   * Takes every assignee off the issue and returns its page's URL. ⚠ GITHUB ANSWERS 200 AND CHANGES NOTHING when the
   * credentials may not: the answer's own list is what says it is done.
   */
  async function clearAssignees(issuePath: string, key: string): Promise<string | null> {
    const answer = await request({ method: "PATCH", path: issuePath, body: { assignees: [] }, accept: [422] });
    if (answer.status === 422) throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `GitHub refused to clear the assignees of ${key}${refusal(answer.json) ? `: ${refusal(answer.json)}` : ""}`, "never", 422);
    if (!isRecord(answer.json) || !Array.isArray(answer.json.assignees)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", `GitHub did not say who ${key} is assigned to now`, "never", answer.status);
    if (answer.json.assignees.length > 0) {
      throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `GitHub did not clear the assignees of ${key}: check that the connection's account may change them`, "never", answer.status);
    }
    return stringOf(answer.json.html_url) || null;
  }

  /** The repository a query is about and its conditions on the list of issues, or what is wrong with it. */
  function listOf(query: IssueQuery): { owner: string; repo: string; base: string; filters: string[] } {
    if (!query.project || !GITHUB_REPO_PATTERN.test(query.project)) {
      throw new TrackerFailure("ISSUE_PROJECT_REQUIRED", "A GitHub connection needs project as owner/repo", "never");
    }
    if (query.jql) throw new TrackerFailure("ISSUE_QUERY_UNSUPPORTED", "jql is for a Jira connection; GitHub filters by project, labels and author", "never");
    const [owner = "", repo = ""] = query.project.split("/");
    const states = new Set(query.stages?.map((stage) => {
      if (!stage.github) throw new TrackerFailure("STAGE_NOT_MAPPED", `The stage ${stage.id} has no GitHub state`, "never");
      return stage.github.state;
    }));
    const filters = [
      `state=${states.size > 1 ? "all" : states.has("closed") ? "closed" : "open"}`,
      ...(query.labels.length > 0 ? [`labels=${query.labels.map(encodeURIComponent).join(",")}`] : []),
      ...(query.author ? [`creator=${encodeURIComponent(query.author)}`] : []),
    ];
    return { owner, repo, base: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, filters };
  }

  /** The issues to take, in the order asked, without those passed over. */
  async function* candidates(query: IssueQuery, { limit, passOver }: CandidateOptions, ended: (bound: boolean, filtered: number) => void): AsyncGenerator<TrackedIssue> {
    const listed = open(query, limit, ended);
    for await (const { issue, commentCount } of query.createdAfter && query.order !== "newest" ? await reversed(listed) : listed) {
      const verdict = await passOver({ key: issue.key, createdAt: issue.createdAt, updatedAt: issue.updatedAt, commentCount });
      if (verdict === "stop") return;
      if (!verdict) yield issue;
    }
  }

  /**
   * Open issues, pull requests left out, a page at a time and no more than `limit`, in the order asked. ⚠ WITH `createdAfter` THE
   * NEWEST COME FIRST, whatever the order: GitHub cannot ask by when an issue was made, and with the oldest first 90 open issues
   * from before would hide every later one for good. `since` is about the last change, so it leaves out no later issue; the pages
   * end with the first one that holds an issue from before.
   *
   * An issue the query's own conditions leave out is not one of the `limit`, or a find of one issue would end at the first of
   * them; the pages alone bound how many are looked at.
   */
  async function* open(query: IssueQuery, limit: number, ended: (bound: boolean, filtered: number) => void): AsyncGenerator<Listed> {
    const { owner, repo, base, filters } = listOf(query);
    const params = [
      ...filters,
      "sort=created",
      `direction=${query.order === "newest" || query.createdAfter ? "desc" : "asc"}`,
      `per_page=${PER_PAGE}`,
      ...(query.createdAfter ? [`since=${encodeURIComponent(query.createdAfter.at.toISOString())}`] : []),
    ];
    let looked = 0;
    let filtered = 0;
    for (let page = 1; page <= PAGES; page++) {
      const answer = await request({ method: "GET", path: `${base}/issues?${params.join("&")}&page=${page}` });
      if (!Array.isArray(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with a list of issues", "never", answer.status);
      let before = false;
      for (const item of answer.json) {
        if (!isRecord(item) || "pull_request" in item) continue;
        const issue = issueOf(owner, repo, item);
        before ||= query.createdAfter != null && issue.createdAt !== null && Date.parse(issue.createdAt) < query.createdAfter.at.getTime();
        if (leftOut(item, query)) {
          filtered += 1;
          continue;
        }
        yield { issue, commentCount: commentCountOf(item) };
        if (++looked >= limit) return ended(true, filtered);
      }
      if (before || answer.json.length < PER_PAGE) return ended(false, filtered);
    }
    ended(true, filtered);
  }

  const stages = githubStages(request, webOrigin, (key, change) => client.update(key, change));
  const client: IssueTrackerClient = {
    ...whose,
    stageOf: stages.stageOf,
    moveStage: stages.moveStage,
    async *replies(query, { since }, known) {
      const { base, owner, repo } = listOf(query);
      // The repository feed is newest first, including pull requests. Never follow a link from it.
      const size = ISSUE_GET_LIMITS.commentPage;
      const params = `sort=created&direction=desc&per_page=${size}&since=${encodeURIComponent(since.toISOString())}`;
      const grouped = new Map<string, Map<string, RawComment>>();
      for (let page = 1; page <= 2; page++) {
        const { json } = await request({ method: "GET", path: `${base}/issues/comments?${params}&page=${page}` });
        if (!Array.isArray(json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with comments", "never");
        for (const item of json) {
          if (!isRecord(item)) continue;
          const url = stringOf(item.issue_url);
          const number = URL.canParse(url) ? /\/issues\/(\d+)$/.exec(new URL(url).pathname)?.[1] : undefined;
          if (!number) continue;
          const key = `${owner}/${repo}#${number}`;
          if (!known(key)) continue;
          const comment = rows([item])[0];
          if (!comment) continue;
          const comments = grouped.get(key) ?? new Map<string, RawComment>();
          comments.set(comment.id, comment);
          grouped.set(key, comments);
        }
        if (json.length < size) break;
      }
      for (const [key, comments] of grouped) {
        const read = async (): Promise<TrackedIssue | null> => {
          const { status, json } = await request({ method: "GET", path: pathOf(key), accept: [404] });
          if (status === 404 || !isRecord(json) || "pull_request" in json || leftOut(json, query)) return null;
          const issue = issueOf(owner, repo, json);
          if (issue.key !== key || (query.author && issue.author?.toLowerCase() !== query.author.toLowerCase())) return null;
          const labels = labelNames(json);
          if (query.labels.some((label) => !labels.has(label.toLowerCase()))) return null;
          return issue;
        };
        yield { key, comments: [...comments.values()], read };
      }
    },
    async get(key: string, read: IssueRead): Promise<TrackedIssueDetail> {
      const parsed = parseIssueKey("github", key);
      if (!parsed || parsed.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", `${cutText(key, 120).text} is not a GitHub issue key (owner/repo#123)`, "never");
      const issuePath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;
      const answer = await request({ method: "GET", path: issuePath });
      if (!isRecord(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "GitHub did not answer with an issue", "never", answer.status);
      const item = answer.json;
      const issue = issueOf(parsed.owner, parsed.repo, item);
      const total = typeof item.comments === "number" ? item.comments : 0;
      const raw = read.comments > 0 && total > 0 ? await latestComments(issuePath, total, read.comments) : [];
      const account = (await whose.account()).id;
      const { comments, omitted } = capComments(raw, read.comments, account);
      // The comments that were read say it, unless they are few and all of them apps'.
      const seen = lastCommentOf([...raw].reverse(), account);
      const deeper = seen === null && raw.length > 0 && raw.length < total && read.comments < ISSUE_LAST_COMMENT_LIMITS.looked;
      const lastComment = deeper ? await whose.lastComment({ key, commentCount: total }) : seen;
      const shown = new Set(comments.map((comment) => comment.id));
      const origin = webOrigin;
      const found = read.attachments
        ? [
            ...attachmentsIn(stringOf(item.body), origin, "description", null),
            ...raw.filter((comment) => shown.has(comment.id)).flatMap((comment) => attachmentsIn(comment.body, origin, "comment", comment.id)),
          ]
        : null;
      const capped = found ? capAttachments(found) : null;
      const assignee = loginOf(item.assignee) ?? (Array.isArray(item.assignees) ? loginOf(item.assignees[0]) : null);
      return {
        ...issue,
        ...descriptionOf(stringOf(item.body)),
        // On GitHub the login is both the name and the account.
        authorId: loginOf(item.user),
        assignee,
        assigneeId: assignee,
        connectionAccount: account,
        commentCount: commentCountOf(item),
        comments,
        ...(read.comments > 0 ? { lastComment: lastCommentOutput(lastComment === "unread" ? null : lastComment) } : {}),
        commentsOmitted: omitted,
        attachments: capped?.attachments ?? null,
        attachmentsOmitted: capped?.omitted ?? 0,
      };
    },

    async find(query: IssueQuery, bounded?: (filtered: number) => void): Promise<TrackedIssue | null> {
      const search = { bound: false, filtered: 0 };
      for await (const issue of candidates(query, { limit: 1, passOver: () => false }, (bound, filtered) => Object.assign(search, { bound, filtered }))) return issue;
      if (search.bound && search.filtered > 0) bounded?.(search.filtered);
      return null;
    },

    async recent(query: IssueQuery, window: RecentWindow): Promise<TrackedIssue | null> {
      const { owner, repo, base, filters } = listOf(query);
      return githubRecent({ request, base, filters, issueOf: (item) => issueOf(owner, repo, item) }, query, window);
    },

    candidates(query: IssueQuery, options: CandidateOptions): IssueCandidates {
      const search = { bound: false, filtered: 0 };
      return {
        issues: candidates(query, options, (bound, filtered) => Object.assign(search, { bound, filtered })),
        bounded: () => search.bound,
        filtered: () => search.filtered,
      };
    },

    async update(key: string, change: IssueChange): Promise<IssueUpdateResult> {
      const parsed = parseIssueKey("github", key);
      if (!parsed || parsed.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", `${cutText(key, 120).text} is not a GitHub issue key (owner/repo#123)`, "never");
      if (change.status !== null && !(GITHUB_ISSUE_STATUSES as readonly string[]).includes(change.status)) {
        throw new TrackerFailure("ISSUE_STATUS_INVALID", `A GitHub issue's status is one of ${GITHUB_ISSUE_STATUSES.join(", ")}`, "never");
      }
      const issuePath = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/issues/${parsed.number}`;
      await stages.protect(key, change);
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
      if (change.assignee === ISSUE_ASSIGNEE_NONE) {
        url = (await clearAssignees(issuePath, key)) ?? url;
      } else if (change.assignee != null) {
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
      return { key, url, added: [...change.addLabels], removed, assignee, ...(change.assignee === ISSUE_ASSIGNEE_NONE ? { unassigned: true as const } : {}), status, comment };
    },
  };
  return client;
}
