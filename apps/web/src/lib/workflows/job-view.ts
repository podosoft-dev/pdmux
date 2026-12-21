/**
 * A step whose work is a job of its host: Claude without a screen (`agent.run`), or a command that runs detached (`host.exec`).
 *
 * ⚠ THE OUTPUT NAMES NO STATE. What such a step is doing is read from what its job has, or no longer has
 * (docs/WORKFLOWS.md §3.16.4, §3.21): `test/workflow-job-states.test.ts` holds this file to what the server writes.
 */
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { formatElapsed } from "./run-model";
import { formatFlowDateTime } from "./time";
import type { WorkflowStepView } from "./types";

type Output = Record<string, unknown>;
type Copy = Messages["workflows"];
type Step = Pick<WorkflowStepView, "nodeType" | "status" | "output">;

const record = (value: unknown): Output | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Output) : null);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const JOB_STEPS: ReadonlySet<string> = new Set(["agent.run", "host.exec"]);
const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "running", "waiting"]);

/** What a job on its host is doing: sent and not heard of, at work, told to stop, or ended before its step is. */
export type JobDoing = "sent" | "working" | "stopping" | "ended";

/** Null for a step that has no job now: it never had one, waits to send it, or is over. */
export function jobDoing(step: Step): JobDoing | null {
  const job = JOB_STEPS.has(step.nodeType) && UNDER_WAY.has(step.status) ? record(step.output?.job) : null;
  if (!job) return null;
  const stop = record(job.stop);
  // ⚠ ITS END CAN BE THERE BEFORE THE STEP'S: a step is settled when its run goes on, and a run that waits for a person does not.
  // Of a run that is over the step is settled at once, and until then it is what it was: being stopped.
  if (record(job.end)) return text(stop?.why) === "ended" ? "stopping" : "ended";
  return stop ? "stopping" : job.seen === true ? "working" : "sent";
}

/** The status word of a step whose job is on its host: the engine waits, the job works or is being stopped. Null for any other. */
export function jobStatus(step: Step): "running" | "stopping" | null {
  const doing = jobDoing(step);
  return doing === "stopping" ? "stopping" : doing === "working" || doing === "sent" ? "running" : null;
}

/** A job's time: how long it has run, and how long it may. Null where the host did not say when it began, or the page does not know the limit. */
export function jobTime(step: Step, config: Readonly<Output> | null | undefined, now: number, copy: Copy): { passed: string | null; limit: string | null } {
  const minutes = config?.timeLimitMinutes;
  const since = Date.parse(text(record(step.output?.job)?.startedAt));
  return {
    passed: Number.isFinite(since) ? formatElapsed(now - since, copy.elapsed) : null,
    limit: typeof minutes === "number" ? formatElapsed(minutes * 60_000, copy.elapsed) : null,
  };
}

/** Which sentence says that a job is being stopped, by why it is. */
export function stoppingWords(step: Step): "stopping" | "stoppingLate" | "stoppingRemoved" {
  const why = text(record(record(step.output?.job)?.stop)?.why);
  return why === "timeout" ? "stoppingLate" : why === "host-removed" ? "stoppingRemoved" : "stopping";
}

/** The codes of a stop that could not be confirmed. */
const UNCONFIRMED: ReadonlySet<string | null> = new Set(["JOB_STOP_UNCONFIRMED", "EXEC_STOP_UNCONFIRMED"]);

/** That the job of a step is gone after all, and since when pdmux knows. Null while nobody said so, and for every other step. */
export function goneText(step: Pick<WorkflowStepView, "nodeType" | "output">, host: string | null, copy: Copy, locale: string): string | null {
  const gone = text(step.output?.goneAt);
  if (!JOB_STEPS.has(step.nodeType) || gone === "") return null;
  const words = step.nodeType === "agent.run" ? copy.runView.agentRun.gone : copy.runView.commandJob.gone;
  return fmt(words, { host: host ?? copy.runView.agentRun.theHost, time: formatFlowDateTime(gone, locale) });
}

/** The same in place of the code's own sentence ("it is not known whether …"), which is over. Null while that still holds. */
export function confirmedSince(step: Pick<WorkflowStepView, "nodeType" | "code" | "output">, host: string | null, copy: Copy, locale: string): string | null {
  return UNCONFIRMED.has(step.code) ? goneText(step, host, copy, locale) : null;
}

/** What there is to say of a detached command beside its code: what it does on its host, or that it is gone. Null for any other step. */
export function commandJobLine(step: Pick<WorkflowStepView, "nodeType" | "status" | "output">, config: Readonly<Output> | null | undefined, host: string | null, now: number, copy: Copy, locale: string): string | null {
  if (step.nodeType !== "host.exec") return null;
  const words = copy.runView.commandJob;
  const on = host ?? copy.runView.agentRun.theHost;
  const doing = jobDoing(step);
  if (doing === "stopping") return fmt(words[stoppingWords(step)], { host: on });
  if (doing === "sent") return fmt(words.sent, { host: on });
  if (doing !== "working") return goneText(step, host, copy, locale);
  const { passed, limit } = jobTime(step, config, now, copy);
  return passed === null || limit === null ? fmt(words.workingPlain, { host: on }) : fmt(words.working, { host: on, passed, limit });
}

type InLine = Pick<WorkflowStepView, "nodeType" | "status" | "waitingFor" | "output">;

/**
 * What a job that has not begun waits for on its host: one of its places (`full`), or for an earlier job of the workflow to be gone there
 * (`earlier`). `either`: the step of an older server, which does not say which of the two. Null for a step that waits for neither.
 */
export function jobInLine(step: InLine, config: Readonly<Output> | null | undefined): "full" | "earlier" | "either" | null {
  if (!UNDER_WAY.has(step.status)) return null;
  const why = text(step.output?.heldFor);
  // Claude's step says it by what it waits for: a place is the line's, and an earlier job is looked after by time.
  if (step.nodeType === "agent.run") return step.waitingFor === "slot" ? "full" : step.status === "waiting" && why === "earlier" ? "earlier" : null;
  if (step.nodeType !== "host.exec" || config?.detached !== true || step.waitingFor !== "slot") return null;
  return why === "full" || why === "earlier" ? why : "either";
}

/** A detached command that waits in line on its host, as a sentence. Null for any other step. */
export function commandInLine(step: InLine, config: Readonly<Output> | null | undefined, host: string | null, copy: Copy): string | null {
  const why = step.nodeType === "host.exec" ? jobInLine(step, config) : null;
  if (why === null) return null;
  const words = copy.runView.commandJob;
  return fmt(why === "full" ? words.placeFull : why === "earlier" ? words.placeEarlier : words.place, { host: host ?? copy.runView.agentRun.theHost });
}

/** The same in a few words, for a line that has the step's name already. Null where the two are not told apart, and for any other step. */
export function inLineShort(step: InLine, config: Readonly<Output> | null | undefined, copy: Copy): string | null {
  const why = jobInLine(step, config);
  return why === "full" || why === "earlier" ? copy.runView.jobLine[why] : null;
}

/** What a shell ends with whose command a signal ended: SIGTERM, and SIGKILL after it. The agent says -1 of a process of its own. */
const SIGNAL_CODES: ReadonlySet<number> = new Set([143, 137]);
/** The codes of a step whose command was stopped. A cancelled one has the code its run gives it. */
const STOPPED_CODES: ReadonlySet<string | null> = new Set(["EXEC_STOPPED", "EXEC_STOP_UNCONFIRMED", "EXEC_TIMEOUT"]);

/**
 * Whether a command's exit code is that of its stop and says nothing of the command. ⚠ OF A DETACHED ONE ONLY: any other goes on
 * when its run is cancelled, and what it ends with is its own.
 */
export function stoppedExit(step: Pick<WorkflowStepView, "nodeType" | "status" | "code">, config: Readonly<Output> | null | undefined, exitCode: number): boolean {
  return step.nodeType === "host.exec" && config?.detached === true && (step.status === "cancelled" || STOPPED_CODES.has(step.code)) && (exitCode < 0 || SIGNAL_CODES.has(exitCode));
}
