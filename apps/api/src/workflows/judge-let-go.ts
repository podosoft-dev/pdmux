import { Equal, IsNull, type Repository } from "typeorm";

import type { AskVerdict } from "./ask-decide";
import type { WorkflowStep } from "./workflow.entity";

type Asked = Pick<WorkflowStep, "dispatchId" | "output">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the judge that a question of a task or a wait was sent to has answered; null while the step has no answer of it. */
export function verdictOn({ dispatchId, output }: Asked): AskVerdict | null {
  const got = output?.deskResult;
  return dispatchId !== null && isRecord(got) && got.commandId === dispatchId && isRecord(got.verdict) ? (got.verdict as unknown as AskVerdict) : null;
}

/**
 * Lets go of a judge whose time is over. The step as it is then: without the judge's id, or with it and with the answer that came after all.
 * Null when another loop has the step.
 *
 * ⚠ ONLY WHILE NO ANSWER IS THERE. It can be put on the step until this very write, and what is saved after it would take its place: a
 * person would be asked what the judge had decided, and what the judge cost would be lost. One that comes later finds its id gone.
 */
export async function letJudgeGo(steps: Repository<WorkflowStep>, { id, dispatchId }: Pick<WorkflowStep, "id" | "dispatchId">, date: () => Date): Promise<Asked | null> {
  if (dispatchId === null) return null;
  for (;;) {
    const now = await steps.findOne({ where: { id, dispatchId, status: "running" } });
    if (!now || verdictOn(now)) return now;
    // The answer and the claim can share a millisecond. Compare the output too, as JSON text on SQLite and jsonb on PostgreSQL.
    const output = now.output === null ? IsNull() : Equal(JSON.stringify(now.output));
    const moved = await steps.update({ id, dispatchId, status: "running", updatedAt: now.updatedAt, output }, { dispatchId: null, updatedAt: date() });
    if (moved.affected) return { dispatchId: null, output: now.output };
  }
}
