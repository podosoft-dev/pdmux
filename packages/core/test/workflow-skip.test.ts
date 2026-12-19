import { describe, expect, it } from 'vitest';
import { skipWays, type WorkflowGraph, type WorkflowNode } from '../src/index.js';

type Raw = { id: string; type: string; config?: Record<string, unknown>; group?: string };
const graph = (nodes: Raw[], edges: Array<[string, string, string]>, defaults?: WorkflowGraph['defaults']): WorkflowGraph => ({
	nodes: nodes.map((node) => ({ config: {}, position: { x: 0, y: 0 }, ...node })) as WorkflowNode[],
	edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
	...(defaults ? { defaults } : {}),
});
const ways = (of: WorkflowGraph, id: string) => skipWays(of, of.nodes.find((node) => node.id === id)!);
const cmd = (id: string, extra: Partial<Raw> = {}): Raw => ({ id, type: 'host.exec', config: { command: id }, ...extra });
const ask = (id: string, extra: Partial<Raw> = {}): Raw => ({ id, type: 'approval', config: { title: '?', options: [{ id: 'ok' }, { id: 'no' }] }, ...extra });
const judge = (id: string, extra: Partial<Raw> = {}): Raw => ({ id, type: 'agent.judge', config: { choices: [{ id: 'good' }, { id: 'bad' }] }, ...extra });

describe('the ways on from a skipped step', () => {
	it('[TC-PDAUTO-498] a branch is needed where only named branches were drawn, and not where nothing or a success edge was', () => {
		expect(ways(graph([judge('j'), cmd('a')], [['j', 'a', 'good']]), 'j')).toEqual({ branches: ['good', 'bad'], required: true, approval: null });
		expect(ways(graph([judge('j'), cmd('a'), cmd('b')], [['j', 'a', 'good'], ['j', 'b', 'success']]), 'j')).toEqual({ branches: ['success', 'good', 'bad'], required: false, approval: null });
		expect(ways(graph([judge('j')], []), 'j')).toMatchObject({ required: false });
		// What every step's failure leads to is no line of this one.
		expect(ways(graph([cmd('c'), cmd('b')], [], { any: { failure: 'b' } }), 'c')).toEqual({ branches: ['failure'], required: false, approval: null });
	});

	it('[TC-PDAUTO-498] offers a branch the engine only takes where an edge leaves it only there', () => {
		const outcomes = { command: 'c', outcomes: [{ name: 'later', when: { exit: 3 } }, { name: 'never', when: { exit: 4 } }] };
		expect(ways(graph([cmd('c', { config: outcomes }), cmd('a')], [['c', 'a', 'later']]), 'c').branches).toEqual(['later']);
		expect(ways(graph([{ id: 'w', type: 'agent.wait' }, cmd('a')], [['w', 'a', 'idle']]), 'w').branches).toEqual(['idle']);
	});

	it('[TC-PDAUTO-497] a step in a repeat group leaves by the group as well, and a group by its own ends', () => {
		const loop = graph([{ id: 'r', type: 'repeat', config: { max: 3 } }, cmd('c', { group: 'r' }), judge('j', { group: 'r' }), cmd('a')], [['c', 'j', 'success'], ['j', 'r', 'bad'], ['r', 'a', 'done'], ['r', 'a', 'exhausted']]);
		expect(ways(loop, 'j')).toEqual({ branches: ['good', 'bad'], required: true, approval: null });
		expect(ways(loop, 'r')).toEqual({ branches: ['done', 'exhausted'], required: true, approval: null });
	});

	it('[TC-PDAUTO-498] an approval and a group that holds one offer no branch, and say which approval it is', () => {
		const of = graph([ask('gate'), { id: 'r', type: 'repeat', config: { max: 3 } }, ask('inner', { group: 'r' }), cmd('a')], [['gate', 'r', 'ok'], ['r', 'a', 'done']]);
		expect(ways(of, 'gate')).toEqual({ branches: [], required: true, approval: 'gate' });
		expect(ways(of, 'r')).toEqual({ branches: [], required: true, approval: 'inner' });
	});
});
