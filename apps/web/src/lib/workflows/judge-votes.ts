import { approvalOptionLabel, judgeLeader } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";

/**
 * A judge that asks more than once, for the editor's form and for a person reading what its answers were.
 * The reasons are a model's: they are drawn as text.
 */

/** Whether a judge's config asks more than once: only then do the settings about its answers together mean anything. */
export function asksSeveral(config: Readonly<Record<string, unknown>>): boolean {
  return typeof config.votes === "number" && config.votes >= 2;
}

/** `choices` for a judge that asks once: without the mark that only several answers give a meaning. */
export function choicesForOneAnswer(choices: unknown): unknown {
  if (!Array.isArray(choices)) return choices;
  return choices.map((choice: unknown) => {
    if (typeof choice !== "object" || choice === null || !("unanimous" in choice)) return choice;
    const { unanimous: _unanimous, ...rest } = choice as Record<string, unknown>;
    return rest;
  });
}

/**
 * `undecided` while the id of the choice at `index` is typed into another: it names a choice by its id, so it follows. An id
 * emptied on the way is nobody's for a moment; what named it stays, and goes on with the next letter.
 */
export function undecidedAfterRename(undecided: unknown, ids: readonly string[], index: number, next: string): unknown {
  const was = ids[index];
  const named = typeof undecided === "string" && (undecided === was || (was === "" && !ids.includes(undecided)));
  return named && next !== "" ? next : undecided;
}

export interface JudgeVotesCopy {
  votes: string;
  undecided: string;
  soFar: string;
  unanswered: string;
}

export interface JudgeVotesView {
  /** How the answers came out, in a sentence. */
  summary: string;
  /** `name`: the choice as the reader knows it; its id, which the model answers with, when nobody labelled it. */
  answers: { choice: string; name: string; reason: string }[];
  /** Which question got no answer and that its cost is not known; null when every question was answered. */
  unanswered: string | null;
}

/** What a reader of `locale` calls a judge's choices, as the graph beside its answers does (`edgeConditionLabel`). */
export function choiceNames(config: Readonly<Record<string, unknown>> | null | undefined, locale: string): (id: string) => string {
  const choices = (Array.isArray(config?.choices) ? config.choices : []) as ({ id?: unknown } | null)[];
  return (id) => approvalOptionLabel(choices.find((choice) => choice?.id === id), locale).trim() || id;
}

/**
 * The answers a judge step or one of its attempts holds; null for one that asked once. `output.choice` is there only when the
 * step was decided. It was decided by its answers when it is the plain leader, and by having no clear answer otherwise.
 */
export function judgeVotes(output: Readonly<Record<string, unknown>> | null | undefined, copy: JudgeVotesCopy, nameOf: (id: string) => string = (id) => id): JudgeVotesView | null {
  if (!Array.isArray(output?.votes)) return null;
  const answers = output.votes.flatMap((vote: unknown) => {
    const { choice, reason } = (typeof vote === "object" && vote !== null ? vote : {}) as Record<string, unknown>;
    return typeof choice === "string" ? [{ choice, name: nameOf(choice), reason: typeof reason === "string" ? reason : "" }] : [];
  });
  if (answers.length === 0) return null;
  const choice = typeof output.choice === "string" ? output.choice : null;
  const asked = answers.length;
  const lost = typeof output.unanswered === "object" && output.unanswered !== null ? (output.unanswered as Record<string, unknown>).question : null;
  const unanswered = typeof lost === "number" ? fmt(copy.unanswered, { question: lost }) : null;
  if (choice === null) return { summary: fmt(copy.soFar, { count: asked }), answers, unanswered };
  if (judgeLeader(answers.map((answer) => answer.choice)) !== choice) return { summary: fmt(copy.undecided, { asked, choice: nameOf(choice) }), answers, unanswered };
  return { summary: fmt(copy.votes, { asked, count: answers.filter((answer) => answer.choice === choice).length, choice: nameOf(choice) }), answers, unanswered };
}
