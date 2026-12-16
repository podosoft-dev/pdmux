/**
 * Which steps a traced path went past WITHOUT RUNNING THEM, so that their output is known to be missing and not just "not given".
 *
 * ⚠ ONLY WHAT WOULD BE TRUE OF EVERY RUN THAT GOES THIS WAY. A step starts when everything before it has settled, so a step
 * before it that the path never visited did not run. Two are not certain: a step still to come when the run, or a pass, ended on
 * a failure elsewhere (in a run it may have been quicker), and a step of the same group beside the one that reads it.
 */
import { ancestorsOf, effectiveGraph, type WorkflowDefinition } from './workflow-definition.js';
import type { StepState } from './workflow-runtime.js';

export interface StepsPassed {
	/** The step about to be filled in: what follows is asked for it. */
	readBy(nodeId: string): void;
	/** The path visited this step and it settled, in any pass. */
	visited(nodeId: string): void;
	/** A pass or the run ended here: of `among`, the steps that were neither settled nor `dead` might have run by then. */
	stopped(among: readonly string[], states: ReadonlyMap<string, StepState>, dead: readonly string[]): void;
	/** Whether this step has not run at all on the path so far, for certain. */
	neverRan(nodeId: string): boolean;
}

export function stepsPassed(definition: WorkflowDefinition): StepsPassed {
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const seen = new Set<string>();
	const unsure = new Set<string>();
	const before = new Map<string, Set<string>>();
	let graph: ReturnType<typeof effectiveGraph> | null = null;
	let reader: string | null = null;
	const comesBefore = (first: string, second: string): boolean => {
		const known = before.get(second) ?? ancestorsOf((graph ??= effectiveGraph(definition)), second);
		before.set(second, known);
		return known.has(first);
	};
	return {
		readBy: (nodeId) => {
			reader = nodeId;
		},
		visited: (nodeId) => {
			seen.add(nodeId);
		},
		stopped: (among, states, dead) => {
			for (const id of among) {
				const phase = states.get(id)?.phase;
				if ((phase !== undefined && phase !== 'active' && phase !== 'paused') || dead.includes(id)) continue;
				unsure.add(id);
				for (const node of definition.nodes) if (node.group === id) unsure.add(node.id);
			}
		},
		neverRan: (nodeId) => {
			const target = byId.get(nodeId);
			if (!target || reader === null || seen.has(nodeId) || unsure.has(nodeId)) return false;
			if (target.group === undefined || target.group !== byId.get(reader)?.group) return true;
			return nodeId === reader || comesBefore(nodeId, reader) || comesBefore(reader, nodeId);
		},
	};
}
