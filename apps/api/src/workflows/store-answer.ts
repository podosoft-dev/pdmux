import { In, type Repository } from "typeorm";

import type { WorkflowStep, WorkflowStepStatus } from "./workflow.entity";

/** The steps an answer is still for: it is waited for, or a person is asked what became of it. */
const STILL_ASKED: WorkflowStepStatus[] = ["queued", "running", "waiting", "needs-attention"];

/**
 * Writes what a tracker, another server or the host of a session answered onto the step that asked; false when the step is over, or asks
 * something else by now, and then nobody has to look at it.
 *
 * ⚠ A STEP THAT IS OVER KEEPS THE ID OF WHAT IT ASKED, so the id alone finds it: an answer after its time limit, a cancel or a person's
 * "skip" took the place of what the step had ended with, which the steps after it and the run page read. The audit has such an answer.
 */
export async function storeAnswer(steps: Repository<WorkflowStep>, stepId: string, askedId: string, output: Record<string, unknown>, updatedAt: Date): Promise<boolean> {
  const moved = await steps.update({ id: stepId, dispatchId: askedId, status: In(STILL_ASKED) }, { output: output as object, updatedAt });
  return Boolean(moved.affected);
}
