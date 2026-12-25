/**
 * What `issue.get` does when it is asked to save: the files' names and text, and the one
 * place that decides which hosts an attachment may come from.
 *
 * ⚠ EVERYTHING HERE HANDLES THE TRACKER'S OWN WORDS AND NAMES. A name is cleaned before it is a path,
 * and nothing here logs, audits or announces a name or any content: the audit row carries counts only.
 */
import { createHash } from "node:crypto";
import { ISSUE_SAVE_LIMITS, type IssueSaveSkipReason, type TrackedIssueDetail } from "@pdmux/core";
import { cutText, wellFormed } from "../common/text-cut";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { sendOver } from "../http-connections/connection-send";
import { EgressError, type EgressSender } from "../http-connections/http-egress";
import { githubWebOrigin } from "./github";
import { cleanName } from "./issue-detail";
import { systemClock, type TrackerClock } from "./tracker";

/** The longest a saved name is, in bytes of UTF-8, number prefix included: hosts refuse names past 255, and 200 leaves room. */
export const SAVED_NAME_MAX_BYTES = 200;
/** The most redirects an attachment download follows. */
export const ATTACHMENT_REDIRECTS_MAX = 3;

const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** What a saved name or folder part may hold (letters, combining marks, digits, `. _ -` and space); anything else becomes `_`. A shell, a glob or a path sees nothing in it. */
const NOT_NAME = /[^\p{L}\p{M}\p{N}._ -]/gu;

/**
 * An attachment's name as a file name under `attachments/`: letters, digits, `.`, `_`, `-` and space only (anything else,
 * separators and shell characters among it, becomes `_`; control and invisible `\p{Cf}` characters, direction changers and
 * zero-width among them, are removed), no leading dot, at most `SAVED_NAME_MAX_BYTES` bytes cut on a code point, and the
 * 1-based `number` in front so two names never collide whatever they say.
 */
export function savedName(number: number, name: string): string {
  const prefix = `${number}-`;
  const base = cleanName(name, 1_000)
    .normalize("NFC")
    .replace(CONTROL, "")
    .replace(NOT_NAME, "_")
    .replace(/ +/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  let room = SAVED_NAME_MAX_BYTES - Buffer.byteLength(prefix, "utf8");
  let cut = "";
  for (const char of base === "" ? "file" : base) {
    room -= Buffer.byteLength(char, "utf8");
    if (room < 0) break;
    cut += char;
  }
  cut = cut.replace(/[. ]+$/, "");
  return `${prefix}${cut === "" ? "file" : cut}`;
}

/**
 * A rendered folder as a path under the home folder, or null. Each part is cleaned by the rule that cleans a name
 * (`_` for anything but letters, marks, digits and `. _ - ` and space; invisible and control characters removed), so a
 * rendered value cannot bring a shell character, a direction change or a zero-width character into a path. A part is
 * refused when it is empty or starts with a dot (`..`, `.bashrc.d`, the transfer's own `.pdmux-*`), and so is an absolute
 * path or one longer than `ISSUE_SAVE_LIMITS.folder` characters.
 */
export function savedFolder(folder: string): string | null {
  const checked = checkedFolder(folder);
  return "folder" in checked ? checked.folder : null;
}

/** The longest a folder part is, in bytes of UTF-8: the limit of a name on the common file systems. */
export const FOLDER_PART_MAX_BYTES = 255;
/** Names Windows reserves for devices, whatever follows a dot after them (`CON.txt`, and `CON .txt` with spaces before the dot) and with a superscript digit (`COM\u00b9`). A host that is one cannot make them. */
const RESERVED_PART = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?: *\..*)?$/i;

/**
 * `savedFolder`, with the reason when it is not one, as a sentence the step can say before it asks the tracker for anything:
 * a part a host would refuse (a reserved name, one over 255 bytes, one ending in a dot) fails here once, not on the host on
 * every retry after the files were downloaded again.
 */
export function checkedFolder(folder: string): { folder: string } | { problem: string } {
  const trimmed = folder.trim();
  if (trimmed === "") return { problem: "The folder is empty." };
  if (trimmed.startsWith("/")) return { problem: "The folder must be under the home folder: it cannot start with /." };
  const parts: string[] = [];
  for (const raw of trimmed.split("/")) {
    const part = raw.normalize("NFC").replace(CONTROL, "").replace(NOT_NAME, "_").replace(/ +/g, " ").trim();
    if (part === "") return { problem: "The folder has an empty part." };
    if (part.startsWith(".")) return { problem: "A part of the folder cannot start with a dot." };
    if (part.endsWith(".")) return { problem: "A part of the folder ends in a dot, which some hosts refuse." };
    if (RESERVED_PART.test(part)) return { problem: "A part of the folder is a name some hosts reserve (CON, PRN, AUX, NUL, COM1 to COM9, LPT1 to LPT9)." };
    if (Buffer.byteLength(part, "utf8") > FOLDER_PART_MAX_BYTES) return { problem: `A part of the folder is longer than ${FOLDER_PART_MAX_BYTES} bytes.` };
    parts.push(part);
  }
  const clean = parts.join("/");
  if (clean.length > ISSUE_SAVE_LIMITS.folder) return { problem: `The folder is longer than ${ISSUE_SAVE_LIMITS.folder} characters.` };
  return { folder: clean };
}

/** `issue.md`: what a person or a CLI reads first. Cut on a character at `maxBytes` and marked when cut. */
export function issueMarkdown(detail: TrackedIssueDetail, maxBytes: number = ISSUE_SAVE_LIMITS.markdownBytes): { text: string; cut: boolean } {
  const lines: string[] = [`# ${oneLine(detail.title)}`, ""];
  lines.push(`- Issue: ${detail.key}`);
  if (detail.url) lines.push(`- URL: ${detail.url}`);
  lines.push(`- Status: ${oneLine(detail.state)}`);
  lines.push(`- Labels: ${detail.labels.map(oneLine).join(", ")}`);
  lines.push(`- Assignee: ${detail.assignee === null ? "none" : oneLine(detail.assignee)}`);
  lines.push(`- Author: ${detail.author === null ? "unknown" : oneLine(detail.author)}`, "", "## Description", "", detail.body === "" ? "(none)" : detail.body);
  if (detail.bodyTruncated) lines.push("", "[The description was cut by pdmux.]");
  lines.push("", `## Comments (${detail.comments.length}${detail.commentCount !== null ? ` of ${detail.commentCount}` : ""}, oldest first)`);
  for (const comment of detail.comments) {
    lines.push("", `### ${comment.author === null ? "unknown" : oneLine(comment.author)}${comment.createdAt ? `, ${oneLine(comment.createdAt)}` : ""}`, "", comment.body);
    if (comment.bodyTruncated) lines.push("", "[This comment was cut by pdmux.]");
  }
  const whole = wellFormed(`${lines.join("\n")}\n`);
  if (Buffer.byteLength(whole, "utf8") <= maxBytes) return { text: whole, cut: false };
  const marker = "\n\n[pdmux cut this file at its size limit.]\n";
  const room = maxBytes - Buffer.byteLength(marker, "utf8");
  // Characters are at most four bytes: search for the most whole characters that fit.
  let low = 0;
  let high = Math.min(whole.length, room);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(cutText(whole, middle).text, "utf8") <= room) low = middle;
    else high = middle - 1;
  }
  return { text: `${cutText(whole, low).text}${marker}`, cut: true };
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * ONE PLACE FOR WHERE AN ATTACHMENT MAY COME FROM. A host is allowed because of the connection or because of a
 * redirect somebody measured or a vendor documents, never because a tracker's answer named it. Each line says which.
 */
const ATTACHMENT_REDIRECT_HOSTS = {
  // A connection to github.com (api.github.com), where the uploads live at https://github.com/user-attachments/...
  github: [
    // MEASURED 2026-12-14 on a public issue: /user-attachments/files/<id>/<name> answers 302 to this host (a signed URL, 200).
    "objects.githubusercontent.com",
    // MEASURED 2026-12-14 on a public issue: /user-attachments/assets/<uuid> (an image) answers 302 to this host (signed, 200).
    "github-production-user-asset-6210df.s3.amazonaws.com",
    // DOCUMENTED, NOT MEASURED: images of private repositories and older images (the same two hosts github.ts calls upload hosts).
    "private-user-images.githubusercontent.com",
    "user-images.githubusercontent.com",
  ],
  // A GitHub Enterprise Server serves uploads from its own origin; no other host is allowed for it (not measured).
  githubEnterprise: [] as string[],
  // Jira Cloud: DOCUMENTED, NOT MEASURED (the sandbox has no attachment): the content URL answers a redirect to Atlassian's media service.
  jiraCloud: ["api.media.atlassian.com"],
  // Jira Data Center serves the file itself (documented, not measured).
  jiraDatacenter: [] as string[],
} as const;

export interface AttachmentPolicy {
  /** Whether a URL may be asked for: https, an allowed host, and on a GitHub web origin a path of the issue's own repository. */
  allows(url: URL): boolean;
  /**
   * Whether the connection's credentials may go to a URL: only to a path of the connection's API (its origin and its base
   * path), never to a web path, even on the same origin. GitHub Enterprise serves its pages and its API from one origin, so
   * a link a commenter wrote to a page there must not carry the token.
   */
  credentials(url: URL): boolean;
  /** The origins that are the connection's own, where a private address is the connection's to allow. */
  ownOrigins: ReadonlySet<string>;
}

/** The repository an issue key (`owner/repo#number`) belongs to, in lower case, or null. */
export function repositoryOf(issueKey: string): string | null {
  const match = /^([^/\s#]+\/[^/\s#]+)#\d+$/.exec(issueKey.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

/** A path a GitHub upload lives at: the instance's `/user-attachments/` or the issue's own repository's `/files/`. */
function githubUploadPath(pathname: string, repository: string | null): boolean {
  if (/^\/user-attachments\/(?:files|assets)\/[^/]+/.test(pathname)) return true;
  const own = /^\/([^/]+\/[^/]+)\/files\/\d+\/[^/]+/.exec(pathname);
  return own !== null && repository !== null && decodeURIComponent(own[1] ?? "").toLowerCase() === repository;
}

export function attachmentPolicy(connection: ResolvedConnection, issueKey: string | null = null): AttachmentPolicy {
  const own = new Set<string>([connection.target.origin]);
  const extraHosts = new Set<string>();
  const repository = issueKey === null ? null : repositoryOf(issueKey);
  let web: string | null = null;
  if (connection.kind === "github") {
    web = githubWebOrigin(connection.target);
    own.add(web);
    for (const host of web === "https://github.com" ? ATTACHMENT_REDIRECT_HOSTS.github : ATTACHMENT_REDIRECT_HOSTS.githubEnterprise) extraHosts.add(host);
  } else if (connection.kind === "jira") {
    if (connection.siteUrl) {
      try {
        own.add(new URL(connection.siteUrl).origin);
      } catch {
        // A site address that is not one adds nothing.
      }
    }
    for (const host of connection.deployment === "cloud" ? ATTACHMENT_REDIRECT_HOSTS.jiraCloud : ATTACHMENT_REDIRECT_HOSTS.jiraDatacenter) extraHosts.add(host);
  }
  const base = connection.target.basePath;
  const apiPath = (url: URL): boolean => url.origin === connection.target.origin && (base === "" || url.pathname === base || url.pathname.startsWith(`${base}/`));
  return {
    allows: (url) => {
      if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
      if (web !== null && url.origin === web && !apiPath(url)) {
        try {
          return githubUploadPath(url.pathname, repository);
        } catch {
          return false;
        }
      }
      return own.has(url.origin) || (url.port === "" && extraHosts.has(url.hostname));
    },
    credentials: apiPath,
    ownOrigins: own,
  };
}

export type AttachmentFetch = { ok: true; body: Buffer; mediaType: string | null } | { ok: false; reason: IssueSaveSkipReason };

/**
 * Downloads one attachment.
 * - https only; the first address and every redirect's must be allowed (`attachmentPolicy`) and are checked for a private
 *   address by the sender on every hop;
 * - at most `ATTACHMENT_REDIRECTS_MAX` redirects, each followed by hand;
 * - the connection's headers go only to the connection's own API paths, and once a request has gone anywhere else, to nobody;
 * - no more than `maxBytes` + 1 byte are asked for (`sendOver` reads a little past that and returns none of it), and a body longer than `maxBytes` is dropped: a declared length is never trusted.
 */
export async function fetchAttachment(
  connection: ResolvedConnection,
  policy: AttachmentPolicy,
  send: EgressSender,
  ref: string,
  options: { maxBytes: number; timeoutMs: number; deadlineAt: number | null; clock?: TrackerClock; listed?: boolean },
): Promise<AttachmentFetch> {
  const clock = options.clock ?? systemClock;
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return { ok: false, reason: "host-not-allowed" };
  }
  // ⚠ THE CREDENTIAL RULE, IN ONE PLACE: the connection's headers go only with an address the tracker's own API listed
  // (`listed`: Jira's attachment list) and only to that API's own paths. An address found by scanning text a person wrote
  // (a GitHub issue or comment body) is fetched without them, or not at all, whatever its path.
  let left = options.listed !== true;
  for (let hop = 0; hop <= ATTACHMENT_REDIRECTS_MAX; hop++) {
    if (!policy.allows(url)) return { ok: false, reason: "host-not-allowed" };
    // ⚠ NO HOP STARTS PAST THE DEADLINE, AND NONE MAY RUN PAST IT: a request near the end gets only the time that is left.
    const remaining = options.deadlineAt === null ? options.timeoutMs : Math.min(options.timeoutMs, options.deadlineAt - clock.now());
    if (remaining <= 0) return { ok: false, reason: "fetch-failed" };
    if (!policy.credentials(url)) left = true;
    let response;
    try {
      response = await sendOver(connection, send, {
        url,
        method: "GET",
        headers: { accept: "*/*", "user-agent": "pdmux-workflow" },
        timeoutMs: remaining,
        maxBytes: options.maxBytes + 1,
        allowPrivate: connection.internal && policy.ownOrigins.has(url.origin),
      }, { credentials: !left });
    } catch (error) {
      return { ok: false, reason: error instanceof EgressError && error.code === "HTTP_PRIVATE_ADDRESS" ? "blocked-address" : "fetch-failed" };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      const next = Array.isArray(location) ? location[0] : location;
      if (typeof next !== "string" || next === "") return { ok: false, reason: "fetch-failed" };
      try {
        url = new URL(next, url);
      } catch {
        return { ok: false, reason: "fetch-failed" };
      }
      // Once it has gone anywhere else the credentials are not sent again, not even if it comes back.
      if (!policy.credentials(url)) left = true;
      continue;
    }
    if (response.status < 200 || response.status >= 300) return { ok: false, reason: "fetch-failed" };
    // By what was sent, and by what is written instead: `[hidden]` may be longer than what it stands for.
    if (response.truncated || Math.max(response.bytes, response.body.length) > options.maxBytes) return { ok: false, reason: "too-large" };
    const type = response.headers["content-type"];
    const first = (Array.isArray(type) ? type[0] : type)?.split(";")[0]?.trim().toLowerCase() ?? "";
    return { ok: true, body: response.body, mediaType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(first) && first.length <= 100 ? first : null };
  }
  return { ok: false, reason: "fetch-failed" };
}
