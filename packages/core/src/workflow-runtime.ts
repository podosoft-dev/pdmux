/**
 * What a running workflow does next, decided from the definition and the steps so far.
 *
 * ⚠ PURE ON PURPOSE. The engine stores step outcomes and asks this module which nodes
 * may start; it never walks the graph itself. A run that resumes after a restart reads
 * the same rows and gets the same answer, and the run screen can draw dead branches
 * from the same function.
 *
 * ⚠ EVERY FUNCTION HERE READS THE EFFECTIVE EDGES (`effectiveEdges`): the drawn ones and those
 * the workflow's default branches give. A run takes a default exactly as it takes a drawn edge.
 */
import { MATCH_SUBJECT_MAX, matchPatternProblem, simplifyMatchPattern, type PatternAsk } from './workflow-match.js';
import { cutText } from './workflow-task.js';

/** How much of a value that is not a number a condition's failure repeats: enough to recognise it. */
const NOT_A_NUMBER_SHOWN = 80;
import { execOutcomeBranches, execZeroOutcomes, type ExecOutcomeWarning } from './workflow-exec.js';
import { edgeConditions, edgesBy, effectiveEdges, effectiveGraph, isAgainEdge, isTriggerType, outerGraph, repeatBody, repeatPasses, type ConditionOperator, type WorkflowEdge, type WorkflowGraph, type WorkflowNode } from './workflow-definition.js';

export type StepPhase = 'active' | 'succeeded' | 'failed' | 'skipped' | 'paused';

export interface StepState {
	phase: StepPhase;
	/** The branch a node that branches took (`true`, an approval option, `idle`, …). */
	branch?: string | null;
}

export interface WorkflowFrontier {
	/** Nodes that may start now: every node before them is settled and one edge into them was taken. */
	ready: string[];
	/** Nodes that will never run in this run: settled predecessors, no edge taken. */
	dead: string[];
	/** Failed nodes with no failure edge and `onError: stop`: the run fails. */
	unhandled: string[];
	/** Nothing is active or ready: the run is over. */
	complete: boolean;
}

/**
 * The edges a finished node follows.
 *
 * A branching node follows the edges named after its branch, and its `success` edges
 * when none are. A failed node follows its `failure` edges; with none, `onError:
 * continue` follows `success` and `stop` (the default) fails the run.
 */
export function takenEdges(definition: WorkflowGraph, node: WorkflowNode, state: StepState): { edges: string[]; unhandled: boolean } {
	return takenAmong(effectiveEdges(definition), node, state);
}

function takenAmong(edges: readonly WorkflowEdge[], node: WorkflowNode, state: StepState): { edges: string[]; unhandled: boolean } {
	const out = edges.filter((edge) => edge.from === node.id);
	if (state.phase === 'failed') {
		const failure = out.filter((edge) => edge.when === 'failure');
		if (failure.length > 0) return { edges: failure.map((edge) => edge.id), unhandled: false };
		if (node.onError === 'continue') return { edges: out.filter((edge) => edge.when === 'success').map((edge) => edge.id), unhandled: false };
		return { edges: [], unhandled: true };
	}
	if (state.phase !== 'succeeded' && state.phase !== 'skipped') return { edges: [], unhandled: false };
	const branch = state.branch ?? null;
	if (branch !== null) {
		const named = out.filter((edge) => edge.when === branch);
		if (named.length > 0) return { edges: named.map((edge) => edge.id), unhandled: false };
	}
	return { edges: out.filter((edge) => edge.when === 'success').map((edge) => edge.id), unhandled: false };
}

/**
 * The edges a run has followed so far: for each step that settled, the edges it took. A step
 * still under way has taken none. The run screen draws these, and a hand-over records the ones
 * that led into it.
 */
export function followedEdges(definition: WorkflowGraph, states: ReadonlyMap<string, StepState>): WorkflowEdge[] {
	const edges = effectiveEdges(definition);
	const out = edgesBy(edges, 'from');
	const followed: WorkflowEdge[] = [];
	for (const node of definition.nodes) {
		const state = states.get(node.id);
		if (!state) continue;
		const taken = new Set(takenAmong(out.get(node.id) ?? [], node, state).edges);
		if (taken.size > 0) for (const edge of edges) if (taken.has(edge.id)) followed.push(edge);
	}
	return followed;
}

/** Kahn's order; the definition was checked acyclic, default branches included, before it was stored. */
function topological(nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[]): WorkflowNode[] {
	const indegree = new Map<string, number>(nodes.map((node) => [node.id, 0]));
	for (const edge of edges) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
	const queue = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0);
	const byId = new Map(nodes.map((node) => [node.id, node] as const));
	const out = edgesBy(edges, 'from');
	const order: WorkflowNode[] = [];
	while (queue.length > 0) {
		const node = queue.shift();
		if (!node) break;
		order.push(node);
		for (const edge of out.get(node.id) ?? []) {
			const left = (indegree.get(edge.to) ?? 0) - 1;
			indegree.set(edge.to, left);
			const next = byId.get(edge.to);
			if (left === 0 && next) queue.push(next);
		}
	}
	return order;
}

/**
 * What the run does next. ⚠ ONLY THE RUN'S OWN STEPS: a repeat group is one node here, under
 * way while its passes run, and `repeatFrontier` says what happens inside it. `states` holds
 * the run's own steps (pass 0); a state for a step inside a group is not read.
 */
export function workflowFrontier(definition: WorkflowGraph, states: ReadonlyMap<string, StepState>): WorkflowFrontier {
	const outer = outerGraph(definition);
	const edges = outer.edges;
	const out = edgesBy(edges, 'from');
	const into = edgesBy(edges, 'to');
	const ready: string[] = [];
	const dead = new Set<string>();
	const unhandled: string[] = [];
	const taken = new Set<string>();
	let active = false;
	for (const node of topological(outer.nodes, edges)) {
		const state = states.get(node.id);
		if (state) {
			if (state.phase === 'active' || state.phase === 'paused') active = true;
			const followed = takenAmong(out.get(node.id) ?? [], node, state);
			for (const id of followed.edges) taken.add(id);
			if (followed.unhandled) unhandled.push(node.id);
			continue;
		}
		if (isTriggerType(node.type)) continue;
		const incoming = into.get(node.id) ?? [];
		const settled = incoming.every((edge) => {
			const source = states.get(edge.from);
			return dead.has(edge.from) || (source !== undefined && source.phase !== 'active' && source.phase !== 'paused');
		});
		if (!settled) continue;
		if (incoming.some((edge) => taken.has(edge.id))) ready.push(node.id);
		else dead.add(node.id);
	}
	return { ready, dead: [...dead], unhandled, complete: !active && ready.length === 0 };
}

export type ConditionResult = { ok: true; value: boolean } | { ok: false; code: 'NOT_A_NUMBER' | 'BAD_PATTERN' | 'NO_PATTERN_ENGINE'; message: string };

/** The longest subject a `matches` test reads, and the longest pattern it accepts. */
/**
 * What a `matches` test runs: the pattern, and the text it reads (cut to `MATCH_SUBJECT_MAX`
 * UTF-16 units). One function for the browser's pure comparison and for the server, which matches
 * off the main thread under a deadline (`apps/api/src/workflows/pattern-evaluator.ts`).
 */
export function prepareMatch(left: string, right: string): { ok: true; pattern: string; subject: string } | { ok: false; code: 'BAD_PATTERN'; message: string } {
	const problem = matchPatternProblem(right);
	if (problem) return { ok: false, ...problem };
	return { ok: true, pattern: simplifyMatchPattern(right), subject: left.slice(0, MATCH_SUBJECT_MAX) };
}

/**
 * A structured comparison: no expressions. `exists` is true for anything but an
 * empty string (the engine renders an absent path as empty for this operator only).
 */
export function compareCondition(left: string, op: ConditionOperator, right = '', ask?: PatternAsk): ConditionResult {
	switch (op) {
		case 'eq':
			return { ok: true, value: left === right };
		case 'ne':
			return { ok: true, value: left !== right };
		case 'contains':
			return { ok: true, value: left.includes(right) };
		case 'exists':
			return { ok: true, value: left.length > 0 };
		case 'matches': {
			const prepared = prepareMatch(left, right);
			if (!prepared.ok) return prepared;
			// Core never builds a regular expression from a pattern it was given: the caller answers
			// (the server asks its bounded evaluator). Without an answer there is nothing to say.
			if (!ask) return { ok: false, code: 'NO_PATTERN_ENGINE', message: 'matches needs a caller that answers patterns' };
			return { ok: true, value: ask(prepared.pattern, '', prepared.subject) };
		}
		case 'gt':
		case 'lt': {
			const a = left.trim() === '' ? Number.NaN : Number(left);
			const b = right.trim() === '' ? Number.NaN : Number(right);
			// The message names the side that is not a number (cut by code point), so the page can say which value it was.
			if (!Number.isFinite(a) || !Number.isFinite(b)) return { ok: false, code: 'NOT_A_NUMBER', message: `gt and lt compare numbers, and "${cutText(Number.isFinite(a) ? right : left, NOT_A_NUMBER_SHOWN)}" is not one` };
			return { ok: true, value: op === 'gt' ? a > b : a < b };
		}
	}
}

/** What a host reports about its load, and how many cores it has when known. */
export interface HostLoad {
	load1: number | null;
	cores: number | null;
	cpuPct: number | null;
	memPct: number | null;
}

export interface AiStartLimits {
	maxLoadPerCore: number;
	maxCpuPct: number;
	maxMemPct: number;
}

export const DEFAULT_AI_START_LIMITS: AiStartLimits = { maxLoadPerCore: 1.5, maxCpuPct: 90, maxMemPct: 90 };

/**
 * Why an AI CLI should not start on a host right now, or `null`.
 *
 * ⚠ UNKNOWN IS NOT BUSY. A host that reports no load (an old agent, a platform it cannot
 * read) starts as before; holding every start for a number nobody sends would stop the
 * workflow for good. Load per core needs the core count; without it the CPU percentage
 * stands in.
 */
export function aiStartBlocked(load: HostLoad, limits: AiStartLimits = DEFAULT_AI_START_LIMITS): 'load' | 'cpu' | 'memory' | null {
	if (load.memPct !== null && load.memPct >= limits.maxMemPct) return 'memory';
	if (load.load1 !== null && load.cores !== null && load.cores > 0) {
		if (load.load1 / load.cores >= limits.maxLoadPerCore) return 'load';
		return null;
	}
	if (load.cpuPct !== null && load.cpuPct >= limits.maxCpuPct) return 'cpu';
	return null;
}

/** Whether `node` has an edge for `branch`, drawn or given by a default. */
export function hasBranchEdge(definition: WorkflowGraph, node: Pick<WorkflowNode, 'id' | 'type' | 'config'>, branch: string): boolean {
	return edgeConditions(node, definition).includes(branch) && effectiveEdges(definition).some((edge) => edge.from === node.id && edge.when === branch);
}

/**
 * Whether `node` has a way for `branch`. ⚠ THE ONE ANSWER: the engine (a wait's `waiting`, `interrupted` and
 * `intervened`, a check's branch, an approval's time limit, a command's outcome), the trace and the definition
 * checks all ask this. In order: the step's own edge, drawn or, for a step of the main graph, given by its kind's
 * default and then the default for every step (`effectiveEdges`); for a step inside a repeat group, which takes
 * no default itself, the group's edge, drawn or given by the group's defaults the same way, and the branch then
 * ends the group (docs §5.5). A branch the step does not offer has no way.
 */
export function branchLeaves(definition: WorkflowGraph, node: Pick<WorkflowNode, 'id' | 'type' | 'config' | 'group'>, branch: string): boolean {
	if (hasBranchEdge(definition, node, branch)) return true;
	if (node.group === undefined || node.group === null || !edgeConditions(node, definition).includes(branch)) return false;
	return effectiveEdges(definition).some((edge) => edge.from === node.group && edge.when === branch);
}

/**
 * Whether the graph goes on when `node` fails in pass `pass` of its group (0 outside one): by its `failure` edge, drawn or a
 * default, or its repeat group's (`branchLeaves`), or by its own `onError: 'continue'`. Otherwise the run, or the clean-up, fails
 * with it (`workflowFrontier().unhandled`), and somebody has to hear of it.
 *
 * ⚠ AN EDGE BACK TO THE GROUP LEADS NOWHERE IN ITS LAST PASS. A group without an `exhausted` edge then goes on as if its steps had
 * done well, so a failure that only asked for another pass is taken by nobody.
 */
export function failureTaken(definition: WorkflowGraph, node: WorkflowNode, pass = 0): boolean {
	const own = effectiveEdges(definition).filter((edge) => edge.from === node.id && edge.when === 'failure');
	if (own.length === 0) return node.onError === 'continue' || branchLeaves(definition, node, 'failure');
	const group = definition.nodes.find((candidate) => candidate.id === node.group);
	if (!group || !own.every((edge) => isAgainEdge(definition, edge))) return true;
	return pass < (repeatPasses(group.config) ?? 0) || hasBranchEdge(definition, group, 'exhausted');
}

/**
 * Whether a command step has an outcome a line leaves (its own edge or its repeat group's): the one rule the engine's
 * run and the trace share for "this command chooses between branches".
 */
export function execOutcomeLeaves(definition: WorkflowGraph, node: Pick<WorkflowNode, 'id' | 'type' | 'config' | 'group'>): boolean {
	return node.type === 'host.exec' && execOutcomeBranches(node.config).some((name) => branchLeaves(definition, node, name));
}

/**
 * The outcomes of a command that no edge leaves, drawn or given by a default. Not a refusal:
 * a run that takes one takes the built-in branch for the exit code instead (`success` on 0,
 * `failure` on any other), as if it had not matched, and says so in the step's output.
 */
export function execOutcomeWarnings(definition: WorkflowGraph): ExecOutcomeWarning[] {
	// The defaults become edges once, not once for every outcome.
	const graph = effectiveGraph(definition);
	return definition.nodes.flatMap((node) => (node.type === 'host.exec' ? execOutcomeBranches(node.config).filter((name) => !branchLeaves(graph, node, name)).map((outcome) => ({ nodeId: node.id, outcome })) : []));
}

/** What a save tells about a command's outcomes: the workflow runs, and may not go where its author meant. */
export interface ExecRouteWarning {
	nodeId: string;
	/** The outcome no line leaves (`OUTCOME_FOLLOWS_SUCCESS` only). */
	name?: string;
	code: 'OUTCOME_FOLLOWS_SUCCESS' | 'OUTCOME_OTHERS_END';
}

/**
 * The two quiet ways of a command with outcomes. Told, never refused: both can be meant.
 * ⚠ EXIT 0 ONLY: an outcome no line leaves for another code goes to `failure`, like any command that failed.
 * - With a `success` line, an outcome no line leaves follows it, as if the command had said yes.
 * - Without one, where a line leaves an outcome of exit 0, any other answer on exit 0 goes nowhere and
 *   counts as succeeded. A repeat group's `done` line is a way on too: the pass ends and the group takes it.
 *
 * `definition` is the graph a run follows, with its blocks expanded.
 */
export function execRouteWarnings(definition: WorkflowGraph): ExecRouteWarning[] {
	const graph = effectiveGraph(definition);
	return definition.nodes.flatMap((node): ExecRouteWarning[] => {
		if (node.type !== 'host.exec') return [];
		const onZero = execZeroOutcomes(node.config);
		const leaves = (branch: string): boolean => branchLeaves(graph, node, branch);
		if (leaves('success')) return onZero.filter(({ name }) => !leaves(name)).map(({ name }) => ({ nodeId: node.id, name, code: 'OUTCOME_FOLLOWS_SUCCESS' }));
		const all = onZero.find(({ when }) => when.match === undefined);
		if (!onZero.some(({ name }) => leaves(name)) || (all && leaves(all.name))) return [];
		const group = definition.nodes.find(({ id }) => id === node.group);
		if (group && hasBranchEdge(graph, group, 'done')) return [];
		return [{ nodeId: node.id, code: 'OUTCOME_OTHERS_END' }];
	});
}

/** How a repeat group's pass ended, once nothing in it is under way. */
export type RepeatEnd =
	/** Another pass starts at the entry. */
	| { kind: 'again' }
	/** The group ends: `done`, `exhausted`, or a branch a step inside left to it. */
	| { kind: 'succeeded'; branch: string }
	/** A step inside failed and nothing inside follows the failure: the group fails as that step did. */
	| { kind: 'failed'; nodeId: string };

export interface RepeatFrontier {
	/** Steps of this pass that may start now. Empty once the pass has an end. */
	ready: string[];
	/** Steps of this pass that will not run in it. */
	dead: string[];
	/** Set once nothing in the pass is under way or ready. */
	end: RepeatEnd | null;
}

/**
 * What a repeat group does next in its pass `pass` of `max`, from the states of its steps in
 * that pass (a step not yet made in the pass has none).
 *
 * A step inside follows its own edges only (no default branch applies inside a group). What it
 * leaves unhandled is taken on by the group: a failure with no failure edge and no `onError:
 * continue`, or a branch it draws no edge for that the group has an edge for, drawn or a default.
 * Such an outcome, or an "again", ends the pass: nothing more starts in it, and what is under way
 * finishes first. Then, in this order: the first failure, the first branch, "again" (or
 * `exhausted` at the last pass), and `done` when the pass ran its course.
 */
export function repeatFrontier(definition: WorkflowGraph, groupId: string, states: ReadonlyMap<string, StepState>, pass: number, max: number): RepeatFrontier {
	const body = repeatBody(definition, groupId);
	const out = edgesBy([...body.edges, ...body.again], 'from');
	const into = edgesBy(body.edges, 'to');
	const back = new Set(body.again.map((edge) => edge.id));
	const groupEdges = new Set(effectiveEdges(definition).filter((edge) => edge.from === groupId).map((edge) => edge.when));
	const ready: string[] = [];
	const dead = new Set<string>();
	const taken = new Set<string>();
	let active = false;
	let failed: string | null = null;
	let branch: string | null = null;
	let again = false;
	for (const node of topological(body.nodes, body.edges)) {
		const state = states.get(node.id);
		if (state) {
			if (state.phase === 'active' || state.phase === 'paused') {
				active = true;
				continue;
			}
			const named = state.branch ?? null;
			if ((state.phase === 'succeeded' || state.phase === 'skipped') && named !== null && groupEdges.has(named) && !(out.get(node.id) ?? []).some((edge) => edge.when === named)) {
				branch ??= named;
				continue;
			}
			const followed = takenAmong(out.get(node.id) ?? [], node, state);
			if (followed.unhandled) failed ??= node.id;
			for (const id of followed.edges) {
				if (back.has(id)) again = true;
				else taken.add(id);
			}
			continue;
		}
		if (node.id === body.entry) {
			ready.push(node.id);
			continue;
		}
		const incoming = into.get(node.id) ?? [];
		const settled = incoming.every((edge) => {
			const source = states.get(edge.from);
			return dead.has(edge.from) || (source !== undefined && source.phase !== 'active' && source.phase !== 'paused');
		});
		if (!settled) continue;
		if (incoming.some((edge) => taken.has(edge.id))) ready.push(node.id);
		else dead.add(node.id);
	}
	const ending = failed !== null || branch !== null || again;
	const starts = ending ? [] : ready;
	if (active || starts.length > 0) return { ready: starts, dead: [...dead], end: null };
	let end: RepeatEnd;
	if (failed !== null) end = { kind: 'failed', nodeId: failed };
	else if (branch !== null) end = { kind: 'succeeded', branch };
	else if (again) end = pass < max ? { kind: 'again' } : { kind: 'succeeded', branch: 'exhausted' };
	else end = { kind: 'succeeded', branch: 'done' };
	return { ready: [], dead: [...dead], end };
}

/**
 * The steps whose failure nobody took after all, in the repeat group `groupId`'s pass `pass` once that has come to `end`, or in the run's
 * own graph (`groupId` null): they have a `failure` edge, so nobody was told when they failed (`failureTaken`), and it led to no step
 * that ran, so nobody will hear of them from what comes next either. `end` null is the run's own end, which came first: a pass
 * under way comes to none, and the group takes on no failure its steps left to it.
 *
 * ⚠ AN EDGE IS NOT YET A STEP THAT RUNS. Once a step beside the failed one asks for another pass, leaves the group by a branch or fails
 * itself, nothing more starts in the pass (`repeatFrontier`): the step on the failure edge is never made. An edge back to the group
 * has its way when the pass ends with another one, or with the `exhausted` edge.
 *
 * ⚠ A GROUP FAILS WITH ONE STEP, and names that one (`RepeatEnd`). What follows it speaks for that failure; of a second one
 * that a step of the pass left to the group too, it says nothing.
 */
export function failuresDropped(definition: WorkflowGraph, groupId: string | null, states: ReadonlyMap<string, StepState>, pass: number, end: RepeatEnd | null): string[] {
	const group = definition.nodes.find((node) => node.id === groupId);
	if (groupId !== null && !group) return [];
	const again = end?.kind === 'again' || (end?.kind === 'succeeded' && end.branch === 'exhausted' && group !== undefined && hasBranchEdge(definition, group, 'exhausted'));
	const failures = effectiveEdges(definition).filter((edge) => edge.when === 'failure');
	return (group ? repeatBody(definition, group.id) : outerGraph(definition)).nodes.flatMap((node) => {
		if (states.get(node.id)?.phase !== 'failed' || !failureTaken(definition, node, pass)) return [];
		const own = failures.filter((edge) => edge.from === node.id);
		// Left to the group, which fails with one of them only.
		if (own.length === 0) return group && node.onError !== 'continue' && !(end?.kind === 'failed' && end.nodeId === node.id) ? [node.id] : [];
		return !own.some((edge) => (isAgainEdge(definition, edge) ? again : states.has(edge.to))) ? [node.id] : [];
	});
}

/**
 * What a trigger step records as its output: the kind of the run (`manual`, `schedule`, `webhook`, `event`, `continue`).
 * ONE FUNCTION for the engine's trigger step and a trace's, so `{{ nodes.start.output.type }}` reads the same in both.
 */
export function triggerOutput(kind: string): { type: string } {
	return { type: kind };
}

/**
 * What the clean-up's entry records: how the run ended. ONE FUNCTION for the engine and a trace. A field left `undefined` is
 * left OUT (a trace that does not know it: a template reading it is "not given"); `null` is a recorded empty (the engine's).
 * A failure's message is cut to what a run keeps. A hand-over's is the text a person reads on the run's page, whole: the
 * hand-over step keeps it, and the run's own message stays empty.
 */
export function cleanupEntryOutput(end: { status: string; code?: string | null; message?: string | null; nodeId?: string | null }): Record<string, unknown> {
	return {
		status: end.status,
		...(end.code === undefined ? {} : { code: end.code }),
		...(end.message === undefined ? {} : { message: end.message ? (end.status === 'handed-over' ? end.message : cutText(end.message, 512)) : null }),
		...(end.nodeId === undefined ? {} : { nodeId: end.nodeId }),
	};
}
