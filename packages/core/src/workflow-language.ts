/**
 * An approval's words in the reader's language.
 *
 * An author writes an approval once (`title`, `message`, each option's `label`) and may add
 * the same words in other languages: `localized: { ko: { title, message } }` on the node and
 * `labels: { ko: "…" }` on an option. The engine keeps both in the waiting step's output,
 * and every place that shows the approval (its card, a notification, the run's record, a late
 * answer's refusal) picks the words here, so a reader never sees one language on the card and
 * another in the chat.
 */

import { WORKFLOW_LANGUAGE_PATTERN } from './workflow-definition.js';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The language a locale tag names: `"ko-KR"`, `"ko_KR"` and `"ko"` are all `"ko"`. Empty when it names none. */
export function workflowLanguage(locale: string | null | undefined): string {
	const language = (locale ?? '').trim().toLowerCase().split(/[-_]/)[0] ?? '';
	return WORKFLOW_LANGUAGE_PATTERN.test(language) ? language : '';
}

/**
 * What a reader of `locale` reads on an option: the label the author wrote in that language,
 * else the label, else the option's id.
 */
export function approvalOptionLabel(option: unknown, locale: string | null | undefined): string {
	if (!isRecord(option)) return '';
	const language = workflowLanguage(locale);
	const labels = isRecord(option.labels) ? option.labels : {};
	return (language ? text(labels[language]) : null) ?? text(option.label) ?? (typeof option.id === 'string' ? option.id : '');
}

/**
 * What a reader of `locale` reads for a named outcome (a command's or a task's): the label the author wrote in that
 * language, else the name. The name is the identifier (templates, `output.outcome`, edges, a trace's given branch read it), and
 * only a screen draws a label in its place.
 */
export function outcomeLabel(outcome: unknown, locale: string | null | undefined): string {
	if (!isRecord(outcome)) return '';
	const name = typeof outcome.name === 'string' ? outcome.name : '';
	const language = workflowLanguage(locale);
	const labels = isRecord(outcome.labels) ? outcome.labels : {};
	return (language ? text(labels[language]) : null) ?? name;
}

/** The same for a branch named in a step's `config.outcomes`: the label of the outcome of that name, else the name itself. */
export function outcomeNameLabel(config: unknown, name: string, locale: string | null | undefined): string {
	const outcomes = isRecord(config) && Array.isArray(config.outcomes) ? config.outcomes : [];
	const found = outcomes.find((outcome) => isRecord(outcome) && outcome.name === name);
	return found === undefined ? name : outcomeLabel(found, locale);
}

/**
 * An approval's title and message for a reader of `locale`, from the output of the step that
 * waits on it: the words the author wrote in that language, else the ones it was written with.
 * A title left out stays null, so the caller can say what kind of question it is instead.
 */
export function approvalWords(output: unknown, locale: string | null | undefined): { title: string | null; message: string } {
	const record = isRecord(output) ? output : {};
	const language = workflowLanguage(locale);
	const localized = isRecord(record.localized) && language ? record.localized[language] : undefined;
	const words = isRecord(localized) ? localized : {};
	return {
		title: text(words.title) ?? text(record.title),
		message: text(words.message) ?? (typeof record.message === 'string' ? record.message : ''),
	};
}

/**
 * What a hand-over says to a reader of `locale`, from its step's output: the message the author
 * wrote in that language, else the one it was written with. Empty when the step has none yet.
 */
export function handoffMessage(output: unknown, locale: string | null | undefined): string {
	return approvalWords(output, locale).message;
}
