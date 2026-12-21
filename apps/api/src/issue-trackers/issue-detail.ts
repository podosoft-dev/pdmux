/**
 * What `issue.get` shares between trackers: the caps on what it returns, and the one place
 * they are applied, so GitHub and Jira cannot cut differently.
 *
 * ⚠ EVERYTHING HERE IS THE TRACKER'S OWN TEXT and may hold a secret. Nothing in this file
 * logs, audits or announces any of it; the engine keeps it on the step.
 */
import { ISSUE_BODY_MAX, ISSUE_GET_LIMITS, textLength, type TrackedAttachment, type TrackedComment } from "@pdmux/core";
import { cutText } from "../common/text-cut";
import { byConnection } from "./comment-author";

/**
 * The longest each short string a tracker supplies is kept, in characters. A hostile or broken tracker
 * must not push megabytes into a step through a field nobody thought to cap: every string in an
 * issue's output is cut here, not only the bodies.
 */
export const ISSUE_FIELD_MAX = { title: 500, label: 200, labels: 100, state: 100, person: 200, id: 100, time: 64, url: 2_048 } as const;

/** `value` as a short string, cut on a character; empty stays empty. */
export function short(value: string, max: number): string {
  return cutText(value, max).text;
}

/** An issue's body as `issue.find` returns it: cut to `ISSUE_BODY_MAX` characters, and whether anything was cut. */
export function bodyOf(value: string): { body: string; bodyTruncated: boolean } {
  const cut = cutText(value, ISSUE_BODY_MAX);
  return { body: cut.text, bodyTruncated: cut.truncated };
}

/** `short`, or null for an empty string: a name, a login, a time. */
export function shortOrNull(value: string, max: number): string | null {
  const text = short(value, max);
  return text === "" ? null : text;
}

/** An address as a person may open it: cut to the URL length cap, or null if cutting would change which address it is. */
export function shortUrl(value: string): string | null {
  return value !== "" && value.length <= ISSUE_FIELD_MAX.url ? value : null;
}

/** Control characters, line separators and the characters that reorder text on screen. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/**
 * A file's name for display: the last piece of the path it names (a name may decode to `../../x`),
 * with control and direction-changing characters taken out, cut on a character. Never empty.
 */
export function cleanName(raw: string, max: number = ISSUE_GET_LIMITS.attachmentName): string {
  const last = raw.split(/[\\/]+/).filter((piece) => piece !== "" && piece !== "." && piece !== "..").pop() ?? "";
  const plain = last.replace(new RegExp(`${CONTROL.source}|${BIDI.source}`, "gu"), "").trim();
  return short(plain === "" ? "attachment" : plain, max);
}

/**
 * An attachment's address as a step shows and stores it: without its query and fragment. The query of a signed link is a
 * credential (a token that opens a private image), so it is kept for the fetch and nowhere else.
 */
export function plainRef(ref: string): string {
  try {
    const parsed = new URL(ref);
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return ref.split(/[?#]/)[0] ?? "";
  }
}

/**
 * An attachment reference as the step keeps it: the parsed, normalised address, and only `https` without
 * a login in it. Null for anything else, and for text with a control or direction-changing character,
 * which a parser would otherwise strip or keep unseen.
 */
export function safeRef(raw: string): string | null {
  if (CONTROL.test(raw) || BIDI.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  return parsed.href.length <= ISSUE_GET_LIMITS.attachmentRef ? parsed.href : null;
}

/** A comment as a tracker client read it, before any cap. */
export interface RawComment {
  id: string;
  author: string | null;
  /** The account, as `TrackedCommentHead.authorId` says it. */
  authorId: string | null;
  byApp: boolean;
  createdAt: string | null;
  body: string;
}

/** Cut on a character, never inside a surrogate pair (`cutText`): the output is stored as JSON, which refuses half of one. */
export const cut = cutText;

export function descriptionOf(text: string): { body: string; bodyTruncated: boolean } {
  const { text: body, truncated } = cut(text, ISSUE_GET_LIMITS.description);
  return { body, bodyTruncated: truncated };
}

/**
 * The comments to return, oldest first, from the latest ones a tracker gave (any order).
 * Each body is cut; when all of them together are still too much, the oldest are left out
 * first, because the latest is what a workflow acts on. `account`: the connection's, null when it is not known.
 */
export function capComments(raw: RawComment[], wanted: number, account: string | null): { comments: TrackedComment[]; omitted: number } {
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
    if (used + textLength(body.text) > ISSUE_GET_LIMITS.commentsTotal) {
      omitted++;
      continue;
    }
    used += textLength(body.text);
    kept.push({
      id: short(comment.id, ISSUE_FIELD_MAX.id),
      author: comment.author === null ? null : shortOrNull(comment.author, ISSUE_FIELD_MAX.person),
      authorId: comment.authorId === null ? null : shortOrNull(comment.authorId, ISSUE_FIELD_MAX.person),
      byApp: comment.byApp,
      byConnection: byConnection(comment, account),
      createdAt: comment.createdAt === null ? null : shortOrNull(comment.createdAt, ISSUE_FIELD_MAX.time),
      body: body.text,
      bodyTruncated: body.truncated,
    });
  }
  return { comments: kept.reverse(), omitted };
}

export function capAttachments(list: TrackedAttachment[]): { attachments: TrackedAttachment[]; omitted: number } {
  const seen = new Set<string>();
  const unique: TrackedAttachment[] = [];
  let unusable = 0;
  for (const item of list) {
    // A reference that is not an https address, or is too long to keep whole, would download nothing: left out and counted.
    const ref = safeRef(item.ref);
    if (ref === null) {
      unusable++;
      continue;
    }
    if (seen.has(ref)) continue;
    seen.add(ref);
    unique.push({
      ...item,
      ref,
      name: cleanName(item.name),
      mediaType: item.mediaType === null ? null : shortOrNull(item.mediaType, ISSUE_FIELD_MAX.state),
      commentId: item.commentId === null ? null : short(item.commentId, ISSUE_FIELD_MAX.id),
    });
  }
  return {
    attachments: unique.slice(0, ISSUE_GET_LIMITS.attachments),
    omitted: unusable + Math.max(0, unique.length - ISSUE_GET_LIMITS.attachments),
  };
}

/**
 * A tracker's time as ISO 8601 in UTC, or null when it is not one: what the issue queue compares.
 * Jira writes its offset without a colon (`2026-12-10T10:00:00.000+0000`), which not every parser reads.
 */
export function isoTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
