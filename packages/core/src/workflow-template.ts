/**
 * Workflow templates: `{{ inputs.title }}`, `{{ trigger.body.issue.number }}`,
 * `{{ nodes.tests.output.exitCode }}`, `{{ subject.key }}` (the issue a run is about, once it has
 * one), `{{ run.id }}` (the run the text is filled in for) and in a clean-up `{{ end.code }}`.
 *
 * ⚠ PATH SUBSTITUTION AND NOTHING ELSE. A template names a value; it never computes
 * one. No expressions, no filters, no function calls: a workflow's text can arrive
 * from a webhook, and a template language that evaluates anything is a way for that
 * body to run code on the server. Whatever is not a dotted path is a syntax error.
 *
 * ⚠ A MISSING PATH IS AN ERROR, NOT AN EMPTY STRING. A prompt that silently loses the
 * issue title still gets sent, and the model works on half a sentence. The `exists`
 * condition asks for absence as a value (`missing: 'empty'`), and a text for a person goes
 * out with a mark where an earlier step's output is missing (`missing: 'mark'`, `workflow-person-text.ts`).
 *
 * ⚠ ONLY OWN PROPERTIES ARE WALKED. `{{ trigger.body.constructor }}` must not reach
 * `Object.prototype`; a body is data from another machine.
 */

import { emptyInputMessage, mayComeEmpty, notYetMessage, refusesNotYet, type EmptyInputRule, type EmptySetting } from './workflow-empty-inputs.js';
import { marksMissing, MISSING_MARK, type MissingRule } from './workflow-person-text.js';
import { cutText } from './workflow-task.js';

/** What a template can name. Node outputs are keyed by node id. */
export interface TemplateContext {
	inputs: Record<string, unknown>;
	trigger: Record<string, unknown>;
	nodes: Record<string, { output: unknown }>;
	/** How the run ended: what a clean-up step reads (`CleanupEnd`); absent anywhere else. */
	end?: Record<string, unknown>;
	/** Each repeat group's pass under way (or the last one) and its most passes, by the group's node id. */
	repeat?: Record<string, { pass: number; max: number }>;
	/**
	 * Steps whose missing outputs read as empty instead of refusing: for a step inside a repeat
	 * group, the steps of its group. On the first pass the steps after it have not run yet, and
	 * a step reads what the pass before left (`nodes.<id>.output` is the latest pass's).
	 */
	loose?: { includes(nodeId: string): boolean };
	/** Steps whose output is no answer: they did not succeed, or have not yet in their group's last pass. `answersOnly` leaves them out. */
	unanswered?: { includes(nodeId: string): boolean };
	/**
	 * For a trace only: whether the value at `path` is one the trace was NOT GIVEN (a real run may have it) as against one it
	 * knows is absent. A missing path read as empty (`exists`, a claim's settings) is empty only where it is known absent; a
	 * path not given stays a named gap, never a text that happens to compare.
	 */
	notGiven?: (path: readonly string[]) => boolean;
	/** For an `agent.task`'s own prompt and reminder: the file this attempt's result goes in. */
	task?: { resultPath: string };
	/**
	 * The issue the run is about (`RunSubject`); its `key` is absent until the run has one, so naming it then is a missing path.
	 * `state`: what the workflow remembers of it, every name it has; "" where nothing was written, and before there is an issue.
	 */
	subject?: Record<string, unknown>;
	/** The run the text is filled in for (`RUN_KEYS`). Absent in a trace: there is no run yet, and an id is not made up. */
	run?: RunValues;
	/** For a `notify` step with a key and a minimum interval: how many notifications that key held back since the last one sent. */
	notify?: { held: number };
}

/** What a step reads as `{{ run.* }}`: the same values in every step of a run, its repeat groups and its clean-up included. */
export interface RunValues {
	id: string;
	workflowId: string;
	dryRun: boolean;
	/** The run this one continues, the one right before it; null in any other run, which reads as empty (`exists` is false). */
	continuedFromRunId: string | null;
}

/** `context` without the steps that gave no answer, for a setting that goes by one (`readsAnswersOnly`). */
export function answersOnly(context: TemplateContext): TemplateContext {
	const { unanswered } = context;
	return unanswered ? { ...context, nodes: Object.fromEntries(Object.entries(context.nodes).filter(([nodeId]) => !unanswered.includes(nodeId))) } : context;
}

export const RUN_KEYS = ['id', 'workflowId', 'dryRun', 'continuedFromRunId'] as const satisfies ReadonlyArray<keyof RunValues>;

/** Whether a missing `path` reads as empty in `context` (`TemplateContext.loose`). */
function looseMiss(context: TemplateContext, path: readonly string[]): boolean {
	return path[0] === 'nodes' && path[1] !== undefined && context.loose?.includes(path[1]) === true;
}

/** That nothing is at `path`. A run's own values are not missing: there is no run until it starts, which only a trace meets. */
export function nothingAt(path: string): string {
	return path.startsWith('run.') ? `${path} is settled when the run starts` : `Nothing at ${path}`;
}

/** Why `path` fills in nothing: a step of this repeat group that has not finished yet says so, and how to go round it. */
function missingMessage(context: TemplateContext, path: readonly string[], at: EmptySetting | null): string {
	return at !== null && looseMiss(context, path) && !Object.hasOwn(context.nodes, path[1] ?? '') ? notYetMessage(path.join('.'), at) : nothingAt(path.join('.'));
}

export type TemplateErrorCode = 'TEMPLATE_SYNTAX' | 'TEMPLATE_MISSING';

export type TemplateResult =
	/**
	 * `emptyParts`: how many filled-in parts came out empty or blank. A path made of parts
	 * names its parent when one is empty (`~/work/{{ inputs.x }}` with no `x`), which a reader
	 * of the result alone cannot see.
	 */
	| { ok: true; value: string; emptyParts: number }
	| { ok: false; code: TemplateErrorCode; path: string; message: string };

export type TemplatePathsResult =
	| { ok: true; paths: string[][] }
	| { ok: false; code: 'TEMPLATE_SYNTAX'; path: string; message: string };

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const ROOTS = new Set(['inputs', 'trigger', 'nodes', 'end', 'repeat', 'task', 'subject', 'notify', 'run']);
/** A template longer than this is not a template somebody wrote by hand. */
const MAX_TEMPLATE = 64 * 1024;

interface Token {
	literal: string;
	path: string[] | null;
	raw: string;
}

function tokenize(text: string): { ok: true; tokens: Token[] } | { ok: false; raw: string; message: string } {
	if (text.length > MAX_TEMPLATE) return { ok: false, raw: '', message: 'The text is too long' };
	const tokens: Token[] = [];
	let at = 0;
	while (at < text.length) {
		const open = text.indexOf('{{', at);
		if (open < 0) {
			tokens.push({ literal: text.slice(at), path: null, raw: '' });
			break;
		}
		const close = text.indexOf('}}', open + 2);
		if (close < 0) return { ok: false, raw: text.slice(open, open + 40), message: 'A template is not closed with }}' };
		tokens.push({ literal: text.slice(at, open), path: null, raw: '' });
		const raw = text.slice(open + 2, close).trim();
		const segments = raw.split('.');
		const [root, ...rest] = segments;
		if (!root || !ROOTS.has(root) || rest.length === 0 || !segments.every((segment) => SEGMENT.test(segment))) {
			return { ok: false, raw, message: 'A template names a path under inputs, trigger, nodes, repeat, task, subject, notify, run or end, and nothing else' };
		}
		if (root === 'nodes' && (rest.length < 2 || rest[1] !== 'output')) {
			return { ok: false, raw, message: 'A node is named as nodes.<id>.output' };
		}
		if (root === 'repeat' && (rest.length !== 2 || (rest[1] !== 'pass' && rest[1] !== 'max'))) {
			return { ok: false, raw, message: 'A repeat group is named as repeat.<id>.pass or repeat.<id>.max' };
		}
		if (root === 'notify' && (rest.length !== 1 || rest[0] !== 'held')) {
			return { ok: false, raw, message: 'A notification names the number it held back as notify.held' };
		}
		if (root === 'task' && (rest.length !== 1 || rest[0] !== 'resultPath')) {
			return { ok: false, raw, message: 'A task names its result file as task.resultPath' };
		}
		if (root === 'run' && (rest.length !== 1 || !(RUN_KEYS as readonly string[]).includes(rest[0] ?? ''))) {
			return { ok: false, raw, message: `A run has ${RUN_KEYS.join(', ')}, named as run.<name>` };
		}
		tokens.push({ literal: '', path: segments, raw });
		at = close + 2;
	}
	return { ok: true, tokens };
}

/** The paths a text names, for validation before anything runs. */
export function templatePaths(text: string): TemplatePathsResult {
	const parsed = tokenize(text);
	if (!parsed.ok) return { ok: false, code: 'TEMPLATE_SYNTAX', path: parsed.raw, message: parsed.message };
	return { ok: true, paths: parsed.tokens.flatMap((token) => (token.path ? [token.path] : [])) };
}

const REOPEN_DEFAULTS = { reopened: false, newCommentCount: 0, newComments: '' };
const REPLY_BYTES = 2_000;

/** Material for prompts, oldest first. Count only whole comments left out after a partial one. */
export function reopenedSubject(output: Record<string, unknown> | null | undefined): typeof REOPEN_DEFAULTS | undefined {
	if (output?.reopened !== true || !Array.isArray(output.newComments)) return undefined;
	const count = typeof output.newCommentCount === 'number' ? output.newCommentCount : output.newComments.length;
	const parts: string[] = [];
	let text = '';
	for (const row of output.newComments as unknown[]) {
		if (!row || typeof row !== 'object' || !('body' in row) || typeof row.body !== 'string') continue;
		const author = 'author' in row && typeof row.author === 'string' ? row.author : 'unknown';
		const when = 'createdAt' in row && typeof row.createdAt === 'string' ? row.createdAt : '';
		const part = `${author} (${when})\n${row.body}`;
		parts.push(part);
		text += (text ? '\n\n' : '') + part;
		if (text.length > REPLY_BYTES) break;
	}
	if (utf8Bytes(text) > REPLY_BYTES || parts.length < count) {
		let used = 0;
		let kept = 0;
		// Reserve room for the omission count before cutting the last body, on code points.
		const room = REPLY_BYTES - utf8Bytes(`… [${count} comments omitted]`);
		for (const part of parts) {
			if (used + (kept ? 2 : 0) >= room) break;
			used += (kept ? 2 : 0) + utf8Bytes(part);
			kept++;
		}
		const omitted = count - kept;
		let length = 0;
		let bytes = 0;
		for (const char of text) {
			bytes += utf8Bytes(char);
			if (bytes > room) break;
			length++;
		}
		text = cutText(text, length) + `… [${omitted} comment${omitted === 1 ? '' : 's'} omitted]`;
	}
	return { reopened: true, newCommentCount: count, newComments: text };
}

function lookup(context: TemplateContext, path: string[]): { found: boolean; value: unknown } {
	const name = path[1];
	if (path[0] === 'subject' && path.length === 2 && name && Object.hasOwn(REOPEN_DEFAULTS, name)) {
		const value = context.subject && Object.hasOwn(context.subject, name) ? context.subject[name] : REOPEN_DEFAULTS[name as keyof typeof REOPEN_DEFAULTS];
		return { found: true, value };
	}
	let current: unknown = context;
	for (const segment of path) {
		if (Array.isArray(current)) {
			if (!/^[0-9]+$/.test(segment)) return { found: false, value: undefined };
			const index = Number(segment);
			if (index >= current.length) return { found: false, value: undefined };
			current = current[index];
			continue;
		}
		if (typeof current !== 'object' || current === null || !Object.hasOwn(current, segment)) {
			return { found: false, value: undefined };
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return { found: current !== undefined, value: current };
}

function stringify(value: unknown): string {
	if (typeof value === 'string') return value;
	if (value === null) return '';
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return JSON.stringify(value) ?? '';
}

/** Whether a run input or a remembered value that is "" may not fill in `token` here (`EmptyInputRule`). */
function refusesEmpty(rule: EmptyInputRule | undefined, tokens: readonly Token[], token: Token, value: string): boolean {
	if (rule === undefined || rule === 'allow' || value !== '' || !mayComeEmpty(token.path)) return false;
	// The whole text is this one template when nothing else in it says anything: not a letter, not a space, not another template.
	return rule === 'any' || tokens.some((other) => other !== token && (other.literal !== '' || other.path !== null));
}

function ruleOf(empty: EmptyInputRule | EmptySetting | undefined): { rule: EmptyInputRule | undefined; at: EmptySetting | null } {
	return typeof empty === 'object' ? { rule: empty.rule, at: empty } : { rule: empty, at: null };
}

/**
 * Fills every `{{ path }}` in `text` from `context`.
 * `missing: 'empty'` turns an absent path into an empty string, `'mark'` puts the mark where a step's output is missing; the default refuses.
 */
export function renderTemplate(
	text: string,
	context: TemplateContext,
	options: {
		missing?: MissingRule;
		/**
		 * Applied to each filled-in value and never to the text around it: a request path
		 * encodes what a template supplies, so a value cannot add a segment, a query or a host.
		 */
		encode?: (value: string) => string;
		/** What the setting does with a run input that is "", and with a step of its repeat group that has not run (`emptySetting`); left out, both are filled in. */
		empty?: EmptyInputRule | EmptySetting;
	} = {},
): TemplateResult {
	const parsed = tokenize(text);
	if (!parsed.ok) return { ok: false, code: 'TEMPLATE_SYNTAX', path: parsed.raw, message: parsed.message };
	const encode = options.encode ?? ((value: string) => value);
	const { rule, at } = ruleOf(options.empty);
	let out = '';
	let emptyParts = 0;
	for (const token of parsed.tokens) {
		out += token.literal;
		if (!token.path) continue;
		const found = lookup(context, token.path);
		if (!found.found) {
			if (options.missing === 'empty' || (looseMiss(context, token.path) && !refusesNotYet(rule))) {
				emptyParts++;
				continue;
			}
			if (marksMissing(options.missing, token.path)) {
				out += MISSING_MARK;
				continue;
			}
			return { ok: false, code: 'TEMPLATE_MISSING', path: token.raw, message: missingMessage(context, token.path, at) };
		}
		const value = stringify(found.value);
		if (rule && refusesEmpty(rule, parsed.tokens, token, value)) {
			return { ok: false, code: 'TEMPLATE_MISSING', path: token.raw, message: emptyInputMessage(token.raw, rule) };
		}
		if (value.trim() === '') emptyParts++;
		out += encode(value);
	}
	return { ok: true, value: out, emptyParts };
}

/**
 * What a trace may spend filling in text: a count of characters and a clock, shared by every text it fills in.
 * ⚠ A text is cut where the budget ends and the budget is then `spent`; the caller stops, it does not go on with
 * half a text. Without one (a run), nothing is counted.
 */
export interface RenderBudget {
	/** Bytes (of the JSON encoding) still to fill in. Below zero the budget is spent. */
	bytes: number;
	/** Why it ended: it ran out (`size`) or the clock did (`time`); null while it holds. */
	spent: 'size' | 'time' | null;
	/** True once the time is up; asked every few tokens, inside one text. */
	expired?: () => boolean;
}

/**
 * How many bytes a text is once it is a JSON string's content: UTF-8, and what JSON writes longer than that (a control character
 * is up to six bytes, a quote or a backslash two, a lone surrogate six). ⚠ BYTES, NOT CHARACTERS: a budget that counts characters
 * lets one control character cost six bytes of the answer for one of the budget.
 */
export function jsonBytes(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x20) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
		else if (code === 0x22 || code === 0x5c) bytes += 2;
		else if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
			bytes += 4;
			index++;
		} else if (code >= 0xd800 && code <= 0xdfff) bytes += 6;
		else bytes += 3;
	}
	return bytes;
}

/** UTF-8 bytes of a text as it is (the length of an already written JSON text). A lone surrogate counts three, as the encoder writes it. */
export function utf8Bytes(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
			bytes += 4;
			index++;
		} else bytes += 3;
	}
	return bytes;
}

/** The most distinct unfilled paths one text lists; a text that names more is cut by the budget anyway. */
export const PARTIAL_MISSING_MAX = 100;

/** What `renderTemplatePartial` could not fill: the paths that named nothing, or the text's one syntax error. */
export interface PartialTemplate {
	/** The text with every path that could be filled filled in, and each one that could not left as written. */
	value: string;
	/** Each path that named nothing, in the order the text names them (`TEMPLATE_MISSING`), once each. */
	missing: string[];
	/** Why each of `missing` fills in nothing, in the same order. */
	why: string[];
	/** Those of `missing` that went out as the mark (`missing: 'mark'`): the text is sent all the same. */
	marked: string[];
	/** Each run input that is "" where the setting refuses one (`emptyInputRule`): known, and a failure in a run too. */
	empty: string[];
	/** Set when the text is not a template at all; `value` is then the text as written. */
	syntax: { path: string; message: string } | null;
}

/**
 * `renderTemplate` that goes on past a path that names nothing: what a trace shows is the text as
 * far as it can be filled, and every template that could not be, not only the first.
 * ⚠ A step does not send this. A path that names nothing fails the step (`renderTemplate`).
 */
export function renderTemplatePartial(text: string, context: TemplateContext, options: { encode?: (value: string) => string; budget?: RenderBudget; missing?: MissingRule; empty?: EmptyInputRule | EmptySetting } = {}): PartialTemplate {
	const parsed = tokenize(text);
	if (!parsed.ok) return { value: text, missing: [], why: [], marked: [], empty: [], syntax: { path: parsed.raw, message: parsed.message } };
	const encode = options.encode ?? ((value: string) => value);
	const { rule, at } = ruleOf(options.empty);
	const missing: string[] = [];
	const why: string[] = [];
	const marked: string[] = [];
	const empty: string[] = [];
	const budget = options.budget;
	let out = '';
	let ticks = 0;
	for (const token of parsed.tokens) {
		if (budget) {
			if (budget.spent) break;
			if ((++ticks & 63) === 0 && budget.expired?.()) {
				budget.spent = 'time';
				break;
			}
			budget.bytes -= jsonBytes(token.literal);
		}
		out += token.literal;
		if (!token.path) continue;
		const found = lookup(context, token.path);
		let piece: string;
		if (!found.found) {
			if (looseMiss(context, token.path) && !refusesNotYet(rule)) continue;
			const notGiven = context.notGiven?.(token.path) ?? false;
			if (options.missing === 'empty' && !notGiven) continue;
			const mark = marksMissing(options.missing, token.path) && !notGiven;
			if (missing.length < PARTIAL_MISSING_MAX && !missing.includes(token.raw)) {
				missing.push(token.raw);
				why.push(missingMessage(context, token.path, at));
				if (mark) marked.push(token.raw);
			}
			piece = mark ? MISSING_MARK : `{{ ${token.raw} }}`;
		} else {
			const value = stringify(found.value);
			const refused = refusesEmpty(rule, parsed.tokens, token, value);
			if (refused && empty.length < PARTIAL_MISSING_MAX && !empty.includes(token.raw)) empty.push(token.raw);
			piece = refused ? `{{ ${token.raw} }}` : encode(value);
		}
		if (budget) {
			budget.bytes -= jsonBytes(piece);
			if (budget.bytes < 0) {
				budget.spent = 'size';
				break;
			}
		}
		out += piece;
	}
	return { value: out, missing, why, marked, empty, syntax: null };
}

export type JsonTemplateResult = { ok: true; value: unknown } | { ok: false; code: TemplateErrorCode; path: string; message: string };

/**
 * Fills the templates in the strings of a JSON value (an `http.request` body). Keys,
 * numbers and booleans are kept as written.
 *
 * ⚠ VALUES GO INTO THE STRUCTURE, NOT INTO JSON TEXT. A body rendered as text and parsed
 * afterwards lets a session name with a quote in it add a key; here a filled-in value is
 * only ever a string's contents. A string that is exactly one `{{ path }}` takes the
 * value itself, so a number stays a number and an object an object.
 */
export function renderJsonTemplate(value: unknown, context: TemplateContext): JsonTemplateResult {
	if (typeof value === 'string') {
		const whole = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/.exec(value);
		if (whole?.[1]) {
			const paths = templatePaths(value);
			if (!paths.ok) return { ok: false, code: 'TEMPLATE_SYNTAX', path: paths.path, message: paths.message };
			const found = lookup(context, paths.paths[0] ?? []);
			if (!found.found && looseMiss(context, paths.paths[0] ?? [])) return { ok: true, value: null };
			if (!found.found) return { ok: false, code: 'TEMPLATE_MISSING', path: whole[1], message: `Nothing at ${whole[1]}` };
			return { ok: true, value: found.value === undefined ? null : found.value };
		}
		return renderTemplate(value, context);
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value) {
			const rendered = renderJsonTemplate(item, context);
			if (!rendered.ok) return rendered;
			out.push(rendered.value);
		}
		return { ok: true, value: out };
	}
	if (typeof value === 'object' && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			const rendered = renderJsonTemplate(item, context);
			if (!rendered.ok) return rendered;
			out[key] = rendered.value;
		}
		return { ok: true, value: out };
	}
	return { ok: true, value };
}
