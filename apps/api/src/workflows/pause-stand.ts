/**
 * A step that waits and would act next stands still while its run or the organization's automation is
 * paused, as `agent.run` does (`agent-run-jobs.ts`): its next look is what would type into the session, or
 * take one. The step keeps since when it stands on its output, and its time limit moves on by that time
 * before its next look outside the pause, so a pause is not taken from the wait.
 *
 * A step with a question its AI answers goes on hearing its session in the pause (`ask-desk.ts`): each look
 * moves its limit on by the time since the last one, and it stands again while the question is open.
 */

type Output = Record<string, unknown>;

/** The one mark: when a look first found the step waiting in a pause, in the server's milliseconds. */
export function stoodSince(output: Output | null | undefined): number | null {
  const since = output?.pausedSince;
  return typeof since === "number" ? since : null;
}

/** The output of a step that begins to stand still; null when it does already. */
export function stands(output: Output | null | undefined, now: number): Output | null {
  return stoodSince(output) === null ? { ...output, pausedSince: now } : null;
}

/** What a step that stood goes on with: its output without the mark, and its time limit moved by the pause. Null when it did not stand. */
export function goesOn(output: Output | null | undefined, deadlineAt: Date | null, now: number): { output: Output; deadlineAt: Date | null } | null {
  const since = stoodSince(output);
  if (since === null) return null;
  const { pausedSince: _, ...rest } = output ?? {};
  return { output: rest, deadlineAt: deadlineAt && new Date(deadlineAt.getTime() + Math.max(0, now - since)) };
}
