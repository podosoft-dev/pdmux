import { Between, In, type Repository } from "typeorm";

import type { SessionDispatch } from "./session-dispatch.entity";
import type { DispatchTarget } from "./session-dispatch.service";

/** How far outside a request's own time its prompt may be stamped: the agent's `ownPromptMargin`. */
const MARGIN_MS = 2_000;

/** Longer than any prompt request runs: a dispatch times out after five minutes at most. */
const LONGEST_MS = 10 * 60_000;

export type SubmittedRow = Pick<SessionDispatch, "textBytes" | "request" | "sentAt" | "finishedAt">;

/**
 * Whether a prompt reported in the whole second `typed` is one that one of `rows` submitted:
 * requests the agent answered `ok`, so their text went in, and Enter with it.
 *
 * ⚠ THIS LETS A RUN GO ON WHERE IT WOULD HAVE STOPPED, SO IT COUNTS ONLY WHAT PDMUX SUBMITTED.
 * Text left in the input box without Enter is submitted by the person who presses it.
 */
export function submittedAt(rows: readonly SubmittedRow[], typed: number): boolean {
  return rows.some((row) => row.textBytes !== 0 && row.request?.submit !== false && row.finishedAt !== null && whileSent(row, typed));
}

/** Whether the second `typed` lies in the time a request was with the agent, whatever became of it. One that never ended: for as long as any can run. */
export function whileSent(row: Pick<SubmittedRow, "sentAt" | "finishedAt">, typed: number): boolean {
  if (!row.sentAt) return false;
  const from = typed * 1000;
  // The agent reports whole seconds: the prompt came in at any moment of this one.
  const to = from + 999;
  return row.sentAt.getTime() - MARGIN_MS <= to && from <= (row.finishedAt?.getTime() ?? row.sentAt.getTime() + LONGEST_MS) + MARGIN_MS;
}

/**
 * Whether the prompt a host reports as a person's, in the second `typed`, is one pdmux submitted
 * into that session itself. `typed` is by the server's clock, as the requests' own times are (`hosts/host-clock.ts`).
 *
 * ⚠ AN OLDER AGENT FORGETS WHAT IT SUBMITTED. Ten minutes after a request ended, the next one to
 * the same session made it report the earlier prompt as a person's, and the lease stopped with
 * nobody at the keyboard (2026-12-16). Agents are updated one by one and some never are, so the
 * server compares with its own record of what it sent.
 *
 * ⚠ NOT "OLDER THAN THE LAST REQUEST". A person's prompt between two requests can be reported
 * after the second, and dropping it would let the run type over them. And not by lease: the
 * session may have changed hands since the prompt went in.
 */
export async function submittedByPdmux(dispatches: Repository<SessionDispatch>, hostId: string, target: DispatchTarget, typed: number): Promise<boolean> {
  const rows = await dispatches.find({
    where: {
      hostId,
      backend: target.backend,
      sessionKey: target.sessionKey,
      action: In(["send", "keys"]),
      status: "done",
      sentAt: Between(new Date(typed * 1000 - LONGEST_MS), new Date((typed + 1) * 1000 + MARGIN_MS)),
    },
    order: { sentAt: "DESC" },
    take: 10,
  });
  return submittedAt(rows, typed);
}
