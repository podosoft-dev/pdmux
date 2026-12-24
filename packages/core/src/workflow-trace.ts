/**
 * Follows a workflow definition with outputs somebody gives, and says where it goes and what each
 * node would send. It sends nothing and stores nothing: it is a function of its arguments.
 *
 * ⚠ A TRACE IS NOT A DRY RUN. A dry run starts a real run: it leases a session, reads the host, the
 * tracker and the connections, and holds back only what writes. A trace reads nothing from the
 * world: a node that would touch it takes an output somebody gave, or is assumed.
 *
 * ⚠ THE ENGINE'S OWN CODE DECIDES TWO THINGS HERE, NOT A COPY OF IT. What a node's templates come to is
 * `renderNodeFields` and `evaluateCondition` (`workflow-inputs.ts`, which `WorkflowEngine` calls to fill
 * in a step), and where the run goes next is `workflowFrontier`, `repeatFrontier` and `takenEdges`
 * (`workflow-runtime.ts`). This module only walks and records.
 *
 * ⚠ A SECRET IS NEVER RESOLVED. A node's headers (a connection's) and the targets a notice goes to are
 * not read; where a real step would use them the visit shows a named placeholder.
 */
import { fillApprovalFacts } from './approval-facts.js';
import { waitBackground } from './background-work.js';
import { aiNameFor } from './workflow-ais.js';
import { readQuestions } from './workflow-questions.js';
import {
	CLEANUP_ENTRY_TYPE,
	cleanupEntryOf,
	cleanupGraph,
	cleanupRunsAfter,
	effectiveGraph,
	HANDOFF_TYPE,
	isTriggerType,
	REPEAT_TYPE,
	repeatBody,
	repeatPasses,
	WORKFLOW_NODE_TYPES,
	triggerOf,
	type WorkflowDefinition,
	type WorkflowNode,
} from './workflow-definition.js';
import { answerKeys, edgeConditions } from './workflow-definition.js';
import { findOnlyLooks } from './issue-find.js';
import { stateValueEntries } from './issue-state.js';
import { cleanSubject } from './issue-tracker.js';
import { mayBeEmpty } from './workflow-empty-inputs.js';
import { execOutcomes } from './workflow-exec.js';
import { commandTextProblem, dispatchTextProblem, evaluateCondition, jsonSize, localizedOf, ordinaryBranch, outcomeOfOutput, renderNodeFields, fieldOf, type ConditionOutcome, type FieldProblem } from './workflow-inputs.js';
import { cleanupEntryOutput, branchLeaves, execOutcomeLeaves, followedEdges, repeatFrontier, triggerOutput, takenEdges, workflowFrontier, type StepState } from './workflow-runtime.js';
import { readableOutput } from './workflow-step-output.js';
import { stepsPassed } from './workflow-trace-passed.js';
import { cutText, taskFormat, taskResultPath, taskTemplateValues, textLength } from './workflow-task.js';
import { jsonBytes, reopenedSubject, type RenderBudget, type TemplateContext } from './workflow-template.js';

/** The bounds of one trace. The caller may ask for less. */
export const TRACE_LIMITS = {
	/** Visits, repeat passes included: a repeat cannot spin. */
	visits: 300,
	/** Milliseconds of the walk itself. */
	timeMs: 2_000,
	/** Characters (code points) of one rendered text kept. */
	fieldChars: 8_000,
	/** Characters of one fixed setting shown. */
	fixedChars: 400,
	/** Bytes (of the JSON encoding) all the texts of one trace may come to once filled in, before any is cut for the answer. */
	renderBytes: 512 * 1024,
	/** Bytes the answer's texts and outputs may come to; a visit past it is not added. */
	answerBytes: 1024 * 1024,
	/** How many unfilled templates the answer's own list holds; each visit still carries its own, and `unfilledMore` counts the rest. */
	unfilledListed: 200,
	/** Unfilled templates one step lists. */
	problems: 100,
} as const;

/** Where a visit's output came from. */
export type TraceSource = 'computed' | 'past-run' | 'given' | 'assumed';

/** An output somebody gave by hand: a branch name, an output object, or both. */
export interface TraceGiven {
	nodeId: string;
	/** The pass of a repeat group; absent, every pass. */
	pass?: number;
	/** A branch (`failure` makes the step fail). */
	branch?: string;
	output?: Record<string, unknown>;
}

/** A step of a past run, as it was recorded. */
export interface TracePastStep {
	nodeId: string;
	pass: number;
	status: string;
	branch: string | null;
	output: Record<string, unknown> | null;
	cleanup?: boolean;
	/** How a failed step failed, as the run recorded it; absent where it did not. A trace never makes one up. */
	code?: string | null;
	message?: string | null;
}

export interface TraceRequest {
	definition: WorkflowDefinition;
	/** The issue the run is about (`{{ subject.key }}`): given, or a past run's. Without one a trace takes the first issue an `issue.find` finds or an `issue.get` reads. */
	subject?: { key: string; url: string | null } | null;
	/** What the workflow remembers of that issue (`{{ subject.state.<name> }}`). A name left out is not given, which is not the same as "". */
	subjectState?: Record<string, string>;
	/** The workflow's inputs; one left out reads its default, unless `inputsNotGiven` says what is missing. */
	inputs?: Record<string, unknown>;
	/**
	 * The declared inputs the trace was not given. With it, `inputs` is what a run would hold, defaults and all: one in
	 * neither is absent, and a step that reads it fails as the run's would. Left out, every missing one is not given.
	 */
	inputsNotGiven?: readonly string[];
	/**
	 * Answers to the patterns of `matches` conditions, by `tracePatternKey`. With it (also empty) such a condition is worked
	 * out where its answer is here, and the ones it lacks come back as `patternsWanted`. Left out, no pattern is asked for.
	 */
	patternAnswers?: ReadonlyMap<string, PatternAnswer>;
	/** The trigger's payload (`{{ trigger.body.x }}`). */
	trigger?: Record<string, unknown>;
	past?: readonly TracePastStep[];
	given?: readonly TraceGiven[];
	/** At most `TRACE_LIMITS.visits`. */
	maxVisits?: number;
	/** At most `TRACE_LIMITS.timeMs`. */
	timeMs?: number;
	clock?: () => number;
}

/** What the caller's pattern evaluator said: matched or not, or why there is no answer. */
export type PatternAnswer = boolean | 'PATTERN_TIMEOUT' | 'PATTERN_BUSY' | 'BAD_PATTERN';

/** The key of one pattern on one text in `TraceRequest.patternAnswers`. */
export function tracePatternKey(pattern: string, subject: string): string {
	return JSON.stringify([pattern, subject]);
}

/** Why a step's way on is not known. */
export type TraceUndecidedCode = 'ANSWER_NEEDED' | 'PATTERN_NOT_RUN' | 'PATTERN_TIMEOUT' | 'PATTERN_BUSY';

/** One setting of a node as a step would send it. */
export interface TraceInput {
	field: string;
	value: string;
	/** `rendered`: templates filled in. `fixed`: as written. `placeholder`: what a trace does not read. */
	kind: 'rendered' | 'fixed' | 'placeholder';
	/** For a `placeholder`: what is not read, in no language (`value` is an English sentence for a tool). */
	code?: 'HEADERS_NOT_READ' | 'TARGETS_NOT_READ' | 'HOSTS_FROM_LOOK';
	/** For `HEADERS_NOT_READ`: the connection's name. For `HOSTS_FROM_LOOK`: the id of the `session.look`, for a screen to name by its title. */
	of?: string;
	/** The text was longer than a trace keeps and is cut (on whole characters). */
	truncated?: true;
}

export interface TraceUnfilled {
	/** The visit's position in `visits`. */
	visit: number;
	nodeId: string;
	pass: number;
	field: string;
	expression: string;
	code: FieldProblem['code'];
	message: string;
	/** The step fails here for certain, from the definition and what the trace knows alone. Otherwise the trace was not given the value and goes on. */
	fails: boolean;
	/** A text for a person: the step goes on, and the text has a mark (`MISSING_MARK`) where this value would be. */
	marked?: true;
}

export interface TraceVisit {
	index: number;
	nodeId: string;
	type: string;
	name: string | null;
	/** The pass of a repeat group the step is in; 0 outside one. */
	pass: number;
	/** A step of the clean-up. */
	cleanup: boolean;
	source: TraceSource;
	status: 'succeeded' | 'failed' | 'skipped';
	/** The branch taken; null for the ordinary one. */
	branch: string | null;
	/** Why the step would fail: a template that names nothing, a text too long, a condition that cannot compare. */
	code: string | null;
	message: string | null;
	inputs: TraceInput[];
	unfilled: Array<Pick<TraceUnfilled, 'field' | 'expression' | 'code' | 'message' | 'fails'>>;
	/** The output later templates read; empty for an assumed visit. */
	output: Record<string, unknown>;
	/** The edges taken out of the step. */
	edges: string[];
}

export type TraceEndKind = 'succeeded' | 'failed' | 'handed-over' | 'visit-cap' | 'time-cap' | 'unfollowable' | 'too-large' | 'cannot-tell';

export interface TraceEnd {
	kind: TraceEndKind;
	nodeId: string | null;
	code: string | null;
	message: string;
}

export type TraceNoteKind = 'unknown-node' | 'not-reached' | 'computed' | 'withheld' | 'inputs';

/** Why a given output did not change the trace. A screen words it from the code; `message` is an English sentence for a tool. */
export type TraceNoteCode = 'UNKNOWN_NODE' | 'NOT_REACHED' | 'GIVEN_NOT_USED' | 'PATTERN_NOT_RUN' | 'TRIGGER_WITHHELD' | 'INPUTS_FROM_TRIGGER';

/**
 * A thing the caller gave that did not change the trace, and why.
 *
 * ⚠ FACTS FIRST: `code` and `nodeId` (and `pass`) say what happened, in no language. `message` is one English
 * sentence for a caller with no catalogue (the MCP tool); a screen words the note itself, in its reader's language.
 */
export interface TraceNote {
	kind: TraceNoteKind;
	code: TraceNoteCode;
	nodeId: string;
	pass: number | null;
	message: string;
}

export interface TraceResult {
	visits: TraceVisit[];
	/** Every template that could not be filled, in the order of the visits. */
	unfilled: TraceUnfilled[];
	/** How many more unfilled templates the visits carry than this list holds (`TRACE_LIMITS.unfilledListed`). */
	unfilledMore: number;
	end: TraceEnd;
	/** The clean-up ran as the main path ended, or why it did not (`none`: no clean-up, or none for this end). */
	cleanup: 'ran' | 'none';
	/** The nodes visited and the edges taken, for drawing the path. */
	followed: { nodes: string[]; edges: string[] };
	notes: TraceNote[];
	limits: { visits: number; timeMs: number };
	/** Steps whose answer the trace needs to go on: a choice it was not given. Each stopped its path; the first is `end` when nothing else ended it. */
	undecided: Array<{ nodeId: string; pass: number; code: TraceUndecidedCode }>;
	/** The patterns the walk came to with no answer in `patternAnswers`, for the caller to work out; never part of an answer to a reader. */
	patternsWanted: Array<{ nodeId: string; pass: number; pattern: string; subject: string }>;
}

/**
 * The message a step's failure leaves on the run, as the engine records it: the step and why, cut to what a run keeps. ONE
 * FUNCTION for the engine and the trace, so a clean-up reads the same `{{ end.message }}` in both.
 */
export function stepFailureMessage(nodeId: string, message: string | null | undefined): string {
	return cutText(`${nodeId}: ${message ?? 'failed'}`, 512);
}

/** Why the trace stops at a step whose way on it does not know, as one English sentence for a caller with no catalogue. */
function undecidedMessage(nodeId: string, code: TraceUndecidedCode): string {
	switch (code) {
		case 'PATTERN_NOT_RUN': return `${nodeId} matches a pattern this trace did not work out: give this node's answer to go on`;
		case 'PATTERN_TIMEOUT': return `${nodeId} matches a pattern that took too long to work out: give this node's answer to go on`;
		case 'PATTERN_BUSY': return `${nodeId} matches a pattern the server was too busy to work out: trace again, or give this node's answer`;
		case 'ANSWER_NEEDED': return `${nodeId} chooses between branches and the trace was not given its answer: give it to go on`;
	}
}

/** The branch name of a step the trace cannot take: no edge is called this, so none is followed. */
const UNDECIDED = '~undecided';

/** The remembered values a trace knows (`subject.state`). */
function stateRemembered(context: TemplateContext): Record<string, unknown> {
	const state = context.subject?.state;
	return typeof state === 'object' && state !== null ? (state as Record<string, unknown>) : {};
}

const NODE_TEMPLATE_KINDS = new Set(['template', 'templates', 'json', 'localized', 'stateValues']);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cutValue(value: string): { value: string; truncated?: true } {
	return textLength(value) > TRACE_LIMITS.fieldChars ? { value: cutText(value, TRACE_LIMITS.fieldChars), truncated: true } : { value };
}

/** A setting written as the author did, as one line of text. */
function fixedText(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (value === null || value === undefined) return null;
	const json = JSON.stringify(value);
	return json === undefined ? null : cutText(json, TRACE_LIMITS.fixedChars);
}

/** The kinds that read the world and so cannot be computed: a trace takes a given output for them. */
function isComputed(node: WorkflowNode): boolean {
	// ⚠ A `matches` condition is NOT worked out: a pattern an author wrote can take a server thread for seconds on a
	// text a person gave (measured: `(a+)+$` on 40 characters), and a trace is open to everyone who may read the
	// workflow. It takes a given or past-run branch, else the trace cannot tell and asks for it (`PATTERN_NOT_RUN`); it never picks one.
	// A caller that has a bounded evaluator gives the answers instead (`TraceRequest.patternAnswers`).
	if (node.type === 'condition' && node.config.op === 'matches') return false;
	return isTriggerType(node.type) || node.type === CLEANUP_ENTRY_TYPE || node.type === 'condition' || node.type === 'delay' || node.type === HANDOFF_TYPE || node.type === REPEAT_TYPE;
}

function placeholders(node: WorkflowNode): TraceInput[] {
	if (node.type === 'http.request') {
		const name = typeof node.config.connection === 'string' ? node.config.connection : '';
		return [{ field: 'headers', value: `[the headers of the connection ${name}: a trace does not read them]`, kind: 'placeholder', code: 'HEADERS_NOT_READ', of: name }];
	}
	if (node.type === 'notify') return [{ field: 'targets', value: '[where the notification rules send it: a trace does not read them]', kind: 'placeholder', code: 'TARGETS_NOT_READ' }];
	return [];
}

function stateOf(status: string): 'succeeded' | 'failed' | 'skipped' | null {
	return status === 'succeeded' || status === 'failed' || status === 'skipped' ? status : null;
}

/** The keys a trigger step keeps when a person had to approve the start (the engine's `title`, `message`, `options`, `start`, `trigger`). */
const START_APPROVAL_KEYS: ReadonlySet<string> = new Set(['title', 'message', 'options', 'start', 'trigger']);

/**
 * A given branch the step cannot take, as a sentence for the caller (`null` when there is none): the one rule a definition
 * has for an edge's `when` from that node (its kind's own branches and `failure`), for every kind, inside a repeat too.
 */
export function givenBranchProblem(definition: WorkflowDefinition, given: readonly TraceGiven[]): string | null {
	for (const item of given) {
		if (item.branch === undefined) continue;
		const node = definition.nodes.find((candidate) => candidate.id === item.nodeId);
		if (!node) continue;
		const branches = edgeConditions(node, definition);
		if (!branches.includes(item.branch)) {
			return `${item.nodeId} (${node.type}) has the branches ${branches.join(', ') || 'none'}: it cannot take ${item.branch}`;
		}
		// A command answers `success` on exit 0 unless an outcome takes that exit with a line to follow. Read in order, as a run does:
		// an outcome with no line that can take exit 0 gives `success` (the built-in branch), so nothing after it matters.
		if (item.branch === 'success' && node.type === 'host.exec') {
			for (const outcome of execOutcomes(node.config)) {
				const exits = outcome.when.exit === undefined ? null : [outcome.when.exit].flat();
				if (exits !== null && !exits.includes(0)) continue;
				if (!branchLeaves(definition, node, outcome.name)) break;
				if (outcome.when.match === undefined) return `${item.nodeId} (host.exec) cannot take success: its outcome ${outcome.name} takes every exit 0`;
			}
		}
	}
	return null;
}

/** Follows `request.definition` and says what each step would send. */
export function traceWorkflow(request: TraceRequest): TraceResult {
	const definition = request.definition;
	const clock = request.clock ?? Date.now;
	const began = clock();
	const cap = Math.max(1, Math.min(request.maxVisits ?? TRACE_LIMITS.visits, TRACE_LIMITS.visits));
	const timeMs = Math.max(1, Math.min(request.timeMs ?? TRACE_LIMITS.timeMs, TRACE_LIMITS.timeMs));
	// Every question about where the run goes is asked of this: the default branches become edges once, not at every step.
	const graph = effectiveGraph(definition);
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const inputs: Record<string, unknown> = request.inputsNotGiven ? { ...request.inputs } : {};
	for (const input of request.inputsNotGiven ? [] : definition.inputs) {
		const given = request.inputs && Object.hasOwn(request.inputs, input.key) ? request.inputs[input.key] : input.default;
		// A value given as empty is a value, and so is an optional text's default (`mayBeEmpty`), as in a run.
		if (given !== undefined && (given !== '' || mayBeEmpty(input) || (request.inputs && Object.hasOwn(request.inputs, input.key)))) inputs[input.key] = given;
	}
	// The steps whose output the trace actually has (computed, given or taken from a past run). An assumed step's is not: every
	// key of it is "not given", and the engine's loose rule for a step inside a repeat does not apply to it.
	const known = new Set<string>();
	// The steps the trace failed by itself (a text with no value, a condition that cannot be worked out): they did nothing and have
	// no output, and that is known.
	const without = new Set<string>();
	// Keys of a known step's output that the trace does not have all the same (a start approval's title, a clean-up's code): per node.
	const unknownKeys = new Map<string, (key: string) => boolean>();
	// The steps visited in the pass being walked (a repeat's passes each start empty).
	const visitedThisPass = new Set<string>();
	const passed = stepsPassed(definition);
	const unanswered = new Set<string>();
	const base: TemplateContext = { inputs, trigger: request.trigger ?? {}, nodes: {}, unanswered: { includes: (id) => unanswered.has(id) }, ...(request.subject?.key || request.subjectState ? { subject: { ...(request.subject?.key ? { key: request.subject.key, url: request.subject.url ?? null } : {}), state: { ...request.subjectState } } } : {}) };
	base.notGiven = (path) => {
		switch (path[0]) {
			// The trigger the caller gave is the whole of it: a key it lacks is absent, as in a run with that trigger.
			case 'trigger': return request.trigger === undefined;
			case 'inputs': return path[1] === undefined || (!Object.hasOwn(inputs, path[1]) && (request.inputsNotGiven?.includes(path[1]) ?? true));
			// A step this path went past without running has no output in a run either: that is known, not "not given".
			case 'nodes':
				if (path[1] !== undefined && passed.neverRan(path[1])) return false;
				return path[1] === undefined || !known.has(path[1]) || (path[2] === 'output' && (unknownKeys.get(path[1])?.(path[3] ?? '') ?? false));
			case 'repeat': return false;
			default: return true;
		}
	};
	const visits: TraceVisit[] = [];
	const unfilled: TraceUnfilled[] = [];
	const notes: TraceNote[] = [];
	const followedNodes = new Set<string>();
	const followedEdgeIds = new Set<string>();
	let stop: TraceEnd | null = null;

	// What the caller gave, found by node and pass. A given output with no pass is for every pass.
	const given = new Map<string, TraceGiven>();
	const usedGiven = new Set<string>();
	const givenKey = (nodeId: string, pass: number | null): string => `${nodeId}#${pass ?? '*'}`;
	for (const item of request.given ?? []) {
		if (!byId.has(item.nodeId)) notes.push({ kind: 'unknown-node', code: 'UNKNOWN_NODE', nodeId: item.nodeId, pass: item.pass ?? null, message: 'The definition has no such node' });
		given.set(givenKey(item.nodeId, item.pass ?? null), item);
	}
	const past = new Map<string, TracePastStep>();
	const latestPast = new Map<string, TracePastStep>();
	for (const step of request.past ?? []) {
		if (stateOf(step.status) === null) continue;
		past.set(givenKey(step.nodeId, step.pass), step);
		const latest = latestPast.get(step.nodeId);
		if (!latest || latest.pass < step.pass) latestPast.set(step.nodeId, step);
	}

	// What filling in text may cost, for the whole trace: a count of characters and the same clock as the walk.
	const budget: RenderBudget = { bytes: TRACE_LIMITS.renderBytes, spent: null, expired: () => clock() - began > timeMs };
	let answerBytes = 0;
	let unfilledMore = 0;
	const undecided: TraceResult['undecided'] = [];
	const patternsWanted: TraceResult['patternsWanted'] = [];

	/** A `matches` condition by the caller's answers: how it ends, or why that is not known. */
	const matchOutcome = (node: WorkflowNode, pass: number, answers: ReadonlyMap<string, PatternAnswer>): ConditionOutcome | TraceUndecidedCode => {
		let unanswered: PatternAnswer | 'PATTERN_NOT_RUN' | null = null;
		const outcome = evaluateCondition(node, base, {
			first: false,
			budget,
			ask: (pattern, _flags, subject) => {
				const answer = answers.get(tracePatternKey(pattern, subject));
				if (answer === undefined) patternsWanted.push({ nodeId: node.id, pass, pattern, subject });
				if (typeof answer === 'boolean') return answer;
				unanswered = answer ?? 'PATTERN_NOT_RUN';
				return false;
			},
		});
		const why = unanswered as Exclude<PatternAnswer, boolean> | 'PATTERN_NOT_RUN' | null;
		if (why === 'BAD_PATTERN') return { ok: false, code: 'BAD_PATTERN', message: 'The pattern is not a regular expression', problems: [] };
		return why ?? outcome;
	};

	/**
	 * Whether the next step depends on a choice: the node has a way (`branchLeaves`: its own edge, its group's, or a
	 * default) for a branch other than success or failure.
	 */
	const hasChoice = (node: WorkflowNode): boolean => node.type === 'issue.move' || edgeConditions(node, graph).some((branch) => branch !== 'success' && branch !== 'failure' && branchLeaves(graph, node, branch)) || execOutcomeLeaves(graph, node);

	/**
	 * Whether a template that names nothing is a failure for certain. A value the trace was not given is not one: a real run
	 * may have it. Only what is known in full fails: a node the trace worked out itself (its output is all there is), read for
	 * a key it does not have, a step it failed itself, or one the path went past without running (`stepsPassed`).
	 */
	const certainMiss = (expression: string): boolean => {
		const path = expression.replace(/^\{\{\s*|\s*\}\}$/g, '').split('.');
		// An input the trace has is named here only where it is "" and the setting refuses that (`emptyInputRule`), and one that is
		// absent for certain has no value in a run either: the run fails too.
		if (path[0] === 'inputs') return path[1] !== undefined && !(base.notGiven?.(path) ?? true);
		if (path[0] === 'subject') return path[1] === 'state' && Object.hasOwn(stateRemembered(base), path[2] ?? '');
		if (path[0] !== 'nodes' || path[2] !== 'output' || path[1] === undefined) return false;
		if (without.has(path[1]) || passed.neverRan(path[1])) return true;
		const target = byId.get(path[1]);
		return target !== undefined && isComputed(target) && base.nodes[path[1]] !== undefined && !(unknownKeys.get(path[1])?.(path[3] ?? '') ?? false);
	};

	const stopWith = (end: TraceEnd): null => {
		stop ??= end;
		return null;
	};

	const lookup = (node: WorkflowNode, pass: number): { source: 'given' | 'past-run'; phase: 'succeeded' | 'failed' | 'skipped'; branch: string | null; output: Record<string, unknown>; code?: string | null; message?: string | null } | null => {
		for (const key of [givenKey(node.id, pass), givenKey(node.id, null)]) {
			const item = given.get(key);
			if (!item || (item.branch === undefined && item.output === undefined)) continue;
			usedGiven.add(key);
			const output = item.output ?? {};
			if (item.branch === 'failure') return { source: 'given', phase: 'failed', branch: null, output };
			if (item.branch !== undefined) return { source: 'given', phase: 'succeeded', branch: item.branch, output };
			const outcome = outcomeOfOutput(node, output, execOutcomeLeaves(graph, node));
			return { source: 'given', phase: outcome?.phase ?? 'succeeded', branch: outcome ? outcome.branch : hasChoice(node) ? UNDECIDED : ordinaryBranch(node, graph), output };
		}
		// A step that ran outside a group in an older version is its latest pass when it is asked for as pass 0.
		const step = past.get(givenKey(node.id, pass)) ?? (pass === 0 ? latestPast.get(node.id) : undefined);
		const phase = step ? stateOf(step.status) : null;
		if (!step || !phase) return null;
		return { source: 'past-run', phase, branch: step.branch, output: step.output ?? {}, code: step.code ?? null, message: step.message ?? null };
	};

	const inputsOf = (node: WorkflowNode, rendered: ReturnType<typeof renderNodeFields>, extra: TraceInput[]): TraceInput[] => {
		const out: TraceInput[] = [];
		const spec = WORKFLOW_NODE_TYPES[node.type];
		const named = new Set(Object.entries(spec?.fields ?? {}).filter(([, field]) => NODE_TEMPLATE_KINDS.has(field.kind)).map(([name]) => name));
		for (const [name, value] of Object.entries(node.config)) {
			if (named.has(name)) continue;
			// Filled in below, as the card lists them.
			if (node.type === 'approval' && name === 'facts') continue;
			// The judge lists these by answer id alongside its rendered prompt.
			if (node.type === 'agent.judge' && name === 'choices') continue;
			// The AI they come to is said instead (`aiNamed`).
			if (name === 'aiByLabel') continue;
			const text = fixedText(value);
			if (text !== null) out.push({ field: name, ...cutValue(text), kind: 'fixed' });
		}
		for (const field of rendered.fields) out.push({ field: field.field, ...cutValue(field.value), kind: 'rendered' });
		return [...out, ...extra, ...placeholders(node)];
	};

	const tooLargeEnd = (node: WorkflowNode): TraceEnd => budget.spent === 'time'
		? { kind: 'time-cap', nodeId: node.id, code: 'TRACE_TIME_CAP', message: `The trace stopped after ${timeMs} ms, in ${node.id}` }
		: { kind: 'too-large', nodeId: node.id, code: 'TRACE_TOO_LARGE', message: `The trace is too large to go on at ${node.id}: what it fills in comes to more than a trace holds. The steps before it are shown` };
	const tooLarge = (node: WorkflowNode): null => stopWith(tooLargeEnd(node));

	/** Visits one node in `pass` and says how it ended; `null` when the trace stopped instead. */
	const visitNode = (node: WorkflowNode, pass: number, cleanup: boolean): StepState | null => {
		if (stop) return null;
		if (visits.length >= cap) return stopWith({ kind: 'visit-cap', nodeId: node.id, code: 'TRACE_VISIT_CAP', message: `The trace stopped after ${cap} visits, before ${node.id}. A repeat that keeps going, or a long path, ends here` });
		if (clock() - began > timeMs) return stopWith({ kind: 'time-cap', nodeId: node.id, code: 'TRACE_TIME_CAP', message: `The trace stopped after ${timeMs} ms, before ${node.id}` });
		const spec = WORKFLOW_NODE_TYPES[node.type];
		if (!spec) return stopWith({ kind: 'unfollowable', nodeId: node.id, code: 'UNKNOWN_NODE_TYPE', message: `The trace cannot follow ${node.id}: it does not know the node type ${node.type}` });
		const context = base;
		passed.readBy(node.id);
		const taskPath = node.type === 'agent.task' && taskFormat(node.config) ? taskResultPath(node.config, { runId: '<run>', nodeId: node.id, pass, attempt: 0 }) : null;
		// The reminder of a task is sent only when the CLI left no result; a trace shows the prompt.
		const rendered = renderNodeFields(node, context, { budget, ...(taskPath ? { extra: taskTemplateValues(taskPath) } : {}) });
		if (budget.spent) return tooLarge(node);
		rendered.fields = rendered.fields.filter((field) => field.field !== 'nudge');
		rendered.problems = rendered.problems.filter((problem) => problem.field !== 'nudge');
		// ⚠ NOT GIVEN IS NOT FAILED. A template that names a value the trace does not have is marked and the walk goes on; the
		// step fails only where that is certain from what the trace knows in full (`certainMiss`) or the text cannot be read at all.
		const problems: FieldProblem[] = rendered.problems.slice(0, TRACE_LIMITS.problems);
		const hard = (problem: FieldProblem): boolean => problem.code !== 'TEMPLATE_MISSING' || (problem.marked !== true && certainMiss(problem.expression));
		const text = node.type === 'agent.prompt' ? fieldOf(rendered, 'text') : node.type === 'agent.answer' ? fieldOf(rendered, 'text') : node.type === 'agent.task' ? fieldOf(rendered, 'text') : undefined;
		const tooLong: Pick<FieldProblem, 'code' | 'message'> | null = problems.length > 0 ? null : text !== undefined ? dispatchTextProblem(node.type, text) : commandTextProblem(node.type, rendered.fields);
		const extra: TraceInput[] = [];
		if (node.type === 'agent.answer') extra.push({ field: 'keys', value: answerKeys(node.config).join(' '), kind: 'fixed' });
		// An approval's facts as its card would list them, `label: value`; one whose template names nothing is not given.
		if (node.type === 'approval') {
			fillApprovalFacts(node.config, context).forEach((fact, index) => {
				extra.push(fact.value === null ? { field: `facts.${index}`, ...cutValue(fact.label), kind: 'placeholder' } : { field: `facts.${index}`, ...cutValue(`${fact.label}: ${fact.value}`), kind: 'rendered' });
			});
		}
		// `questions`: a run would have an AI answer what the CLI asks; a trace runs no judge.
		if ((node.type === 'agent.task' || node.type === 'agent.wait') && readQuestions(node.config)) extra.push({ field: 'questions', value: 'an AI answers what the CLI asks', kind: 'fixed' });
		// `waitBackground`: a trace runs no CLI, so it only says what a run would wait for.
		if ((node.type === 'agent.task' || node.type === 'agent.wait') && node.config.waitBackground !== undefined) extra.push({ field: 'waitBackground', value: waitBackground(node.config), kind: 'fixed' });
		let source: TraceSource = 'computed';
		let status: TraceVisit['status'] = 'succeeded';
		let branch: string | null = null;
		let output: Record<string, unknown> = {};
		let code: string | null = null;
		let message: string | null = null;
		const isMatch = node.type === 'condition' && node.config.op === 'matches';
		const matched = isMatch && request.patternAnswers ? matchOutcome(node, pass, request.patternAnswers) : null;
		// With a pattern nobody worked out it is the pattern that is missing, otherwise an answer (a value it compares, a choice).
		const undecidedCode: TraceUndecidedCode = typeof matched === 'string' ? matched : isMatch && matched === null ? 'PATTERN_NOT_RUN' : 'ANSWER_NEEDED';
		if (isComputed(node) || (matched !== null && typeof matched !== 'string')) {
			if (node.type === 'condition') {
				const answer = matched !== null && typeof matched !== 'string' ? matched : evaluateCondition(node, context, { first: false, budget });
				if (budget.spent) return tooLarge(node);
				if (answer.ok) {
					branch = answer.branch;
					output = { result: answer.result };
					extra.push({ field: 'result', value: String(answer.result), kind: 'fixed' });
				} else if (answer.problems.length > 0 && !answer.problems.some(hard)) {
					// What it compares is not all given, so which way it goes is not known: a branch the caller gave (or a past run
					// took) for this step is used, marked as given; without one the trace asks.
					const chosen = lookup(node, pass);
					if (chosen && chosen.phase === 'succeeded' && chosen.branch !== null && chosen.branch !== UNDECIDED) {
						source = chosen.source;
						branch = chosen.branch;
					} else {
						source = 'assumed';
						branch = UNDECIDED;
					}
					for (const problem of answer.problems) if (!problems.some((item) => item.field === problem.field && item.expression === problem.expression)) problems.push(problem);
				} else {
					status = 'failed';
					code = answer.code;
					message = answer.message;
					for (const problem of answer.problems) if (!problems.some((item) => item.field === problem.field && item.expression === problem.expression)) problems.push(problem);
				}
			} else if (isTriggerType(node.type)) {
				// ⚠ HOW A RUN WAS STARTED IS NOT IN THE DEFINITION: a webhook workflow started by hand stores `manual`, and a start a person
				// approved keeps the approval's title, message and options on the step. The past run's own step is what is known of it;
				// without one the kind is known only for a manual start, and every other key is not given.
				// ⚠ THE TRACED VERSION SHAPES THE KEYS, the past run only fills their values: the approval's keys exist when this
				// version asks (`requireStartApproval`, else a webhook asks and a start by hand does not), whatever the past run's
				// version did. A key this version produces and the run lacks is not given; one it does not produce is absent.
				const approves = definition.requireStartApproval ?? node.type === 'trigger.webhook';
				const earlier = past.get(givenKey(node.id, pass)) ?? latestPast.get(node.id);
				if (earlier && earlier.status === 'succeeded' && earlier.output) {
					source = 'past-run';
					output = Object.fromEntries(Object.entries(earlier.output).filter(([key]) => key === 'type' || (START_APPROVAL_KEYS.has(key) && approves)));
				} else {
					output = node.type === 'trigger.manual' ? triggerOutput('manual') : {};
				}
				const have = output;
				unknownKeys.set(node.id, (key) => (START_APPROVAL_KEYS.has(key) ? approves && !Object.hasOwn(have, key) : key === 'type' && !Object.hasOwn(have, key)));
			} else if (node.type === CLEANUP_ENTRY_TYPE) {
				// How the run ended, as the engine records it on this step; a field the trace does not know is left out, and is not given.
				output = { ...(base.end ?? {}) };
				const have = output;
				unknownKeys.set(node.id, (key) => !Object.hasOwn(have, key));
			} else if (node.type === 'delay') {
				output = { waitedMs: typeof node.config.ms === 'number' ? node.config.ms : 0 };
			}
			const stillGiven = given.get(givenKey(node.id, pass)) ?? given.get(givenKey(node.id, null));
			if (stillGiven && node.type !== REPEAT_TYPE && source !== 'given' && source !== 'past-run') {
				// What the caller gave was not used: the trace could tell for itself (it takes `branch`), or it could not and what was given
				// is no branch it can take (a failure, or an output with no branch), so it asks.
				notes.push({ kind: 'computed', code: 'GIVEN_NOT_USED', nodeId: node.id, pass: stillGiven.pass ?? null, message: branch && branch !== UNDECIDED ? `${node.type} is worked out from what the trace has (it takes ${branch}), so the answer given for it is not used` : `${node.type} cannot be told from what the trace has, and what was given for it names no branch the trace can take: give the branch` });
				usedGiven.add(givenKey(node.id, stillGiven.pass ?? null));
			}
		} else {
			const found = lookup(node, pass);
			if (found) {
				source = found.source;
				status = found.phase;
				branch = found.branch;
				output = found.output;
				if (found.phase === 'failed') {
					code = found.code ?? null;
					message = found.message ?? null;
				}
			} else if (hasChoice(node)) {
				// ⚠ NEVER CHOOSE BETWEEN NAMED BRANCHES. A pattern, an approval's option, a verdict, found or not, a named outcome: the
				// trace was not given the answer and does not make one up. This path stops here and the step is named.
				source = 'assumed';
				branch = UNDECIDED;
			} else {
				// The one thing a trace assumes, once, as its premise: a step ends the ordinary way, with nothing in its output.
				source = 'assumed';
				branch = ordinaryBranch(node, graph);
			}
			if (node.type === 'condition' && branch !== UNDECIDED) {
				notes.push({ kind: 'computed', code: 'PATTERN_NOT_RUN', nodeId: node.id, pass: null, message: `${node.id} matches a pattern this trace did not work out, so it takes the branch given or the past run's` });
			}
		}
		// Of the whole text, so it names no template: the visit says it, and no list of unfilled ones does.
		if (problems.length === 0 && tooLong) problems.push({ field: '', expression: '', ...tooLong });
		if (typeof node.config.ai === 'string' && problems.length === 0) {
			const read: unknown = typeof node.config.labelsOf === 'string' ? base.nodes[node.config.labelsOf]?.output : null;
			const labels: unknown = typeof read === 'object' && read !== null && 'labels' in read ? read.labels : undefined;
			const named = aiNameFor(node.config, fieldOf(rendered, 'ai') ?? '', labels);
			if (!named.ok) problems.push({ field: 'ai', expression: '', code: named.code, message: named.message });
			// Without the labels it is not known which: a trace asks no tracker.
			else if (node.config.aiByLabel !== undefined && !Array.isArray(labels)) extra.push({ field: 'aiByLabel', value: `[by the labels ${String(node.config.labelsOf)} reads]`, kind: 'placeholder' });
			else if (node.config.aiByLabel !== undefined) extra.push({ field: 'aiByLabel', ...cutValue(named.name), kind: 'rendered' });
		}
		const first = problems.find(hard);
		const sendsNothing = first !== undefined && status !== 'failed';
		if (sendsNothing) {
			// ⚠ A step with text it cannot make sends nothing and fails, as the engine's does; its failure edge is followed.
			// The message is the problem's own, as the engine records it, so `{{ end.message }}` reads the same in both.
			status = 'failed';
			branch = null;
			output = {};
			code = first.code;
			message = first.message;
		}
		const visit: TraceVisit = {
			index: visits.length,
			nodeId: node.id,
			type: node.type,
			name: node.name ?? null,
			pass,
			cleanup,
			source,
			status,
			branch,
			code,
			message,
			inputs: inputsOf(node, rendered, extra),
			unfilled: problems.filter((problem) => problem.code !== 'TEXT_TOO_LONG' && problem.code !== 'SETTING_TOO_LONG' && problem.code !== 'AI_NOT_ALLOWED').map(({ field, expression, code: problemCode, message: problemMessage, marked }) => ({ field, expression, code: problemCode, message: problemMessage, fails: first !== undefined && problemCode === first.code && expression === first.expression, ...(marked ? { marked } : {}) })),
			output,
			edges: [],
		};
		if (node.type === 'agent.judge' && problems.length === 0) {
			// What the CLI would be asked is on its standard input; the prompt is the rendered one.
			const prompt = fieldOf(rendered, 'prompt');
			const from = node.config.choicesFrom;
			const written = (): TraceInput => ({ field: 'choices', value: (Array.isArray(node.config.choices) ? node.config.choices : []).map((choice) => (isRecord(choice) ? String(choice.id) : '')).join(', '), kind: 'fixed' });
			// A trace looks at no host, so it only says where a run would take its choices from.
			const found = (look: string): TraceInput => ({ field: 'choices', value: `[the hosts ${look} finds: a trace looks at no host]`, kind: 'placeholder', code: 'HOSTS_FROM_LOOK', of: look });
			if (prompt !== undefined) visit.inputs.push(typeof from === 'string' ? found(from) : written());
		}
		if (node.type === HANDOFF_TYPE && status === 'succeeded') {
			const localized = localizedOf(rendered);
			visit.output = { message: fieldOf(rendered, 'message') ?? '', ...(localized ? { localized } : {}) };
		}
		// ⚠ THE WHOLE ANSWER, not the visits alone: an unfilled template is written twice (on its visit and in the answer's list),
		// so the listed ones are counted twice.
		const unfilledBytes = (item: TraceVisit['unfilled'][number]): number => jsonBytes(item.expression) + jsonBytes(item.message) + item.field.length + 120;
		const listed = Math.max(0, Math.min(visit.unfilled.length, TRACE_LIMITS.unfilledListed - unfilled.length));
		answerBytes += 400 + visit.inputs.reduce((sum, input) => sum + jsonBytes(input.value) + input.field.length, 0) + jsonSize(visit.output) + visit.unfilled.reduce((sum, item) => sum + unfilledBytes(item), 0) + visit.unfilled.slice(0, listed).reduce((sum, item) => sum + unfilledBytes(item), 0);
		if (answerBytes > TRACE_LIMITS.answerBytes) return stopWith(tooLargeEnd(node));
		for (const item of visit.unfilled.slice(0, listed)) unfilled.push({ visit: visit.index, nodeId: node.id, pass, ...item });
		unfilledMore += visit.unfilled.length - listed;
		visits.push(visit);
		followedNodes.add(node.id);
		if (branch === UNDECIDED) {
			// The step is shown, nothing after it is followed, and it is not settled: the walk goes on down the other paths.
			visit.branch = null;
			undecided.push({ nodeId: node.id, pass, code: undecidedCode });
			return { phase: 'active', branch: null };
		}
		const state: StepState = { phase: status, branch };
		if (status === 'succeeded' || status === 'failed' || status === 'skipped') context.nodes[node.id] = { output: readableOutput(node.type, visit.output) };
		if (status === 'succeeded') unanswered.delete(node.id);
		else unanswered.add(node.id);
		const failedHere = sendsNothing || (status === 'failed' && source === 'computed');
		if (failedHere) without.add(node.id);
		else without.delete(node.id);
		if (source !== 'assumed' || failedHere) known.add(node.id);
		else known.delete(node.id);
		visitedThisPass.add(node.id);
		passed.visited(node.id);
		// The first issue a search finds, or a step reads, is the run's subject (the engine's `takeSubject`); a search that only looks takes none.
		const reads = node.type === 'issue.get' || (node.type === 'issue.find' && branch === 'found' && !findOnlyLooks(node.config));
		const subject = reads && status === 'succeeded' && context.subject?.key === undefined ? cleanSubject(visit.output) : null;
		if (subject) context.subject = { ...context.subject, ...subject };
		if (reads && node.type === 'issue.find' && status === 'succeeded' && context.subject?.key && context.subject.key === visit.output.key) {
			context.subject = { ...context.subject, ...reopenedSubject(visit.output) };
		}
		// Nothing is written; a later step reads what this one would have, and a value that could not be filled in is not known.
		if (node.type === 'subject.set' && status === 'succeeded') {
			const state = { ...stateRemembered(context) };
			for (const [name] of stateValueEntries(node.config.values)) {
				const field = `values.${name}`;
				if (rendered.problems.some((problem) => problem.field === field)) delete state[name];
				else state[name] = fieldOf(rendered, field) ?? '';
			}
			context.subject = { ...context.subject, state };
		}
		if (node.type !== REPEAT_TYPE) {
			visit.edges = takenEdges(graph, node, state).edges;
			for (const id of visit.edges) followedEdgeIds.add(id);
		}
		return state;
	};

	/** Whether this step handed the run over, inside a group or out: the trace ends there, whatever was to come after it. */
	const handsOver = (node: WorkflowNode, state: StepState, states: ReadonlyMap<string, StepState>): boolean => {
		if (node.type !== HANDOFF_TYPE || state.phase !== 'succeeded') return false;
		const view = visits[visits.length - 1];
		if (view) view.output = { ...view.output, from: followedEdges(graph, states).filter((edge) => edge.to === node.id).map((edge) => ({ nodeId: edge.from, when: edge.when })) };
		stop = { kind: 'handed-over', nodeId: node.id, code: null, message: `${node.id} hands the run over to a person` };
		return true;
	};

	/** Runs a repeat group's passes: the frame is one visit, the steps in it are visited by pass. */
	const visitGroup = (frame: WorkflowNode): StepState | null => {
		const max = repeatPasses(frame.config);
		const entry = repeatBody(graph, frame.id).entry;
		const opened = visits.length;
		const state = visitNode(frame, 0, false);
		if (!state) return null;
		const visit = visits[opened];
		if (!visit) return null;
		const fail = (code: string | null, message: string): StepState => {
			visit.status = 'failed';
			visit.branch = null;
			visit.code = code;
			visit.message = message;
			return { phase: 'failed', branch: null };
		};
		if (max === null) return fail('REPEAT_MAX_INVALID', 'A repeat group runs 1 to 10 passes');
		if (entry === null) return fail('REPEAT_ENTRY', 'This repeat group has no single step to start a pass at');
		const inside = definition.nodes.filter((node) => node.group === frame.id).map((node) => node.id);
		const repeat = (base.repeat ??= {});
		// ⚠ A step not run yet reads empty (a run's own fact: it has no output); one that ran with an ASSUMED output does not: its keys are not given.
		base.loose = { includes: (id) => inside.includes(id) && (!visitedThisPass.has(id) || known.has(id)) };
		let result: StepState = { phase: 'succeeded', branch: 'done' };
		let lastPass = 0;
		const waitingBefore = undecided.length;
		for (let pass = 1; pass <= max && !stop && undecided.length === waitingBefore; pass++) {
			lastPass = pass;
			visitedThisPass.clear();
			for (const id of inside) unanswered.add(id);
			repeat[frame.id] = { pass, max };
			const states = new Map<string, StepState>();
			let ended = false;
			while (!ended && !stop) {
				const frontier = repeatFrontier(graph, frame.id, states, pass, max);
				for (const id of frontier.ready) {
					const inner = byId.get(id);
					if (!inner) continue;
					const settled = visitNode(inner, pass, false);
					if (!settled) break;
					states.set(id, settled);
					if (handsOver(inner, settled, states)) break;
				}
				if (stop) break;
				const end = frontier.end;
				if (!end) {
					if (frontier.ready.length === 0) ended = true;
					continue;
				}
				ended = true;
				passed.stopped(inside, states, frontier.dead);
				if (end.kind === 'again') continue;
				if (end.kind === 'failed') {
					const failed = [...visits].reverse().find((item) => item.nodeId === end.nodeId && item.pass === pass);
					fail(failed?.code ?? null, stepFailureMessage(end.nodeId, failed?.message));
					result = { phase: 'failed', branch: null };
				} else {
					result = { phase: 'succeeded', branch: end.branch };
				}
				pass = max + 1;
			}
		}
		delete base.loose;
		if (stop || undecided.length > waitingBefore) {
			// The trace ended inside (a hand-over, or a bound of the trace), or a step needs an answer it was not given, so how the
			// group ends is not known: nothing after it is followed.
			visit.output = { pass: lastPass, max };
			visit.edges = [];
			return { phase: 'active', branch: null };
		}
		visit.output = { pass: Math.min(lastPass, max), max, ...(result.phase === 'failed' ? { nodeId: visit.message?.split(':')[0] ?? '' } : {}) };
		base.nodes[frame.id] = { output: visit.output };
		if (result.phase === 'succeeded') visit.branch = result.branch ?? null;
		visit.edges = takenEdges(graph, frame, result).edges;
		for (const id of visit.edges) followedEdgeIds.add(id);
		return result;
	};

	const visit = (node: WorkflowNode, cleanup = false): StepState | null => (node.type === REPEAT_TYPE ? visitGroup(node) : visitNode(node, 0, cleanup));

	// The run: the trigger, then whatever the frontier says is ready.
	const trigger = triggerOf(definition);
	const states = new Map<string, StepState>();
	let failedAt: string | null = null;
	let failure: TraceVisit | null = null;
	// Where the run ended with steps still to come, a run might have got further on those than this path did.
	const endsHere = (dead: readonly string[]): void => passed.stopped(definition.nodes.filter((node) => node.group === undefined).map((node) => node.id), states, dead);
	if (trigger) {
		const state = visit(trigger);
		if (state) states.set(trigger.id, state);
	}
	while (!stop) {
		const frontier = workflowFrontier(graph, states);
		const unhandled = frontier.unhandled[0];
		if (unhandled !== undefined) {
			failedAt = unhandled;
			endsHere(frontier.dead);
			const last = [...visits].reverse().find((item) => item.nodeId === unhandled && !item.cleanup);
			failure = last ?? null;
			stop = { kind: 'failed', nodeId: unhandled, code: last?.code ?? null, message: stepFailureMessage(unhandled, last?.message) };
			break;
		}
		if (frontier.ready.length === 0) {
			const waiting = undecided[0];
			if (waiting) {
				stop = { kind: 'cannot-tell', nodeId: waiting.nodeId, code: waiting.code, message: undecidedMessage(waiting.nodeId, waiting.code) };
				break;
			}
			const last = visits[visits.length - 1];
			stop = { kind: 'succeeded', nodeId: last?.nodeId ?? null, code: null, message: last && last.edges.length === 0 ? `Nothing follows ${last.nodeId}${last.branch ? ` on ${last.branch}` : ''}: the run ends there` : 'Every step that was ready has run: the run ends' };
			break;
		}
		for (const id of frontier.ready) {
			const node = byId.get(id);
			if (!node) continue;
			const state = visit(node);
			if (!state) break;
			states.set(id, state);
			if (handsOver(node, state, states)) break;
		}
	}

	// The clean-up starts as the run ends, failed or handed over, with how it ended for its steps to read.
	let cleanupRan: TraceResult['cleanup'] = 'none';
	const main = stop as TraceEnd | null;
	const entry = cleanupEntryOf(definition);
	if ((main?.kind === 'failed' || main?.kind === 'handed-over') && entry && cleanupRunsAfter(entry, main.kind)) {
		cleanupRan = 'ran';
		if (main.kind === 'handed-over') endsHere(workflowFrontier(graph, states).dead);
		const told = main.kind === 'handed-over' ? [...visits].reverse().find((visit) => visit.nodeId === main.nodeId)?.output?.message : undefined;
		// ⚠ HOW THE RUN ENDED, AS A RUN RECORDS IT: the failed step's code and `node: message`. Where the step has none
		// (an output given as a failure), the key is left out and a template that reads it is unfilled: never a made-up code.
		const end = cleanupEntryOutput(main.kind === 'handed-over' ? { status: main.kind, code: null, message: typeof told === 'string' ? told : null, nodeId: main.nodeId } : {
			status: 'failed',
			nodeId: failedAt,
			...(failure?.code ? { code: failure.code } : {}),
			...(failure?.message && failedAt ? { message: stepFailureMessage(failedAt, failure.message) } : {}),
		});
		base.end = end;
		stop = null;
		const entered = visitNode(entry, 0, true);
		const inner = new Map<string, StepState>();
		if (entered) inner.set(entry.id, entered);
		const after = cleanupGraph(definition);
		while (!stop && entered) {
			const frontier = workflowFrontier(after, inner);
			if (frontier.unhandled.length > 0 || frontier.ready.length === 0) break;
			for (const id of frontier.ready) {
				const node = byId.get(id);
				if (!node) continue;
				const state = visitNode(node, 0, true);
				if (!state) break;
				inner.set(id, state);
			}
		}
		// Why the clean-up stopped short is told at the end; the main path's end stays the answer.
		const cut = stop as TraceEnd | null;
		stop = cut ?? main;
		if (cut) stop = { ...cut, message: `${cut.message} (in the clean-up)` };
		else stop = main;
	}

	for (const [key, item] of given) {
		if (usedGiven.has(key) || !byId.has(item.nodeId)) continue;
		notes.push({ kind: 'not-reached', code: 'NOT_REACHED', nodeId: item.nodeId, pass: item.pass ?? null, message: 'The trace never came to this node with this output' });
	}
	return {
		visits,
		unfilled,
		unfilledMore,
		end: stop ?? { kind: 'succeeded', nodeId: null, code: null, message: 'The run ends' },
		cleanup: cleanupRan,
		followed: { nodes: [...followedNodes], edges: [...followedEdgeIds] },
		notes,
		limits: { visits: cap, timeMs },
		undecided,
		patternsWanted,
	};
}
