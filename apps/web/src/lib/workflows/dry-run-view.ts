/**
 * A dry run as its screens read it: the quiet word on the run, the sentence on a step that was
 * held back, and what that step would have sent, as rows a person reads rather than a JSON line.
 *
 * A step a dry run held back ends as a success whose output says `sent: false` and keeps
 * `wouldSend` (the engine's `dry-run.ts`). Every field is checked for its shape before it is
 * read, as for any output: a step that does not have this shape is drawn as it always was.
 */
import { stateValueEntries, humanSize, ISSUE_ASSIGNEE_NONE, ISSUE_SAVE_SKIP_REASONS, parseWorkflow, type IssueSaveSkipReason, type WorkflowDefinition } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { WorkflowRunView } from "./types";

type Copy = Messages["workflows"];

/** What a held-back step would have sent, as the engine keeps it. */
export type WouldSendView =
  | { kind: "subject-state"; values: [string, string][]; truncated: boolean }
  | { kind: "issue-move"; key: string; from: string | null; to: string; assignee: string | null; comment: string | null; truncated: boolean }
  | { kind: "http"; method: string; path: string; body: string | null; truncated: boolean }
  | { kind: "issue"; key: string; addLabels: string[]; removeLabels: string[]; assignee: string | null; status: string | null; comment: string | null; truncated: boolean }
  | { kind: "notify"; title: string; message: string; level: string; truncated: boolean }
  | { kind: "save"; host: string | null; folder: string; files: Array<{ path: string; size: number | null }>; skipped: Array<{ name: string; reason: IssueSaveSkipReason }>; truncated: boolean; temporary?: true }
  | { kind: "claim"; action: "set" | "release"; repo: string | null; issue: string | null; branch: string | null; paths: string[]; stage: string | null; truncated: boolean }
  | { kind: "agent-run"; host: string | null; command: string | null; cwd: string | null; model: string | null; effort: string | null; permissionMode: string | null; minutes: number | null; promptLength: number | null; truncated: boolean }
  | { kind: "tags"; tags: string[]; truncated: boolean };

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The folder a dry run that was asked to save its issue files put this step's in; null for any other step. */
export function temporaryFolder(output: Record<string, unknown> | null): string | null {
  const saved = output?.saved as Record<string, unknown> | null | undefined;
  return typeof saved === "object" && saved !== null && saved.temporary === true ? text(saved.folder) : null;
}

/** What of a run says whether its files are still needed. */
export type FilesRun = Pick<WorkflowRunView, "status" | "dryRunFiles" | "cleanup">;

/** The states a run does not leave by itself. */
const ENDED: readonly string[] = ["succeeded", "failed", "cancelled", "handed-over"];

/** Where such a step's files are and what becomes of them, as far as the run has come. */
export function temporaryWords(output: Record<string, unknown> | null, run: FilesRun, copy: Copy): string | null {
  const folder = temporaryFolder(output);
  if (folder === null) return null;
  if (run.dryRunFiles === "removed") return copy.dryRun.filesRemoved;
  const over = ENDED.includes(run.status) && run.cleanup?.status !== "running";
  return over ? copy.dryRun.filesWaiting : fmt(copy.dryRun.filesKept, { folder });
}

/** Whether a dry run of this workflow has issue files to save, and whether an AI is asked to decide after such a save. */
export function issueFilesOf(definition: Pick<WorkflowDefinition, "nodes" | "edges" | "blocks">): { saves: boolean; judged: boolean } {
  if (definition.blocks?.length) {
    const parsed = parseWorkflow(definition, { stored: true });
    if (parsed.ok) return issueFilesOf(parsed.definition);
  }
  // A shared drawing can have its arguments withheld. Count what a call may do
  // conservatively, without requiring access to its original settings.
  const steps = (node: WorkflowDefinition["nodes"][number]) => node.type === "block.call"
    ? definition.blocks?.find((block) => block.id === node.config.block)?.nodes ?? []
    : [node];
  const saving = definition.nodes.filter((node) => steps(node).some((step) => step.type === "issue.get" && step.config.save !== undefined)).map((node) => node.id);
  const after = new Set(saving);
  for (const id of after) for (const edge of definition.edges) if (edge.from === id) after.add(edge.to);
  return { saves: saving.length > 0, judged: definition.nodes.some((node) => after.has(node.id) && steps(node).some((step) => step.type === "agent.judge")) };
}

/** What the step would have sent, when a dry run held it back; null for any other step. */
export function wouldSendOf(output: Record<string, unknown> | null): WouldSendView | null {
  if (!output || output.sent !== false || typeof output.wouldSend !== "object" || output.wouldSend === null) return null;
  const kept = output.wouldSend as Record<string, unknown>;
  const truncated = kept.truncated === true;
  switch (kept.kind) {
    case "subject-state":
      return { kind: "subject-state", values: stateValueEntries(kept.values), truncated };
    case "issue-move": {
      const key = text(kept.key);
      const to = text(kept.to);
      return key && to ? { kind: "issue-move", key, from: text(kept.from), to, assignee: text(kept.assignee), comment: text(kept.comment), truncated } : null;
    }
    case "http": {
      const method = text(kept.method);
      const path = text(kept.path);
      return method && path !== null ? { kind: "http", method, path, body: text(kept.body), truncated } : null;
    }
    case "issue": {
      const key = text(kept.key);
      return key === null ? null : { kind: "issue", key, addLabels: strings(kept.addLabels), removeLabels: strings(kept.removeLabels), assignee: text(kept.assignee), status: text(kept.status), comment: text(kept.comment), truncated };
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
        return typeof file?.path === "string" && (typeof file.size === "number" || file.size === null) ? [{ path: file.path, size: file.size }] : [];
      });
      const skipped = (Array.isArray(kept.skipped) ? kept.skipped : []).flatMap((entry: unknown) => {
        const item = entry as { name?: unknown; reason?: unknown } | null;
        return typeof item?.name === "string" && ISSUE_SAVE_SKIP_REASONS.includes(item.reason as IssueSaveSkipReason) ? [{ name: item.name, reason: item.reason as IssueSaveSkipReason }] : [];
      });
      return { kind: "save", host: text(kept.host), folder, files, skipped, truncated, ...(temporaryFolder(output) !== null ? { temporary: true as const } : {}) };
    }
    case "claim": {
      if (kept.action !== "set" && kept.action !== "release") return null;
      const repo = text(kept.repo);
      if (kept.action === "set" && repo === null) return null;
      return { kind: "claim", action: kept.action, repo, issue: text(kept.issue), branch: text(kept.branch), paths: strings(kept.paths), stage: text(kept.stage), truncated };
    }
    case "agent-run":
      return {
        kind: "agent-run", host: text(kept.host), command: text(kept.command), cwd: text(kept.cwd), model: text(kept.model), effort: text(kept.effort), permissionMode: text(kept.permissionMode),
        minutes: count(kept.timeLimitMinutes), promptLength: count(kept.promptLength), truncated,
      };
    case "tags":
      return { kind: "tags", tags: strings(kept.tags), truncated };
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
  // `saved` and `skipped` hold what it would have saved, which the would-be rows already say.
  if (kind === "save") return !["sent", "wouldSend", "saved", "skipped"].includes(key);
  return key === "connection";
}

/** The sentence and the heading of a held-back step: a save would have written to a host, a claim step would have set or released, the rest would have sent. */
export function heldBackWords(view: WouldSendView, copy: Copy): { sentence: string; heading: string } {
  if (view.kind === "subject-state") return { sentence: copy.issueEditor.notStored, heading: copy.fields.values };
  if (view.kind === "save") return { sentence: view.temporary ? copy.dryRun.savedForNow : copy.dryRun.notSaved, heading: copy.dryRun.wouldSave };
  if (view.kind === "tags") return { sentence: copy.dryRun.notTagged, heading: copy.dryRun.wouldTag };
  if (view.kind === "agent-run") return { sentence: copy.dryRun.notStarted, heading: copy.dryRun.wouldStart };
  if (view.kind === "claim") {
    return view.action === "set" ? { sentence: copy.dryRun.notClaimed, heading: copy.dryRun.wouldClaim } : { sentence: copy.dryRun.notReleased, heading: copy.dryRun.wouldRelease };
  }
  return { sentence: copy.dryRun.notSent, heading: copy.dryRun.wouldSend };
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
export function wouldSendRows(view: WouldSendView, copy: Copy, locale = "en"): WouldSendRow[] {
  const words = copy.dryRun.rows;
  const rows: WouldSendRow[] = [];
  const add = (key: string, label: string, value: string | null, block = false): void => {
    if (value) rows.push({ key, label, text: value, block: block || value.includes("\n") });
  };
  switch (view.kind) {
    case "subject-state":
      for (const [name, value] of view.values) add(name, name, value || copy.issueEditor.clear);
      break;
    case "issue-move":
      add("issue", words.issue, view.key);
      add("from", copy.fields.from, view.from);
      add("to", copy.fields.to, view.to);
      add("assignee", words.assignee, view.assignee === ISSUE_ASSIGNEE_NONE ? copy.dryRun.clearsAssignee : view.assignee);
      add("comment", words.comment, view.comment, true);
      break;
    case "http":
      add("request", words.request, `${view.method} ${view.path}`);
      add("body", words.body, view.body === null ? null : readableBody(view.body), true);
      break;
    case "issue":
      add("issue", words.issue, view.key);
      add("addLabels", words.addLabels, view.addLabels.join(", "));
      add("removeLabels", words.removeLabels, view.removeLabels.join(", "));
      add("assignee", words.assignee, view.assignee === ISSUE_ASSIGNEE_NONE ? copy.dryRun.clearsAssignee : view.assignee);
      add("status", words.status, view.status);
      add("comment", words.comment, view.comment, true);
      break;
    case "notify":
      add("title", words.title, view.title);
      add("message", words.message, view.message, true);
      add("level", words.level, (copy.values.level as Record<string, string>)[view.level] ?? view.level);
      break;
    case "save":
      add("host", words.host, view.host);
      add("folder", words.folder, view.folder);
      add("files", words.files, view.files.map((file) => `${file.path} (${file.size === null ? copy.dryRun.sizeUnknown : humanSize(file.size)})`).join("\n"), true);
      add("left", words.left, view.skipped.map((item) => `${item.name}: ${fmt(copy.saved.reason[item.reason], { count: 1 })}`).join("\n"), true);
      break;
    case "agent-run":
      add("host", words.host, view.host);
      add("command", words.command, view.command);
      add("folder", words.folder, view.cwd);
      add("model", words.model, view.model);
      add("effort", words.effort, view.effort);
      add("permissionMode", words.permissionMode, view.permissionMode === null ? null : ((copy.values.permissionMode as Record<string, string>)[view.permissionMode] ?? view.permissionMode));
      add("timeLimit", words.timeLimit, view.minutes === null ? null : fmt(words.minutes, { count: view.minutes }));
      add("prompt", words.prompt, view.promptLength === null ? null : fmt(words.promptLength, { count: view.promptLength.toLocaleString(locale) }));
      break;
    case "tags":
      add("tags", words.tags, view.tags.map((tag) => `\u2068${tag}\u2069`).join("\n"), true);
      break;
    case "claim":
      // A release of every claim the run set names no repository: its sentence says it all.
      add("repo", words.repo, view.repo);
      add("issue", words.issue, view.issue);
      add("branch", words.branch, view.branch);
      add("paths", words.paths, view.paths.join("\n"), true);
      add("stage", words.stage, view.stage === null ? null : ((copy.values.stage as Record<string, string>)[view.stage] ?? view.stage));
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
