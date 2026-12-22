/**
 * Jira's REST API, for the `issue.*` nodes. Cloud speaks v3, Data Center v2.
 *
 * - Search: Cloud's `/rest/api/3/search` was removed; `/rest/api/3/search/jql` replaces it
 *   (token paging, no total). Data Center keeps `/rest/api/2/search`.
 *   https://confluence.atlassian.com/display/JIRAKB/Run+JQL+search+query+using+Jira+Cloud+REST+API
 * - `issue.find` with a `skip` block asks for the matches' keys and times first, then reads the issue it
 *   takes: what to pass over is decided here, never written into the query (`CandidateOptions.passOver`).
 * - A Cloud comment or description is an Atlassian Document; Data Center takes wiki text
 *   (`jira-document.ts`).
 * - A status is changed by a transition, whose id depends on the issue's workflow and its
 *   current status. There is no lookup by name, so the issue's transitions are read and
 *   matched by the transition's name or the status it leads to. An issue already in the
 *   status asked for is left alone, so a retried step does not fail on its own work.
 * - `issue.get`: the latest comments are read from the comment list, newest first
 *   (`orderBy=-created`), and put oldest first. Attachments are the issue's own `attachment`
 *   field; each one's `content` URL is the reference to download with later.
 * - Assignee: Cloud takes an account id (`{ accountId }`), Data Center a user name
 *   (`{ name }`), through `PUT /issue/{key}/assignee`; `@me` is read from `/myself`.
 * - Measured on a Jira Cloud sandbox (2026-12-14, read-only apart from one assignee set and
 *   restored): the issue GET (`fields=` list above), the comment list with `orderBy=-created`
 *   (`created` is `2026-12-10T10:00:00.000+0000`), `/myself` (`accountId`) and
 *   `PUT /issue/{key}/assignee` with `{ accountId }` (204, no body; `null` unassigns) answer as
 *   the fixtures do. NOT measured: an attachment entry (the sandbox has none), more than one
 *   comment, and Data Center.
 * - Who wrote a comment: Cloud's author has `accountId` and `accountType` (`atlassian`, `app`, `customer`, `unknown`; `app` is a
 *   Connect or OAuth app), read from Atlassian's API description on 2026-12-20 and not from a live Jira. Data Center's author
 *   has `name` and says nothing of apps.
 *   https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/
 * - Labels are added and removed with `update` verbs, without reading them first; Jira
 *   refuses a label holding a space.
 */
import { type IssueStage, ISSUE_ASSIGNEE_NONE, ISSUE_ASSIGNEE_PATTERN, ISSUE_ASSIGNEE_SELF, ISSUE_GET_LIMITS, ISSUE_LAST_COMMENT_LIMITS, ISSUE_SKIP_LIMITS, JIRA_ISSUE_KEY_PATTERN, type JiraDeployment, type TrackedAttachment, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import { authorship, lastCommentOf, lastCommentOutput, newestFirst, TrackerMemory, type AuthorshipContext } from "./comment-author";
import { bodyOf, capAttachments, capComments, descriptionOf, isoTime, ISSUE_FIELD_MAX, short, shortOrNull, shortUrl, type RawComment } from "./issue-detail";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { adfFromText, textFromAdf, wikiFromText } from "./jira-document";
import { allowMove, invalidAnswer, requireStage, StageGuard } from "./stage-guards";
import { applyTransition, planTransition, statusOf, type JiraStatus, type JiraTransition } from "./jira-transitions";
import { type IssueStageSnapshot, isRecord, refusal, stringOf, TrackerFailure, type CandidateOptions, type IssueCandidates, type IssueChange, type IssueQuery, type IssueRead, type IssueTrackerClient, type IssueUpdateResult, type RecentWindow, type TrackerAnswer, type TrackerCall } from "./tracker";

export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,254}$/;
const FIELDS = ["summary", "description", "labels", "status", "reporter", "created", "updated"];
/** Atlassian's API gateway, which a scoped token must use; it is not a page a person opens. */
const GATEWAY_ORIGIN = "https://api.atlassian.com";

/** Keys asked for in one page of the list. */
const LIST_PAGE = 100;

/** A JQL string literal. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * A time so many minutes ago, as JQL writes it: relative, so it means the same in whatever time zone Jira reads the query.
 * Past a day it is in days, and always the next whole one: the caller looks at each issue's own time after it.
 */
function ago(minutes: number): string {
  return minutes <= 1_440 ? `"-${minutes}m"` : `"-${Math.ceil(minutes / 1_440) + 1}d"`;
}

/** A label as a JQL string; Jira's hold no spaces. */
function quotedLabel(label: string): string {
  if (/\s/.test(label)) throw new TrackerFailure("ISSUE_LABEL_INVALID", "A Jira label holds no spaces", "never");
  return quoted(label);
}

/** The JQL `issue.find` sends: every condition joined with AND, selected stages or open issues, in the node's order. */
export function jiraQuery(query: IssueQuery, recent: RecentWindow | null = null, updatedMinutes?: number): string {
  const clauses: string[] = [];
  if (query.fromMembers === true) {
    throw new TrackerFailure("ISSUE_QUERY_UNSUPPORTED", 'fromMembers is for a GitHub connection: Jira does not say who belongs to an organization. Name one reporter in author, or a group in jql: reporter in membersOf("group-name")', "never");
  }
  if (query.project) {
    if (!PROJECT_KEY.test(query.project)) throw new TrackerFailure("ISSUE_PROJECT_INVALID", "A Jira project is its key, such as OPS", "never");
    clauses.push(`project = ${quoted(query.project)}`);
  }
  for (const label of query.labels) clauses.push(`labels = ${quotedLabel(label)}`);
  // ⚠ `labels not in ("x")` ALONE LEAVES OUT EVERY ISSUE WITHOUT A LABEL: "The NOT IN operator will not match a field that has no value".
  // https://support.atlassian.com/jira-software-cloud/docs/jql-operators/ and, for labels, .../jql-fields/
  if (query.withoutLabels?.length) clauses.push(`(labels is EMPTY OR labels not in (${query.withoutLabels.map(quotedLabel).join(", ")}))`);
  if (query.author) clauses.push(`reporter = ${quoted(query.author)}`);
  if (query.stages?.length) {
    const ids = query.stages.flatMap((stage) => {
      if (!stage.jira?.statuses.length || stage.jira.statuses.some((id) => !/^\d{1,32}$/.test(id))) {
        throw new TrackerFailure("STAGE_NOT_MAPPED", `The stage ${stage.id} has no Jira status`, "never");
      }
      return stage.jira.statuses;
    });
    clauses.push(`status in (${ids.join(", ")})`);
  } else clauses.push("statusCategory != Done");
  if (query.jql && query.jql.trim() !== "") clauses.push(`(${query.jql.trim()})`);
  if (query.createdAfter) clauses.push(`created >= ${ago(query.createdAfter.minutesAgo)}`);
  if (recent) clauses.push(`(created >= "-${recent.minutes}m" OR status CHANGED AFTER "-${recent.minutes}m")`);
  if (updatedMinutes !== undefined) return `${clauses.join(" AND ")} AND updated >= ${ago(updatedMinutes)} ORDER BY updated DESC, key DESC`;
  return `${clauses.join(" AND ")} ORDER BY created ${query.order === "newest" ? "DESC" : "ASC"}, key ${query.order === "newest" ? "DESC" : "ASC"}`;
}

export function jiraClient(request: (call: TrackerCall) => Promise<TrackerAnswer>, connection: Pick<ResolvedConnection, "target" | "siteUrl"> & { deployment: JiraDeployment | null }, context: AuthorshipContext = { memory: new TrackerMemory(), connection: "", now: () => Date.now() }): IssueTrackerClient {
  const cloud = connection.deployment !== "datacenter";
  const api = `/rest/api/${cloud ? 3 : 2}`;
  const site = connection.siteUrl ?? (connection.target.origin === GATEWAY_ORIGIN ? null : `${connection.target.origin}${connection.target.basePath}`);
  const browse = (key: string): string | null => (site ? shortUrl(`${site}/browse/${encodeURIComponent(key)}`) : null);
  // Attachment addresses are the connection's own: its API origin or its site, never another host an answer names.
  const ownOrigins = new Set([connection.target.origin, ...(site ? [new URL(site).origin] : [])]);

  const issueOf = (item: Record<string, unknown>): TrackedIssue => {
    const fields = isRecord(item.fields) ? item.fields : {};
    const description = cloud ? textFromAdf(fields.description) : stringOf(fields.description);
    const key = stringOf(item.key);
    return {
      kind: "jira",
      key,
      number: null,
      title: short(stringOf(fields.summary), ISSUE_FIELD_MAX.title),
      ...bodyOf(description),
      url: browse(key),
      labels: Array.isArray(fields.labels) ? fields.labels.slice(0, ISSUE_FIELD_MAX.labels).filter((label): label is string => typeof label === "string").map((label) => short(label, ISSUE_FIELD_MAX.label)) : [],
      state: isRecord(fields.status) ? short(stringOf(fields.status.name), ISSUE_FIELD_MAX.state) : "",
      author: isRecord(fields.reporter) ? shortOrNull(stringOf(fields.reporter.displayName), ISSUE_FIELD_MAX.person) : null,
      createdAt: isoTime(fields.created),
      updatedAt: isoTime(fields.updated),
    };
  };

  /** The account a person in an answer is: what an assignment takes, and what `/myself` says of the connection's own. */
  const accountIdOf = (person: unknown): string | null => (isRecord(person) ? shortOrNull(stringOf(cloud ? person.accountId : person.name), ISSUE_FIELD_MAX.person) : null);

  const commentOf = (item: Record<string, unknown>): RawComment => ({
    id: short(String(item.id ?? ""), ISSUE_FIELD_MAX.id),
    author: isRecord(item.author) ? shortOrNull(stringOf(item.author.displayName), ISSUE_FIELD_MAX.person) : null,
    authorId: accountIdOf(item.author),
    byApp: isRecord(item.author) && item.author.accountType === "app",
    createdAt: shortOrNull(stringOf(item.created), ISSUE_FIELD_MAX.time),
    body: cloud ? textFromAdf(item.body) : stringOf(item.body),
  });

  const attachmentOf = (item: Record<string, unknown>): TrackedAttachment | null => {
    const ref = stringOf(item.content);
    let origin = "";
    try {
      origin = new URL(ref).origin;
    } catch {
      return null;
    }
    if (!ownOrigins.has(origin)) return null;
    return {
      name: stringOf(item.filename) || ref.split("/").pop() || "attachment",
      size: typeof item.size === "number" ? item.size : null,
      mediaType: stringOf(item.mimeType) || null,
      ref,
      source: "issue",
      commentId: null,
    };
  };

  /** The account the connection's credentials belong to. */
  async function ownAccount(): Promise<string> {
    const me = await request({ method: "GET", path: `${api}/myself` });
    const mine = accountIdOf(me.json);
    if (mine === null) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not say which account the connection is", "never", me.status);
    return mine;
  }

  /** A page of an issue's comments, newest first, and how many Jira says there are. */
  async function commentPage(issuePath: string, size: number, from: number): Promise<{ comments: RawComment[]; total: number | null }> {
    const listed = await request({ method: "GET", path: `${issuePath}/comment?orderBy=-created&maxResults=${size}${from === 0 ? "" : `&startAt=${from}`}` });
    if (!isRecord(listed.json) || !Array.isArray(listed.json.comments)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with a list of comments", "never", listed.status);
    return { comments: newestFirst(listed.json.comments.filter(isRecord).map(commentOf)), total: typeof listed.json.total === "number" ? listed.json.total : null };
  }

  const whose = authorship(
    {
      whoAmI: ownAccount,
      most: () => 1,
      async newest(issue, sending): Promise<RawComment[]> {
        if (!JIRA_ISSUE_KEY_PATTERN.test(issue.key)) throw new TrackerFailure("ISSUE_KEY_INVALID", `${short(issue.key, 120)} is not a Jira issue key (ABC-123)`, "never");
        sending();
        return (await commentPage(`${api}/issue/${encodeURIComponent(issue.key)}`, ISSUE_LAST_COMMENT_LIMITS.looked, 0)).comments;
      },
    },
    context,
  );

  async function search(jql: string, limit: number, fields: readonly string[], page: Record<string, string | number> = {}): Promise<{ issues: Record<string, unknown>[]; answer: Record<string, unknown> }> {
    const more = Object.entries(page).map(([name, value]) => `&${name}=${encodeURIComponent(value)}`).join("");
    const answer = cloud
      ? await request({ method: "POST", path: `${api}/search/jql`, body: { jql, maxResults: limit, fields, ...page } })
      : await request({ method: "GET", path: `${api}/search?jql=${encodeURIComponent(jql)}&maxResults=${limit}&fields=${fields.join(",")}${more}` });
    if (!isRecord(answer.json) || !Array.isArray(answer.json.issues)) {
      throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with a list of issues", "never", answer.status);
    }
    return { issues: answer.json.issues.filter(isRecord), answer: answer.json };
  }

  /** Leaves the issue with no assignee, and reads it back. Not `-1`: that is the project's default assignee, not nobody. */
  async function clearAssignee(issuePath: string, key: string): Promise<void> {
    const allowed = "check that its project allows issues without an assignee";
    const answer = await request({ method: "PUT", path: `${issuePath}/assignee`, body: cloud ? { accountId: null } : { name: null }, accept: [400] });
    if (answer.status === 400) throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `Jira refused to clear the assignee of ${key}; ${allowed}${refusal(answer.json) ? `: ${refusal(answer.json)}` : ""}`, "never", 400);
    const read = await request({ method: "GET", path: `${issuePath}?fields=assignee` });
    const now = isRecord(read.json) && isRecord(read.json.fields) ? read.json.fields.assignee : undefined;
    if (now === null) return;
    // ⚠ NOT SAID IS NOT NOBODY: only a null is an issue without an assignee.
    if (!isRecord(now)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", `Jira did not say who ${key} is assigned to now`, "never", read.status);
    throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `Jira did not clear the assignee of ${key}; ${allowed}`, "never", read.status);
  }

  /** Lists the matches' keys and times, and reads each issue the caller does not pass over when it comes to it. */
  async function* candidates(query: IssueQuery, options: CandidateOptions, ended: (bound: boolean) => void): AsyncGenerator<TrackedIssue> {
    const jql = jiraQuery(query);
    let offered = 0;
    let listed = 0;
    let page: Record<string, string | number> | null = {};
    while (page !== null && listed < ISSUE_SKIP_LIMITS.listedKeys) {
      const { issues, answer } = await search(jql, Math.min(LIST_PAGE, ISSUE_SKIP_LIMITS.listedKeys - listed), ["created", "updated"], page);
      for (const [index, item] of issues.entries()) {
        if (listed >= ISSUE_SKIP_LIMITS.listedKeys) return ended(true);
        listed += 1;
        const key = stringOf(item.key);
        const fields = isRecord(item.fields) ? item.fields : {};
        if (!JIRA_ISSUE_KEY_PATTERN.test(key)) continue;
        const verdict = await options.passOver({ key, createdAt: isoTime(fields.created), updatedAt: isoTime(fields.updated) });
        if (verdict === "stop") return;
        if (verdict) continue;
        const read = await request({ method: "GET", path: `${api}/issue/${encodeURIComponent(key)}?fields=${FIELDS.join(",")}`, accept: [404] });
        // Deleted since it was listed.
        if (read.status === 404 || !isRecord(read.json)) continue;
        yield issueOf({ ...read.json, key });
        if (++offered >= options.limit) {
          const anotherPage = cloud ? Boolean(answer.nextPageToken) : typeof answer.total === "number" && listed < answer.total;
          return ended(index + 1 < issues.length || anotherPage);
        }
      }
      // Cloud hands out a token while there is more; Data Center counts from a start. Either may answer with fewer than asked.
      const token = stringOf(answer.nextPageToken);
      if (issues.length === 0) page = null;
      else if (cloud) page = token === "" ? null : { nextPageToken: token };
      else page = typeof answer.total === "number" && listed < answer.total ? { startAt: listed } : null;
    }
    ended(page !== null);
  }

  const guard = new StageGuard();
  async function readStage(key: string, stages: readonly IssueStage[]): Promise<{ snapshot: IssueStageSnapshot; current: JiraStatus; path: string }> {
    if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new TrackerFailure("ISSUE_KEY_INVALID", "Use a Jira issue key (ABC-123)", "never");
    const path = `${api}/issue/${encodeURIComponent(key)}`;
    const { json } = await request({ method: "GET", path: `${path}?fields=status,assignee,updated` });
    if (!isRecord(json) || !isRecord(json.fields)) invalidAnswer("Jira did not return an issue");
    if (json.key && json.key !== key) throw new TrackerFailure("ISSUE_ELSEWHERE", "This Jira issue has a different key now", "never");
    const current = statusOf(json);
    const assigneeId = accountIdOf(json.fields.assignee);
    if (!current.id || (!assigneeId && json.fields.assignee !== null)) invalidAnswer("Jira did not identify the status or assignee");
    const stage = stages.find((entry) => entry.jira?.statuses.includes(current.id))?.id ?? null;
    return { path, current, snapshot: { stage, assigneeId, url: browse(key), updatedAt: isoTime(json.fields.updated) } };
  }

  const client: IssueTrackerClient = {
    ...whose,
    async *replies(query, { minutes }, known) {
      const jql = jiraQuery(query, null, minutes);
      const { issues } = await search(jql, ISSUE_LAST_COMMENT_LIMITS.reads, FIELDS);
      for (const item of issues) {
        const issue = issueOf(item);
        if (!JIRA_ISSUE_KEY_PATTERN.test(issue.key) || !known(issue.key, issue.updatedAt)) continue;
        const { comments } = await commentPage(`${api}/issue/${encodeURIComponent(issue.key)}`, ISSUE_GET_LIMITS.commentPage, 0);
        yield { key: issue.key, comments, read: async () => issue };
      }
    },
    async stageOf(key, stages): Promise<IssueStageSnapshot> {
      return guard.remember(key, (await readStage(key, stages)).snapshot);
    },

    async moveStage(key, stages, to, assignee, comment): Promise<IssueUpdateResult> {
      const target = requireStage(stages, to, "jira");
      const { snapshot, current, path } = await readStage(key, stages);
      guard.check(key, snapshot);
      allowMove(stages.find((stage) => stage.id === snapshot.stage));
      const plan = await planTransition(request, path, key, current, stages, target.jira!.statuses);
      await applyTransition(request, path, plan);
      // An unreachable or refused transition must not reassign the issue or leave a comment.
      try {
        const result = await client.update(key, { addLabels: [], removeLabels: [], status: null, assignee, comment });
        return { ...result, status: plan.status };
      } catch (error) {
        if (plan.id === null) throw error;
        if (error instanceof TrackerFailure) throw new TrackerFailure(error.code, error.message, "never", error.status, to);
        throw new TrackerFailure("ISSUE_UNCONFIRMED", "The status changed but the rest of the move was not confirmed", "never", null, to);
      }
    },

    async get(key: string, read: IssueRead): Promise<TrackedIssueDetail> {
      if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new TrackerFailure("ISSUE_KEY_INVALID", `${short(key, 120)} is not a Jira issue key (ABC-123)`, "never");
      const issuePath = `${api}/issue/${encodeURIComponent(key)}`;
      const fields = [...FIELDS, "assignee", ...(read.attachments ? ["attachment"] : [])];
      const answer = await request({ method: "GET", path: `${issuePath}?fields=${fields.join(",")}` });
      if (!isRecord(answer.json)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with an issue", "never", answer.status);
      const item = answer.json;
      const issue = issueOf({ ...item, key: stringOf(item.key) || key });
      const body = isRecord(item.fields) ? item.fields : {};
      let raw: RawComment[] = [];
      let total: number | null = null;
      if (read.comments > 0) {
        // Newest first, in pages of at most `commentPage`: a Cloud comment is a document several
        // times the size of its text, and one answer must stay well under what a step reads.
        const size = Math.min(read.comments, ISSUE_GET_LIMITS.commentPage);
        while (raw.length < read.comments) {
          const { comments: got, total: said } = await commentPage(issuePath, size, raw.length);
          raw = newestFirst([...raw, ...got]);
          total = said ?? total;
          if (got.length < size || (total !== null && raw.length >= total)) break;
        }
        raw = raw.slice(0, read.comments);
      }
      const account = (await whose.account()).id;
      const { comments, omitted } = capComments(raw, read.comments, account);
      // The comments that were read say it, unless they are few and all of them apps'.
      const seen = lastCommentOf(raw, account);
      const deeper = seen === null && raw.length > 0 && (total === null || raw.length < total) && read.comments < ISSUE_LAST_COMMENT_LIMITS.looked;
      const lastComment = deeper ? await whose.lastComment({ key }) : seen;
      const found = read.attachments && Array.isArray(body.attachment) ? body.attachment.filter(isRecord).map(attachmentOf).filter((entry): entry is TrackedAttachment => entry !== null) : [];
      const capped = read.attachments ? capAttachments(found) : null;
      return {
        ...issue,
        ...descriptionOf(cloud ? textFromAdf(body.description) : stringOf(body.description)),
        authorId: accountIdOf(body.reporter),
        assignee: isRecord(body.assignee) ? shortOrNull(stringOf(body.assignee.displayName), ISSUE_FIELD_MAX.person) : null,
        assigneeId: accountIdOf(body.assignee),
        connectionAccount: account,
        commentCount: total,
        comments,
        ...(read.comments > 0 ? { lastComment: lastCommentOutput(lastComment === "unread" ? null : lastComment) } : {}),
        commentsOmitted: omitted,
        attachments: capped?.attachments ?? null,
        attachmentsOmitted: capped?.omitted ?? 0,
      };
    },

    async find(query: IssueQuery): Promise<TrackedIssue | null> {
      const found = (await search(jiraQuery(query), 1, FIELDS)).issues[0];
      return found ? issueOf(found) : null;
    },

    async recent(query: IssueQuery, window: RecentWindow): Promise<TrackedIssue | null> {
      const found = (await search(jiraQuery(query, window), 1, FIELDS)).issues[0];
      return found ? issueOf(found) : null;
    },

    candidates(query: IssueQuery, options: CandidateOptions): IssueCandidates {
      let bound = false;
      return { issues: candidates(query, options, (reached) => (bound = reached)), bounded: () => bound, filtered: () => 0 };
    },

    async update(key: string, change: IssueChange): Promise<IssueUpdateResult> {
      if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new TrackerFailure("ISSUE_KEY_INVALID", `${short(key, 120)} is not a Jira issue key (ABC-123)`, "never");
      for (const label of [...change.addLabels, ...change.removeLabels]) {
        if (/\s/.test(label)) throw new TrackerFailure("ISSUE_LABEL_INVALID", "A Jira label holds no spaces", "never");
      }
      const issuePath = `${api}/issue/${encodeURIComponent(key)}`;
      const planFor = async (name: string): Promise<JiraTransition> => {
        const current = await request({ method: "GET", path: `${issuePath}?fields=status` });
        return planTransition(request, issuePath, key, statusOf(current.json), change.stages ?? [], name);
      };
      // Resolve protected destinations before labels, assignment or comment can be sent.
      const checked = change.stages?.length && change.status !== null ? await planFor(change.status) : null;
      if (change.addLabels.length > 0 || change.removeLabels.length > 0) {
        const labels = [...change.addLabels.map((label) => ({ add: label })), ...change.removeLabels.map((label) => ({ remove: label }))];
        await request({ method: "PUT", path: issuePath, body: { update: { labels } } });
      }
      let assignee: string | null = null;
      if (change.assignee === ISSUE_ASSIGNEE_NONE) {
        await clearAssignee(issuePath, key);
      } else if (change.assignee != null) {
        let who = change.assignee;
        if (who === ISSUE_ASSIGNEE_SELF) who = await ownAccount();
        if (!ISSUE_ASSIGNEE_PATTERN.test(who)) throw new TrackerFailure("ISSUE_ASSIGNEE_INVALID", `An assignee is a Jira ${cloud ? "account id" : "user name"} or @me`, "never");
        const answer = await request({ method: "PUT", path: `${issuePath}/assignee`, body: cloud ? { accountId: who } : { name: who }, accept: [400] });
        if (answer.status === 400) {
          throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `Jira refused ${who} as the assignee${refusal(answer.json) ? `: ${refusal(answer.json)}` : ""}`, "never", 400);
        }
        // ⚠ A 204 SAYS JIRA ACCEPTED THE REQUEST, NOT WHO THE ISSUE IS ASSIGNED TO: read it back, as for GitHub, which drops a login it cannot assign without saying so.
        const read = await request({ method: "GET", path: `${issuePath}?fields=assignee` });
        const now = isRecord(read.json) && isRecord(read.json.fields) && isRecord(read.json.fields.assignee) ? stringOf(cloud ? read.json.fields.assignee.accountId : read.json.fields.assignee.name) : "";
        if (now !== who) throw new TrackerFailure("ISSUE_ASSIGNEE_REFUSED", `Jira did not assign ${who}: the issue's assignee is ${now === "" ? "nobody" : "someone else"}`, "never");
        assignee = who;
      }
      let status: IssueUpdateResult["status"] = null;
      if (change.status !== null) {
        const plan = checked ?? await planFor(change.status);
        await applyTransition(request, issuePath, plan);
        status = plan.status;
      }
      let comment: IssueUpdateResult["comment"] = null;
      if (change.comment !== null && change.comment.trim() !== "") {
        const body = cloud ? adfFromText(change.comment) : wikiFromText(change.comment);
        const answer = await request({ method: "POST", path: `${issuePath}/comment`, body: { body } });
        const id = isRecord(answer.json) ? String(answer.json.id ?? "") : "";
        const page = browse(key);
        comment = { id, url: page && id ? `${page}?focusedCommentId=${encodeURIComponent(id)}` : null };
      }
      return { key, url: browse(key), added: [...change.addLabels], removed: [...change.removeLabels], assignee, ...(change.assignee === ISSUE_ASSIGNEE_NONE ? { unassigned: true as const } : {}), status, comment };
    },
  };
  return client;
}
