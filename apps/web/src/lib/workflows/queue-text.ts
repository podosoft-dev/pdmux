/**
 * The words of the issue queue: what `issue.find` passed over, how last week's runs ended, and a
 * subject's link. Pure, so the sentence a person reads is tested without a browser.
 */
import { ISSUE_ASSIGNEE_NONE, ISSUE_SAVE_SKIP_REASONS, ISSUE_SKIP_REASONS, type IssueSaveSkipReason, type IssueSkipped, type IssueSkipReason } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { runStatusLabel } from "./wording";
import type { WorkflowSummary } from "./types";

type Copy = Messages["workflows"];

interface IssueComment { author: string; createdAt: string; body: string; cut: boolean }

/** Only the finding step can start a run again. Read stored output defensively, keeping comment bodies as text. */
export function issueResult(type: string, output: Record<string, unknown> | null, copy: Copy): { summary: string; comments: IssueComment[] } | null {
  if (type !== "issue.find" || !output) return null;
  if (typeof output.count === "number") {
    return { summary: fmt(output.countMore === true ? copy.issueEditor.atLeast : copy.issueEditor.total, { count: output.count }), comments: [] };
  }
  if (output.reopened !== true) return null;
  const comments = (Array.isArray(output.newComments) ? output.newComments : []).flatMap((item: unknown): IssueComment[] => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.body !== "string") return [];
    const author = typeof row.author === "string" ? row.author : "";
    const createdAt = typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)) ? row.createdAt : "";
    return [{ author, createdAt, body: row.body, cut: row.bodyTruncated === true }];
  });
  const count = typeof output.newCommentCount === "number" ? output.newCommentCount : comments.length;
  return { summary: fmt(copy.issueEditor.reopened, { count }), comments };
}

/** The `skipped` an `issue.find` step's output carries, read defensively: it is stored data, not a type. */
export function skippedOf(output: Record<string, unknown> | null): IssueSkipped | null {
  const raw = output?.skipped;
  // `issue.get` keeps a list under the same name: the files it left out, which `savedOf` reads.
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const reasons = typeof value.reasons === "object" && value.reasons !== null ? (value.reasons as Record<string, unknown>) : {};
  const count = (reason: IssueSkipReason): number => (typeof reasons[reason] === "number" ? (reasons[reason] as number) : 0);
  const keys = Array.isArray(value.keys)
    ? value.keys.flatMap((entry): Array<{ key: string; reason: IssueSkipReason }> => {
        const item = entry as { key?: unknown; reason?: unknown };
        return typeof item?.key === "string" && ISSUE_SKIP_REASONS.includes(item.reason as IssueSkipReason) ? [{ key: item.key, reason: item.reason as IssueSkipReason }] : [];
      })
    : [];
  return {
    total: typeof value.total === "number" ? value.total : 0,
    reasons: { held: count("held"), attempts: count("attempts"), cooldown: count("cooldown"), subject: count("subject"), created: count("created") },
    keys,
    leftOut: typeof value.leftOut === "number" ? value.leftOut : 0,
    ...(value.boundReached === true ? { boundReached: true } : {}),
    ...(typeof value.filtered === "number" && value.filtered > 0 ? { filtered: value.filtered } : {}),
  };
}

/** One sentence: "Passed over 3 issues: 2 held by another run, 1 tried too often. 4 more were left out of the search." */
export function skippedSentence(skipped: IssueSkipped, copy: Copy): string | null {
  const parts = ISSUE_SKIP_REASONS.flatMap((reason) => (skipped.reasons[reason] > 0 ? [fmt(copy.skipped.reason[reason], { count: skipped.reasons[reason] })] : []));
  const passed = skipped.total > 0 ? fmt(copy.skipped.passedOver, { count: skipped.total, reasons: parts.join(copy.skipped.separator) }) : "";
  const left = skipped.leftOut > 0 ? fmt(copy.skipped.leftOut, { count: skipped.leftOut }) : "";
  // What the step's own conditions left out was looked at too, so it is one of the first ones the last sentence counts.
  const filtered = skipped.filtered ?? 0;
  const conditions = filtered > 0 ? fmt(copy.skipped.filtered, { count: filtered }) : "";
  const bound = skipped.boundReached ? fmt(copy.skipped.boundReached, { count: skipped.total + filtered }) : "";
  return [passed, left, conditions, bound].filter(Boolean).join(" ") || null;
}

/** What an issue step says besides its issue: that tries are counted again, what was passed over, that the assignee was cleared. Null when nothing. */
export function issueStepSentence(output: Record<string, unknown> | null, copy: Copy, timeText: (iso: string) => string = (iso) => iso): string | null {
  const skipped = skippedOf(output);
  return [
    output?.attemptsReset === true ? copy.skipped.attemptsReset : null,
    output?.enabledAt === null ? copy.skipped.neverEnabled : typeof output?.enabledAt === "string" ? fmt(copy.skipped.sinceEnabled, { time: timeText(output.enabledAt) }) : null,
    skipped ? skippedSentence(skipped, copy) : null,
    output?.found === false && typeof output.recentMinutes === "number" ? fmt(copy.skipped.nothingNew, { minutes: output.recentMinutes }) : null,
    output?.unassigned === true ? copy.runView.unassigned : null,
  ].filter(Boolean).join(" ") || null;
}

/**
 * What an `issue.get` step saved, read defensively from its stored output: nothing when it did not save. A dry run's
 * save keeps what it would have saved under the same name and wrote nothing (`sent: false`): that is not a save.
 */
export function savedOf(output: Record<string, unknown> | null): { folder: string; files: number; cut: boolean; left: Array<{ reason: IssueSaveSkipReason; count: number }>; after?: "removed" | "folderKept" | "notRemoved" | "inUse" } | null {
  if (output?.sent === false) return null;
  const saved = output?.saved;
  if (typeof saved !== "object" || saved === null) return null;
  const value = saved as Record<string, unknown>;
  if (typeof value.folder !== "string") return null;
  const counts = new Map<IssueSaveSkipReason, number>();
  for (const entry of Array.isArray(output?.skipped) ? (output.skipped as unknown[]) : []) {
    const reason = (entry as { reason?: unknown } | null)?.reason;
    if (ISSUE_SAVE_SKIP_REASONS.includes(reason as IssueSaveSkipReason)) counts.set(reason as IssueSaveSkipReason, (counts.get(reason as IssueSaveSkipReason) ?? 0) + 1);
  }
  return {
    folder: value.folder,
    files: Array.isArray(value.files) ? value.files.length : 0,
    cut: value.issueCut === true,
    left: ISSUE_SAVE_SKIP_REASONS.flatMap((reason) => (counts.has(reason) ? [{ reason, count: counts.get(reason) ?? 0 }] : [])),
    ...(value.removed === true ? { after: value.folderKept === true ? "folderKept" : "removed" } : value.left === true ? { after: value.inUse === true ? "inUse" : "notRemoved" } : {}),
  };
}

/** "0 attached files" and "1 attached files" read as a mistake: the sentence has a form for none, one and more, with and without the cut. */
function savedKey(files: number, cut: boolean): "done" | "doneOne" | "doneNone" | "doneCut" | "doneCutOne" | "doneCutNone" {
  if (files === 0) return cut ? "doneCutNone" : "doneNone";
  if (files === 1) return cut ? "doneCutOne" : "doneOne";
  return cut ? "doneCut" : "done";
}

/** Where it was saved, what was left out with why, and what became of it after the run succeeded. The names are in the output below. */
export function savedSentence(saved: NonNullable<ReturnType<typeof savedOf>>, copy: Copy): string {
  const done = fmt(copy.saved[savedKey(saved.files, saved.cut)], { folder: saved.folder, count: saved.files });
  const total = saved.left.reduce((sum, entry) => sum + entry.count, 0);
  const reasons = saved.left.map((entry) => fmt(copy.saved.reason[entry.reason], { count: entry.count })).join(copy.saved.separator);
  return [done, total > 0 ? fmt(copy.saved.left, { count: total, reasons }) : null, saved.after ? copy.saved[saved.after] : null].filter(Boolean).join(" ");
}

/** The workflow list's last-week numbers: only those that are not zero, each with its status word. Empty when none. */
export function outcomeParts(outcomes: WorkflowSummary["outcomes"] | undefined, copy: Copy): string[] {
  if (!outcomes) return [];
  const rows: Array<[string, number]> = [
    ["succeeded", outcomes.succeeded],
    ["failed", outcomes.failed],
    ["cancelled", outcomes.cancelled],
    ["handed-over", outcomes.handedOver],
  ];
  return rows.filter(([, count]) => count > 0).map(([status, count]) => fmt(copy.outcomes.item, { count, status: runStatusLabel(status, copy) }));
}

/** A subject's address as a link, only if it is a web address: it came from a tracker. */
export function subjectHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** An `issue.update` node's assignee, in its card's one line: the account as `@name`, or that the step clears it. */
export function assigneeSummary(assignee: string, copy: Copy): string {
  if (assignee === ISSUE_ASSIGNEE_NONE) return copy.sheet.assigneeCleared;
  return assignee === "" ? "" : `@${assignee.replace(/^@/, "")}`;
}
