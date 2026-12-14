/**
 * Jira's REST API, for the `issue.*` nodes. Cloud speaks v3, Data Center v2.
 *
 * - Search: Cloud's `/rest/api/3/search` was removed; `/rest/api/3/search/jql` replaces it
 *   (token paging, no total). Data Center keeps `/rest/api/2/search`.
 *   https://confluence.atlassian.com/display/JIRAKB/Run+JQL+search+query+using+Jira+Cloud+REST+API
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
 * - Labels are added and removed with `update` verbs, without reading them first; Jira
 *   refuses a label holding a space.
 */
import { cutText } from "../common/text-cut";
import { ISSUE_ASSIGNEE_PATTERN, ISSUE_ASSIGNEE_SELF, ISSUE_BODY_MAX, ISSUE_GET_LIMITS, ISSUE_SKIP_LIMITS, JIRA_ISSUE_KEY_PATTERN, type JiraDeployment, type TrackedAttachment, type TrackedIssue, type TrackedIssueDetail } from "@pdmux/core";
import { capAttachments, capComments, descriptionOf, ISSUE_FIELD_MAX, short, shortOrNull, shortUrl, type RawComment } from "./issue-detail";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { adfFromText, textFromAdf, wikiFromText } from "./jira-document";
import { isRecord, refusal, stringOf, TrackerFailure, type IssueCandidates, type IssueChange, type IssueQuery, type IssueRead, type IssueTrackerClient, type IssueUpdateResult, type TrackerAnswer, type TrackerCall } from "./tracker";

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,254}$/;
const FIELDS = ["summary", "description", "labels", "status", "reporter"];
/** Atlassian's API gateway, which a scoped token must use; it is not a page a person opens. */
const GATEWAY_ORIGIN = "https://api.atlassian.com";

/** A JQL string literal. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The JQL `issue.find` sends: every condition joined with AND, open issues only, in the node's order. */
export function jiraQuery(query: IssueQuery, exclude: readonly string[] = []): string {
  const clauses: string[] = [];
  if (query.project) {
    if (!PROJECT_KEY.test(query.project)) throw new TrackerFailure("ISSUE_PROJECT_INVALID", "A Jira project is its key, such as OPS", "never");
    clauses.push(`project = ${quoted(query.project)}`);
  }
  for (const label of query.labels) {
    if (/\s/.test(label)) throw new TrackerFailure("ISSUE_LABEL_INVALID", "A Jira label holds no spaces", "never");
    clauses.push(`labels = ${quoted(label)}`);
  }
  if (query.author) clauses.push(`reporter = ${quoted(query.author)}`);
  clauses.push("statusCategory != Done");
  if (query.jql && query.jql.trim() !== "") clauses.push(`(${query.jql.trim()})`);
  // Keys are matched against the key pattern, so nothing but a key reaches the query.
  if (exclude.length > 0) clauses.push(`key NOT IN (${exclude.join(", ")})`);
  return `${clauses.join(" AND ")} ORDER BY created ${query.order === "newest" ? "DESC" : "ASC"}, key ${query.order === "newest" ? "DESC" : "ASC"}`;
}

export function jiraClient(request: (call: TrackerCall) => Promise<TrackerAnswer>, connection: Pick<ResolvedConnection, "target" | "siteUrl"> & { deployment: JiraDeployment | null }): IssueTrackerClient {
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
      body: cutText(description, ISSUE_BODY_MAX).text,
      bodyTruncated: description.length > ISSUE_BODY_MAX,
      url: browse(key),
      labels: Array.isArray(fields.labels) ? fields.labels.slice(0, ISSUE_FIELD_MAX.labels).filter((label): label is string => typeof label === "string").map((label) => short(label, ISSUE_FIELD_MAX.label)) : [],
      state: isRecord(fields.status) ? short(stringOf(fields.status.name), ISSUE_FIELD_MAX.state) : "",
      author: isRecord(fields.reporter) ? shortOrNull(stringOf(fields.reporter.displayName), ISSUE_FIELD_MAX.person) : null,
    };
  };

  const commentOf = (item: Record<string, unknown>): RawComment => ({
    id: short(String(item.id ?? ""), ISSUE_FIELD_MAX.id),
    author: isRecord(item.author) ? shortOrNull(stringOf(item.author.displayName), ISSUE_FIELD_MAX.person) : null,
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

  async function search(query: IssueQuery, limit: number, exclude: readonly string[]): Promise<TrackedIssue[]> {
    const jql = jiraQuery(query, exclude);
    const answer = cloud
      ? await request({ method: "POST", path: `${api}/search/jql`, body: { jql, maxResults: limit, fields: FIELDS } })
      : await request({ method: "GET", path: `${api}/search?jql=${encodeURIComponent(jql)}&maxResults=${limit}&fields=${FIELDS.join(",")}` });
    if (!isRecord(answer.json) || !Array.isArray(answer.json.issues)) {
      throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with a list of issues", "never", answer.status);
    }
    return answer.json.issues.filter(isRecord).map(issueOf);
  }

  return {
    async get(key: string, read: IssueRead): Promise<TrackedIssueDetail> {
      if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new TrackerFailure("ISSUE_KEY_INVALID", `${key.slice(0, 120)} is not a Jira issue key (ABC-123)`, "never");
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
          const start = raw.length === 0 ? "" : `&startAt=${raw.length}`;
          const listed = await request({ method: "GET", path: `${issuePath}/comment?orderBy=-created&maxResults=${size}${start}` });
          if (!isRecord(listed.json) || !Array.isArray(listed.json.comments)) throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with a list of comments", "never", listed.status);
          const got = listed.json.comments.filter(isRecord).map(commentOf);
          raw = [...raw, ...got];
          total = typeof listed.json.total === "number" ? listed.json.total : total;
          if (got.length < size || (total !== null && raw.length >= total)) break;
        }
        raw = raw.slice(0, read.comments);
      }
      const { comments, omitted } = capComments(raw, read.comments);
      const found = read.attachments && Array.isArray(body.attachment) ? body.attachment.filter(isRecord).map(attachmentOf).filter((entry): entry is TrackedAttachment => entry !== null) : [];
      const capped = read.attachments ? capAttachments(found) : null;
      return {
        ...issue,
        ...descriptionOf(cloud ? textFromAdf(body.description) : stringOf(body.description)),
        assignee: isRecord(body.assignee) ? shortOrNull(stringOf(body.assignee.displayName), ISSUE_FIELD_MAX.person) : null,
        commentCount: total,
        comments,
        commentsOmitted: omitted,
        attachments: capped?.attachments ?? null,
        attachmentsOmitted: capped?.omitted ?? 0,
      };
    },

    async find(query: IssueQuery): Promise<TrackedIssue | null> {
      return (await search(query, 1, []))[0] ?? null;
    },

    candidates(query: IssueQuery, options: { limit: number; exclude: readonly string[] }): IssueCandidates {
      // ⚠ Left out of the query, not read and skipped: a long list of held issues must not use up the few candidates looked at.
      const exclude = options.exclude.filter((key) => JIRA_ISSUE_KEY_PATTERN.test(key)).slice(0, ISSUE_SKIP_LIMITS.excludedKeys);
      return {
        issues: (async function* (): AsyncGenerator<TrackedIssue> {
          yield* await search(query, options.limit, exclude);
        })(),
        leftOut: exclude.length,
      };
    },

    async update(key: string, change: IssueChange): Promise<IssueUpdateResult> {
      if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new TrackerFailure("ISSUE_KEY_INVALID", `${key.slice(0, 120)} is not a Jira issue key (ABC-123)`, "never");
      for (const label of [...change.addLabels, ...change.removeLabels]) {
        if (/\s/.test(label)) throw new TrackerFailure("ISSUE_LABEL_INVALID", "A Jira label holds no spaces", "never");
      }
      const issuePath = `${api}/issue/${encodeURIComponent(key)}`;
      if (change.addLabels.length > 0 || change.removeLabels.length > 0) {
        const labels = [...change.addLabels.map((label) => ({ add: label })), ...change.removeLabels.map((label) => ({ remove: label }))];
        await request({ method: "PUT", path: issuePath, body: { update: { labels } } });
      }
      let assignee: string | null = null;
      if (change.assignee != null) {
        let who = change.assignee;
        if (who === ISSUE_ASSIGNEE_SELF) {
          const me = await request({ method: "GET", path: `${api}/myself` });
          const mine = isRecord(me.json) ? stringOf(cloud ? me.json.accountId : me.json.name) : "";
          if (mine === "") throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not say which account the connection is", "never", me.status);
          who = mine;
        }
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
        const wanted = change.status.trim().toLowerCase();
        const current = await request({ method: "GET", path: `${issuePath}?fields=status` });
        const fields = isRecord(current.json) && isRecord(current.json.fields) ? current.json.fields : {};
        const from = isRecord(fields.status) ? stringOf(fields.status.name) : "";
        if (from.toLowerCase() === wanted) {
          status = { from, to: from, transition: null };
        } else {
          const listed = await request({ method: "GET", path: `${issuePath}/transitions` });
          const transitions = isRecord(listed.json) && Array.isArray(listed.json.transitions) ? listed.json.transitions.filter(isRecord) : [];
          const target = (transition: Record<string, unknown>): string => (isRecord(transition.to) ? stringOf(transition.to.name) : "");
          const chosen =
            transitions.find((transition) => stringOf(transition.name).toLowerCase() === wanted) ??
            transitions.find((transition) => target(transition).toLowerCase() === wanted);
          if (!chosen) {
            const offered = transitions.slice(0, 10).map((transition) => `${stringOf(transition.name)} → ${target(transition)}`).join(", ");
            throw new TrackerFailure("ISSUE_TRANSITION_NOT_FOUND", `${key} in ${from || "its status"} has no transition named or leading to ${change.status}${offered ? `; it offers ${offered}` : ""}`, "never");
          }
          await request({ method: "POST", path: `${issuePath}/transitions`, body: { transition: { id: stringOf(chosen.id) } } });
          status = { from: from || null, to: target(chosen) || change.status, transition: stringOf(chosen.name) || null };
        }
      }
      let comment: IssueUpdateResult["comment"] = null;
      if (change.comment !== null && change.comment.trim() !== "") {
        const body = cloud ? adfFromText(change.comment) : wikiFromText(change.comment);
        const answer = await request({ method: "POST", path: `${issuePath}/comment`, body: { body } });
        const id = isRecord(answer.json) ? String(answer.json.id ?? "") : "";
        const page = browse(key);
        comment = { id, url: page && id ? `${page}?focusedCommentId=${encodeURIComponent(id)}` : null };
      }
      return { key, url: browse(key), added: [...change.addLabels], removed: [...change.removeLabels], assignee, status, comment };
    },
  };
}
