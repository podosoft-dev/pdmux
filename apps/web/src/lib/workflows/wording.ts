/**
 * Workflow failures in the reader's language, chosen by `error.code` and never by the
 * server's message (AGENTS.md).
 */
import { errorCode } from "#lib/dashboard/api.js";
import type { Messages } from "#lib/i18n/messages.js";

type Copy = Messages["workflows"];

export function workflowError(cause: unknown, copy: Copy): string {
  const code = errorCode(cause);
  const known = copy.errors as Record<string, string>;
  return known[code] ?? copy.errors.generic;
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
