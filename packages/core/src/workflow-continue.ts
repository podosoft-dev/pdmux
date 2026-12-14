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
 * ⚠ PURE ON PURPOSE, like `workflowFrontier`: the engine refuses with it before anything
 * is written, and the run screen says what will be carried and what runs again from it.
 */
import { cleanupNodeIds, effectiveGraph, HANDOFF_TYPE, isTriggerType, nodeTemplateTexts, sessionNodeOf, WORKFLOW_NODE_TYPES, type WorkflowDefinition, type WorkflowGraph, type WorkflowNode } from './workflow-definition.js';
import { takenEdges, workflowFrontier, type StepState } from './workflow-runtime.js';
import { renderTemplate, type TemplateContext } from './workflow-template.js';

/** One step of the run being continued, as its row records it. */
export interface ContinueSourceStep {
	nodeId: string;
	/** The step's status as stored: `succeeded`, `failed`, `skipped`, `cancelled`, … */
	status: string;
	branch?: string | null;
	output?: Record<string, unknown> | null;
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
	  }
	| { ok: false; code: ContinueRefusal; message: string; nodeIds?: string[]; path?: string };

/**
 * Node types that type into a session or start a program in one. Continuing from one of
 * these types again into a session the old run already used, so a person says so first.
 */
export const CONTINUE_CONFIRM_TYPES: readonly string[] = ['agent.start', 'agent.prompt', 'agent.answer'];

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

/** Whether `node` works on a session or on a session's host, which its pick then has to have chosen. */
function usesSession(node: WorkflowNode): boolean {
	if (WORKFLOW_NODE_TYPES[node.type]?.session) return true;
	return (node.type === 'host.exec' || node.type === 'agent.judge') && node.config.hostId === undefined;
}

/**
 * The first template of `node` that the inputs, the trigger data and the carried outputs
 * cannot fill, or null. An `exists` condition's `left` may name nothing: that is its answer.
 */
function unresolved(node: WorkflowNode, context: TemplateContext, checkTrigger: boolean): string | null {
	for (const { field, text } of nodeTemplateTexts(node)) {
		if (node.type === 'condition' && field === 'left' && node.config.op === 'exists') continue;
		const rendered = renderTemplate(text, context);
		if (rendered.ok) continue;
		if (!checkTrigger && (rendered.path === 'trigger' || rendered.path.startsWith('trigger.'))) continue;
		return rendered.path;
	}
	return null;
}

/**
 * What continuing `run` from `startNodeId` would carry over and run again, or why it cannot.
 *
 * `run.steps` are the old run's steps, one per node (the step row of a node is unique in a
 * run). `run.inputs` and `run.trigger` are what the new run starts with.
 *
 * `checkTrigger: false` leaves references into the trigger's data unchecked, for a screen
 * that is not given that data (a webhook's body): the server, which has it, checks them.
 */
export function planRunContinue(
	given: WorkflowGraph,
	run: { steps: readonly ContinueSourceStep[]; inputs: Record<string, unknown>; trigger: Record<string, unknown> | null },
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

	const again = downstream(definition, start.id);
	const byNode = new Map(run.steps.map((step) => [step.nodeId, step] as const));
	const carried: string[] = [];
	// The new run makes its own trigger step when it starts, as every run does.
	const states = new Map<string, StepState>();
	const nodes: TemplateContext['nodes'] = {};
	for (const node of definition.nodes) {
		if (isTriggerType(node.type)) {
			states.set(node.id, { phase: 'succeeded' });
			continue;
		}
		const step = byNode.get(node.id);
		if (again.has(node.id) || cleanup.has(node.id) || !step || !carries(definition, node, step)) continue;
		carried.push(node.id);
		states.set(node.id, { phase: phaseOf(step.status), branch: step.branch ?? null });
		nodes[node.id] = { output: step.output ?? {} };
	}

	const frontier = workflowFrontier(definition, states);
	if (!frontier.ready.includes(start.id)) {
		const before = definition.edges.filter((edge) => edge.to === start.id && !states.has(edge.from)).map((edge) => edge.from);
		return {
			ok: false,
			code: 'NODE_NOT_READY',
			message: `The steps before ${start.id} did not all finish in this run`,
			nodeIds: [...new Set(before)],
		};
	}
	const open = frontier.ready.filter((nodeId) => nodeId !== start.id);
	if (open.length > 0) {
		return {
			ok: false,
			code: 'BRANCH_OPEN',
			message: `${open.join(', ')} did not finish in this run and would run as well; continue from a step before them`,
			nodeIds: open,
		};
	}

	const sessionNode = usesSession(start) ? sessionNodeOf(definition, start) : null;
	if (usesSession(start)) {
		const output = sessionNode !== null && carried.includes(sessionNode) ? byNode.get(sessionNode)?.output : null;
		if (!output || typeof output.hostId !== 'string' || typeof output.sessionKey !== 'string') {
			return { ok: false, code: 'REFERENCE_UNRESOLVED', message: `${start.id} works on a session this run did not keep`, path: 'session' };
		}
	}
	const path = unresolved(start, { inputs: run.inputs, trigger: run.trigger ?? {}, nodes }, options.checkTrigger !== false);
	if (path !== null) return { ok: false, code: 'REFERENCE_UNRESOLVED', message: `${start.id} reads ${path}, which this run does not have`, path };

	return {
		ok: true,
		carried,
		runs: definition.nodes.filter((node) => again.has(node.id)).map((node) => node.id),
		confirm: continueNeedsConfirm(start.type),
		sessionNode,
	};
}
