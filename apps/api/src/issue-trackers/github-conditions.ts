/**
 * The conditions of `issue.find` GitHub cannot be asked for. Its list of issues takes labels an issue has and one creator, not
 * a label it must not have nor "a member of the organization", so both are read off each issue it answers with.
 * https://docs.github.com/en/rest/issues/issues#list-repository-issues
 *
 * ⚠ ON THE ITEM AS GITHUB SENT IT, not on a `TrackedIssue`: that one does not say what the author is to the repository, and its
 * labels are bounded for a step's output.
 */
import { GITHUB_MEMBER_ASSOCIATIONS } from "@pdmux/core";
import { isRecord, stringOf, type IssueQuery } from "./tracker";

/** An issue's labels in lower case: GitHub compares them without case. */
export function labelNames(item: Record<string, unknown>): Set<string> {
  const labels = Array.isArray(item.labels) ? item.labels : [];
  return new Set(labels.map((label) => (isRecord(label) ? stringOf(label.name) : stringOf(label)).toLowerCase()));
}

/** Whether `withoutLabels` or `fromMembers` leaves the issue out. An issue GitHub says nothing about the author of is not a member's. */
export function leftOut(item: Record<string, unknown>, query: Pick<IssueQuery, "withoutLabels" | "fromMembers">): boolean {
  if (query.fromMembers === true && !(GITHUB_MEMBER_ASSOCIATIONS as readonly string[]).includes(stringOf(item.author_association))) return true;
  if (!query.withoutLabels?.length) return false;
  const has = labelNames(item);
  return query.withoutLabels.some((label) => has.has(label.toLowerCase()));
}
