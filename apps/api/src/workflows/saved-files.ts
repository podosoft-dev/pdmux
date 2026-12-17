/**
 * The files `issue.get` saved with `save.keep: "untilSucceeded"`: which of a run's steps have some to remove once the run has
 * succeeded, one try at removing them, and when the next try is (`docs/WORKFLOWS.md` §3.4). The engine queues the tries.
 */
import type { IssueSaved } from "@pdmux/core";
import { And, In, IsNull, LessThan, MoreThan, MoreThanOrEqual, Not, type Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import type { AuditEntry } from "../audit/audit-events";
import { removeSavedFiles, type HostFileRemover } from "../issue-trackers/issue-save-remove";
import { isRecord } from "../issue-trackers/tracker";
import { NO_RUN } from "./run-groups";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** How long after a try that did not finish the next one is; after the last of them the files are left where they are. */
export const SAVED_RETRY_MS: readonly number[] = [60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];

/** The runs one look reads, and how long after its end a run is looked at: by then what its end wrote can be read. */
const LOOK_SLICE = 200;
const LOOK_AFTER_MS = 60_000;

/** Where a save that wrote to a host put its files, or null for a step that wrote none (a dry run's save says `sent: false`). */
function savedOf(step: WorkflowStep): IssueSaved | null {
  if (step.nodeType !== "issue.get" || step.status !== "succeeded" || step.output?.sent === false) return null;
  return isRecord(step.output?.saved) ? (step.output.saved as unknown as IssueSaved) : null;
}

/**
 * The run's own saves whose files go when it succeeds. ⚠ NOT A STEP CARRIED OVER FROM AN EARLIER RUN: that run wrote the
 * files and did not succeed, and another run continued from it may be reading them.
 */
function goesOnSuccess(step: WorkflowStep): IssueSaved | null {
  const saved = step.carriedFromRunId === null ? savedOf(step) : null;
  return saved?.keep === "untilSucceeded" ? saved : null;
}

export function removesSaved(status: WorkflowRun["status"], steps: readonly WorkflowStep[]): boolean {
  return status === "succeeded" && steps.some((step) => goesOnSuccess(step) !== null);
}

/**
 * Whether another run was continued from this one: its carried steps name this run's files, and it may be tried again or
 * continued itself, however it ended.
 */
const isContinued = (runs: Repository<WorkflowRun>, run: Pick<WorkflowRun, "id" | "workflowId">): Promise<boolean> =>
  runs.exists({ where: { workflowId: run.workflowId, continuedFromRunId: run.id } });

/** The first save another run made to that host after this step's that is `wanted`. */
async function laterSave(steps: Repository<WorkflowStep>, step: WorkflowStep, hostId: string, wanted: (saved: IssueSaved) => boolean): Promise<boolean> {
  const later = await steps.find({
    where: { ...othersOn(step, hostId), status: "succeeded", finishedAt: MoreThanOrEqual(step.finishedAt ?? new Date(0)) },
    select: { id: true },
  });
  for (const { id } of later) {
    // One at a time: an output holds the whole issue.
    const saved = await steps.findOne({ where: { id } }).then((found) => found && savedOf(found));
    if (saved && wanted(saved)) return true;
  }
  return false;
}

/** The saves other runs made, or are making, to a host. */
const othersOn = (step: Pick<WorkflowStep, "runId">, hostId: string) => ({ nodeType: "issue.get", hostId, runId: Not(step.runId), carriedFromRunId: IsNull() });

/**
 * Whether the folder is another run's since: `used` when one saved there after this step did, `unknown` while one saves to
 * that host, for its folder is told once its save has ended.
 *
 * ⚠ THE FILES THEMSELVES DO NOT SAY IT: the same issue saved again has the same names and the same sizes.
 */
async function savedSince(steps: Repository<WorkflowStep>, step: WorkflowStep, hostId: string, folder: string): Promise<"used" | "unknown" | "free"> {
  if (await laterSave(steps, step, hostId, (saved) => !saved.removed && saved.folder === folder)) return "used";
  return (await steps.exists({ where: { ...othersOn(step, hostId), status: In(["running", "waiting"]) } })) ? "unknown" : "free";
}

/**
 * The carried step whose files a run that succeeded no longer has: they were removed, or are about to be. Nothing may be
 * continued on top of it.
 *
 * ⚠ THE FILES OF A RUN THAT ANOTHER WAS CONTINUED FROM ARE THERE: no try removes them, however often it is asked for, and no
 * save replaces a file. Only when another run could save to that folder since had they gone before: what is there is that run's.
 */
export async function savedGone(
  { runs, steps }: { runs: Repository<WorkflowRun>; steps: Repository<WorkflowStep> },
  from: Pick<WorkflowRun, "id" | "workflowId" | "status">,
  kept: readonly WorkflowStep[],
): Promise<WorkflowStep | null> {
  if (from.status !== "succeeded") return null;
  for (const step of kept) {
    const saved = goesOnSuccess(step);
    if (!saved) continue;
    const there = !saved.removed && step.hostId !== null && (await isContinued(runs, from))
      && !(await laterSave(steps, step, step.hostId, (other) => other.folder === saved.folder));
    if (!there) return step;
  }
  return null;
}

/**
 * One try at removing what a run that succeeded saved. A step whose files are gone says so in its output, and so does one
 * whose files are left: after the last try, or because another run may read them (`inUse`). Returns when to try again, or
 * null when there is nothing more to do.
 *
 * ⚠ WHO ELSE READS THE FILES IS ASKED AT EVERY TRY, NOT WHEN THE REMOVAL IS QUEUED: a try may come a day after the run's end.
 */
export async function removeSavedOf(
  { runs, steps }: { runs: Repository<WorkflowRun>; steps: Repository<WorkflowStep> },
  files: HostFileRemover | null,
  run: Pick<WorkflowRun, "id" | "workflowId" | "organizationId" | "ownerId" | "ownerName" | "status">,
  attempt: number,
  audit: (entry: AuditEntry) => void,
): Promise<number | null> {
  if (run.status !== "succeeded") return null;
  const next = SAVED_RETRY_MS[attempt] ?? null;
  let waiting = false;
  for (const step of await steps.find({ where: { runId: run.id, nodeType: "issue.get" } })) {
    const saved = goesOnSuccess(step);
    if (!saved || saved.removed || saved.left) continue;
    const folder = (await isContinued(runs, run)) ? "used" : step.hostId ? await savedSince(steps, step, step.hostId, saved.folder) : "free";
    const inUse = folder === "used";
    const removal = files && step.hostId && folder === "free" ? await removeSavedFiles(files, run.organizationId, step.hostId, saved) : { done: false as const };
    if (!removal.done && !inUse && next !== null) {
      waiting = true;
      continue;
    }
    const after = removal.done ? { removed: true, ...(removal.folderKept ? { folderKept: true } : {}) } : { left: true, ...(inUse ? { inUse } : {}) };
    await steps.update({ id: step.id }, { output: { ...step.output, saved: { ...saved, ...after } } } as QueryDeepPartialEntity<WorkflowStep>);
    // ⚠ COUNTS AND IDS ONLY: the folder may be named after the issue, and the files are.
    audit({
      action: removal.done ? "workflow.saved.removed" : "workflow.saved.left",
      actorId: run.ownerId,
      actorName: run.ownerName,
      targetType: "workflow-run",
      targetId: run.id,
      metadata: { workflowId: run.workflowId, stepId: step.id, hostId: step.hostId, files: saved.files.length + 1, ...(inUse ? { inUse } : {}) },
    });
  }
  return waiting ? next : null;
}

/** The try a run that ended so long ago has come to. Never past the last but one: files nobody asked for since get two more. */
function tryAfter(elapsedMs: number): number {
  let due = 0;
  const come = SAVED_RETRY_MS.filter((wait) => (due += wait) <= elapsedMs).length;
  return Math.min(come, SAVED_RETRY_MS.length - 1);
}

/**
 * Finds the runs that succeeded and whose files nobody removes: the server went down between the run's end and the job that
 * removes them, or the queue lost that job.
 *
 * ⚠ EACH RUN IS LOOKED AT ONCE BY A SERVER, the ones that ended before it started as well. One whose files wait for a host
 * that is away looks the same as a lost one, and is asked for one more try under the key its own tries use: nothing is
 * removed twice (`removeSavedOf` reads the marks), and its next try stays the one it was.
 */
export class SavedFilesLook {
  private from = new Date(0);
  private to: Date | null = null;
  private after = NO_RUN;

  constructor(
    private readonly runs: Repository<WorkflowRun>,
    private readonly steps: Repository<WorkflowStep>,
    private readonly slice = LOOK_SLICE,
  ) {}

  /** One page. `again` asks for a try; when it throws, the next look begins with the same page. */
  async next(now: number, again: (runId: string, attempt: number) => Promise<unknown>): Promise<void> {
    this.to ??= new Date(now - LOOK_AFTER_MS);
    const ended = await this.runs.find({
      where: {
        status: "succeeded",
        checkOnly: false,
        dryRunFiles: IsNull(),
        finishedAt: And(MoreThanOrEqual(this.from), LessThan(this.to)),
        id: MoreThan(this.after),
      },
      select: { id: true, finishedAt: true },
      order: { id: "ASC" },
      take: this.slice,
    });
    const saves = ended.length === 0 ? [] : await this.steps.find({ where: { runId: In(ended.map((run) => run.id)), nodeType: "issue.get", status: "succeeded", carriedFromRunId: IsNull() }, select: { id: true, runId: true } });
    for (const run of ended) {
      for (const { id } of saves.filter((save) => save.runId === run.id)) {
        // One at a time: an output holds the whole issue.
        const step = await this.steps.findOne({ where: { id } });
        const saved = step && goesOnSuccess(step);
        if (!saved || saved.removed || saved.left) continue;
        await again(run.id, tryAfter(now - (run.finishedAt?.getTime() ?? now)));
        break;
      }
    }
    const last = ended.length === this.slice ? ended.at(-1) : undefined;
    if (last) this.after = last.id;
    else [this.from, this.to, this.after] = [this.to, null, NO_RUN];
  }
}
