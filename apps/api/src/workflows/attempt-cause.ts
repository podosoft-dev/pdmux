import type { ExecCause } from "@pdmux/protocol";
import { IsNull, MoreThan, Not, type Repository } from "typeorm";

import { launchedAt } from "./exec-attempts";
import { lostUnsettled, pendingAttempt, triedAgainAt, type CountedStep } from "./exec-pending";
import { keptAttempts } from "./judge-attempts";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * Which attempt a command is sent for and why, as the host is told with it (`execContextSchema`). A script decides by it whether it may do
 * its work again, so everything here errs on one side: `first` and `not-sent` are said only when nothing of the step can have run.
 *
 * ⚠ TOLD FROM THE STEP'S ROW AS THE COMMAND IS SENT, AND KEPT NOWHERE. So it is right after a restart of the server too.
 */

/** The codes of an attempt of which nothing ran: its host was away, or had no place for it. Such an attempt is made again unasked. */
export const RETRYABLE: ReadonlySet<string> = new Set(["HOST_OFFLINE", "AGENT_BUSY", "SESSION_BUSY", "EXEC_BUSY", "JOB_LIMIT", "QUEUE_EXPIRED", "AUTOMATION_PAUSED", "DISPATCH_NOT_SENT"]);

/** A step as it is read before its command is put down on it. */
export interface SentStep extends CountedStep {
  run: Pick<WorkflowRun, "changes" | "continuedFromRunId">;
  step: Pick<WorkflowStep, "nodeId" | "nodeType" | "pass" | "attempt" | "output">;
}

/** Where the runs are read that a run continues. */
export interface EarlierRuns {
  steps: Repository<WorkflowStep>;
  runOf(runId: string): Promise<Pick<WorkflowRun, "continuedFromRunId"> | null>;
}

/** Put on an `agent.run` whose job its host never had, when a pause makes the step let go of it: the next job is not the attempt's first. */
export const NEVER_HAD = { unsent: true } as const;

/** Whether the command of this very attempt was sent before and never got there: what its output still has of that. */
function sentBefore({ nodeType, output }: SentStep["step"]): boolean {
  return launchedAt({ nodeType, output }) !== null || output?.job !== undefined || output?.unsent === NEVER_HAD.unsent;
}

/**
 * Whether the step had begun in a run that this one continues, or in one that that one continues. Also when one of them is not there any
 * more: nobody can say then that it had not.
 */
async function begunEarlier({ run, step }: SentStep, { steps, runOf }: EarlierRuns): Promise<boolean> {
  let runId = run.continuedFromRunId ?? null;
  while (runId !== null) {
    const here = { runId, nodeId: step.nodeId, pass: step.pass };
    if (await steps.exists({ where: [{ ...here, startedAt: Not(IsNull()) }, { ...here, attempt: MoreThan(0) }] })) return true;
    const earlier = await runOf(runId);
    if (!earlier) return true;
    runId = earlier.continuedFromRunId ?? null;
  }
  return false;
}

/**
 * ⚠ AN ATTEMPT OF WHICH NOTHING RAN HANDS ITS OWN CAUSE ON. No command was told it, and `not-sent` in its place would say "nothing ran" of a
 * step whose command failed, or works in the background, two attempts ago.
 *
 * ⚠ `lost` UNTIL THAT IS SETTLED, not for one attempt: the one after it can end before it has looked, and the next would do the work twice.
 */
async function causeOf(sent: SentStep, earlier: EarlierRuns): Promise<ExecCause> {
  const { step } = sent;
  if (lostUnsettled(sent, step.output)) return "lost";
  const waited = pendingAttempt(step.output);
  const byPerson = triedAgainAt(sent);
  const before = keptAttempts(step.output).previousAttempts ?? [];
  for (let attempt = step.attempt; attempt >= 0; attempt--) {
    if (attempt === waited) return "pending";
    if (attempt === 0) break;
    if (attempt === byPerson) return "manual";
    const ended = before.at(attempt - step.attempt - 1) as { code?: unknown } | undefined;
    // An older server did not keep how it ended.
    if (typeof ended?.code !== "string") return "lost";
    if (!RETRYABLE.has(ended.code)) return "retry";
  }
  if (await begunEarlier(sent, earlier)) return "manual";
  return step.attempt > 0 || sentBefore(step) ? "not-sent" : "first";
}

/** What a step's command is told of the attempt it is sent for. `attempt` counts from 1, the step's own from 0. */
export async function attemptContext(sent: SentStep, earlier: EarlierRuns): Promise<{ attempt: number; cause: ExecCause }> {
  return { attempt: sent.step.attempt + 1, cause: await causeOf(sent, earlier) };
}
