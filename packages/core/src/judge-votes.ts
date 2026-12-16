/**
 * A judge asked more than once: which of its choices the answers come to, and when asking again can change nothing.
 *
 * It steadies an answer that differs from one time to the next. ⚠ IT IS NOT A SAFEGUARD: text that fools the model once
 * fools it every time, so agreement says nothing about whether the prompt was read in good faith.
 */

export const JUDGE_VOTES_MAX = 5;

/** One answer, as a step keeps it. */
export interface JudgeVote {
	choice: string;
	reason: string;
}

/** How a judge's answers are counted, read from its config. */
export interface JudgeVoteRule {
	/** How many times it asks; 1 for a judge that says nothing about it. */
	votes: number;
	ids: string[];
	/** The choices taken only when every answer is that one. */
	unanimous: ReadonlySet<string>;
	/** The choice taken when the answers decide nothing. */
	undecided: string;
}

/** The rule in a config the parser accepted. */
export function judgeVoteRule(config: Readonly<Record<string, unknown>>): JudgeVoteRule {
	const choices = (Array.isArray(config.choices) ? config.choices : []) as { id?: unknown; unanimous?: unknown }[];
	return {
		votes: typeof config.votes === 'number' ? config.votes : 1,
		ids: choices.map((choice) => String(choice.id)),
		unanimous: new Set(choices.filter((choice) => choice.unanimous === true).map((choice) => String(choice.id))),
		undecided: typeof config.undecided === 'string' ? config.undecided : '',
	};
}

/** The answer given more often than any other; null when there is none, or two are level. */
export function judgeLeader(answers: readonly string[]): string | null {
	const counts = new Map<string, number>();
	for (const answer of answers) counts.set(answer, (counts.get(answer) ?? 0) + 1);
	const top = Math.max(0, ...counts.values());
	const leaders = [...counts].filter(([, count]) => count === top);
	return leaders.length === 1 ? (leaders[0]?.[0] ?? null) : null;
}

/**
 * The choice these answers come to: the one given most often. Two that are level, or a leader that needs every answer and did
 * not get it, decide nothing, and that is the `undecided` choice. (It never needs every answer itself, so a step whose choice
 * is the plain leader was decided by its answers: that is how a reader of the output tells the two apart.)
 */
export function judgeOutcome(answers: readonly string[], rule: JudgeVoteRule): string {
	const leader = judgeLeader(answers);
	if (leader === null) return rule.undecided;
	return rule.unanimous.has(leader) && answers.some((answer) => answer !== leader) ? rule.undecided : leader;
}

/**
 * Whether the answers still to come can change nothing: every way they could turn out ends in what these answers already come
 * to. All of them are tried, which is at most 8 choices over 4 answers.
 */
export function judgeSettled(answers: readonly string[], left: number, rule: JudgeVoteRule): boolean {
	if (answers.length === 0) return false;
	const now = judgeOutcome(answers, rule);
	const always = (given: readonly string[], more: number): boolean => (more === 0 ? judgeOutcome(given, rule) === now : rule.ids.every((id) => always([...given, id], more - 1)));
	return always(answers, left);
}
