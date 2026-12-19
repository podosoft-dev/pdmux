import type { PatternAsk } from './workflow-match.js';
/**
 * `agent.task`: one prompt to a session, the turn it starts, and optionally a result file the
 * CLI writes, read into a named outcome. The engine sends and waits as `agent.prompt` and
 * `agent.wait` do; what is decided here is pure (the result's path, what a file means, whether
 * a pattern is safe to run), so the editor, the API's save check and the run agree.
 *
 * ⚠ THE FILE'S CONTENT IS CAPTURED TEXT. It is what a program on somebody's host wrote, and may
 * hold anything that program read. It stays on the step's output (what a later template reads)
 * and never goes to an audit row, a notification or a log.
 */

export const TASK_TYPE = 'agent.task';

/** How the result file is read: its first line, or one field of the JSON it holds. */
export const TASK_RESULT_FORMATS = ['line', 'json'] as const;
export type TaskResultFormat = (typeof TASK_RESULT_FORMATS)[number];

/** The fields only a task that reads a result file has: the editor hides them, and the parser refuses them, without one. */
export const TASK_RESULT_FIELDS = ['field', 'outcomes', 'keepText', 'nudges', 'nudge', 'folder', 'maxBytes'] as const;

/** An outcome's name: what its branch is called. */
export const TASK_OUTCOME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const TASK_OUTCOMES_MAX = 8;

/** The branch for "the turn ended and nothing the author listed was in the result file". */
export const TASK_NO_RESULT = 'no-result';

/**
 * The branches a task shares with `agent.wait`. `idle` is one only for a task that reads no
 * result: one that does turns an ended turn into an outcome or `no-result`.
 */
export const TASK_WAIT_BRANCHES = ['waiting', 'interrupted', 'intervened'] as const;

/** Reminders sent when the turn ended with no outcome. */
export const TASK_NUDGES = { min: 0, max: 5, default: 1 } as const;

/** The most of the result file read, in bytes. */
export const TASK_RESULT_BYTES = { min: 1_024, max: 65_536, default: 16_384 } as const;

/**
 * Where result files go by default, relative to the home of the account the host's agent runs
 * as: outside any repository, and beside, never inside, the agent's own folders
 * (`TASK_RESERVED_FOLDERS`). Each run writes into a folder of its own (`taskResultPath`).
 */
export const TASK_RESULT_FOLDER = '.cache/pdmux-tasks';

/** The agent's own state and activity folders, relative to the home: a result folder is never in one. */
export const TASK_RESERVED_FOLDERS = ['.local/state/pdmux', '.cache/pdmux'] as const;

/** A folder relative to the home: segments of letters, digits, `.`, `_` and `-`, never `.` or `..`. */
export const TASK_FOLDER_PATTERN = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,15}$/;

/** A JSON field as a dot path: `status`, `result.state`, `checks.0.name`. */
export const TASK_FIELD_PATTERN = /^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,7}$/;

/**
 * The longest first line (or field value) a pattern is run on and the output keeps, in
 * characters. Bounding the input is half of what keeps a pattern from burning time; the save
 * check (`taskPatternIssue`) is the other half.
 */
export const TASK_LINE_MAX = 200;

/** The most of the file's text the output keeps when the author asks for it (`keepText`). */
export const TASK_TEXT_MAX = 4_000;

/** The longest pattern, and the most repeating quantifiers one may hold. */
export const TASK_PATTERN_MAX = 200;
export const TASK_PATTERN_QUANTIFIERS = 3;

/**
 * The time limit of the whole node when it sets none: the prompt, every turn and every
 * reminder. An `agent.wait` gives one turn 30 minutes; a task gives itself and its reminders
 * twice that, and its own `timeoutMs` replaces both.
 */
export const TASK_TIMEOUT_MS = 60 * 60_000;

/**
 * The reminder a task sends when it sets none. It names the file, as every reminder should:
 * the CLI may have written its answer to the screen and nowhere else.
 */
export const TASK_NUDGE_DEFAULT = 'Write the result of your task to {{ task.resultPath }} now, as the task asked. Create its folder if it is missing.';

/** One outcome as the author lists it: its name, and the pattern that picks it. */
export interface TaskOutcome {
	name: string;
	pattern: string;
	/** The name in more languages, by language code: what a person reads. The name stays the identifier. */
	labels?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The result format a task reads, or null when it reads no result file. */
export function taskFormat(config: Record<string, unknown>): TaskResultFormat | null {
	return (TASK_RESULT_FORMATS as readonly unknown[]).includes(config.result) ? (config.result as TaskResultFormat) : null;
}

/** The labels an outcome carries, by language code; the entries that are not text are left out, and none left is `undefined`. */
export function outcomeLabelsOf(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const labels = Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0));
	return Object.keys(labels).length > 0 ? labels : undefined;
}

/** The outcomes listed, in order; an entry that is not one is left out. */
export function taskOutcomes(config: Record<string, unknown>): TaskOutcome[] {
	if (!Array.isArray(config.outcomes)) return [];
	return config.outcomes.flatMap((item): TaskOutcome[] => {
		if (!isRecord(item) || typeof item.name !== 'string' || typeof item.pattern !== 'string') return [];
		const labels = outcomeLabelsOf(item.labels);
		return [{ name: item.name, pattern: item.pattern, ...(labels ? { labels } : {}) }];
	});
}

/** The branches of a task: its outcomes and `no-result` when it reads a result, `idle` when not, and those of a wait. */
export function taskBranches(config: Record<string, unknown>): string[] {
	if (taskFormat(config) === null) return ['idle', ...TASK_WAIT_BRANCHES];
	return [...taskOutcomes(config).map((outcome) => outcome.name), TASK_NO_RESULT, ...TASK_WAIT_BRANCHES];
}

/** Reminders the task sends at most. */
export function taskNudges(config: Record<string, unknown>): number {
	const value = config.nudges;
	return typeof value === 'number' && Number.isInteger(value) && value >= TASK_NUDGES.min && value <= TASK_NUDGES.max ? value : TASK_NUDGES.default;
}

/** The most bytes of the result file read. */
export function taskMaxBytes(config: Record<string, unknown>): number {
	const value = config.maxBytes;
	return typeof value === 'number' && Number.isInteger(value) && value >= TASK_RESULT_BYTES.min && value <= TASK_RESULT_BYTES.max ? value : TASK_RESULT_BYTES.default;
}

/** The folder result files go in, relative to the home. */
export function taskFolder(config: Record<string, unknown>): string {
	return typeof config.folder === 'string' && config.folder.length > 0 ? config.folder.replace(/\/+$/, '') : TASK_RESULT_FOLDER;
}

/** Why a result folder cannot be used, or null. */
export function taskFolderIssue(folder: string): string | null {
	if (!TASK_FOLDER_PATTERN.test(folder)) return 'A result folder is a path inside the home, such as .cache/pdmux-tasks: no leading /, ~, . or .. parts';
	for (const reserved of TASK_RESERVED_FOLDERS) {
		if (folder === reserved || folder.startsWith(`${reserved}/`) || reserved.startsWith(`${folder}/`)) {
			return `A result folder is not ${reserved} or a folder around it: the host's agent keeps its own files there`;
		}
	}
	return null;
}

/**
 * The result file of one attempt of one step, relative to the home.
 *
 * ⚠ NEW FOR EVERY RUN, NODE, PASS AND ATTEMPT. A file left by an earlier attempt, an earlier
 * pass of a repeat group or another run is at another path, so it can never be read as this
 * one's answer. The node chooses the path; the author only names the folder.
 */
export function taskResultPath(config: Record<string, unknown>, at: { runId: string; nodeId: string; pass: number; attempt: number }): string {
	const extension = taskFormat(config) === 'json' ? 'json' : 'txt';
	return `${taskFolder(config)}/${at.runId}/${at.nodeId}-p${at.pass}-a${at.attempt}.${extension}`;
}

/**
 * What `{{ task.resultPath }}` reads in a task's prompt and reminder: the result file from the
 * home, as `~/<path>`. The engine's prompt and reminder and the trace fill it through this.
 *
 * ⚠ THE CLI WORKS IN A REPOSITORY, NOT IN THE HOME. A path relative to the home, given bare, is
 * written inside the repository and never read (`no-result`, `missing`). Only the text the CLI
 * reads changes: the read and the step's output keep the path relative to the home, as the
 * agent's file reader takes it.
 */
export function taskTemplateValues(path: string): { task: { resultPath: string } } {
	return { task: { resultPath: `~/${path}` } };
}

/**
 * How many characters `value` has, counted in code points as `cutText` cuts and as PostgreSQL's
 * varchar and zod's string bounds count: an emoji is one, not the two UTF-16 units `length` says.
 */
export function textLength(value: string): number {
	let count = 0;
	for (const _ of value) count++;
	return count;
}

/**
 * `value` cut to `max` characters, counted in code points, and made safe to store: never cut
 * inside a character, no NUL and no lone surrogate.
 *
 * ⚠ A STRING POSTGRES REFUSES FAILS THE WHOLE WRITE. `jsonb` refuses `\u0000`, and a UTF-16 cut
 * inside an emoji leaves half a surrogate pair, which it refuses as well. Every string a task
 * stores from a file passes through here.
 */
export function cutText(value: string, max: number): string {
	// \u26a0 FIND THE END, THEN SLICE: building the result one character at a time took about 150 ms on
	// 400 000 emoji, and a save searches for its size with this (`issueMarkdown`). Only a text that
	// holds a NUL or a lone surrogate is rewritten, and that in two passes of the engine's own.
	let end = 0;
	let count = 0;
	let clean = true;
	while (end < value.length && count < max) {
		const code = value.charCodeAt(end);
		if (code === 0) {
			clean = false;
			end++;
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(end + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				end += 2;
				count++;
				continue;
			}
			clean = false;
		} else if (code >= 0xdc00 && code <= 0xdfff) clean = false;
		end++;
		count++;
	}
	const kept = value.slice(0, end);
	if (clean) return kept;
	// Lone halves first, then NUL: a NUL between two halves leaves each of them alone, as the walk read them.
	return kept.replace(LONE_SURROGATE, '\ufffd').replace(/\u0000/g, '');
}

/**
 * The last `max` characters of a text (code points), clean as `cutText` leaves them: a program's verdict is at its end.
 *
 * Only the end is looked at: `max` code points are at most `2 * max` UTF-16 units. A cut inside a pair there leaves a half at
 * the front, and the units behind it are then too many for `max` characters, so the half is never among those kept.
 */
export function cutTextEnd(value: string, max: number): string {
	if (max <= 0) return '';
	const near = cutText(value.slice(-2 * max), 2 * max);
	// At most as many units as characters: nothing to count.
	if (near.length <= max) return near;
	const points = Array.from(near);
	return points.length > max ? points.slice(-max).join('') : near;
}

/** Half of a surrogate pair with no other half beside it. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * Why a pattern may not be used, or null.
 *
 * ⚠ A PATTERN RUNS ON TEXT A PROGRAM WROTE, so one that backtracks without end would hold the
 * engine. Bounding the input (`TASK_LINE_MAX`) does not stop that alone: `(a+)+$` takes 2^n
 * steps. So the save refuses what makes backtracking grow faster than a small power of the
 * input: a repeated group that repeats or alternates inside, a back-reference, and more than
 * `TASK_PATTERN_QUANTIFIERS` repeating quantifiers (200 characters to the third power is a few
 * million steps).
 */
export function taskPatternIssue(pattern: string): string | null {
	if (pattern.length === 0 || pattern.length > TASK_PATTERN_MAX) return `A pattern is 1 to ${TASK_PATTERN_MAX} characters`;
	try {
		new RegExp(pattern, 'u');
	} catch {
		return 'This is not a regular expression';
	}
	// One frame per open group: whether something inside it repeats or alternates.
	const frames: Array<{ risky: boolean }> = [{ risky: false }];
	let closed: { risky: boolean } | null = null;
	let repeating = 0;
	for (let at = 0; at < pattern.length; at++) {
		const char = pattern[at];
		const last: { risky: boolean } | null = closed;
		closed = null;
		if (char === '\\') {
			const next = pattern[at + 1] ?? '';
			if (/[1-9]/.test(next) || next === 'k') return 'A pattern may not refer back to a group (\\1, \\k<name>)';
			at++;
			continue;
		}
		if (char === '[') {
			// A class is one character whatever is in it; skip to its end.
			for (at++; at < pattern.length && pattern[at] !== ']'; at++) if (pattern[at] === '\\') at++;
			continue;
		}
		if (char === '(') {
			frames.push({ risky: false });
			continue;
		}
		if (char === ')') {
			const frame = frames.pop() ?? { risky: false };
			const parent = frames[frames.length - 1];
			if (parent && frame.risky) parent.risky = true;
			closed = frame;
			continue;
		}
		const top = frames[frames.length - 1] ?? { risky: false };
		if (char === '|') {
			top.risky = true;
			continue;
		}
		const brace = char === '{' ? /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(at)) : null;
		if (char === '*' || char === '+' || char === '?' || brace) {
			const once = char === '?' || (brace !== null && (brace[2] === undefined || brace[3] === '1' || brace[3] === '0') && Number(brace[1]) <= 1);
			if (!once) {
				if (last?.risky) return 'A repeated group may not repeat or choose inside it, as in (a+)+ or (a|b)*';
				repeating++;
				if (repeating > TASK_PATTERN_QUANTIFIERS) return `A pattern holds at most ${TASK_PATTERN_QUANTIFIERS} repeats (*, + or {n,m})`;
				top.risky = true;
			}
			if (brace) at += brace[0].length - 1;
			// A lazy or possessive mark belongs to the quantifier before it.
			if (pattern[at + 1] === '?') at++;
			continue;
		}
	}
	return null;
}

/** Why a task read no result: each says what was wrong with the file, never what was in it. */
export type TaskNoResult = 'missing' | 'not-file' | 'empty' | 'too-large' | 'unreadable' | 'not-text' | 'not-json' | 'no-field' | 'no-match';

/** What one read of the result file came to. */
export type TaskReading =
	| { kind: 'outcome'; outcome: string; value: string; text?: string; words?: string }
	| { kind: 'none'; reason: TaskNoResult; value?: string; text?: string; words?: string };

/** The most commit hashes `taskDetail` keeps. */
export const TASK_DETAIL_COMMITS = 10;

/** A commit hash as a result line names one: 7 to 40 hexadecimal digits. */
const COMMIT_HASH = /^[0-9a-f]{7,40}$/;

/**
 * The commit hashes on the result line after its first word (`DONE 1a2b3c4 5d6e7f8` gives
 * `1a2b3c4 5d6e7f8`), lower case, each once, at most `TASK_DETAIL_COMMITS`; empty when it names
 * none. A later step reads it as `detail`, so a public comment can name the commits.
 *
 * ⚠ NOTHING BUT HASHES: the CLI wrote this line after reading a stranger's issue, and a comment
 * quotes `detail` as it is. A word that is not a hash (a mention, `closes #1`, a link, a tag) is
 * left out, never cleaned and kept.
 */
export function taskDetail(value: string): string {
	const hashes: string[] = [];
	for (const word of value.split(/[\s,;]+/u).slice(1)) {
		const hash = word.replace(/^[(]+|[).:]+$/gu, '').toLowerCase();
		if (!COMMIT_HASH.test(hash) || hashes.includes(hash)) continue;
		hashes.push(hash);
		if (hashes.length === TASK_DETAIL_COMMITS) break;
	}
	return hashes.join(' ');
}

function fieldValue(value: unknown, path: string): unknown {
	let current = value;
	for (const segment of path.split('.')) {
		if (Array.isArray(current) && /^[0-9]+$/.test(segment)) current = current[Number(segment)];
		else if (isRecord(current) && Object.hasOwn(current, segment)) current = current[segment];
		else return undefined;
	}
	return current;
}

/**
 * The outcome a result file's lines name. The first outcome whose pattern matches wins. In
 * `line` format a pattern sees the first line; in `json` it sees the named field's value as
 * text. Either is cut to `TASK_LINE_MAX` characters before any pattern runs.
 *
 * `truncated` is the reader's: a line it cut makes JSON unreadable, and leaves a first line
 * as long as the patterns ever see.
 */
export function taskReading(config: Record<string, unknown>, lines: readonly string[], truncated: boolean, ask: PatternAsk): TaskReading {
	const read = taskInput(config, lines, truncated);
	if (read.kind === 'none') return read.reading;
	for (const outcome of read.outcomes) {
		// The caller answers (core builds no regular expression from a pattern it was given); a pattern it cannot run is passed over.
		let found: boolean;
		try {
			found = ask(outcome.pattern, TASK_PATTERN_FLAGS, read.value);
		} catch {
			continue;
		}
		if (found) return { kind: 'outcome', outcome: outcome.name, value: read.value, ...read.keep };
	}
	return { kind: 'none', reason: 'no-match', value: read.value, ...read.keep };
}

/** The flags an outcome's pattern is compiled with. */
export const TASK_PATTERN_FLAGS = 'u';

/**
 * What `taskReading` matches the outcomes' patterns on, or the reading when there is nothing to
 * match. The server matches the patterns itself, off the main thread under a deadline; this is
 * the part of the reading that does not need a pattern.
 */
export function taskInput(
	config: Record<string, unknown>,
	lines: readonly string[],
	truncated: boolean,
): { kind: 'none'; reading: TaskReading } | { kind: 'read'; value: string; keep: { text?: string }; outcomes: ReturnType<typeof taskOutcomes> } {
	const keep = config.keepText === true ? { text: cutText(lines.join('\n'), TASK_TEXT_MAX) } : {};
	let input: string;
	if (taskFormat(config) === 'json') {
		let parsed: unknown;
		try {
			if (truncated) throw new Error('cut');
			parsed = JSON.parse(lines.join('\n'));
		} catch {
			return { kind: 'none', reading: { kind: 'none', reason: 'not-json', ...keep } };
		}
		const value = fieldValue(parsed, typeof config.field === 'string' ? config.field : '');
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return { kind: 'none', reading: { kind: 'none', reason: 'no-field', ...keep } };
		input = String(value);
	} else {
		input = (lines[0] ?? '').replace(/^\ufeff/, '');
	}
	const value = cutText(input, TASK_LINE_MAX);
	return { kind: 'read', value, keep, outcomes: taskOutcomes(config) };
}
