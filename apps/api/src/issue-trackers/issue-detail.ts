/**
 * What `issue.get` shares between trackers: the caps on what it returns, and the one place
 * they are applied, so GitHub and Jira cannot cut differently.
 *
 * ⚠ EVERYTHING HERE IS THE TRACKER'S OWN TEXT and may hold a secret. Nothing in this file
 * logs, audits or announces any of it; the engine keeps it on the step.
 */
import { ISSUE_GET_LIMITS, type TrackedAttachment, type TrackedComment } from "@pdmux/core";

/** A comment as a tracker client read it, before any cap. */
export interface RawComment {
  id: string;
  author: string | null;
  createdAt: string | null;
  body: string;
}

export function cut(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

export function descriptionOf(text: string): { body: string; bodyTruncated: boolean } {
  const { text: body, truncated } = cut(text, ISSUE_GET_LIMITS.description);
  return { body, bodyTruncated: truncated };
}

/**
 * The comments to return, oldest first, from the latest ones a tracker gave (any order).
 * Each body is cut; when all of them together are still too much, the oldest are left out
 * first, because the latest is what a workflow acts on.
 */
export function capComments(raw: RawComment[], wanted: number): { comments: TrackedComment[]; omitted: number } {
  // Newest first by time; comments made in the same second keep the order the tracker gave them.
  const newestFirst = raw
    .map((comment, index) => ({ comment, index, time: Date.parse(comment.createdAt ?? "") || 0 }))
    .sort((a, b) => b.time - a.time || b.index - a.index)
    .slice(0, wanted)
    .map((entry) => entry.comment);
  const kept: TrackedComment[] = [];
  let used = 0;
  let omitted = 0;
  for (const comment of newestFirst) {
    const body = cut(comment.body, ISSUE_GET_LIMITS.commentBody);
    if (used + body.text.length > ISSUE_GET_LIMITS.commentsTotal) {
      omitted++;
      continue;
    }
    used += body.text.length;
    kept.push({ id: comment.id, author: comment.author, createdAt: comment.createdAt, body: body.text, bodyTruncated: body.truncated });
  }
  return { comments: kept.reverse(), omitted };
}

export function capAttachments(list: TrackedAttachment[]): { attachments: TrackedAttachment[]; omitted: number } {
  const seen = new Set<string>();
  const unique = list.filter((item) => {
    if (seen.has(item.ref)) return false;
    seen.add(item.ref);
    return true;
  });
  // A reference cut short would download nothing, so one that is too long is left out and counted.
  const usable = unique.filter((item) => item.ref.length <= ISSUE_GET_LIMITS.attachmentRef);
  return {
    attachments: usable.slice(0, ISSUE_GET_LIMITS.attachments).map((item) => ({ ...item, name: item.name.slice(0, ISSUE_GET_LIMITS.attachmentName) })),
    omitted: unique.length - Math.min(usable.length, ISSUE_GET_LIMITS.attachments),
  };
}

/** The comment count a node asked for: its setting, or the default; never past the maximum. */
export function wantedComments(value: number | null): number {
  if (value === null) return ISSUE_GET_LIMITS.comments.default;
  return Math.max(0, Math.min(ISSUE_GET_LIMITS.comments.max, Math.trunc(value)));
}
