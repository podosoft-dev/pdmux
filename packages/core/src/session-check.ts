/**
 * `session.check`: what a workflow asks a host about a session it prompted, and how the
 * answer picks a branch.
 *
 * The rules travel to the session's host as data (`sessionCheck` in `@pdmux/protocol`); the
 * agent evaluates them against its record of the session's tool calls and its own read-only
 * git, and answers one verdict per rule: passed or not, a reason code and a count. Nothing
 * else of what the session did leaves the host.
 *
 * ⚠ EVIDENCE, NOT A BOUNDARY. The record is fed by the CLI's hook, and a session that wants
 * to can run the hook command itself and write any record it likes. `ran` and `didNot` catch
 * the mistakes of a session that means well (tests not run after the last edit, a push it was
 * told not to make); `git` is measured by the agent directly. What stops an outward action is
 * the approval-only grant, not this.
 *
 * ⚠ THE LIMITS AND PATTERNS MIRROR THE PROTOCOL'S (`SESSION_CHECK_LIMITS`, `CHECK_*_PATTERN`):
 * this package does not depend on it, so a test in the API compares the two.
 */

/** The kinds of rule. */
export const CHECK_RULE_KINDS = ['ran', 'didNot', 'git'] as const;
export type CheckRuleKind = (typeof CHECK_RULE_KINDS)[number];

/** What a `git` rule measures. */
export const CHECK_GIT_TESTS = ['branch', 'clean', 'ahead', 'remoteBranch'] as const;
export type CheckGitTest = (typeof CHECK_GIT_TESTS)[number];

/**
 * Which files a `clean` rule looks at: `folder`, every file of the working folder (the
 * default); `run`, only what changed since the run's first start or prompt in the session.
 * For `run` the agent notes the folder at that first dispatch (`noteFolder`) and the check
 * compares with the note: a file passes when it is as it was then, or when its change is
 * committed on the upstream branch.
 */
export const CHECK_CLEAN_SCOPES = ['folder', 'run'] as const;
export type CheckCleanScope = (typeof CHECK_CLEAN_SCOPES)[number];

export const CHECK_LIMITS = {
	/** Rules in one check. */
	rules: 16,
	/** Characters in a regular expression. */
	pattern: 200,
	/** Conditions on a call's input in one rule (`input`). */
	inputs: 4,
	/** The most a `ran` rule may ask for (`atLeast`): the record keeps 500 calls. */
	atLeast: 500,
	/** The most commits `ahead` counts to. */
	ahead: 10_000,
	/** How big a pattern may grow once its counted repeats are spelled out (`patternProblem`). */
	patternSize: 1_000,
	/** Seconds the host has for the whole check. */
	timeoutSec: 120,
} as const;

/** The shell tool: the only one whose calls carry a command line to match. */
export const CHECK_SHELL_TOOL = 'Bash';

export const CHECK_RULE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** A git ref a rule names: a branch or a base. It cannot start like an option. */
export const CHECK_REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
/** A configured remote's name, never a URL or a path. */
export const CHECK_REMOTE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
/** A tool's name as the CLI reports it (`Bash`, `Edit`, `mcp__server__tool`). */
export const CHECK_TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
/** A top-level field of a tool's input (`skill`, `file_path`). */
export const CHECK_INPUT_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** One condition on a call's input: the field's value, as text, matches the pattern. */
export interface CheckInputCondition {
	field: string;
	pattern: string;
}

/** One rule, flat, as the node stores it and the protocol carries it. */
export interface SessionCheckRule {
	id: string;
	kind: CheckRuleKind;
	tool?: string;
	command?: string;
	/** For a tool other than the shell: every condition holds for a call to count. */
	input?: CheckInputCondition[];
	atLeast?: number;
	afterLastChange?: boolean;
	test?: CheckGitTest;
	pattern?: string;
	base?: string;
	min?: number;
	max?: number;
	remote?: string;
	branch?: string;
	exists?: boolean;
	scope?: CheckCleanScope;
}

/** The fields each kind (and each git test) reads; any other field on the rule is refused. */
export function checkRuleFields(kind: unknown, test?: unknown): readonly string[] {
	if (kind === 'ran') return ['id', 'kind', 'tool', 'command', 'input', 'atLeast', 'afterLastChange'];
	if (kind === 'didNot') return ['id', 'kind', 'tool', 'command', 'input'];
	if (kind !== 'git') return ['id', 'kind'];
	switch (test) {
		case 'branch':
			return ['id', 'kind', 'test', 'pattern'];
		case 'ahead':
			return ['id', 'kind', 'test', 'base', 'min', 'max'];
		case 'remoteBranch':
			return ['id', 'kind', 'test', 'remote', 'branch', 'exists'];
		case 'clean':
			return ['id', 'kind', 'test', 'scope'];
		default:
			return ['id', 'kind', 'test'];
	}
}

// ---------------------------------------------------------------- patterns

/** Why a regular expression is refused, or null. */
export type CheckPatternProblem = 'length' | 'lookaround' | 'backreference' | 'atomic' | 'size' | 'syntax';

/**
 * Whether the host can run `pattern`, checked when the workflow is saved.
 *
 * The agent compiles it with Go's RE2, which runs in time linear in the text and has no
 * lookaround, backreferences or atomic groups; a pattern written for another engine would
 * only fail on the host, after the session's work. A counted repeat is spelled out when
 * compiled (`[a-z]{100}` is a hundred steps), so the pattern's size with its repeats
 * multiplied out is bounded too: the agent refuses a pattern that compiles to more than
 * 4,000 instructions, and this refuses one estimated past `CHECK_LIMITS.patternSize`, well
 * under that. What is left is checked by compiling it here as well, which catches an
 * unbalanced bracket or a repeat of nothing before the host sees it.
 */
export function patternProblem(pattern: string): CheckPatternProblem | null {
	if (pattern.length === 0 || pattern.length > CHECK_LIMITS.pattern) return 'length';
	const scanned = scanPattern(pattern);
	if (scanned !== null) return scanned;
	try {
		// Go's inline flags and `(?P<name>` are the one syntax RE2 has that this engine may not.
		new RegExp(pattern.replace(/\(\?[imsU]+\)/g, '').replace(/\(\?[imsU-]+:/g, '(?:').replace(/\(\?P</g, '(?<'));
	} catch {
		return 'syntax';
	}
	return null;
}

interface Frame {
	total: number;
	last: number;
}

/**
 * One pass over the pattern: refuses what RE2 lacks and estimates the compiled size, each
 * atom counted once per repeat it sits inside.
 */
function scanPattern(pattern: string): CheckPatternProblem | null {
	const stack: Frame[] = [{ total: 0, last: 0 }];
	const top = (): Frame => stack[stack.length - 1] as Frame;
	const atom = (size: number): void => {
		top().total += size;
		top().last = size;
	};
	let i = 0;
	while (i < pattern.length) {
		const char = pattern[i] as string;
		if (char === '\\') {
			const next = pattern[i + 1] ?? '';
			if (/[1-9]/.test(next) || next === 'k') return 'backreference';
			// `\p{Greek}`, `\x{263a}`: the braces belong to the escape.
			if ((next === 'p' || next === 'P' || next === 'x') && pattern[i + 2] === '{') {
				const close = pattern.indexOf('}', i + 3);
				if (close < 0) return 'syntax';
				i = close + 1;
			} else {
				i += 2;
			}
			atom(1);
			continue;
		}
		if (char === '[') {
			const end = classEnd(pattern, i);
			if (end < 0) return 'syntax';
			i = end + 1;
			atom(1);
			continue;
		}
		if (char === '(') {
			if (pattern.startsWith('(?=', i) || pattern.startsWith('(?!', i) || pattern.startsWith('(?<=', i) || pattern.startsWith('(?<!', i)) return 'lookaround';
			if (pattern.startsWith('(?>', i)) return 'atomic';
			stack.push({ total: 0, last: 0 });
			i += 1;
			continue;
		}
		if (char === ')') {
			if (stack.length === 1) return 'syntax';
			const inner = (stack.pop() as Frame).total;
			atom(inner);
			i += 1;
			continue;
		}
		if (char === '*' || char === '+' || char === '?') {
			i += 1;
			if (pattern[i] === '+') return 'atomic';
			if (pattern[i] === '?') i += 1;
			continue;
		}
		if (char === '{') {
			const repeat = /^\{(\d{1,4})(,(\d{0,4}))?\}/.exec(pattern.slice(i));
			if (repeat) {
				const low = Number(repeat[1]);
				const high = repeat[2] === undefined ? low : repeat[3] === '' ? low + 1 : Number(repeat[3]);
				if (high < low) return 'syntax';
				// Spelled out, the repeated piece appears `high` times; once is already counted.
				const frame = top();
				frame.total += frame.last * (Math.max(high, 1) - 1);
				frame.last *= Math.max(high, 1);
				if (frame.total > CHECK_LIMITS.patternSize) return 'size';
				i += repeat[0].length;
				if (pattern[i] === '+') return 'atomic';
				if (pattern[i] === '?') i += 1;
				continue;
			}
		}
		if (char !== '|' && char !== '^' && char !== '$') atom(1);
		i += 1;
		if (top().total > CHECK_LIMITS.patternSize) return 'size';
	}
	if (stack.length !== 1) return 'syntax';
	return top().total > CHECK_LIMITS.patternSize ? 'size' : null;
}

/** Where the character class opening at `start` closes, or -1. A `]` first in the class is a member. */
function classEnd(pattern: string, start: number): number {
	let i = start + 1;
	if (pattern[i] === '^') i += 1;
	if (pattern[i] === ']') i += 1;
	while (i < pattern.length) {
		const char = pattern[i];
		if (char === '\\') {
			i += 2;
			continue;
		}
		if (char === '[' && pattern[i + 1] === ':') {
			const close = pattern.indexOf(':]', i + 2);
			if (close < 0) return -1;
			i = close + 2;
			continue;
		}
		if (char === ']') return i;
		i += 1;
	}
	return -1;
}

// ---------------------------------------------------------------- rules

export interface CheckRuleProblem {
	/** The rule's field it is about, or null for the rule as a whole. */
	field: string | null;
	code: string;
	message: string;
}

const PATTERN_WORDS: Record<CheckPatternProblem, string> = {
	length: `is 1 to ${CHECK_LIMITS.pattern} characters`,
	lookaround: 'uses lookahead or lookbehind, which the host cannot run',
	backreference: 'uses a backreference, which the host cannot run',
	atomic: 'uses an atomic group or a possessive repeat, which the host cannot run',
	size: `repeats too much: spelled out it is more than ${CHECK_LIMITS.patternSize} steps`,
	syntax: 'is not a regular expression',
};

function whole(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * What is wrong with one rule, field by field. An unknown field is the caller's to report
 * (`checkRuleFields`): the definition's validator names it as it names every other.
 */
export function checkRuleProblems(rule: Record<string, unknown>): CheckRuleProblem[] {
	const problems: CheckRuleProblem[] = [];
	const add = (field: string | null, code: string, message: string): void => {
		problems.push({ field, code, message });
	};
	if (typeof rule.id !== 'string' || !CHECK_RULE_ID_PATTERN.test(rule.id)) {
		add('id', 'FIELD_INVALID', 'A rule id is lowercase letters, digits, - and _, and starts with a letter');
	}
	const pattern = (field: string, required: boolean): void => {
		const value = rule[field];
		if (value === undefined) {
			if (required) add(field, 'FIELD_REQUIRED', `${field} is required for this rule`);
			return;
		}
		if (typeof value !== 'string') {
			add(field, 'FIELD_INVALID', `${field} is a regular expression`);
			return;
		}
		const problem = patternProblem(value);
		if (problem) add(field, 'CHECK_PATTERN_INVALID', `${field} ${PATTERN_WORDS[problem]}`);
	};
	switch (rule.kind) {
		case 'ran':
		case 'didNot': {
			if (rule.tool === undefined) add('tool', 'FIELD_REQUIRED', 'tool is required: the tool whose calls count, such as Bash');
			else if (typeof rule.tool !== 'string' || !CHECK_TOOL_PATTERN.test(rule.tool)) add('tool', 'FIELD_INVALID', 'tool is a tool name as the CLI reports it, such as Bash or Edit');
			if (rule.command !== undefined && rule.tool !== CHECK_SHELL_TOOL) {
				add('command', 'FIELD_INVALID', `Only ${CHECK_SHELL_TOOL} calls carry a command to match`);
			} else {
				pattern('command', false);
			}
			if (rule.input !== undefined) inputProblems(rule, add);
			if (rule.kind === 'ran') {
				if (rule.atLeast !== undefined && !whole(rule.atLeast, 1, CHECK_LIMITS.atLeast)) add('atLeast', 'FIELD_INVALID', `atLeast is a whole number from 1 to ${CHECK_LIMITS.atLeast}`);
				if (rule.afterLastChange !== undefined && typeof rule.afterLastChange !== 'boolean') add('afterLastChange', 'FIELD_INVALID', 'afterLastChange is true or false');
			}
			return problems;
		}
		case 'git':
			break;
		default:
			add('kind', 'FIELD_INVALID', `kind is one of ${CHECK_RULE_KINDS.join(', ')}`);
			return problems;
	}
	switch (rule.test) {
		case 'branch':
			pattern('pattern', true);
			break;
		case 'clean':
			if (rule.scope !== undefined && !(CHECK_CLEAN_SCOPES as readonly unknown[]).includes(rule.scope)) {
				add('scope', 'FIELD_INVALID', `scope is one of ${CHECK_CLEAN_SCOPES.join(', ')}`);
			}
			break;
		case 'ahead': {
			if (rule.base === undefined) add('base', 'FIELD_REQUIRED', 'base is required: the branch or ref to count from, such as origin/main');
			else if (typeof rule.base !== 'string' || !CHECK_REF_PATTERN.test(rule.base) || !refShaped(rule.base)) add('base', 'FIELD_INVALID', 'base is a branch or ref name');
			const minValid = rule.min === undefined || whole(rule.min, 0, CHECK_LIMITS.ahead);
			const maxValid = rule.max === undefined || whole(rule.max, 0, CHECK_LIMITS.ahead);
			if (!minValid) add('min', 'FIELD_INVALID', `min is a whole number from 0 to ${CHECK_LIMITS.ahead}`);
			if (!maxValid) add('max', 'FIELD_INVALID', `max is a whole number from 0 to ${CHECK_LIMITS.ahead}`);
			if (rule.min === undefined && rule.max === undefined) add('min', 'FIELD_REQUIRED', 'An ahead rule names min, max or both');
			else if (minValid && maxValid && typeof rule.min === 'number' && typeof rule.max === 'number' && rule.min > rule.max) add('max', 'FIELD_INVALID', 'max is at least min');
			break;
		}
		case 'remoteBranch':
			if (rule.remote === undefined) add('remote', 'FIELD_REQUIRED', 'remote is required: a configured remote, such as origin');
			else if (typeof rule.remote !== 'string' || !CHECK_REMOTE_PATTERN.test(rule.remote)) add('remote', 'FIELD_INVALID', 'remote is the name of a configured remote, never a URL');
			if (rule.branch === undefined) add('branch', 'FIELD_REQUIRED', 'branch is required');
			else if (typeof rule.branch !== 'string' || !CHECK_REF_PATTERN.test(rule.branch) || !refShaped(rule.branch)) add('branch', 'FIELD_INVALID', 'branch is a branch name');
			if (rule.exists !== undefined && typeof rule.exists !== 'boolean') add('exists', 'FIELD_INVALID', 'exists is true or false');
			break;
		default:
			add('test', rule.test === undefined ? 'FIELD_REQUIRED' : 'FIELD_INVALID', `test is one of ${CHECK_GIT_TESTS.join(', ')}`);
	}
	return problems;
}

/**
 * What is wrong with a rule's `input`: 1 to `CHECK_LIMITS.inputs` conditions `{ field, pattern }`,
 * each field once, on a tool other than the shell (whose command line `command` matches).
 */
function inputProblems(rule: Record<string, unknown>, add: (field: string, code: string, message: string) => void): void {
	if (rule.tool === CHECK_SHELL_TOOL) {
		add('input', 'FIELD_INVALID', `${CHECK_SHELL_TOOL} calls have no input to match: use command, a regular expression for the command line`);
		return;
	}
	const conditions = rule.input;
	if (!Array.isArray(conditions) || conditions.length === 0 || conditions.length > CHECK_LIMITS.inputs) {
		add('input', 'FIELD_INVALID', `input lists 1 to ${CHECK_LIMITS.inputs} conditions { field, pattern }`);
		return;
	}
	const seen = new Set<string>();
	conditions.forEach((entry: unknown, index) => {
		const at = `input[${index}]`;
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			add(at, 'FIELD_INVALID', 'A condition is { field, pattern }');
			return;
		}
		const condition = entry as Record<string, unknown>;
		for (const key of Object.keys(condition)) {
			if (key !== 'field' && key !== 'pattern') add(`${at}.${key}`, 'UNKNOWN_FIELD', `Unknown field ${key}`);
		}
		const { field, pattern } = condition;
		if (field === undefined) add(`${at}.field`, 'FIELD_REQUIRED', "field is required: a field of the tool's input, such as skill");
		else if (typeof field !== 'string' || !CHECK_INPUT_FIELD_PATTERN.test(field)) add(`${at}.field`, 'FIELD_INVALID', "field is the name of a field at the top of the tool's input, such as skill");
		else if (seen.has(field)) add(`${at}.field`, 'FIELD_INVALID', `Field ${field} appears twice: one condition per field`);
		else seen.add(field);
		if (pattern === undefined) add(`${at}.pattern`, 'FIELD_REQUIRED', 'pattern is required: a regular expression the value matches');
		else if (typeof pattern !== 'string') add(`${at}.pattern`, 'FIELD_INVALID', 'pattern is a regular expression');
		else {
			const problem = patternProblem(pattern);
			if (problem) add(`${at}.pattern`, 'CHECK_PATTERN_INVALID', `pattern ${PATTERN_WORDS[problem]}`);
		}
	});
}

/** What git refuses in a ref name and the pattern lets through, as the agent checks too. */
function refShaped(ref: string): boolean {
	return !ref.includes('..') && !ref.endsWith('/') && !ref.endsWith('.lock') && !ref.includes('//');
}

/** Whether a rule looks only at what the run changed, and so needs the run's note of the folder. */
export function ruleLooksAtRun(rule: { kind?: unknown; test?: unknown; scope?: unknown }): boolean {
	return rule.kind === 'git' && rule.test === 'clean' && rule.scope === 'run';
}

/**
 * Whether a rule has conditions on a call's input. ⚠ An agent that predates them ignores the
 * field and passes the rule on any call of the tool: the server asks it nothing.
 */
export function ruleReadsInput(rule: { input?: unknown }): boolean {
	return Array.isArray(rule.input) && rule.input.length > 0;
}

/** Whether a rule reads the record of tool calls, and so needs the prompt it counts from. */
export function ruleReadsRecord(rule: { kind?: unknown }): boolean {
	return rule.kind === 'ran' || rule.kind === 'didNot';
}

// ---------------------------------------------------------------- verdicts

/** The branches a check takes beyond `success` and `failure`. */
export const SESSION_CHECK_BRANCHES = ['pass', 'fail', 'no-record'] as const;
export type SessionCheckBranch = (typeof SESSION_CHECK_BRANCHES)[number];

/**
 * The reasons that say the host could not answer (no hook installed, a CLI that has none,
 * the prompt not in the record, the record unreadable, a call whose input it did not keep, no note of the folder from the run's
 * start, a note that did not cover every changed file), rather than that the session did
 * something wrong. Mirrors the protocol's `SESSION_CHECK_NO_RECORD`.
 */
export const CHECK_NO_RECORD_REASONS: readonly string[] = ['no-hook', 'unsupported-cli', 'prompt-not-recorded', 'record-unreadable', 'input-not-recorded', 'run-start-unknown', 'run-start-partial'];

export interface CheckVerdict {
	id: string;
	passed: boolean;
	reason: string;
	count?: number;
	/**
	 * A `run` rule's commits the run made itself, as the host's reflogs of HEAD record them.
	 * Absent when the host cannot vouch for it (a file it could not decide, work put aside in a
	 * stash, no reflog) or its agent predates the field: what closes an issue reads it.
	 */
	own?: number;
	/**
	 * A `run` rule an older agent answered for the whole folder (`clean` or `dirty`): it does
	 * not know the scope. Its `dirty` fails; its `clean` is not a pass, since it cannot say
	 * whether the run's commits are pushed (`runVerdict`).
	 */
	wholeFolder?: boolean;
	/** A `run` rule a dry run asked: a dry run takes no note, so the host cannot tell. */
	dryRun?: boolean;
}

/**
 * One verdict as the server keeps it. A `run` rule answered `clean` or `dirty` came from an
 * agent that predates the scope and checked the whole folder (a newer agent never answers
 * either for it): the answer stands in, marked, and `clean` is not passed. A dry run's
 * "cannot tell" is marked so the run screen says why.
 */
export function runVerdict(rule: { kind?: unknown; test?: unknown; scope?: unknown } | undefined, verdict: CheckVerdict, dryRun: boolean): CheckVerdict {
	if (!rule || !ruleLooksAtRun(rule)) return verdict;
	if (verdict.reason === 'clean' || verdict.reason === 'dirty') return { ...verdict, passed: false, wholeFolder: true };
	if (verdict.reason === 'run-start-unknown' && dryRun) return { ...verdict, dryRun: true };
	return verdict;
}

/**
 * The branch a check's verdicts take: `fail` when any rule failed for a reason other than a
 * missing record, else `no-record` when any could not be answered, else `pass`. A rule that
 * failed outright outweighs one the record could not answer: what is known to be wrong is
 * the news. A rule with no verdict at all counts as failed.
 */
export function sessionCheckBranch(rules: readonly { id: string }[], verdicts: readonly CheckVerdict[]): SessionCheckBranch {
	const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict] as const));
	let unanswered = false;
	for (const rule of rules) {
		const verdict = byId.get(rule.id);
		if (!verdict) return 'fail';
		if (verdict.passed && verdict.wholeFolder !== true) continue;
		// An older agent's whole-folder clean: nothing uncommitted, pushed or not unknown.
		if (CHECK_NO_RECORD_REASONS.includes(verdict.reason) || (verdict.wholeFolder === true && verdict.reason === 'clean')) unanswered = true;
		else return 'fail';
	}
	return unanswered ? 'no-record' : 'pass';
}

/**
 * The words for one rule's verdict on the run screen: a catalogue key under
 * `workflows.check.sentence` and its values. The rule says what was asked, the verdict what
 * the host found; a reason this build does not know reads as `unknown` with its code.
 */
export function checkSentence(rule: SessionCheckRule | undefined, verdict: CheckVerdict): { key: string; values: Record<string, string | number> } {
	const values: Record<string, string | number> = { id: verdict.id, count: verdict.count ?? 0, reason: verdict.reason };
	if (rule?.tool) values.tool = rule.tool;
	if (rule?.atLeast) values.atLeast = rule.atLeast;
	if (rule?.min !== undefined) values.min = rule.min;
	if (rule?.max !== undefined) values.max = rule.max;
	if (!KNOWN_REASONS.has(verdict.reason)) return { key: 'unknown', values };
	if (verdict.wholeFolder === true && (verdict.reason === 'clean' || verdict.reason === 'dirty')) return { key: `${verdict.reason}-whole-folder`, values };
	if (verdict.dryRun === true && verdict.reason === 'run-start-unknown') return { key: 'run-start-unknown-dry-run', values };
	return { key: verdict.reason, values };
}

const KNOWN_REASONS = new Set([
	'ran', 'not-run', 'failed', 'not-after-change',
	'not-called', 'called',
	'branch-matches', 'branch-differs', 'detached', 'clean', 'dirty', 'ahead-in-range', 'ahead-out-of-range', 'base-unknown',
	'remote-branch-present', 'remote-branch-absent', 'remote-unreachable', 'not-a-repository', 'no-folder', 'git-failed',
	'no-hook', 'unsupported-cli', 'prompt-not-recorded', 'record-unreadable', 'input-not-recorded',
	'rule-invalid', 'pattern-invalid', 'time-limit',
	'run-clean', 'run-uncommitted', 'run-unpushed', 'run-no-upstream', 'run-start-unknown', 'run-start-partial',
]);

/** The reasons the run screen has words for. Mirrors the protocol's `SESSION_CHECK_REASONS`. */
export const CHECK_REASONS: readonly string[] = [...KNOWN_REASONS];
