/**
 * The issue files a dry run saves when whoever started it asked for them (`dryRunFiles`), so that a later step reads what it
 * would read in a run: where they go, what the step says of them, and their removal once the run has ended
 * (`docs/WORKFLOWS.md` §5.6).
 *
 * ⚠ THE FOLDER IS THE SERVER'S, MADE FROM THE RUN'S ID. Nothing is written to the folder the workflow names, and the removal
 * takes the whole folder with it, so its path is never read from a step, whose output holds text from outside.
 */
import type { IssueSaved, IssueSaveSkipped } from "@pdmux/core";

import { isGone, type HostFileRemover } from "../issue-trackers/issue-save-remove";
import type { FileWriter } from "../issue-trackers/issue-save-write";
import { isRecord, TrackerFailure } from "../issue-trackers/tracker";
import type { WouldSend } from "./dry-run";
import type { WorkflowStep } from "./workflow.entity";

/** `workflow_runs.dryRunFiles`: the files may be on a host, or they are removed. Null on a run that was asked for none. */
export type DryRunFiles = "kept" | "removed";

const FOLDER = /^pdmux-issues\/dry-run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The one folder of a dry run's files, relative to the host account's home. */
export function dryRunFolder(runId: string): string {
  const folder = `pdmux-issues/dry-run-${runId}`;
  if (!FOLDER.test(folder)) throw new TrackerFailure("SAVE_FOLDER_INVALID", "The folder of a dry run's files is named after the run", "never");
  return folder;
}

/** Writes a dry run's files, and nothing outside the run's own folder. */
export function temporaryWriter(write: FileWriter, runId: string): FileWriter {
  const inside = `${dryRunFolder(runId)}/`;
  return async (files) => {
    if (!files.folder.startsWith(inside) || files.folder.includes("..")) throw new TrackerFailure("SAVE_FOLDER_INVALID", "A dry run saves only to its own folder", "never");
    await write(files);
  };
}

/** What the step keeps: where the files are for now, and what a run would have saved to the folder the workflow names. */
export function temporarySave(outcome: { saved: IssueSaved; skipped: IssueSaveSkipped[] }, planned: { host: string; folder: string }, path: string | null): {
  saved: IssueSaved;
  skipped: IssueSaveSkipped[];
  sent: false;
  wouldSend: WouldSend;
} {
  const { saved, skipped } = outcome;
  const within = (file: string): string => file.slice(saved.folder.length + 1);
  const attached = saved.files.reduce((sum, file) => sum + (file.size ?? 0), 0);
  return {
    saved: { ...saved, ...(path !== null ? { path } : {}), temporary: true },
    skipped,
    sent: false,
    wouldSend: {
      kind: "save",
      host: planned.host,
      folder: planned.folder,
      files: [{ path: within(saved.issuePath), size: saved.bytes - attached }, ...saved.files.map((file) => ({ path: within(file.path), size: file.size }))],
      skipped: skipped.map(({ name, reason }) => ({ name, reason })),
    },
  };
}

/** A step whose files a dry run has removed, or will once it has ended: what comes after it cannot go on without them. */
export function temporaryStep(steps: readonly WorkflowStep[]): WorkflowStep | null {
  return steps.find((step) => step.nodeType === "issue.get" && step.status === "succeeded" && isRecord(step.output?.saved) && step.output.saved.temporary === true) ?? null;
}

/**
 * Whether the run's end cut a save short that may still be writing: the step was closed, the write was not. What it writes
 * after a removal would stay for good, so the removal waits until the save has said it is over, or its time is up.
 */
export function stillWriting(steps: readonly WorkflowStep[], now: number): boolean {
  return steps.some((step) => step.nodeType === "issue.get" && step.hostId !== null && step.status === "cancelled" && step.deadlineAt !== null && step.deadlineAt.getTime() > now);
}

/** Removes the run's folder from a host. False when the host is away or did not say it is gone. */
export async function removeDryRunFolder(files: HostFileRemover, organizationId: string, hostId: string, runId: string): Promise<boolean> {
  const folder = dryRunFolder(runId);
  try {
    const removed = await files.remove(organizationId, hostId, folder, true);
    // ⚠ The agent's error is a sentence: that there is nothing to remove is read from a listing (`isGone`).
    return removed.error === null || (await isGone(files, organizationId, hostId, folder));
  } catch {
    return false;
  }
}
