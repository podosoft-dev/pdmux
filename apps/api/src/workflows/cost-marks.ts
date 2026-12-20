import { LessThan, type EntityManager } from "typeorm";

import { WorkflowCostMark } from "./workflow.entity";

/**
 * What an AI conversation has cost in total, as its CLI says it: the sum over every turn so far, also those of earlier steps
 * and runs that went on in it. Steps are added up, so each may only count what the total grew by since the workflow last heard
 * of that conversation: the mark. `countingTotal` is the only reader and writer of the marks.
 */
export interface ConversationTotal {
  conversationId: string;
  totalCostUsd: number;
}

/** The same with the workflow that hears of it. */
export type ReportedTotal = ConversationTotal & { workflowId: string };

/** What a total adds to what was counted `before`. `below`: it is less than that, so it adds nothing. */
export interface Growth {
  costUsd: number;
  before: number;
  below: boolean;
}

/**
 * How long a conversation is remembered after the last total it was heard of with. One that goes on after that counts whole
 * again. Claude Code itself forgets a conversation after 30 days, unless its settings say otherwise.
 */
export const COST_MARK_MS = 90 * 24 * 60 * 60_000;

/** Away with what adding and taking away leaves at the end of a number: a CLI says no more than these digits. */
const cents = (costUsd: number): number => Math.round(costUsd * 1e9) / 1e9;

/**
 * Runs `write`, which puts a cost onto a step, with what `total` grew by since the workflow's last total of that conversation;
 * the mark then moves up to it, if `write` says that it wrote. Without a total there is nothing to count, and no transaction.
 *
 * ⚠ THE MARK AND THE STEP IN ONE TRANSACTION, THE MARK'S ROW LOCKED FIRST. Two steps that report one conversation at the same
 * moment would both count from the old mark, and a server that stops between the two writes would lose the cost or count it twice.
 * ⚠ `write` uses only the manager it is given.
 */
export async function countingTotal(
  manager: EntityManager,
  total: ReportedTotal | null,
  at: Date,
  write: (growth: Growth | null, manager: EntityManager) => Promise<boolean>,
): Promise<boolean> {
  if (!total) return write(null, manager);
  const postgres = manager.connection.options.type === "postgres";
  const { workflowId, conversationId, totalCostUsd } = total;
  const counted = async (within: EntityManager): Promise<boolean> => {
    const marks = within.getRepository(WorkflowCostMark);
    // ⚠ A ROW TO LOCK, THERE FOR THE FIRST TOTAL TOO: of two first ones, the second waits here until the first is written.
    await marks.createQueryBuilder().insert().values({ workflowId, conversationId, totalCostUsd: 0, reportedAt: at }).orIgnore().execute();
    const mark = await marks.findOneOrFail({ where: { workflowId, conversationId }, ...(postgres ? { lock: { mode: "pessimistic_write" as const } } : {}) });
    const written = await write({ costUsd: cents(Math.max(0, totalCostUsd - mark.totalCostUsd)), before: mark.totalCostUsd, below: totalCostUsd < mark.totalCostUsd }, within);
    if (written) await marks.update({ workflowId, conversationId }, { totalCostUsd: Math.max(mark.totalCostUsd, totalCostUsd), reportedAt: at });
    return written;
  };
  // READ COMMITTED by name, whatever the server's default is: the reads after the lock must see what its last holder wrote. SQLite
  // has one connection, which the transaction has for itself.
  return postgres ? manager.transaction("READ COMMITTED", counted) : manager.transaction(counted);
}

/** Forgets the conversations nobody reported for a long time. */
export async function sweepCostMarks(manager: EntityManager, now: number): Promise<void> {
  await manager.getRepository(WorkflowCostMark).delete({ reportedAt: LessThan(new Date(now - COST_MARK_MS)) });
}
