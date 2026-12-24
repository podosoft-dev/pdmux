import { judgeLeader, judgeOutcome, judgeSettled, judgeVoteRule, type JudgeVote } from "@pdmux/core";
import { keptAttempts, nextAttemptOutput, type AttemptEnd } from "./judge-attempts";
import { signInOutput } from "./judge-login";
import { keptAi } from "./pick-ai";

/**
 * A judge step that asks more than once (`config.votes`), one answer after another on the same step.
 *
 * The answers so far, with what they cost together, stand on the step's output beside its earlier attempts: a server that
 * starts again goes on from them, and a step that fails after some of them still says what was answered and paid for.
 */

type Output = Record<string, unknown>;

/** How one answer ended, as the step would end if it asked only once. */
interface Answered {
  kind: string;
  status?: string;
  message?: string;
  output?: Output;
}

function votesOf(output: Output | null | undefined): JudgeVote[] {
  return Array.isArray(output?.votes) ? (output.votes as JudgeVote[]) : [];
}

/** The sum of what was reported; null when nothing was. Rounded far below a cent, so 0.1 and 0.2 are shown as 0.3. */
const total = (...parts: unknown[]): number | null => {
  const known = parts.filter((part): part is number => typeof part === "number");
  return known.length === 0 ? null : Math.round(known.reduce((sum, part) => sum + part, 0) * 1e9) / 1e9;
};

/** The answers so far and what they cost, to be carried onto what replaces the step's output. Nothing when there are none. */
export function keptVotes(output: Output | null | undefined): { votes?: JudgeVote[]; costUsd?: number | null; durationMs?: number | null } {
  const votes = votesOf(output);
  return votes.length > 0 ? { votes, costUsd: total(output?.costUsd), durationMs: total(output?.durationMs) } : {};
}

/**
 * What a judge step goes on with when its next question never reached the host and the server asks it again by itself: the
 * answers it has, the AI that gave them and what they cost stay, so only the ones it lacks are asked for. The question that was not sent is an
 * earlier attempt with its code and its sentence. Null when there is no answer yet: the step starts over, as any other does.
 */
export function askOnOutput(output: Output | null | undefined, unsent: AttemptEnd): Output | null {
  const kept = keptVotes(output);
  return kept.votes ? { ...nextAttemptOutput(keptAttempts(output), unsent), ...kept, ...keptAi(output) } : null;
}

/**
 * What one answer makes of a step that asks several times: the step's own end, or the answers so far with which the next is
 * asked. `held` is the step's output before this answer, `answered` what the step would come to had it asked only once.
 *
 * ⚠ AN ANSWER THAT FAILED FAILS THE STEP. It is not left out of the count: two answers of three are not what the author asked for.
 */
export function countVote<T extends Answered>(held: Output | null | undefined, answered: T, config: Readonly<Record<string, unknown>>): { end: T } | { again: Output } {
  const rule = judgeVoteRule(config);
  if (rule.votes < 2 || answered.kind === "wait") return { end: answered };
  const before = keptVotes(held);
  const mine = answered.output;
  if (answered.status !== "succeeded") {
    if (!before.votes) return { end: answered };
    // Its own cost is said by the CLI's result alone: without one, `held` still has the sum of the answers before it.
    const own = mine && mine.failure !== undefined ? mine : {};
    const spentBefore = { costUsd: total(before.costUsd, own.costUsd), durationMs: total(before.durationMs, own.durationMs) };
    if (answered.kind === "attention") {
      // ⚠ NO RESULT IS NOT A FREE ANSWER: the question may have run and been paid for. Which one it was, and that its cost is
      // not known, stand beside the sum of the others, which is then not the step's whole cost.
      const question = (before.votes?.length ?? 0) + 1;
      const message = `${answered.message ?? "No result arrived"}. Question ${question} of ${rule.votes} got no answer; what it cost is not known`;
      return { end: { ...answered, message, output: { ...(mine ?? held), ...before, ...spentBefore, unanswered: { question, costUsd: null, durationMs: null } } } };
    }
    return { end: { ...answered, output: { ...(mine ?? held), ...before, ...spentBefore } } };
  }
  const votes = [...(before.votes ?? []), { choice: String(mine?.choice), reason: String(mine?.reason ?? ""), ...signInOutput(mine) }];
  const spent = { costUsd: total(before.costUsd, mine?.costUsd), durationMs: total(before.durationMs, mine?.durationMs) };
  const answers = votes.map((vote) => vote.choice);
  if (votes.length < rule.votes && !judgeSettled(answers, rule.votes - votes.length, rule)) return { again: { votes, ...spent, ...keptAttempts(held) } };
  const choice = judgeOutcome(answers, rule);
  // The reason of the first answer that named it. Where the answers decided nothing there is none to give: no answer chose it for this.
  const reason = judgeLeader(answers) === choice ? (votes.find((vote) => vote.choice === choice)?.reason ?? "") : "";
  return { end: { ...answered, branch: choice, output: { choice, reason, ...spent, ...signInOutput(mine), votes, ...keptAttempts(held) } } };
}
