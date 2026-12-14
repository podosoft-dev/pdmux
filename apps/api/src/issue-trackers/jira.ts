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
 * - Labels are added and removed with `update` verbs, without reading them first; Jira
 *   refuses a label holding a space.
 */
import { cutText } from "../common/text-cut";
import { ISSUE_BODY_MAX, JIRA_ISSUE_KEY_PATTERN, type JiraDeployment, type TrackedIssue } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { adfFromText, textFromAdf, wikiFromText } from "./jira-document";
import { isRecord, stringOf, TrackerFailure, type IssueChange, type IssueQuery, type IssueTrackerClient, type IssueUpdateResult, type TrackerAnswer, type TrackerCall } from "./tracker";

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,254}$/;
const FIELDS = ["summary", "description", "labels", "status", "reporter"];
/** Atlassian's API gateway, which a scoped token must use; it is not a page a person opens. */
const GATEWAY_ORIGIN = "https://api.atlassian.com";

/** A JQL string literal. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The JQL `issue.find` sends: every condition joined with AND, open issues only, in the node's order. */
export function jiraQuery(query: IssueQuery): string {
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
  return `${clauses.join(" AND ")} ORDER BY created ${query.order === "newest" ? "DESC" : "ASC"}, key ${query.order === "newest" ? "DESC" : "ASC"}`;
}

export function jiraClient(request: (call: TrackerCall) => Promise<TrackerAnswer>, connection: Pick<ResolvedConnection, "target" | "siteUrl"> & { deployment: JiraDeployment | null }): IssueTrackerClient {
  const cloud = connection.deployment !== "datacenter";
  const api = `/rest/api/${cloud ? 3 : 2}`;
  const site = connection.siteUrl ?? (connection.target.origin === GATEWAY_ORIGIN ? null : `${connection.target.origin}${connection.target.basePath}`);
  const browse = (key: string): string | null => (site ? `${site}/browse/${encodeURIComponent(key)}` : null);

  const issueOf = (item: Record<string, unknown>): TrackedIssue => {
    const fields = isRecord(item.fields) ? item.fields : {};
    const description = cloud ? textFromAdf(fields.description) : stringOf(fields.description);
    const key = stringOf(item.key);
    return {
      kind: "jira",
      key,
      number: null,
      title: stringOf(fields.summary),
      body: cutText(description, ISSUE_BODY_MAX).text,
      bodyTruncated: description.length > ISSUE_BODY_MAX,
      url: browse(key),
      labels: Array.isArray(fields.labels) ? fields.labels.filter((label): label is string => typeof label === "string") : [],
      state: isRecord(fields.status) ? stringOf(fields.status.name) : "",
      author: isRecord(fields.reporter) ? stringOf(fields.reporter.displayName) || null : null,
    };
  };

  return {
    async find(query: IssueQuery): Promise<TrackedIssue | null> {
      const jql = jiraQuery(query);
      const answer = cloud
        ? await request({ method: "POST", path: `${api}/search/jql`, body: { jql, maxResults: 1, fields: FIELDS } })
        : await request({ method: "GET", path: `${api}/search?jql=${encodeURIComponent(jql)}&maxResults=1&fields=${FIELDS.join(",")}` });
      if (!isRecord(answer.json) || !Array.isArray(answer.json.issues)) {
        throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", "Jira did not answer with a list of issues", "never", answer.status);
      }
      const first: unknown = answer.json.issues[0];
      return isRecord(first) ? issueOf(first) : null;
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
      return { key, url: browse(key), added: [...change.addLabels], removed: [...change.removeLabels], status, comment };
    },
  };
}
