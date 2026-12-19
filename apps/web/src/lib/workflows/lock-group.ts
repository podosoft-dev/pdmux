/**
 * A workflow's `concurrency` as the settings screen edits it, and a run's wait for its lock group in words.
 */
import type { WorkflowConcurrency, WorkflowDefinition } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { LockGroupView, WorkflowRunView } from "./types";

type Copy = Messages["workflows"];

/** How many of the runs ahead the screen names; the rest are counted. */
export const AHEAD_SHOWN = 3;

/** The most runs ahead the server counts (`blockersOf` of the API): that many can be more. */
const AHEAD_COUNTED = 10;

/**
 * The definition's `concurrency` after one field changed; undefined when nothing of it is left. A value of undefined
 * takes the key away.
 *
 * ⚠ THE FIELDS ARE INDEPENDENT. An empty run limit takes `maxRuns` away and nothing else, and an empty group takes
 * only what says how the group is used. A group just named is `exclusive` until the person chooses: the choice that
 * lets nothing run beside it.
 */
export function withConcurrency(now: WorkflowConcurrency | undefined, patch: { [Key in keyof WorkflowConcurrency]?: WorkflowConcurrency[Key] | undefined }): WorkflowConcurrency | undefined {
  const next: WorkflowConcurrency = { ...now, ...patch } as WorkflowConcurrency;
  if (!next.group) {
    for (const key of ["group", "mode", "waitMinutes", "noticeMinutes"] as const) delete next[key];
  } else next.mode ??= "exclusive";
  for (const key of Object.keys(next) as (keyof WorkflowConcurrency)[]) if (next[key] === undefined) delete next[key];
  return Object.keys(next).length > 0 ? next : undefined;
}

/** A number field's text as its value: empty is no value, and what is not a number is kept out of the draft as NaN for the check to refuse. */
export function minutesOf(text: string): number | undefined {
  return text.trim() === "" ? undefined : Number(text);
}

/** The other workflows that name the group, so a name typed wrong shows as a group nobody else is in. */
export function groupPeers(groups: readonly LockGroupView[], name: string | undefined, workflowId: string): LockGroupView["workflows"] {
  return groups.find((group) => group.name === name)?.workflows.filter((workflow) => workflow.id !== workflowId) ?? [];
}

export interface GroupWait {
  title: string;
  ahead: Array<{ runId: string; name: string; status: string }>;
  /** Runs ahead that are not named. */
  more: number;
  /** How many are ahead in words, for a reader who is not told which; null when they are named or there is none. */
  unnamed: string | null;
  sinceMs: number;
  expiresAt: string | null;
}

/** What a run that stands in line for its group waits for; null for any other run. */
export function groupWaitOf(run: Pick<WorkflowRunView, "status" | "group">, copy: Copy): GroupWait | null {
  const group = run.group;
  if (!group || group.state !== "waiting" || run.status !== "queued") return null;
  // ⚠ NO NAMES IS NOT NOBODY AHEAD: somebody the run is shared with reads only how many.
  const count = group.blockedBy.length === 0 ? (group.ahead ?? 0) : 0;
  const ahead = group.blockedBy.map((blocker) => ({ runId: blocker.runId, name: blocker.workflowName ?? copy.runView.title, status: blocker.status }));
  return {
    title: fmt(copy.groupWait.title, { group: group.name }),
    ahead: ahead.slice(0, AHEAD_SHOWN),
    more: Math.max(0, ahead.length - AHEAD_SHOWN),
    unnamed: count > 0 ? fmt(count < AHEAD_COUNTED ? copy.groupWait.aheadCount : copy.groupWait.aheadAtLeast, { count }) : null,
    sinceMs: group.since ? Date.parse(group.since) : Number.NaN,
    expiresAt: group.expiresAt,
  };
}
