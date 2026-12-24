import { describe, expect, it } from 'vitest';
import { nodeRunProblem, nodeRunReads, nodeRunSteps, WORKFLOW_NODE_TYPES } from '../src/index.js';

const judge = (config: Record<string, unknown>): { type: string; config: Record<string, unknown> } => ({ type: 'agent.judge', config });

describe('which node can be run by itself, and what it reads', () => {
	it('[TC-PDFLOW-862] an AI decision, and no other type there is', () => {
		const others = Object.keys(WORKFLOW_NODE_TYPES).filter((type) => type !== 'agent.judge');
		expect(others.length).toBeGreaterThan(15);
		for (const type of others) expect(nodeRunProblem({ type, config: {} }), type).toBe('type');
		expect(nodeRunProblem(judge({ prompt: 'x' }))).toBeNull();
	});

	it('[TC-PDFLOW-860] not one that names its own command, whatever the command is', () => {
		for (const command of ['claude', '/opt/mine', '']) expect(nodeRunProblem(judge({ command }))).toBe('command');
	});

	it('[TC-PDFLOW-859] every path of the prompt, the folder and the AI, once, in order', () => {
		const node = judge({ prompt: '{{ nodes.a.output.x }} {{ inputs.n }} {{ nodes.b.output }} {{ nodes.a.output.x }}', cwd: '{{ nodes.c.output.path }}', model: '{{ nodes.d.output.x }}', ai: '{{ nodes.e.output.choice }}' });
		expect(nodeRunReads(node).map((path) => path.join('.'))).toEqual(['nodes.a.output.x', 'inputs.n', 'nodes.b.output', 'nodes.c.output.path', 'nodes.e.output.choice']);
		expect(nodeRunSteps(node)).toEqual(['a', 'b', 'c', 'e']);
		expect(nodeRunReads(judge({}))).toEqual([]);
	});
});
