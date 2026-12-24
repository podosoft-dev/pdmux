/**
 * What a node's templates come to, and what a finished node's output says about where the run goes
 * next. Both the engine and a trace (`workflow-trace.ts`) read these, so the two cannot disagree.
 *
 * ⚠ PURE ON PURPOSE, AND THE ONE PLACE. The engine used to fill in each node's text inside the method
 * that sent it; a trace that filled the same text in its own way would drift from what a run sends
 * the first time a node learned a new field. The fields come from `WORKFLOW_NODE_TYPES` (the same list
 * the editor and the save check read), so a node type that gains a template field is traced and run
 * with it.
 */
import { compareCondition } from './workflow-runtime.js';
import type { PatternAsk } from './workflow-match.js';
import { execOutcomeBranches } from './workflow-exec.js';
import { emptyInputMessage, emptySetting } from './workflow-empty-inputs.js';
import { stateValueEntries } from './issue-state.js';
import { JUDGE_HOST_BRANCH, lookBranch } from './workflow-host-choice.js';
import { missingRule, readsAnswersOnly } from './workflow-person-text.js';
import { textLength } from './workflow-task.js';
import { answersOnly, nothingAt, PARTIAL_MISSING_MAX, renderJsonTemplate, renderTemplate, renderTemplatePartial, utf8Bytes, type RenderBudget, type TemplateContext } from './workflow-template.js';
import { edgeConditions, HANDOFF_TYPE, HOST_TARGET_TYPES, httpMethodHasBody, type ConditionOperator, WORKFLOW_NODE_TYPES, type WorkflowGraph, type WorkflowNode } from './workflow-definition.js';

/** The most bytes of text one prompt, one answer or one reminder may carry once its templates are filled in. */
export const DISPATCH_TEXT_MAX = 4084;

/**
 * The most characters one argument and a working folder may have on their way to a host: `agentExecSchema` and
 * `agentJobStartSchema` of the agent contract, which this package does not depend on (a test of the API holds the two
 * together). ⚠ THE AGENT DROPS A FRAME OVER THEM WITHOUT A WORD, and the step would wait out its whole time for an answer.
 */
export const COMMAND_ARG_MAX = 4096;
export const COMMAND_CWD_MAX = 1024;

export type FieldProblemCode = 'TEMPLATE_SYNTAX' | 'TEMPLATE_MISSING' | 'TEXT_TOO_LONG' | 'SETTING_TOO_LONG' | 'AI_NOT_ALLOWED';

/** A setting of a node whose text could not be made: which, the expression in it, and why. */
export interface FieldProblem {
	/** The setting: `text`, `args.1`, `localized.ko.title`. */
	field: string;
	/** The template as written (`{{ nodes.build.output.url }}`), or the text that is not a template. */
	expression: string;
	code: FieldProblemCode;
	message: string;
	/** The text goes out with a mark there (`missingRule`): said, and not a failure. */
	marked?: true;
}

export interface RenderedField {
	field: string;
	/** The text as a step would send it; a request's body is its JSON text. With a problem, the text as far as it can be filled. */
	value: string;
	/** As a step fills it (`first`): how many filled-in parts came out empty or blank (`renderTemplate`), so a folder with an empty part is told apart. */
	emptyParts?: number;
}

export interface RenderedNode {
	fields: RenderedField[];
	problems: FieldProblem[];
}

export interface RenderOptions {
	/** Only these settings (by name, `args` for every item of `args`); every template setting by default. */
	only?: readonly string[];
	/** Stop at the first problem, as a step does. Without it, every problem is listed. */
	first?: boolean;
	/** For an `agent.task`'s own text: the file this attempt's result goes in. */
	extra?: Pick<TemplateContext, 'task' | 'notify'>;
	/** A trace's: what it may spend filling in text. Spent, the rest of the node is left unfilled. Ignored with `first`. */
	budget?: RenderBudget;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The message a prompt, an answer or a reminder gets when its filled-in text is more than a dispatch carries. */
export function dispatchTextProblem(type: string, value: string): { code: 'TEXT_TOO_LONG'; message: string } | null {
	if (new TextEncoder().encode(value).length <= DISPATCH_TEXT_MAX) return null;
	const what = type === 'agent.answer' ? "An answer's text" : 'A prompt';
	return { code: 'TEXT_TOO_LONG', message: `${what} is at most ${DISPATCH_TEXT_MAX} bytes once filled in` };
}

/**
 * The first argument or working folder of a command step that is longer, once filled in, than the host's agent takes; null
 * when all fit. Counted in code points, as the contract and the agent count. ⚠ THE MESSAGE NEVER HOLDS THE TEXT, which may be
 * somebody's issue or a secret: it says which setting, how long it is and what fits.
 */
export function commandTextProblem(type: string, fields: readonly RenderedField[]): { field: string; code: 'SETTING_TOO_LONG'; message: string } | null {
	if (!HOST_TARGET_TYPES.includes(type)) return null;
	for (const { field, value } of fields) {
		const argument = field.startsWith('args.');
		if (!argument && field !== 'cwd') continue;
		const most = argument ? COMMAND_ARG_MAX : COMMAND_CWD_MAX;
		// No text has more code points than UTF-16 units, so most are never counted.
		if (value.length <= most) continue;
		const length = textLength(value);
		if (length <= most) continue;
		const what = argument ? `Argument ${Number(field.slice('args.'.length)) + 1} (${field})` : 'The working folder (cwd)';
		return { field, code: 'SETTING_TOO_LONG', message: `${what} has ${length} characters once filled in, and a host takes at most ${most}` };
	}
	return null;
}

/** The settings of `node` that hold templates, with the kind of each, in the order a step fills them in. */
function templateSettings(node: Pick<WorkflowNode, 'type'>): Array<[string, string]> {
	const spec = WORKFLOW_NODE_TYPES[node.type];
	if (!spec) return [];
	return Object.entries(spec.fields)
		.filter(([, field]) => field.kind === 'template' || field.kind === 'templates' || field.kind === 'json' || field.kind === 'localized' || field.kind === 'save' || field.kind === 'stateValues')
		.map(([name, field]) => [name, field.kind]);
}

/** The settings a step has always read through `String(…)`: a stored definition that holds a number or a list there still sends it. */
const COERCED = new Set(['text', 'prompt', 'path', 'issue', 'title', 'left', 'args']);

/** The text of a setting as the engine has always taken it: a string as it is, anything else (not null) as `String(x)`. */
function textOf(node: Pick<WorkflowNode, 'type'>, name: string, value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (value === undefined || value === null) return null;
	return COERCED.has(name) || (name === 'message' && node.type === HANDOFF_TYPE) ? String(value) : null;
}

const sizes = new WeakMap<object, number>();
/** How many bytes a value is as JSON (UTF-8, escapes as written); an object's is counted once. */
export function jsonSize(value: unknown): number {
	if (typeof value === 'object' && value !== null) {
		const known = sizes.get(value);
		if (known !== undefined) return known;
		const size = utf8Bytes(JSON.stringify(value) ?? '');
		sizes.set(value, size);
		return size;
	}
	return utf8Bytes(JSON.stringify(value) ?? '');
}

function partialJson(value: unknown, context: TemplateContext, missing: string[], syntax: Array<{ path: string; message: string }>, budget?: RenderBudget): unknown {
	if (budget?.spent) return value;
	if (typeof value === 'string') {
		const whole = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/.exec(value);
		const rendered = renderTemplatePartial(value, context, budget ? { budget } : {});
		if (rendered.syntax) syntax.push(rendered.syntax);
		for (const path of rendered.missing) if (missing.length < PARTIAL_MISSING_MAX && !missing.includes(path)) missing.push(path);
		if (whole?.[1] && !rendered.syntax && rendered.missing.length === 0) {
			// A string that is exactly one path takes the value itself, as `renderJsonTemplate` does.
			const filled = renderJsonTemplate(value, context);
			if (!filled.ok) return rendered.value;
			// ⚠ A whole value is put in as it is, an object too: its size is spent like a text's.
			if (budget) {
				budget.bytes -= jsonSize(filled.value);
				if (budget.bytes < 0) budget.spent = 'size';
			}
			return filled.value;
		}
		return rendered.value;
	}
	if (Array.isArray(value)) return value.map((item) => partialJson(item, context, missing, syntax, budget));
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, partialJson(item, context, missing, syntax, budget)]));
	return value;
}

/**
 * Fills in the templates of `node`'s settings from `context`.
 *
 * With `first`, as a step does: the settings in order, the first problem ends it. Without, as a
 * trace does: every setting is rendered as far as it can be and every expression that names nothing
 * is listed, so the person fixes them all at once.
 */
export function renderNodeFields(node: Pick<WorkflowNode, 'type' | 'config'> & { group?: string }, context: TemplateContext, options: RenderOptions = {}): RenderedNode {
	const fields: RenderedField[] = [];
	const problems: FieldProblem[] = [];
	const ctx: TemplateContext = options.extra ? { ...context, ...options.extra } : context;
	const done = (): boolean => (options.first === true && problems.length > 0) || options.budget?.spent != null;
	const text = (field: string, name: string, template: string, encode?: (value: string) => string): void => {
		const missing = missingRule(node, name);
		const empty = emptySetting(node, name, template, field);
		const given = readsAnswersOnly(node.type, name) ? answersOnly(ctx) : ctx;
		if (options.first) {
			const rendered = renderTemplate(template, given, { missing, empty, ...(encode ? { encode } : {}) });
			if (rendered.ok) fields.push({ field, value: rendered.value, emptyParts: rendered.emptyParts });
			else problems.push({ field, expression: `{{ ${rendered.path} }}`, code: rendered.code, message: rendered.message });
			return;
		}
		const rendered = renderTemplatePartial(template, given, { ...(encode ? { encode } : {}), ...(options.budget ? { budget: options.budget } : {}), missing, empty });
		fields.push({ field, value: rendered.value });
		if (rendered.syntax) problems.push({ field, expression: rendered.syntax.path === '' ? template.slice(0, 80) : `{{ ${rendered.syntax.path} }}`, code: 'TEMPLATE_SYNTAX', message: rendered.syntax.message });
		for (const [index, path] of rendered.missing.entries()) problems.push({ field, expression: `{{ ${path} }}`, code: 'TEMPLATE_MISSING', message: rendered.why[index] ?? '', ...(rendered.marked.includes(path) ? { marked: true as const } : {}) });
		for (const path of rendered.empty) problems.push({ field, expression: `{{ ${path} }}`, code: 'TEMPLATE_MISSING', message: emptyInputMessage(path, empty.rule) });
	};
	for (const [name, kind] of templateSettings(node)) {
		if (done()) break;
		if (options.only && !options.only.includes(name)) continue;
		const value = node.config[name];
		if (kind === 'template') {
			const template = textOf(node, name, value);
			if (template !== null) text(name, name, template, node.type === 'http.request' && name === 'path' ? encodeURIComponent : undefined);
		} else if (kind === 'templates') {
			if (Array.isArray(value)) {
				value.forEach((item, index) => {
					const template = textOf(node, name, item);
					if (template !== null && !done()) text(`${name}.${index}`, name, template);
				});
			}
		} else if (kind === 'json') {
			if (value === undefined || (node.type === 'http.request' && !httpMethodHasBody(node.config.method))) continue;
			if (options.first) {
				const rendered = renderJsonTemplate(value, ctx);
				if (rendered.ok) fields.push({ field: name, value: JSON.stringify(rendered.value) });
				else problems.push({ field: name, expression: `{{ ${rendered.path} }}`, code: rendered.code, message: rendered.message });
			} else {
				const missing: string[] = [];
				const syntax: Array<{ path: string; message: string }> = [];
				const filled = partialJson(value, ctx, missing, syntax, options.budget);
				fields.push({ field: name, value: JSON.stringify(filled) });
				for (const item of syntax) problems.push({ field: name, expression: `{{ ${item.path} }}`, code: 'TEMPLATE_SYNTAX', message: item.message });
				for (const path of missing) problems.push({ field: name, expression: `{{ ${path} }}`, code: 'TEMPLATE_MISSING', message: nothingAt(path) });
			}
		} else if (kind === 'stateValues') {
			for (const [entry, template] of stateValueEntries(value)) if (!done()) text(`${name}.${entry}`, name, template);
		} else if (kind === 'save') {
			// `issue.get`'s `save` block: the folder on the host is a template (the other settings of the block are not).
			if (isRecord(value) && typeof value.folder === 'string') text('save.folder', 'save', value.folder);
		} else if (isRecord(value)) {
			// An approval's or a hand-over's words in other languages: each part is its own text.
			for (const [language, words] of Object.entries(value)) {
				if (!isRecord(words)) continue;
				for (const part of ['title', 'message'] as const) {
					const template = words[part];
					if (typeof template === 'string' && !done()) text(`${name}.${language}.${part}`, name, template);
				}
			}
		}
	}
	return { fields, problems };
}

/** One setting's rendered text, or `undefined` when the node does not have it. */
export function fieldOf(rendered: RenderedNode, field: string): string | undefined {
	return rendered.fields.find((item) => item.field === field)?.value;
}

/** The words of other languages a rendered node holds, as `{ ko: { title, message } }`; `null` when there are none. */
export function localizedOf(rendered: RenderedNode, name = 'localized'): Record<string, { title?: string; message?: string }> | null {
	const out: Record<string, { title?: string; message?: string }> = {};
	for (const { field, value } of rendered.fields) {
		const [head, language, part] = field.split('.');
		if (head !== name || language === undefined || (part !== 'title' && part !== 'message')) continue;
		(out[language] ??= {})[part] = value;
	}
	return Object.keys(out).length > 0 ? out : null;
}

export type ConditionOutcome =
	| { ok: true; result: boolean; branch: 'true' | 'false'; left: string; right: string }
	| { ok: false; code: string; message: string; problems: FieldProblem[] };

/**
 * A `condition` node's answer from the context alone: `left op right`, each side filled in as a step
 * fills it (`left` of `exists` reads a missing path as empty).
 */
export function evaluateCondition(node: Pick<WorkflowNode, 'type' | 'config'>, context: TemplateContext, options: { first?: boolean; ask?: PatternAsk; budget?: RenderBudget } = {}): ConditionOutcome {
	const op = String(node.config.op) as ConditionOperator;
	const rendered = renderNodeFields(node, context, { first: options.first ?? true, ...(options.budget ? { budget: options.budget } : {}) });
	const [first] = rendered.problems;
	if (first) return { ok: false, code: first.code, message: first.message, problems: rendered.problems };
	const left = fieldOf(rendered, 'left') ?? '';
	const right = fieldOf(rendered, 'right') ?? '';
	const compared = compareCondition(left, op, right, options.ask);
	if (!compared.ok) return { ok: false, code: compared.code, message: compared.message, problems: [] };
	return { ok: true, result: compared.value, branch: compared.value ? 'true' : 'false', left, right };
}

/** The branch an `issue.find` takes for what it found. */
export function findBranch(found: unknown): 'found' | 'none' {
	return found === true ? 'found' : 'none';
}

/** The branch a claim step takes for the overlaps it saw. */
export function claimBranch(overlaps: number): 'overlap' | 'clear' {
	return overlaps > 0 ? 'overlap' : 'clear';
}

/** Whether a command's answer is a success: it ran, did not time out and exited 0. */
export function execSucceeded(output: Record<string, unknown>): boolean {
	return output.exitCode === 0 && output.timedOut !== true;
}

/** Whether a request's answer is a success: its status is 2xx. */
export function httpSucceeded(output: Record<string, unknown>): boolean {
	return typeof output.status === 'number' && output.status >= 200 && output.status < 300;
}

export interface OutputOutcome {
	phase: 'succeeded' | 'failed';
	branch: string | null;
}

/**
 * What an output says about where a step goes, for the kinds whose output carries it: a step that
 * ran and left this behind took this branch. `null` when the output does not say (the caller names
 * the branch, or the kind's ordinary one is taken).
 */
export function outcomeOfOutput(node: Pick<WorkflowNode, 'type' | 'config'>, output: Record<string, unknown>, outcomeEdges = false): OutputOutcome | null {
	switch (node.type) {
		case 'host.exec': {
			// ⚠ A COMMAND WITH OUTCOMES THAT A LINE LEAVES: its result alone does not name the branch (an outcome may match it by a first line a
			// trace cannot read). Only the outcome the output itself names is followed; any other output says nothing, and the caller asks.
			if (outcomeEdges) {
				const named = output.outcome;
				return typeof named === 'string' && output.unconnected !== true && execOutcomeBranches(node.config).includes(named) ? { phase: 'succeeded', branch: named } : null;
			}
			return output.exitCode === undefined ? null : { phase: execSucceeded(output) ? 'succeeded' : 'failed', branch: null };
		}
		case 'http.request':
			return output.status === undefined ? null : { phase: httpSucceeded(output) ? 'succeeded' : 'failed', branch: null };
		case 'agent.wait':
			return typeof output.state === 'string' ? { phase: 'succeeded', branch: output.state === 'idle' ? 'idle' : 'waiting' } : null;
		case 'issue.find':
			return output.found === undefined ? null : { phase: 'succeeded', branch: findBranch(output.found) };
		case 'session.look':
			return typeof output.count === 'number' && Array.isArray(output.unclear) ? { phase: 'succeeded', branch: lookBranch(output.count, output.unclear) } : null;
		case 'agent.judge':
			if (node.config.choicesFrom !== undefined) return typeof output.hostId === 'string' ? { phase: 'succeeded', branch: JUDGE_HOST_BRANCH } : null;
			return typeof output.choice === 'string' ? { phase: 'succeeded', branch: output.choice } : null;
		case 'agent.task':
			return typeof output.outcome === 'string' ? { phase: 'succeeded', branch: output.outcome } : null;
		case 'session.check':
			return typeof output.branch === 'string' ? { phase: 'succeeded', branch: output.branch } : null;
		case 'claim.set':
		case 'claim.check':
			return typeof output.overlapCount === 'number' ? { phase: 'succeeded', branch: claimBranch(output.overlapCount) } : null;
		case 'approval':
			return typeof output.decision === 'string' ? { phase: 'succeeded', branch: output.decision } : null;
		default:
			return null;
	}
}

const ORDINARY: Readonly<Record<string, string>> = {
	'agent.wait': 'idle',
	'issue.find': 'found',
	'session.look': 'clear',
	'session.check': 'pass',
	'claim.set': 'clear',
	'claim.check': 'clear',
};

/** Branches that are not the way a node goes when nothing says otherwise. */
const NOT_ORDINARY = new Set(['success', 'failure', 'timeout', 'no-result', 'interrupted', 'intervened', 'overlap', 'exhausted']);

/**
 * The branch a node takes on its ordinary success: `null` for a node with only `success`, the
 * kind's usual one (a wait that ends idle, an issue found, a check passed, a claim or a look clear) or, for a
 * node that must choose (an approval, a judge, a task), its first answer.
 */
export function ordinaryBranch(node: Pick<WorkflowNode, 'id' | 'type' | 'config'>, graph: Pick<WorkflowGraph, 'nodes'>): string | null {
	const options = edgeConditions(node, graph).filter((branch) => !NOT_ORDINARY.has(branch) || branch === ORDINARY[node.type]);
	const usual = ORDINARY[node.type];
	if (usual !== undefined && options.includes(usual)) return usual;
	if (node.type === 'approval' || node.type === 'agent.judge' || node.type === 'agent.task') return options.find((branch) => !NOT_ORDINARY.has(branch)) ?? null;
	return null;
}
