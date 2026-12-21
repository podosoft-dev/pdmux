/**
 * What a workflow remembers of each issue (`issues.state`, `subject.set`, `{{ subject.state.<name> }}`, the `state` filter of
 * `issue.find`): the names it may use, the limits, and what those settings say together when a definition is saved.
 *
 * ⚠ A VALUE IS TEXT AND NOTHING ELSE, and it may be a stranger's (a comment's author, a title): it is compared and put into a
 * later step as it is, and never read as a template again.
 */
import { textLength } from './workflow-task.js';
import { parseIssueStages, type IssueStage } from './issue-stages.js';

export const ISSUE_STATE_LIMITS = {
	/** Names in one workflow. */
	names: 16,
	/** Characters (code points) of one value. ⚠ A LONGER ONE IS REFUSED, NOT CUT: a cut value never equals what it is compared with. */
	value: 500,
	/** Issues one workflow remembers. */
	issues: 10_000,
	/** When the memory is full, an issue nobody touched for this long gives way; nothing else does. */
	idleDays: 365,
} as const;

export const ISSUE_STATE_NAME = /^[a-z][A-Za-z0-9_]{0,31}$/;

/** In a `state` filter: the id of the issue's newest comment that is not an app's; "" when there is none. */
export const STATE_LAST_COMMENT = '@lastComment';

/** What this workflow decides about the issues its runs are about. */
export interface WorkflowIssueRules {
	stages?: IssueStage[];
	/** The names a value may be remembered under. */
	state?: string[];
}

/** One name's condition in `issue.find`: the remembered value is this text, or is not. A value never written is "". */
export type IssueStateCondition = { is: string } | { isNot: string };

/** The names a definition's runs may remember values under, in the order written. */
export function issueStateNames(definition: { issues?: WorkflowIssueRules }): readonly string[] {
	return definition.issues?.state ?? [];
}

/** The remembered values a step reads: every name the workflow has, "" where nothing was written. */
export function issueStateValues(names: readonly string[], stored: Readonly<Record<string, unknown>>): Record<string, string> {
	return Object.fromEntries(names.map((name) => [name, Object.hasOwn(stored, name) && typeof stored[name] === 'string' ? stored[name] : '']));
}

type Report = (path: string, code: string, message: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a definition's `issues`; undefined when there is nothing in it, so that only a workflow that uses it stores it. */
export function parseWorkflowIssues(value: unknown, report: Report): WorkflowIssueRules | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) {
		report('issues', 'FIELD_INVALID', 'issues is { state?: [names], stages?: [mappings] }');
		return undefined;
	}
	for (const key of Object.keys(value)) if (key !== 'state' && key !== 'stages') report(`issues.${key}`, 'UNKNOWN_FIELD', `${key} is not a field of issues`);
	const stages = parseIssueStages(value.stages, report);
	const { state = [] } = value;
	if (!Array.isArray(state) || state.length > ISSUE_STATE_LIMITS.names) {
		report('issues.state', 'FIELD_INVALID', `issues.state is a list of at most ${ISSUE_STATE_LIMITS.names} names`);
		return undefined;
	}
	const names: string[] = [];
	state.forEach((name: unknown, index) => {
		const path = `issues.state[${index}]`;
		if (typeof name !== 'string' || !ISSUE_STATE_NAME.test(name)) report(path, 'SUBJECT_STATE_NAME', 'A name starts with a lower-case letter and has at most 32 letters, digits and _');
		else if (names.includes(name)) report(path, 'SUBJECT_STATE_NAME', `${name} is listed twice`);
		else names.push(name);
	});
	if (!stages.length && !names.length) return undefined;
	return { ...(names.length ? { state: names } : {}), ...(stages.length ? { stages } : {}) };
}

/** The `values` of a `subject.set`, as `[name, template]`; an entry that is not text is left out. */
export function stateValueEntries(value: unknown): Array<[string, string]> {
	return isRecord(value) ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];
}

export interface StateProblem {
	/** Under the field: `.judged`, or "" for the whole. */
	at: string;
	code: 'FIELD_INVALID' | 'SUBJECT_STATE_UNKNOWN';
	message: string;
}

/** What is wrong with a map of names (`subject.set`'s `values`, `issue.find`'s `state`), whichever names the workflow has. */
function mapProblem(value: unknown, what: string): StateProblem | null {
	if (!isRecord(value)) return { at: '', code: 'FIELD_INVALID', message: `${what} maps names to values` };
	const count = Object.keys(value).length;
	return count === 0 || count > ISSUE_STATE_LIMITS.names ? { at: '', code: 'FIELD_INVALID', message: `${what} names 1 to ${ISSUE_STATE_LIMITS.names} values` } : null;
}

function unknownName(name: string, names: readonly string[]): StateProblem | null {
	if (names.includes(name)) return null;
	return { at: `.${name}`, code: 'SUBJECT_STATE_UNKNOWN', message: `${name} is not in issues.state${names.length > 0 ? ` (${names.join(', ')})` : ': add the name there first'}` };
}

export function stateValuesProblems(value: unknown, names: readonly string[]): StateProblem[] {
	const whole = mapProblem(value, 'values');
	if (whole || !isRecord(value)) return whole ? [whole] : [];
	return Object.entries(value).flatMap(([name, text]): StateProblem[] => {
		const unknown = unknownName(name, names);
		if (unknown) return [unknown];
		return typeof text === 'string' && text.length <= 4_000 ? [] : [{ at: `.${name}`, code: 'FIELD_INVALID', message: 'A value is text; "" clears it' }];
	});
}

export function stateFilterProblems(value: unknown, names: readonly string[]): StateProblem[] {
	const whole = mapProblem(value, 'state');
	if (whole || !isRecord(value)) return whole ? [whole] : [];
	return Object.entries(value).flatMap(([name, condition]): StateProblem[] => {
		const unknown = unknownName(name, names);
		if (unknown) return [unknown];
		const invalid = (message: string): StateProblem[] => [{ at: `.${name}`, code: 'FIELD_INVALID', message }];
		const keys = isRecord(condition) ? Object.keys(condition) : [];
		if (!isRecord(condition) || keys.length !== 1 || (keys[0] !== 'is' && keys[0] !== 'isNot')) return invalid('A condition is { "is": text } or { "isNot": text }');
		const text = condition[keys[0]];
		if (typeof text !== 'string' || textLength(text) > ISSUE_STATE_LIMITS.value) return invalid(`A value is text of at most ${ISSUE_STATE_LIMITS.value} characters`);
		if (text.includes('{{')) return invalid(`A condition is not a template: write the text itself, or ${STATE_LAST_COMMENT}`);
		return [];
	});
}

/** The conditions of a checked `state` filter. */
export function stateConditions(value: unknown): Array<[string, IssueStateCondition]> {
	if (!isRecord(value)) return [];
	return Object.entries(value).flatMap(([name, condition]): Array<[string, IssueStateCondition]> => {
		if (!isRecord(condition)) return [];
		if (typeof condition.is === 'string') return [[name, { is: condition.is }]];
		return typeof condition.isNot === 'string' ? [[name, { isNot: condition.isNot }]] : [];
	});
}

const wantedText = (condition: IssueStateCondition): string => ('is' in condition ? condition.is : condition.isNot);

/** Whether a condition compares with the issue's newest comment, which has to be read for it. */
export function readsLastComment(condition: IssueStateCondition): boolean {
	return wantedText(condition) === STATE_LAST_COMMENT;
}

/** Whether a remembered value meets its condition. `lastComment`: the newest comment's id, "" without one. */
export function stateFits(remembered: string, condition: IssueStateCondition, lastComment = ''): boolean {
	const wanted = readsLastComment(condition) ? lastComment : wantedText(condition);
	return (remembered === wanted) === ('is' in condition);
}

/** What a `subject.set` would write: the values, and the names it clears. A value that is too long is named, and nothing is written. */
export function stateChange(values: ReadonlyArray<readonly [string, string]>): { ok: true; values: Record<string, string>; cleared: string[] } | { ok: false; name: string; length: number } {
	const long = values.find(([, text]) => textLength(text) > ISSUE_STATE_LIMITS.value);
	if (long) return { ok: false, name: long[0], length: textLength(long[1]) };
	return { ok: true, values: Object.fromEntries(values.filter(([, text]) => text !== '')), cleared: values.filter(([, text]) => text === '').map(([name]) => name) };
}

/** `state` after a change. */
export function changedState(state: Readonly<Record<string, string>>, change: { values: Readonly<Record<string, string>>; cleared: readonly string[] }): Record<string, string> {
	return { ...Object.fromEntries(Object.entries(state).filter(([name]) => !change.cleared.includes(name))), ...change.values };
}
