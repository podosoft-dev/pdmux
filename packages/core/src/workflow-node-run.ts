/**
 * Running one node of a workflow by itself, with values put in for the steps before it
 * (`POST /workflows/:workflowId/node-runs`, docs/WORKFLOWS.md §5.10).
 *
 * ⚠ ONLY A JUDGE. It asks an AI CLI a question and takes one of the listed answers back: that is what a person
 * tries again and again while writing its prompt. Any other node writes somewhere, calls a person, needs a session
 * somebody holds, or (`host.exec`) runs a command that counts on what the steps before it prepared.
 */

import type { WorkflowNode } from './workflow-definition.js';
import { templatePaths } from './workflow-template.js';

export const NODE_RUN_TYPE = 'agent.judge';

/**
 * Why a node cannot be run by itself; null when it can. `command`: the judge runs a program its author named, which
 * is a command on a host under another name.
 */
export function nodeRunProblem(node: Pick<WorkflowNode, 'type' | 'config'>): 'type' | 'command' | null {
	if (node.type !== NODE_RUN_TYPE) return 'type';
	return node.config.command === undefined ? null : 'command';
}

/** Each path the node reads (in its prompt, then its folder, then the AI it names, then the hosts it chooses among), once, in the order they come. */
export function nodeRunReads(node: Pick<WorkflowNode, 'config'>): string[][] {
	const reads = new Map<string, string[]>();
	for (const text of [node.config.prompt, node.config.cwd, node.config.ai]) {
		const parsed = typeof text === 'string' ? templatePaths(text) : null;
		if (parsed?.ok) for (const path of parsed.paths) reads.set(path.join('.'), path);
	}
	if (typeof node.config.choicesFrom === 'string') reads.set(`nodes.${node.config.choicesFrom}.output.hosts`, ['nodes', node.config.choicesFrom, 'output', 'hosts']);
	return [...reads.values()];
}

/** The steps whose outputs the node reads, by id. */
export function nodeRunSteps(node: Pick<WorkflowNode, 'config'>): string[] {
	return [...new Set(nodeRunReads(node).flatMap((path) => (path[0] === 'nodes' && path[1] !== undefined ? [path[1]] : [])))];
}
