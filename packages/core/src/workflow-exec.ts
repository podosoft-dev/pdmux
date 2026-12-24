/**
 * `host.exec` outcomes: a command that chooses among named branches by its own result.
 *
 * Each outcome names a branch and says when it is taken: the command's exit code (one, or a
 * list) and/or a regular expression tested against the first line of its output. The first
 * outcome that matches is the branch the run takes; with none declared, or none matching, the
 * node answers as it always did (`success` on exit 0, `failure` otherwise). An outcome may also
 * set a few named values, which the step's output carries for any later step to read.
 *
 * ⚠ THE MATCHER IS `agent.task`'s, NOT `condition`'s. A pattern runs on text a program wrote,
 * so one that backtracks without end would hold the engine. `taskPatternIssue` refuses what
 * does that (a repeat of a group that repeats or chooses inside, a back-reference, more than
 * two repeats) and bounds the pattern at 200 characters, and the line a pattern sees is cut
 * to 200 code points. The `condition` node's `matches` bounds the length (256) and the text
 * (64 KiB) and nothing more, so a pattern it accepts can take exponential time; this accepts
 * only a subset of what it accepts. The flag is `u`, as `agent.task` runs it.
 */
import { TASK_LINE_MAX, cutText, outcomeLabelsOf, taskPatternIssue } from './workflow-task.js';

/** Most outcomes one command declares. */
export const EXEC_OUTCOMES_MAX = 8;
/** Most values one outcome sets. */
export const EXEC_VALUES_MAX = 8;
/** Most exit codes one outcome lists. */
export const EXEC_EXIT_CODES_MAX = 8;
/** The largest exit code an outcome names; a process reports 0 to 255. */
export const EXEC_EXIT_MAX = 255;
/** The longest value template as written, and the longest a value is once filled in (code points). */
export const EXEC_VALUE_TEMPLATE_MAX = 200;
export const EXEC_VALUE_MAX = 500;
/** An outcome's name: its branch. Lowercase, as every branch an author names is. */
export const EXEC_OUTCOME_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** A value's name; it is read as `{{ nodes.<id>.output.values.<name> }}`. */
export const EXEC_VALUE_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** The branches every command has, which an outcome may not take the name of. */
export const EXEC_BUILT_IN_BRANCHES = ['success', 'failure'] as const;

/** When an outcome is taken: both parts that are given must hold. */
export interface ExecOutcomeWhen {
	/** One exit code or a list of them. */
	exit?: number | number[];
	/** A regular expression tested against the first line of the output. */
	match?: string;
}

export interface ExecOutcome {
	name: string;
	when: ExecOutcomeWhen;
	/** Named values as templates, filled in when the outcome is taken. */
	set?: Record<string, string>;
	/** The name in more languages, by language code: what a person reads. The name stays the identifier. */
	labels?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The outcomes listed, in order; an entry that is not one is left out. */
export function execOutcomes(config: Record<string, unknown>): ExecOutcome[] {
	if (!Array.isArray(config.outcomes)) return [];
	return config.outcomes.flatMap((item): ExecOutcome[] => {
		if (!isRecord(item) || typeof item.name !== 'string' || !isRecord(item.when)) return [];
		const when: ExecOutcomeWhen = {};
		const exit = item.when.exit;
		if (typeof exit === 'number') when.exit = exit;
		else if (Array.isArray(exit)) when.exit = exit.filter((code): code is number => typeof code === 'number');
		if (typeof item.when.match === 'string') when.match = item.when.match;
		const set = isRecord(item.set) ? Object.fromEntries(Object.entries(item.set).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : undefined;
		const labels = outcomeLabelsOf(item.labels);
		return [{ name: item.name, when, ...(set && Object.keys(set).length > 0 ? { set } : {}), ...(labels ? { labels } : {}) }];
	});
}

/** The branches a command's outcomes add to `success` and `failure`. */
export function execOutcomeBranches(config: Record<string, unknown>): string[] {
	return execOutcomes(config).map((outcome) => outcome.name);
}

/** The exit codes an outcome lists, as a list. */
export function execExitCodes(when: ExecOutcomeWhen): number[] {
	if (when.exit === undefined) return [];
	return Array.isArray(when.exit) ? when.exit : [when.exit];
}

/** The outcomes exit 0 can take, in the order they are tried. One without `match` takes every exit 0 left, so it is the last. */
export function execZeroOutcomes(config: Record<string, unknown>): ExecOutcome[] {
	const onZero = execOutcomes(config).filter(({ when }) => when.exit === undefined || execExitCodes(when).includes(0));
	const all = onZero.findIndex(({ when }) => when.match === undefined);
	return all < 0 ? onZero : onZero.slice(0, all + 1);
}

/**
 * The first line of a command's output, cut to what a pattern is run on (`TASK_LINE_MAX` code
 * points, on whole characters). The line is what comes before the first line break; a carriage
 * return before it goes too. Only the head of the text is looked at, so a long output costs
 * what a short one does.
 */
export function execFirstLine(stdout: string): string {
	// 200 code points are at most 400 UTF-16 units, so this much holds the line or its cut.
	const head = stdout.slice(0, TASK_LINE_MAX * 2 + 2);
	// ⚠ NO REGULAR EXPRESSION RUNS ON THE COMMAND'S TEXT HERE: the line ends at the first line feed or carriage return.
	let end = head.length;
	for (let at = 0; at < head.length; at++) {
		const char = head.charCodeAt(at);
		if (char === 10 || char === 13) {
			end = at;
			break;
		}
	}
	const start = head.charCodeAt(0) === 0xfeff ? 1 : 0;
	return cutText(head.slice(start, Math.max(start, end)), TASK_LINE_MAX);
}

/**
 * Why a `match` pattern may not be used, or null: the guard `agent.task` holds its patterns to
 * (`taskPatternIssue`), and what to do instead, since a refused pattern leaves the author stuck.
 */
export function execPatternIssue(pattern: string): string | null {
	const issue = taskPatternIssue(pattern);
	return issue === null ? null : `${issue}. Prefer exit codes, or make the command print a fixed first line and match that.`;
}

/**
 * The one way a pattern is run on text a command wrote: `answer` says what is wanted (`test`: whether it
 * matches). The caller supplies it, so the matching can run where it is bounded in time.
 */
export type PatternMatcher = (pattern: string, text: string, answer: 'test') => Promise<boolean>;

/**
 * The outcome the command's result chooses, or null. The outcomes are tried in the order
 * written and the first whose `exit` (if it has one) and `match` (if it has one) both hold is
 * the one. An outcome with neither never matches: the parser refuses it, and a definition that
 * got past it must not take every run. A result without an exit code (below 0: never started,
 * killed by a signal) takes none.
 *
 * ⚠ THIS FUNCTION RUNS NO REGULAR EXPRESSION. A `match` is put to `matcher`, which the caller supplies.
 */
export async function matchExecOutcome(outcomes: readonly ExecOutcome[], result: { exitCode: number; line: string }, matcher: PatternMatcher): Promise<ExecOutcome | null> {
	if (!Number.isInteger(result.exitCode) || result.exitCode < 0) return null;
	for (const outcome of outcomes) {
		const { exit, match } = outcome.when;
		if (exit === undefined && match === undefined) continue;
		if (exit !== undefined && !execExitCodes(outcome.when).includes(result.exitCode)) continue;
		if (match !== undefined && !(await matcher(match, result.line, 'test'))) continue;
		return outcome;
	}
	return null;
}

/** A value, once filled in, kept to its limit on whole characters. */
export function execValue(text: string): string {
	return cutText(text, EXEC_VALUE_MAX);
}

/** An outcome of a command that no edge leaves, as the editor warns of it. */
export interface ExecOutcomeWarning {
	nodeId: string;
	outcome: string;
}
