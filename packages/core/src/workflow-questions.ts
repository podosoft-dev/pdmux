/**
 * `questions` on an `agent.task` or an `agent.wait`: what the step does when the coding CLI asks
 * something during the turn it waits for. Absent, the step does what it always did (the question
 * is a person's, or the step's `waiting` branch). `{ by: 'ai' }` has an AI judge each question by
 * what the task is for, and the run gives the answer.
 *
 * Pure, so the editor, the API's save check and the run agree on the shape.
 */

/** The steps that take `questions`. */
export const QUESTIONS_TYPES: readonly string[] = ['agent.task', 'agent.wait'];
/** The most characters of the author's own rules for the judge (a template). */
export const QUESTIONS_RULES_MAX = 4_000;
/** How many times the step may call the judge (failed calls too). */
export const QUESTIONS_MAX = { min: 1, max: 200, default: 60 } as const;
/** The same question, or a permission refused twice already, this many times in a step goes to a person. */
export const QUESTIONS_REPEAT_LIMIT = 3;
/**
 * `personMinutes`: how long a question the AI hands to a person stays open for an answer in the
 * session. Absent, until the step's own time limit. Then the step leaves by its `waiting` branch, or
 * fails (`QUESTION_UNANSWERED`).
 */
export const QUESTIONS_PERSON_MINUTES = { min: 1, max: 1440 } as const;
/** A model name the judge's CLI takes after `--model`. */
export const QUESTIONS_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
/** What a new task or wait placed in the editor starts with. */
export const QUESTIONS_NEW = { by: 'ai' } as const;

export interface QuestionsConfig {
	by: 'ai';
	/** The author's rules, a template; null when there are none. */
	rules: string | null;
	max: number;
	/** The judge's model, passed as `agent.judge` passes it; null for the CLI's default. */
	model: string | null;
	/** Minutes a question handed to a person stays open (`QUESTIONS_PERSON_MINUTES`); null until the step's own time limit. */
	personMinutes: number | null;
}

function personMinutesValid(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= QUESTIONS_PERSON_MINUTES.min && value <= QUESTIONS_PERSON_MINUTES.max;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The step's `questions`, or null when the step leaves questions to a person (absent, or not valid). */
export function readQuestions(config: Record<string, unknown>): QuestionsConfig | null {
	const value = record(config.questions);
	if (!value || value.by !== 'ai') return null;
	const max = typeof value.max === 'number' && Number.isInteger(value.max) && value.max >= QUESTIONS_MAX.min && value.max <= QUESTIONS_MAX.max ? value.max : QUESTIONS_MAX.default;
	const rules = typeof value.rules === 'string' && value.rules.trim() !== '' ? value.rules : null;
	const model = typeof value.model === 'string' && QUESTIONS_MODEL.test(value.model) ? value.model : null;
	const personMinutes = personMinutesValid(value.personMinutes) ? value.personMinutes : null;
	return { by: 'ai', rules, max, model, personMinutes };
}

/** What is wrong with a `questions` block, field by field (`field` null for the block itself). */
export function questionsProblems(value: unknown): Array<{ field: string | null; message: string }> {
	const block = record(value);
	if (!block) return [{ field: null, message: 'questions is { by, rules, max, model, personMinutes }' }];
	const problems: Array<{ field: string | null; message: string }> = [];
	for (const key of Object.keys(block)) {
		if (key !== 'by' && key !== 'rules' && key !== 'max' && key !== 'model' && key !== 'personMinutes') problems.push({ field: key, message: `questions has no setting ${key}` });
	}
	if (block.by !== 'ai') problems.push({ field: 'by', message: 'by is ai: leave questions out to give them to a person' });
	if (block.rules !== undefined && (typeof block.rules !== 'string' || block.rules.length > QUESTIONS_RULES_MAX)) {
		problems.push({ field: 'rules', message: `rules is text of at most ${QUESTIONS_RULES_MAX} characters` });
	}
	if (block.max !== undefined && !(typeof block.max === 'number' && Number.isInteger(block.max) && block.max >= QUESTIONS_MAX.min && block.max <= QUESTIONS_MAX.max)) {
		problems.push({ field: 'max', message: `max is a whole number from ${QUESTIONS_MAX.min} to ${QUESTIONS_MAX.max}` });
	}
	if (block.model !== undefined && !(typeof block.model === 'string' && QUESTIONS_MODEL.test(block.model))) {
		problems.push({ field: 'model', message: 'model is a model name such as haiku or claude-opus-5-5' });
	}
	if (block.personMinutes !== undefined && !personMinutesValid(block.personMinutes)) {
		problems.push({ field: 'personMinutes', message: `personMinutes is a whole number of minutes from ${QUESTIONS_PERSON_MINUTES.min} to ${QUESTIONS_PERSON_MINUTES.max}` });
	}
	return problems;
}
