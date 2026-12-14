/**
 * A dry run as its screens read it: the quiet word on the run, the sentence on a step that was
 * held back, and what that step would have sent, as rows a person reads rather than a JSON line.
 *
 * A step a dry run held back ends as a success whose output says `sent: false` and keeps
 * `wouldSend` (the engine's `dry-run.ts`). Every field is checked for its shape before it is
 * read, as for any output: a step that does not have this shape is drawn as it always was.
 */
import { humanSize, ISSUE_SAVE_SKIP_REASONS, type IssueSaveSkipReason } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

type Copy = Messages["workflows"];

/** What a held-back step would have sent, as the engine keeps it. */
export type WouldSendView =
  | { kind: "http"; method: string; path: string; body: string | null; truncated: boolean }
  | { kind: "issue"; key: string; addLabels: string[]; removeLabels: string[]; status: string | null; comment: string | null; truncated: boolean }
  | { kind: "notify"; title: string; message: string; level: string; truncated: boolean }
  | { kind: "save"; folder: string; files: Array<{ path: string; size: number }>; skipped: Array<{ name: string; reason: IssueSaveSkipReason }>; truncated: boolean };

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** What the step would have sent, when a dry run held it back; null for any other step. */
export function wouldSendOf(output: Record<string, unknown> | null): WouldSendView | null {
  if (!output || output.sent !== false || typeof output.wouldSend !== "object" || output.wouldSend === null) return null;
  const kept = output.wouldSend as Record<string, unknown>;
  const truncated = kept.truncated === true;
  switch (kept.kind) {
    case "http": {
      const method = text(kept.method);
      const path = text(kept.path);
      return method && path !== null ? { kind: "http", method, path, body: text(kept.body), truncated } : null;
    }
    case "issue": {
      const key = text(kept.key);
      return key === null ? null : { kind: "issue", key, addLabels: strings(kept.addLabels), removeLabels: strings(kept.removeLabels), status: text(kept.status), comment: text(kept.comment), truncated };
    }
    case "notify": {
      const title = text(kept.title);
      return title === null ? null : { kind: "notify", title, message: text(kept.message) ?? "", level: text(kept.level) ?? "info", truncated };
    }
    case "save": {
      const folder = text(kept.folder);
      if (folder === null) return null;
      const files = (Array.isArray(kept.files) ? kept.files : []).flatMap((entry: unknown) => {
        const file = entry as { path?: unknown; size?: unknown } | null;
        return typeof file?.path === "string" && typeof file.size === "number" ? [{ path: file.path, size: file.size }] : [];
      });
      const skipped = (Array.isArray(kept.skipped) ? kept.skipped : []).flatMap((entry: unknown) => {
        const item = entry as { name?: unknown; reason?: unknown } | null;
        return typeof item?.name === "string" && ISSUE_SAVE_SKIP_REASONS.includes(item.reason as IssueSaveSkipReason) ? [{ name: item.name, reason: item.reason as IssueSaveSkipReason }] : [];
      });
      return { kind: "save", folder, files, skipped, truncated };
    }
    default:
      return null;
  }
}

/**
 * Whether a held-back step's output field is shown as output. Only `connection`: the rest is
 * the answer a sent step would have had, empty, and what would have gone, which `wouldSendRows`
 * shows in a form a person reads. A held-back save is the exception: the issue was read for real,
 * so its fields are shown as a read's are, and only what would have been written is in rows.
 */
export function shownHeldBackKey(key: string, kind: WouldSendView["kind"]): boolean {
  if (kind === "save") return key !== "sent" && key !== "wouldSend";
  return key === "connection";
}

/** The sentence and the heading of a held-back step: a save would have written to a host, the rest would have sent. */
export function heldBackWords(view: WouldSendView, copy: Copy): { sentence: string; heading: string } {
  return view.kind === "save" ? { sentence: copy.dryRun.notSaved, heading: copy.dryRun.wouldSave } : { sentence: copy.dryRun.notSent, heading: copy.dryRun.wouldSend };
}

/** One row of what would have been sent; `block` for text that wraps over lines of its own. */
export interface WouldSendRow {
  key: string;
  label: string;
  text: string;
  block: boolean;
}

/** A JSON body indented, so it reads as its fields; any other body as it was written. */
function readableBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    // Cut, or not JSON: shown as it would have gone.
    return body;
  }
}

/** What a held-back step would have sent, field by field; a field with nothing in it is left out. */
export function wouldSendRows(view: WouldSendView, copy: Copy): WouldSendRow[] {
  const words = copy.dryRun.rows;
  const rows: WouldSendRow[] = [];
  const add = (key: string, label: string, value: string | null, block = false): void => {
    if (value) rows.push({ key, label, text: value, block: block || value.includes("\n") });
  };
  switch (view.kind) {
    case "http":
      add("request", words.request, `${view.method} ${view.path}`);
      add("body", words.body, view.body === null ? null : readableBody(view.body), true);
      break;
    case "issue":
      add("issue", words.issue, view.key);
      add("addLabels", words.addLabels, view.addLabels.join(", "));
      add("removeLabels", words.removeLabels, view.removeLabels.join(", "));
      add("status", words.status, view.status);
      add("comment", words.comment, view.comment, true);
      break;
    case "notify":
      add("title", words.title, view.title);
      add("message", words.message, view.message, true);
      add("level", words.level, (copy.values.level as Record<string, string>)[view.level] ?? view.level);
      break;
    case "save":
      add("folder", words.folder, view.folder);
      add("files", words.files, view.files.map((file) => `${file.path} (${humanSize(file.size)})`).join("\n"), true);
      add("left", words.left, view.skipped.map((item) => `${item.name}: ${fmt(copy.saved.reason[item.reason], { count: 1 })}`).join("\n"), true);
      break;
  }
  return rows;
}

/** The sentence under what would have been sent, when it was cut as a real answer is. */
export function wouldSendCut(view: WouldSendView, copy: Copy): string | null {
  return view.truncated ? copy.dryRun.cut : null;
}

/** The started toast: a dry run says it is one. */
export function startedText(dryRun: boolean, copy: Copy): string {
  return dryRun ? copy.dryRun.started : copy.run.started;
}
