/**
 * Workflow failures in the reader's language, chosen by `error.code` and never by the
 * server's message (AGENTS.md).
 */
import { approvalOptionLabel, type WorkflowIssue } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { errorCode } from "#lib/dashboard/api.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { issueText } from "./node-form";

type Copy = Messages["workflows"];

export function workflowError(cause: unknown, copy: Copy, locale = "", definition?: unknown): string {
  return workflowErrorWords(cause, copy, locale, definition).text;
}

/**
 * A workflow failure as a sentence and, when the code carries one, a raw detail for the muted line after it (the path a
 * refusal names), the way a code is shown elsewhere. `definition` is what was being saved: when the path lies inside a step,
 * the sentence names the step by its title and the raw path goes into the detail.
 */
export function workflowErrorWords(cause: unknown, copy: Copy, locale = "", definition?: unknown): { text: string; detail: string | null } {
  const answered = answeredBy(cause, locale);
  if (answered) return { text: fmt(copy.approval.answeredBy, answered), detail: null };
  const code = errorCode(cause);
  const known = copy.errors as Record<string, string>;
  if (code === "TEXT_NOT_STORABLE") {
    // The save names the field that holds the character, as a path into the definition.
    const field = firstField(cause);
    if (!field) return { text: copy.errors.TEXT_NOT_STORABLE_ANYWHERE, detail: null };
    const step = stepTitle(definition, field);
    if (step) return { text: fmt(copy.errors.TEXT_NOT_STORABLE_STEP, { step }), detail: field };
    return { text: fmt(copy.errors.TEXT_NOT_STORABLE, { field }), detail: null };
  }
  if (code === "FLEET_ADMIN_REQUIRED") return { text: adminSettingText(cause, copy) ?? copy.errors.FLEET_ADMIN_REQUIRED, detail: null };
  // The session itself is free: another run works with its account, and that ends by itself.
  if (code === "SESSION_TAKEN" && reasonOf(cause) === "ACCOUNT_BUSY") return { text: copy.errors.SESSION_TAKEN_ACCOUNT_BUSY, detail: null };
  if (code === "SESSION_TAKEN" && reasonOf(cause) === "AI_BUSY") return { text: copy.errors.SESSION_TAKEN_AI_BUSY, detail: null };
  return { text: known[code] ?? copy.errors.generic, detail: null };
}

/** Why a refusal with one code for several causes was given (`details.reason`); null when it does not say. */
function reasonOf(cause: unknown): unknown {
  if (!(cause instanceof ApiError)) return null;
  const details: unknown = cause.details;
  return typeof details === "object" && details !== null && "reason" in details ? details.reason : null;
}

/** Which of the settings only an administrator saves a refusal is about, as a sentence; null when it does not say. */
function adminSettingText(cause: unknown, copy: Copy): string | null {
  if (!(cause instanceof ApiError)) return null;
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("setting" in details)) return null;
  if (details.setting === "allowBypass") return copy.errors.FLEET_ADMIN_REQUIRED_BYPASS;
  if (details.setting === "requireStartApproval") return copy.errors.FLEET_ADMIN_REQUIRED_START_APPROVAL;
  return null;
}

/** How many problems of a document a dialog lists: enough to start on, short enough to read. */
const PROBLEMS_LISTED = 8;

/** Problems of a document as lines: the step by its title where the problem is in one, the place in the document, and what is wrong. */
export function problemLines(issues: readonly Pick<WorkflowIssue, "path" | "code" | "over">[], copy: Copy, definition?: unknown): string[] {
  return issues.slice(0, PROBLEMS_LISTED).map((issue) => {
    const step = stepTitle(definition, issue.path);
    return `${step ? `${step} (${issue.path})` : issue.path}: ${issueText(issue, copy)}`;
  });
}

/** A server's count of what passed a limit: both numbers, or none is said. */
function isOver(value: unknown): value is NonNullable<WorkflowIssue["over"]> {
  return typeof value === "object" && value !== null && "count" in value && typeof value.count === "number" && "limit" in value && typeof value.limit === "number";
}

/** The problems a refused save or import names (`WORKFLOW_INVALID`), as `problemLines`; none for any other refusal. */
export function refusedLines(cause: unknown, copy: Copy, definition?: unknown): string[] {
  if (!(cause instanceof ApiError) || cause.code !== "WORKFLOW_INVALID") return [];
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("issues" in details) || !Array.isArray(details.issues)) return [];
  const issues = (details.issues as unknown[]).flatMap((issue): Pick<WorkflowIssue, "path" | "code" | "over">[] => {
    if (typeof issue !== "object" || issue === null || !("path" in issue) || typeof issue.path !== "string" || !("code" in issue) || typeof issue.code !== "string") return [];
    return [{ path: issue.path, code: issue.code, ...("over" in issue && isOver(issue.over) ? { over: issue.over } : {}) }];
  });
  return problemLines(issues, copy, definition);
}

const STEP_TITLE_MAX = 40;
const UNSHOWN = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** The title of the step a path like `nodes[2].config.label` points into, cleaned and cut; null when it is not inside a step. */
function stepTitle(definition: unknown, field: string): string | null {
  const match = /^nodes\[(\d+)\]/.exec(field);
  if (!match || typeof definition !== "object" || definition === null || !("nodes" in definition) || !Array.isArray(definition.nodes)) return null;
  const node: unknown = definition.nodes[Number(match[1])];
  if (typeof node !== "object" || node === null) return null;
  const config: unknown = "config" in node ? node.config : null;
  const candidates: unknown[] = [
    "name" in node ? node.name : null,
    typeof config === "object" && config !== null && "title" in config ? config.title : null,
    "id" in node ? node.id : null,
  ];
  const title = candidates.find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (!title) return null;
  // Text the author typed, which is the very text that may hold the bad character: show it the way the product shows outside text
  // (the same character classes as the API's `cleanName`): no control character, no line separator, no direction override.
  const clean = Array.from(title.replace(UNSHOWN, "").replace(LONE_SURROGATE, "")).slice(0, STEP_TITLE_MAX).join("").trim();
  return clean || null;
}

/** The first field a TEXT_NOT_STORABLE refusal names, without the leading `definition.` every save path starts with. */
function firstField(cause: unknown): string | null {
  if (!(cause instanceof ApiError)) return null;
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("fields" in details) || !Array.isArray(details.fields)) return null;
  const first: unknown = details.fields[0];
  return typeof first === "string" && first ? first.replace(/^definition\./, "") : null;
}

/**
 * Who answered an approval first, from an `APPROVAL_DECIDED` refusal: the late answer names
 * them instead of saying only that the approval is gone.
 */
export function answeredBy(cause: unknown, locale = ""): { name: string; option: string } | null {
  if (!(cause instanceof ApiError) || cause.code !== "APPROVAL_DECIDED") return null;
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("decision" in details)) return null;
  const decision: unknown = details.decision;
  if (typeof decision !== "object" || decision === null || !("byName" in decision) || !("label" in decision)) return null;
  const { byName, label } = decision;
  if (typeof byName !== "string" || typeof label !== "string") return null;
  // The refusal carries the author's labels by language too: name the answer in the reader's.
  const labels = "labels" in decision ? decision.labels : undefined;
  return { name: byName, option: approvalOptionLabel({ id: label, label, labels }, locale) };
}

export function runStatusLabel(status: string, copy: Copy): string {
  return (copy.status as Record<string, string>)[status] ?? status;
}

/** A file name for an exported definition: the workflow's name, kept to safe characters. */
export function exportFileName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `workflow-${slug || "export"}.json`;
}

/** Hands a JSON document to the browser as a download. */
export function downloadJson(value: unknown, fileName: string): void {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
