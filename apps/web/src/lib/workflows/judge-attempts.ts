import { failureWords } from "./error-words";
import { judgeVotes, type JudgeVotesCopy, type JudgeVotesView } from "./judge-votes";
import { judgeCostText } from "./outcome-period";

/** What an answer that was not used is called, by the output it stands in; null for a judge whose answers are its own. */
export type AnswerNames = (output: Readonly<Record<string, unknown>>) => ((choice: string) => string) | null;

/**
 * Why a judge step gave no usable answer, and the attempts before the one shown, for a person to look back at
 * (`JudgeFailure` and `previousAttempts` in the engine). The output is another machine's and a model's: each value is read
 * by its type and drawn as text.
 */
const FACTS = ["exitCode", "isError", "subtype", "terminalReason", "stopReason", "apiErrorStatus", "numTurns", "hadStructuredOutput"] as const;
type FactKey = (typeof FACTS)[number];

export interface JudgeCopy extends JudgeVotesCopy {
  answered: string;
  refused: string;
  truncated: string;
  yes: string;
  no: string;
  facts: Record<FactKey, string>;
}

/** One fact of how the CLI ended. `word`: the CLI's own word or number, drawn in its own type. */
export interface JudgeFact {
  key: FactKey;
  label: string;
  value: string;
  word: boolean;
}

export interface JudgeFailureView {
  /** What it comes to, in a sentence; null when the facts alone say it. */
  lead: string | null;
  /** The text the CLI left; null when there is none of its own. */
  said: string | null;
  facts: JudgeFact[];
  /** `named`: the choice reads as a host's name, in place of the id the model answered with. */
  answer: { choice: string; reason: string; named?: true } | null;
}

export interface JudgeAttemptView {
  at: string | null;
  /** The name of the AI that was asked, where the step chose one by name. */
  ai: string | null;
  words: string;
  cost: string | null;
  failure: JudgeFailureView | null;
  /** The answers it had got before it failed, of a judge that asks several times. */
  votes: JudgeVotesView | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The server's own sentence where the CLI left no text: the exit code below says the same. */
const SERVER_SENTENCE = /^(?:The command exited with -?\d+|The CLI (?:reported|ended in) an error\b.*)$/;

/** How the CLI ended, from a step's output or an earlier attempt; null when it was not recorded. */
export function judgeFailure(value: unknown, code: unknown, message: unknown, copy: JudgeCopy, hostName: ((choice: string) => string) | null = null): JudgeFailureView | null {
  const failure = record(value);
  if (!failure) return null;
  const facts = FACTS.flatMap((key): JudgeFact[] => {
    const fact = failure[key];
    if (typeof fact === "boolean") return [{ key, label: copy.facts[key], value: fact ? copy.yes : copy.no, word: false }];
    return typeof fact === "number" || text(fact) !== null ? [{ key, label: copy.facts[key], value: String(fact), word: true }] : [];
  });
  const unused = record(failure.answer);
  const choice = text(unused?.choice);
  const answer = choice === null ? null : { choice: hostName ? hostName(choice) : choice, reason: text(unused?.reason) ?? "", ...(hostName ? { named: true as const } : {}) };
  const lead = answer ? copy.answered : failure.stopReason === "refusal" ? copy.refused : failure.truncated === true ? copy.truncated : null;
  const said = (code === "JUDGE_FAILED" || code === "JUDGE_UNSAFE") && !answer ? text(message) : null;
  return { lead, said: said !== null && SERVER_SENTENCE.test(said) ? null : said, facts, answer };
}

/** The attempts before the one the step shows, oldest first, as the engine keeps them. */
export function earlierAttempts(output: Record<string, unknown> | null, copy: JudgeCopy, codes: Readonly<Record<string, string>>, noReason: string, locale: string, nameOf?: (id: string) => string, hostNames?: AnswerNames): JudgeAttemptView[] {
  if (!Array.isArray(output?.previousAttempts)) return [];
  return output.previousAttempts.flatMap((value: unknown): JudgeAttemptView[] => {
    const attempt = record(value);
    if (!attempt) return [];
    const code = text(attempt.code);
    return [{
      at: text(attempt.at),
      ai: text(attempt.ai),
      words: failureWords({ message: text(attempt.message), code }, noReason, {}, codes).text,
      cost: typeof attempt.costUsd === "number" ? judgeCostText(attempt.costUsd, locale) : null,
      failure: judgeFailure(attempt.failure, code, attempt.message, copy, hostNames?.(attempt) ?? null),
      votes: judgeVotes(attempt, copy, nameOf),
    }];
  });
}
