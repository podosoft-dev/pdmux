/**
 * Workflow failures in the reader's language, chosen by `error.code` and never by the
 * server's message (AGENTS.md).
 */
import { approvalOptionLabel } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { errorCode } from "#lib/dashboard/api.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

type Copy = Messages["workflows"];

export function workflowError(cause: unknown, copy: Copy, locale = ""): string {
  const answered = answeredBy(cause, locale);
  if (answered) return fmt(copy.approval.answeredBy, answered);
  const code = errorCode(cause);
  const known = copy.errors as Record<string, string>;
  return known[code] ?? copy.errors.generic;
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
