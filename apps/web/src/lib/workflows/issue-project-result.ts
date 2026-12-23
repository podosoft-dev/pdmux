/**
 * What an `issue.find` over several repositories says of them after it ran: the one it chose, those it could not read and how many
 * it did not get to. Read from the step's stored output, for the run's page and for the rows of the editor.
 */
import type { Messages } from "#lib/i18n/messages.js";
import { fmt } from "#lib/i18n/index.js";
import { landWords } from "./issue-project-form";
import { latestSteps } from "./run-model";
import { formatFlowClock, formatFlowDateTime, sameFlowDay } from "./time";
import type { WorkflowRunDetail, WorkflowRunView, WorkflowStepView } from "./types";

type Copy = Messages["workflows"];
type Output = Record<string, unknown> | null | undefined;

export interface ProjectError {
  project: string;
  code: string;
  status: number | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function projectErrorsOf(output: Output): ProjectError[] {
  const errors: unknown = output?.projectErrors;
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((error: unknown): ProjectError[] =>
    isRecord(error) && typeof error.project === "string" ? [{ project: error.project, code: String(error.code ?? ""), status: typeof error.status === "number" ? error.status : null }] : [],
  );
}

/** Why it could not be read, in a sentence. ⚠ The limit comes first: GitHub answers it with 403 as well. */
export function projectErrorText({ code, status }: Pick<ProjectError, "code" | "status">, copy: Copy): string {
  const words = copy.issueProjects.unreadable;
  if (code === "ISSUE_TRACKER_RATE_LIMITED") return words.limited;
  if (code === "ISSUE_NOT_FOUND") return words.missing;
  if (code === "ISSUE_TRACKER_DENIED") return words.denied;
  if (code === "ISSUE_STEP_TIME_UP") return words.time;
  if (code === "ISSUE_PROJECT_REQUIRED" || code === "ISSUE_PROJECT_INVALID") return words.name;
  if (code === "ISSUE_TRACKER_UNAVAILABLE" || (status !== null && status >= 500)) return words.unavailable;
  return words.other;
}

export interface RepositoryFact {
  key: string;
  label: string;
  value: string;
}

/** The repository a find chose and how a change goes in there, for the step's short facts. */
export function repositoryFacts(output: Output, copy: Copy): RepositoryFact[] {
  const chosen: unknown = output?.repository;
  if (!isRecord(chosen) || typeof chosen.project !== "string") return [];
  const words = copy.issueProjects;
  return [
    { key: "repository", label: words.project, value: chosen.project },
    { key: "land", label: words.land, value: landWords(chosen, copy) },
    ...(typeof chosen.check === "string" && chosen.check !== "" ? [{ key: "check", label: words.check, value: chosen.check }] : []),
  ];
}

/** That some were not looked at, and why: a tracker that limits the connection ends the round before its time is up. */
export function notLookedText(output: Output, copy: Copy): string | null {
  const count: unknown = output?.projectsNotLooked;
  if (typeof count !== "number" || count <= 0) return null;
  const limited = projectErrorsOf(output).some((error) => error.code === "ISSUE_TRACKER_RATE_LIMITED");
  return fmt(limited ? copy.issueProjects.notLookedLimited : copy.issueProjects.notLooked, { count });
}

export interface LastErrors {
  /** When the step ended. */
  at: string;
  errors: ProjectError[];
}

interface Runs {
  runs(workflowId: string, limit: number, subject: string, showQuiet: boolean): Promise<{ runs: WorkflowRunView[] }>;
  getRun(runId: string): Promise<Pick<WorkflowRunDetail, "steps">>;
}

/** Runs looked through for one whose find has ended: the newest may still wait in line. */
const RUNS_READ = 5;

function endedFind(steps: readonly WorkflowStepView[], nodeId: string): WorkflowStepView | null {
  const step = latestSteps(steps).get(nodeId);
  return step?.nodeType === "issue.find" && step.finishedAt !== null && (step.status === "succeeded" || step.status === "failed") ? step : null;
}

/** What this step could not read when it last ran; null when it never did, or what it said is not kept for this reader. */
export async function lastProjectErrors(api: Runs, workflowId: string, nodeId: string): Promise<LastErrors | null> {
  // With the runs that only checked: a queue that found nothing is one, and it is the one that looked everywhere.
  const { runs } = await api.runs(workflowId, RUNS_READ, "", true);
  for (const run of runs) {
    if (run.onlyNodeId) continue;
    const step = endedFind((await api.getRun(run.id)).steps, nodeId);
    if (step?.finishedAt) return { at: step.finishedAt, errors: projectErrorsOf(step.output) };
  }
  return null;
}

/** "Today 15:30, …", or with the date when it was another day. */
export function lastErrorText(error: ProjectError, at: string, now: string, copy: Copy, locale: string): string {
  const time = sameFlowDay(at, now, locale) ? fmt(copy.issueProjects.today, { time: formatFlowClock(at, locale).slice(0, 5) }) : formatFlowDateTime(at, locale);
  return fmt(copy.issueProjects.lastRun, { time, reason: projectErrorText(error, copy) });
}
