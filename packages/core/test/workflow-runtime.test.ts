import { describe, expect, it } from 'vitest';
import { aiStartBlocked, branchLeaves, compareCondition, workflowFrontier, type StepState, type WorkflowDefinition } from '../src/index.js';

/** What a server's evaluator does, here a plain regular expression: this is test code, not core. */
const regexAsk = (pattern: string, flags: string, subject: string): boolean => new RegExp(pattern, flags).test(subject);

const at = { x: 0, y: 0 };

/** start → check (condition) → yes: act / no: skip-note → join */
const graph: Pick<WorkflowDefinition, 'nodes' | 'edges'> = {
	nodes: [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'check', type: 'condition', config: { left: 'a', op: 'eq', right: 'a' }, position: at },
		{ id: 'act', type: 'host.exec', config: { command: 'true' }, position: at },
		{ id: 'note', type: 'notify', config: { title: 'skipped' }, position: at },
		{ id: 'join', type: 'delay', config: { ms: 1_000 }, position: at },
	],
	edges: [
		{ id: 'e1', from: 'start', to: 'check', when: 'success' },
		{ id: 'e2', from: 'check', to: 'act', when: 'true' },
		{ id: 'e3', from: 'check', to: 'note', when: 'false' },
		{ id: 'e4', from: 'act', to: 'join', when: 'success' },
		{ id: 'e5', from: 'note', to: 'join', when: 'success' },
	],
};

function states(entries: Record<string, StepState>): Map<string, StepState> {
	return new Map(Object.entries(entries));
}

describe('workflow runtime', () => {
	it('[TC-PDFLOW-006] a branch runs only the side it took, and a join waits for the dead side to settle', () => {
		expect(workflowFrontier(graph, states({ start: { phase: 'succeeded' } })).ready).toEqual(['check']);
		const taken = workflowFrontier(graph, states({ start: { phase: 'succeeded' }, check: { phase: 'succeeded', branch: 'true' } }));
		expect(taken).toMatchObject({ ready: ['act'], dead: ['note'], complete: false });
		const joined = workflowFrontier(graph, states({ start: { phase: 'succeeded' }, check: { phase: 'succeeded', branch: 'true' }, act: { phase: 'succeeded' } }));
		expect(joined.ready).toEqual(['join']);
		const over = workflowFrontier(graph, states({ start: { phase: 'succeeded' }, check: { phase: 'succeeded', branch: 'true' }, act: { phase: 'succeeded' }, join: { phase: 'succeeded' } }));
		expect(over).toMatchObject({ ready: [], complete: true, unhandled: [] });
	});

	it('[TC-PDFLOW-006] a failure follows failure edges, continues on onError continue, and otherwise fails the run', () => {
		const base = { start: { phase: 'succeeded' as const }, check: { phase: 'succeeded' as const, branch: 'true' }, act: { phase: 'failed' as const } };
		expect(workflowFrontier(graph, states(base))).toMatchObject({ unhandled: ['act'], ready: [], complete: true });
		const lenient = { ...graph, nodes: graph.nodes.map((node) => (node.id === 'act' ? { ...node, onError: 'continue' as const } : node)) };
		expect(workflowFrontier(lenient, states(base))).toMatchObject({ unhandled: [], ready: ['join'] });
		const handled = { ...graph, edges: [...graph.edges, { id: 'e6', from: 'act', to: 'note', when: 'failure' }] };
		expect(workflowFrontier(handled, states(base))).toMatchObject({ unhandled: [], ready: ['note'] });
	});

	it('[TC-PDFLOW-006] an active or paused step keeps the run open', () => {
		expect(workflowFrontier(graph, states({ start: { phase: 'succeeded' }, check: { phase: 'active' } })).complete).toBe(false);
		expect(workflowFrontier(graph, states({ start: { phase: 'succeeded' }, check: { phase: 'paused' } })).complete).toBe(false);
	});

	it('[TC-PDFLOW-006] conditions compare without evaluating anything', () => {
		expect(compareCondition('FAILED (failures=1)', 'contains', 'FAILED')).toEqual({ ok: true, value: true });
		expect(compareCondition('Ran 5 tests', 'matches', '^Ran [0-9]+', regexAsk)).toEqual({ ok: true, value: true });
		expect(compareCondition('10', 'gt', '9')).toEqual({ ok: true, value: true });
		expect(compareCondition('ten', 'lt', '9')).toMatchObject({ ok: false, code: 'NOT_A_NUMBER' });
		expect(compareCondition('x', 'matches', '(', regexAsk)).toMatchObject({ ok: false, code: 'BAD_PATTERN' });
		expect(compareCondition('', 'exists')).toEqual({ ok: true, value: false });
	});

	it('[TC-PDFLOW-024] an AI start is held while load per core, CPU or memory is over its limit, never for unknown numbers', () => {
		expect(aiStartBlocked({ load1: 12, cores: 4, cpuPct: 40, memPct: 50 })).toBe('load');
		expect(aiStartBlocked({ load1: 2, cores: 4, cpuPct: 99, memPct: 50 })).toBeNull();
		expect(aiStartBlocked({ load1: 12, cores: null, cpuPct: 95, memPct: 50 })).toBe('cpu');
		expect(aiStartBlocked({ load1: 1, cores: 8, cpuPct: 10, memPct: 93 })).toBe('memory');
		expect(aiStartBlocked({ load1: null, cores: null, cpuPct: null, memPct: null })).toBeNull();
	});
});

describe('[TC-PDFLOW-636] a branch a step inside a repeat does not offer is not its group\'s either', () => {
	/** start → loop [ tell → wait ] --waiting--> late: the group offers `waiting` because the wait does. */
	const looped: Pick<WorkflowDefinition, 'nodes' | 'edges'> = {
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'loop', type: 'repeat', config: { max: 2 }, position: at },
			{ id: 'tell', type: 'notify', group: 'loop', config: { title: 'asked' }, position: at },
			{ id: 'wait', type: 'agent.wait', group: 'loop', config: {}, position: at },
			{ id: 'late', type: 'notify', config: { title: 'still waiting' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'loop', when: 'success' },
			{ id: 'e2', from: 'tell', to: 'wait', when: 'success' },
			{ id: 'e3', from: 'loop', to: 'late', when: 'waiting' },
		],
	};
	const node = (id: string): WorkflowDefinition['nodes'][number] => {
		const found = looped.nodes.find((candidate) => candidate.id === id);
		if (!found) throw new Error(`no node ${id}`);
		return found;
	};

	it('answers yes for the wait, which offers it, and no for the notify beside it, which does not', () => {
		expect(branchLeaves(looped, node('wait'), 'waiting')).toBe(true);
		expect(branchLeaves(looped, node('tell'), 'waiting')).toBe(false);
	});
});
