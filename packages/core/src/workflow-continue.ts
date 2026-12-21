/**
 * Continuing a run that ended, from a step a person picks.
 *
 * Continuing makes a NEW run of the old run's definition, with the old run's inputs and
 * trigger data. The old run is never opened again. What the new run starts with:
 *
 * - Carried over: every step of the old run that is not the chosen one or after it, and
 *   that finished in a way the run went on from — succeeded, skipped, or failed where the
 *   workflow follows the failure (a failure branch, or `onError: continue`). The new run
 *   holds them with their outputs and branches, so the templates that read them resolve,
 *   and they are not run again.
 * - Run again: the chosen step and everything after it.
 *
 * ⚠ NOTHING ELSE RUNS. A step the old run did not finish that is not after the chosen one
 * (a parallel branch the failure cut off) would become ready in the new run as well; that
 * is refused (`BRANCH_OPEN`) rather than run without being asked for. Continuing from a
 * step before both runs them.
 *
 * ⚠ A HAND-OVER IS NOT CARRIED. It was how the old run ended; a branch that reaches it again
 * in the new run is open (`BRANCH_OPEN`) unless the new run starts before it.
 *
 * ⚠ THE CLEAN-UP IS NOT CARRIED. Its steps ran after the old run ended, for that end; the new
 * run has a clean-up of its own if it ends that way too. A run does not continue from a
 * clean-up step (`NODE_IN_CLEANUP`).
 *
 * A REPEAT GROUP is carried whole when the new run starts after it: its node and every pass of
 * its steps. Continuing from a step inside a group restarts that group's pass at its entry,
 * whichever step inside was picked: the earlier passes are carried, so the new run goes on
 * counting from the same pass. Continuing from the group's own node runs it from its first pass.
 *
 * ⚠ PURE ON PURPOSE, like `workflowFrontier`: the engine refuses with it before anything
 * is written, and the run screen says what will be carried and what runs again from it.
 */
import { cleanupNodeIds, effectiveGraph, HANDOFF_TYPE, isTriggerType, nodeTemplateTexts, onSessionHost, REPEAT_TYPE, repeatBody, repeatPasses, sessionNodeOf, WORKFLOW_NODE_TYPES, type WorkflowDefinition, type WorkflowGraph, type WorkflowNode } from './workflow-definition.js';
import { takenEdges, workflowFrontier, type StepState } from './workflow-runtime.js';
import { issueStateNames, issueStateValues } from './issue-state.js';
import { emptySetting } from './workflow-empty-inputs.js';
import { missingRule } from './workflow-person-text.js';
import { readableOutput } from './workflow-step-output.js';
import { renderTemplate, type TemplateContext } from './workflow-template.js';

/** One step of the run being continued, as its row records it. */
export interface ContinueSourceStep {
	nodeId: string;
	/** The step's status as stored: `succeeded`, `failed`, `skipped`, `cancelled`, … */
	status: string;
	branch?: string | null;
	output?: Record<string, unknown> | null;
	/** The pass of its repeat group the step ran in; 0 or absent for a step of the run itself. */
	pass?: number;
}

export type ContinueRefusal = 'NODE_NOT_FOUND' | 'NODE_IS_TRIGGER' | 'NODE_IN_CLEANUP' | 'NODE_NOT_READY' | 'BRANCH_OPEN' | 'REFERENCE_UNRESOLVED';

export type ContinuePlan =
	| {
			ok: true;
			/** Node ids the new run holds from the old one, in the definition's order. */
			carried: string[];
			/** The chosen node and every node after it: what may run again. */
			runs: string[];
			/** Whether the chosen node types into a session or starts a program there. */
			confirm: boolean;
			/** The `session.pick` the chosen node works on, when it works on one. */
			sessionNode: string | null;
			/**
			 * Per repeat group, the passes of its steps the new run takes over (1 to this, as
			 * `continueCarriesStep` reads it). A group not named takes over none.
			 */
			passes: Record<string, number>;
	  }
	| { ok: false; code: ContinueRefusal; message: string; nodeIds?: string[]; path?: string };

/**
 * Node types that type into a session or start a program in one. Continuing from one of
 * these types again into a session the old run already used, so a person says so first.
 */
export const CONTINUE_CONFIRM_TYPES: readonly string[] = ['agent.start', 'agent.prompt', 'agent.answer', 'agent.task', 'agent.stop'];

/** Whether continuing from a node of `type` needs a person's explicit confirmation. */
export function continueNeedsConfirm(type: string): boolean {
	return CONTINUE_CONFIRM_TYPES.includes(type);
}

/** Every node reachable from `nodeId`, itself included. */
function downstream(definition: Pick<WorkflowDefinition, 'edges'>, nodeId: string): Set<string> {
	const seen = new Set<string>([nodeId]);
	const stack = [nodeId];
	while (stack.length > 0) {
		const next = stack.pop();
		for (const edge of definition.edges) {
			if (edge.from !== next || seen.has(edge.to)) continue;
			seen.add(edge.to);
			stack.push(edge.to);
		}
	}
	return seen;
}

/** The phase a carried step has for the frontier: only these three are carried. */
function phaseOf(status: string): StepState['phase'] {
	return status === 'succeeded' || status === 'skipped' ? status : 'failed';
}

/**
 * Whether the old run's step for `node` is one the new run takes over: it finished, and the
 * run went on from it. A cancelled step did not finish; an unhandled failure ended the run.
 */
function carries(definition: Pick<WorkflowDefinition, 'nodes' | 'edges'>, node: WorkflowNode, step: ContinueSourceStep): boolean {
	// The old run's hand-over was its end; carried, it would end the new run before it starts.
	if (node.type === HANDOFF_TYPE) return false;
	if (step.status === 'succeeded' || step.status === 'skipped') return true;
	if (step.status !== 'failed') return false;
	return !takenEdges(definition, node, { phase: 'failed', branch: step.branch ?? null }).unhandled;
}

function isOutput(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a step's status is one a carried pass keeps: it finished. */
function finished(status: string): boolean {
	return status === 'succeeded' || status === 'skipped' || status === 'failed';
}

/**
 * Whether the new run takes over the old run's `step`: a step of the run itself the plan
 * carries, or a finished step inside a repeat group, in a pass the plan keeps.
 */
export function continueCarriesStep(definition: Pick<WorkflowDefinition, 'nodes'>, plan: { carried: readonly string[]; passes: Readonly<Record<string, number>> }, step: ContinueSourceStep): boolean {
	const pass = step.pass ?? 0;
	const group = definition.nodes.find((node) => node.id === step.nodeId)?.group;
	if (pass === 0) return group === undefined && plan.carried.includes(step.nodeId);
	return group !== undefined && pass <= (plan.passes[group] ?? 0) && finished(step.status);
}

/** Whether `node` works on a session or on a session's host, which its pick then has to have chosen. */
function usesSession(node: WorkflowNode): boolean {
	if (WORKFLOW_NODE_TYPES[node.type]?.session) return true;
	return onSessionHost(node);
}

/**
 * The first template of `node` that the inputs, the trigger data and the carried outputs
 * cannot fill, or null. An `exists` condition's `left` may name nothing: that is its answer.
 */
function unresolved(node: WorkflowNode, context: TemplateContext, checkTrigger: boolean): string | null {
	for (const { field, text } of nodeTemplateTexts(node)) {
		if (node.type === 'condition' && field === 'left' && node.config.op === 'exists') continue;
		// ⚠ `notify.held` is the step's own memory of its key, read when it sends: no earlier step holds it, so it is given a value here
		// and the REST of the text is still checked (skipping the whole text let a missing reference after it through).
		const own = node.type === 'notify' && field !== 'key' && node.config.key !== undefined ? { ...context, notify: { held: 0 } } : context;
		// ⚠ `task.resultPath` is the task's own file, named when it runs (the save allows it nowhere else): given a value here, as
		// `notify.held` is. Without it no task that reads a result file could be continued from.
		const rendered = renderTemplate(text, node.type === 'agent.task' ? { ...own, task: { resultPath: '' } } : own, { missing: missingRule(node, field), empty: emptySetting(node, field, text) });
		if (rendered.ok) continue;
		if (!checkTrigger && (rendered.path === 'trigger' || rendered.path.startsWith('trigger.'))) continue;
		// What the workflow remembers is read when the step runs, and is always a text; whether it is empty then, the step says.
		if (rendered.path.startsWith('subject.state.')) continue;
		// A command's outcome values read its own result, which it makes when it runs again.
		if (node.type === 'host.exec' && field === 'outcomes' && rendered.path.startsWith(`nodes.${node.id}.output.`)) continue;
		return rendered.path;
	}
	return null;
}

/**
 * What continuing `run` from `startNodeId` would carry over and run again, or why it cannot.
 *
 * `run.steps` are the old run's steps: one per node of the run itself, and one per pass for a
 * step inside a repeat group. `run.inputs`, `run.trigger` and `run.subject` (the issue the old run
 * was about, which the new run inherits) are what the new run starts with.
 *
 * `checkTrigger: false` leaves references into the trigger's data unchecked, for a screen
 * that is not given that data (a webhook's body): the server, which has it, checks them.
 */
export function planRunContinue(
	given: WorkflowGraph & Pick<WorkflowDefinition, 'issues'>,
	run: { steps: readonly ContinueSourceStep[]; inputs: Record<string, unknown>; trigger: Record<string, unknown> | null; subject?: { key: string; url: string | null } | null },
	startNodeId: string,
	options: { checkTrigger?: boolean } = {},
): ContinuePlan {
	// What comes after a step and what it waits for count the default branches, as the run does.
	const definition = effectiveGraph(given);
	const start = definition.nodes.find((node) => node.id === startNodeId);
	if (!start) return { ok: false, code: 'NODE_NOT_FOUND', message: `No step ${startNodeId} in this run` };
	if (isTriggerType(start.type)) return { ok: false, code: 'NODE_IS_TRIGGER', message: 'A run does not continue from its trigger; start a new run instead' };
	const cleanup = cleanupNodeIds(definition);
	if (cleanup.has(start.id)) return { ok: false, code: 'NODE_IN_CLEANUP', message: 'A run does not continue from its clean-up; continue from a step before the end instead' };

	// Inside a group, the run starts again at the group: its pass restarts at the entry.
	const group = start.group !== undefined ? definition.nodes.find((node) => node.id === start.group && node.type === REPEAT_TYPE) : undefined;
	const outer = group ?? start;
	const restarted = group ?? (start.type === REPEAT_TYPE ? start : undefined);
	const entryId = restarted ? repeatBody(definition, restarted.id).entry : null;
	const first = restarted ? definition.nodes.find((node) => node.id === entryId) : start;
	if (!first) return { ok: false, code: 'NODE_NOT_READY', message: `${outer.id} has no step to start a pass at` };

	const again = downstream(definition, outer.id);
	const own = run.steps.filter((step) => (step.pass ?? 0) === 0);
	const byNode = new Map(own.map((step) => [step.nodeId, step] as const));
	const carried: string[] = [];
	// The new run makes its own trigger step when it starts, as every run does.
	const states = new Map<string, StepState>();
	const nodes: TemplateContext['nodes'] = {};
	for (const node of definition.nodes) {
		if (node.group !== undefined) continue;
		if (isTriggerType(node.type)) {
			states.set(node.id, { phase: 'succeeded' });
			continue;
		}
		const step = byNode.get(node.id);
		if (again.has(node.id) || cleanup.has(node.id) || !step || !carries(definition, node, step)) continue;
		carried.push(node.id);
		states.set(node.id, { phase: phaseOf(step.status), branch: step.branch ?? null });
		nodes[node.id] = { output: readableOutput(node.type, step.output) };
	}
	// A group carried whole keeps every pass; the group a step inside restarts keeps the passes before.
	const passes: Record<string, number> = {};
	const repeat: NonNullable<TemplateContext['repeat']> = {};
	for (const node of definition.nodes) {
		if (node.type !== REPEAT_TYPE) continue;
		const inside = new Set(definition.nodes.filter((candidate) => candidate.group === node.id).map((candidate) => candidate.id));
		const rows = run.steps.filter((step) => inside.has(step.nodeId) && (step.pass ?? 0) > 0);
		const last = rows.reduce((most, step) => Math.max(most, step.pass ?? 0), 0);
		const kept = carried.includes(node.id) ? last : node === group ? Math.max(0, last - 1) : 0;
		if (kept === 0) continue;
		passes[node.id] = kept;
		repeat[node.id] = { pass: node === group ? kept + 1 : kept, max: repeatPasses(node.config) ?? kept };
		for (const step of [...rows].sort((a, b) => (a.pass ?? 0) - (b.pass ?? 0))) {
			if ((step.pass ?? 0) > kept || !finished(step.status)) continue;
			if (!carried.includes(step.nodeId)) carried.push(step.nodeId);
			nodes[step.nodeId] = { output: readableOutput(definition.nodes.find((candidate) => candidate.id === step.nodeId)?.type ?? '', step.output) };
		}
	}
	if (restarted && !repeat[restarted.id]) repeat[restarted.id] = { pass: 1, max: repeatPasses(restarted.config) ?? 1 };

	const frontier = workflowFrontier(definition, states);
	if (!frontier.ready.includes(outer.id)) {
		const before = definition.edges.filter((edge) => edge.to === outer.id && !states.has(edge.from)).map((edge) => edge.from);
		return {
			ok: false,
			code: 'NODE_NOT_READY',
			message: `The steps before ${outer.id} did not all finish in this run`,
			nodeIds: [...new Set(before)],
		};
	}
	const open = frontier.ready.filter((nodeId) => nodeId !== outer.id);
	if (open.length > 0) {
		return {
			ok: false,
			code: 'BRANCH_OPEN',
			message: `${open.join(', ')} did not finish in this run and would run as well; continue from a step before them`,
			nodeIds: open,
		};
	}

	// ⚠ THE STEP THAT RUNS FIRST is checked, not the one picked: inside a group, that is the entry.
	const sessionNode = usesSession(first) ? sessionNodeOf(definition, first) : null;
	if (usesSession(first)) {
		const output = sessionNode !== null && carried.includes(sessionNode) ? (byNode.get(sessionNode)?.output ?? nodes[sessionNode]?.output) : null;
		if (!isOutput(output) || typeof output.hostId !== 'string' || typeof output.sessionKey !== 'string') {
			return { ok: false, code: 'REFERENCE_UNRESOLVED', message: `${first.id} works on a session this run did not keep`, path: 'session' };
		}
	}
	const loose = first.group !== undefined ? definition.nodes.filter((node) => node.group === first.group).map((node) => node.id) : [];
	// The new run has values of its own for `run.*`, whatever they are: given here so that a step that reads them can be started from.
	const names = issueStateNames(given);
	const context: TemplateContext = { inputs: run.inputs, trigger: run.trigger ?? {}, nodes, run: { id: '', workflowId: '', dryRun: false, continuedFromRunId: null }, ...(run.subject || names.length > 0 ? { subject: { ...run.subject, state: issueStateValues(names, {}) } } : {}), ...(Object.keys(repeat).length > 0 ? { repeat } : {}), ...(loose.length > 0 ? { loose } : {}) };
	const path = unresolved(first, context, options.checkTrigger !== false);
	if (path !== null) return { ok: false, code: 'REFERENCE_UNRESOLVED', message: `${first.id} reads ${path}, which this run does not have`, path };

	const running = new Set(definition.nodes.filter((node) => again.has(node.id)).map((node) => node.id));
	return {
		ok: true,
		carried,
		runs: definition.nodes.filter((node) => running.has(node.id) || (node.group !== undefined && running.has(node.group))).map((node) => node.id),
		confirm: continueNeedsConfirm(first.type),
		sessionNode,
		passes,
	};
}
