/**
 * Which way a run goes on when a person passes over a step (docs/WORKFLOWS.md §5.1).
 *
 * A step that is passed over says nothing, so only its `success` edge follows from it. One that has named branches and no `success`
 * edge then led nowhere: the run ended `succeeded` with nothing after the step done, its clean-up included. So the person names the
 * branch. Pure, so that a screen offers the branches the server will take.
 */
import { SESSION_CHECK_BRANCHES } from './session-check.js';
import { APPROVAL_TIMEOUT_BRANCH, edgeConditions, REPEAT_TYPE, type WorkflowGraph, type WorkflowNode } from './workflow-definition.js';
import { branchLeaves, hasBranchEdge } from './workflow-runtime.js';
import { TASK_WAIT_BRANCHES } from './workflow-task.js';

/**
 * The branches `node` ends with whether or not an edge leaves them. The others of its own (`edgeConditions`) the engine takes only
 * where one does, and fails or goes on as before without.
 */
export function branchesAlwaysTaken(node: Pick<WorkflowNode, 'type' | 'config'>): string[] {
	const named = edgeConditions(node).filter((branch) => branch !== 'success' && branch !== 'failure');
	const onlyDrawn: Record<string, readonly string[]> = {
		'host.exec': named,
		'agent.wait': TASK_WAIT_BRANCHES,
		'agent.task': TASK_WAIT_BRANCHES,
		'session.check': SESSION_CHECK_BRANCHES.filter((branch) => branch !== 'pass'),
		approval: [APPROVAL_TIMEOUT_BRANCH],
	};
	const not = onlyDrawn[node.type] ?? [];
	return named.filter((branch) => !not.includes(branch));
}

export interface SkipWays {
	/** The branches that can be chosen, in the step's own order. Empty when the step has none, and when they are an approval's to choose. */
	branches: string[];
	/** Whether one has to be: the author drew lines from the step, and none of them follows from a step that says nothing. */
	required: boolean;
	/** The approval whose answers the branches are: the step itself, or one inside the repeat group it is. Null when there is none. */
	approval: string | null;
}

/** The approval `node` is or, as a repeat group, holds, in a group inside it too. */
function approvalOf(definition: WorkflowGraph, node: Pick<WorkflowNode, 'id' | 'type'>): string | null {
	if (node.type === 'approval') return node.id;
	if (node.type !== REPEAT_TYPE) return null;
	const around = new Set([node.id]);
	// A group inside one is refused when a workflow is saved; a definition from before that check may hold one.
	for (let found = true; found; ) {
		found = false;
		for (const inner of definition.nodes) {
			if (inner.group === undefined || !around.has(inner.group)) continue;
			if (inner.type === 'approval') return inner.id;
			if (inner.type === REPEAT_TYPE && !around.has(inner.id)) found = Boolean(around.add(inner.id));
		}
	}
	return null;
}

/**
 * The ways on from `node` for a person who passes over it.
 *
 * ⚠ NEVER AN APPROVAL'S ANSWER. Choosing it is deciding the approval, which has its own rules of who may and its own record. That
 * holds for a repeat group with an approval inside as well: its `done`, its `exhausted` and the branches its steps leave to it are
 * where the answers lead. The step inside that stopped the group is tried again or passed over instead.
 */
export function skipWays(definition: WorkflowGraph, node: WorkflowNode): SkipWays {
	const approval = approvalOf(definition, node);
	const drawn = definition.edges.filter((edge) => edge.from === node.id && edge.when !== 'failure');
	const onward = hasBranchEdge(definition, node, 'success');
	const always = branchesAlwaysTaken(node);
	const branches = approval !== null ? [] : edgeConditions(node, definition).filter((branch) => (branch === 'success' ? onward : always.includes(branch) || branchLeaves(definition, node, branch)));
	return { branches, required: drawn.length > 0 && !onward, approval };
}
