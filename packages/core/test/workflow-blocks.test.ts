import { describe, expect, it } from 'vitest';
import {
	edgeConditions, parseWorkflow, renderTemplate, withoutPositions, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA,
	type WorkflowBlock, type WorkflowDefinition, type WorkflowNode,
} from '../src/index.js';

const node = (id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode => ({ id, type, config, position: { x: 2, y: 3 } });
const line = (from: string, to: string, when = 'success') => ({ id: from + '_' + to, from, to, when });
const call = (id: string, why: string) => node(id, 'block.call', { block: 'tell', inputs: { why } });

function sample() {
	const block: WorkflowBlock = {
		id: 'tell', name: 'Report', inputs: ['why'], entry: 'test',
		nodes: [
			node('test', 'condition', { left: '{{ block.why }}', op: 'exists' }),
			node('say', 'notify', { title: '{{ block.why }}', message: '{{ nodes.test.output.value }}' }),
		],
		edges: [line('test', 'say', 'true')],
		exits: [{ from: 'say', when: 'success', result: 'done' }, { from: 'test', when: 'false', result: 'empty' }],
		outputs: { result: 'nodes.test.output.value' },
	};
	const definition: WorkflowDefinition = {
		schema: WORKFLOW_SCHEMA, name: 'Reuse', inputs: [], blocks: [block],
		nodes: [
			node('start', 'trigger.manual'), call('first', '{{ trigger.foo }}'), call('second', '{{ nodes.first.output.result }}'),
			node('finish', 'notify', { title: 'Finished' }),
		],
		edges: [line('start', 'first'), line('first', 'second', 'done'), line('second', 'finish', 'empty')],
	};
	return { definition, block };
}

function compile(value: unknown) {
	const result = parseWorkflow(value);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result;
}

function rejected(value: unknown) {
	const result = parseWorkflow(value);
	if (result.ok) throw new Error('Unexpectedly accepted');
	return result.issues.map((issue) => issue.code);
}

describe('local workflow blocks', () => {
	it('[TC-PDAUTO-693] preserves the editable graph and compiles independent steps and local references', () => {
		const { definition } = sample();
		const before = structuredClone(definition);
		const { definition: run, source } = compile(definition);
		expect(source).toEqual(before);
		expect(definition).toEqual(before);
		expect(run.nodes.map((n) => n.id)).toEqual(['start', 'first__test', 'first__say', 'second__test', 'second__say', 'finish']);
		expect(run.nodes[2]?.config.title).toBe('{{ trigger.foo }}');
		expect(run.nodes[4]?.config).toMatchObject({ title: '{{ nodes.first__test.output.value }}', message: '{{ nodes.second__test.output.value }}' });
		expect(run.blocks).toBeUndefined();
		expect(compile(run)).toEqual({ ok: true, definition: run });
		const omitted = withoutPositions(definition);
		expect(omitted.blocks?.[0]?.nodes[0]?.position).toBeUndefined();
		expect(compile(omitted).source?.blocks?.[0]?.nodes[0]?.position).toBeDefined();
		definition.nodes[1]!.name = 'A'.repeat(116);
		definition.blocks![0]!.nodes[0]!.name = '🚀';
		expect(compile(definition).definition.nodes[1]?.name).toBe('A'.repeat(116) + ' › ');
	});

	it('[TC-PDAUTO-694] rejects duplicate, unknown, external and recursive calls and invalid names', () => {
		for (const mutate of [
			({ block }) => { block.id = '../external'; },
			({ block, definition }) => { definition.blocks!.push(block); },
			({ block }) => { block.nodes.push(block.nodes[0]!); },
			({ definition }) => { definition.blocks = []; },
			({ definition }) => { definition.nodes[1]!.config.inputs = {}; },
			({ definition }) => { definition.nodes[1]!.config.workflow = 'elsewhere'; },
			({ block }) => { block.nodes.push(call('nested', 'x')); },
			({ block }) => { block.edges.push(line('say', 'test', 'failure')); },
			({ block }) => { block.nodes.push(node('clean', 'cleanup.start')); },
			({ block }) => { block.entry = 'outside'; },
			({ block }) => { block.outputs = { value: 'nodes.test.output.' + 'a'.repeat(65) }; },
			({ definition, block }) => { definition.blocks!.push({ ...block, id: 'unused', edges: [...block.edges, line('say', 'test', 'failure')] }); },
			({ definition, block }) => { definition.blocks!.push({ ...block, id: 'unused', nodes: [...block.nodes, node('extra', 'delay', { ms: 1000 })] }); },
		] as ((f: ReturnType<typeof sample>) => void)[]) {
			const f = sample();
			mutate(f);
			rejected(f.definition);
		}
	});

	it('[TC-PDAUTO-695] keeps templates local and never evaluates a supplied value twice', () => {
		const { definition, block } = sample();
		const title = compile(definition).definition.nodes[2]!.config.title as string;
		expect(renderTemplate(title, { inputs: {}, trigger: { foo: '{{ run.id }}' }, nodes: {} })).toMatchObject({ ok: true, value: '{{ run.id }}' });
		for (const text of ['{{ trigger.foo }}', '{{ inputs.foo }}', '{{ nodes.start.output.x }}', '{{ block.none }}']) {
			block.nodes[1]!.config.title = text;
			rejected(definition);
		}
		block.nodes[1]!.config.title = '{{ block.why }}{ nodes.start.output.x }}';
		definition.nodes[1]!.config.inputs = { why: '{' };
		expect(rejected(definition)).toContain('BLOCK_SCOPE');
		block.nodes[1]!.config.title = '{{ run.id }}';
		compile(definition);
		block.inputs.push('unused');
		definition.nodes[1]!.config.inputs = { why: 'x', unused: '{{ nodes.first__test.output.value }}' };
		definition.nodes[2]!.config.inputs = { why: 'x', unused: 'y' };
		expect(rejected(definition)).toContain('BLOCK_SCOPE');
	});

	it('[TC-PDAUTO-696] maps only declared exits and outputs and forwards unhandled failures', () => {
		const { definition, block } = sample();
		expect(edgeConditions(definition.nodes[1]!, definition)).toEqual(['done', 'empty', 'failure']);
		definition.edges.push(line('first', 'finish', 'failure'));
		block.edges.push({ ...line('test', 'say', 'failure'), id: 'handled' });
		const run = compile(definition).definition;
		expect(run.edges.filter((e) => e.to === 'finish').map((e) => [e.from, e.when])).toEqual([['second__test', 'false'], ['first__say', 'failure']]);
		for (const title of ['{{ nodes.first.output.hidden }}', '{{ nodes.first__test.output.value }}']) {
			definition.nodes[3]!.config.title = title;
			rejected(definition);
		}
	});

	it('[TC-PDAUTO-697] counts calls, exits and fan-out before copying any step settings', () => {
		const { definition, block } = sample();
		const calls = Array.from({ length: 149 }, (_, i) => call('c' + i, 'x'));
		definition.nodes = [definition.nodes[0]!, ...calls, definition.nodes[3]!];
		definition.edges = definition.nodes.slice(1).map((n, i) => line(definition.nodes[i]!.id, n.id));
		const run = compile(definition).definition;
		expect(run.nodes).toHaveLength(300);
		expect(parseWorkflow(run, { expanded: true }).ok).toBe(true);
		expect(rejected(run)).toContain('TOO_MANY_NODES');
		definition.nodes.push(call('extra', 'x'));
		expect(rejected(definition)).toContain('TOO_MANY_NODES');
		definition.nodes.pop();
		block.edges.push({ ...line('test', 'say'), id: 'next' });
		definition.edges.push(...calls.map((n) => ({ ...line(n.id, 'finish', 'failure'), id: 'fail' + n.id })));
		expect(rejected(definition)).toContain('TOO_MANY_EDGES');
	});

	it('[TC-PDAUTO-698] checks session scope, permission modes, repeat groups and clean-up at each site', () => {
		const { definition, block } = sample();
		block.nodes[1] = node('say', 'agent.start', { program: 'claude', permissionMode: 'bypass' });
		expect(rejected(definition)).toEqual(expect.arrayContaining(['BYPASS_NOT_ALLOWED', 'SESSION_REF_REQUIRED']));
		definition.nodes[1]!.group = 'missing';
		rejected(definition);
		const repeated = sample().definition;
		repeated.nodes = [repeated.nodes[0]!, node('retry', 'repeat', { max: 3 }), { ...call('work', 'retrying'), group: 'retry' }, repeated.nodes[3]!];
		repeated.edges = [line('start', 'retry'), line('work', 'retry', 'empty'), line('retry', 'finish', 'done')];
		const expanded = compile(repeated).definition;
		expect(expanded.nodes.filter((n) => n.group === 'retry').map((n) => n.id)).toEqual(['work__test', 'work__say']);
		expect(expanded.edges).toContainEqual(expect.objectContaining({ from: 'work__test', when: 'false', to: 'retry' }));
		// A group must not silently pick up an unconnected, renamed branch from inside the call.
		repeated.edges = [line('start', 'retry'), line('retry', 'finish', 'false')];
		expect(rejected(repeated)).toContain('EDGE_BAD_CONDITION');
		repeated.edges = [line('start', 'retry'), line('retry', 'finish', 'done')];
		repeated.defaults = { kinds: { repeat: { false: 'finish' } } };
		expect(rejected(repeated)).toContain('EDGE_BAD_CONDITION');
		repeated.edges.push(line('work', 'retry', 'empty'));
		compile(repeated);
		const f = sample();
		f.definition.nodes.push(node('clean', 'cleanup.start'), call('final', 'cleaning'));
		f.definition.edges.push(line('clean', 'final'));
		compile(f.definition);
		f.block.nodes[1] = node('say', 'approval', { title: 'Continue?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] });
		expect(rejected(f.definition)).toContain('CLEANUP_KIND');
	});
});

describe('the steps that a step of a block names in its settings', () => {
	it('[TC-PDAUTO-831] are those of the same call, for every setting that names one', () => {
		const names = Object.entries(WORKFLOW_NODE_TYPES).flatMap(([type, { fields }]) => Object.entries(fields).filter(([, { kind }]) => kind === 'nodeRef').map(([field]) => `${type} ${field}`));
		// A setting that is added is named here, with what the expansion below makes of it.
		expect(names.sort()).toEqual(['agent.judge choicesFrom', 'session.look pick', 'session.pick aiOtherThan', 'session.pick labelsOf']);
		const block: WorkflowBlock = {
			id: 'review', name: 'Review', inputs: [], entry: 'read',
			nodes: [
				node('read', 'issue.get', { connection: 'c', issue: 'AB-1' }),
				node('look', 'session.look', { pick: 'work' }),
				node('work', 'session.pick', { want: 'shell', ai: 'one' }),
				node('check', 'session.pick', { want: 'shell', ai: 'two', aiByLabel: [{ label: 'hard', ai: 'top' }], labelsOf: 'read', aiOtherThan: 'work' }),
			],
			edges: [line('read', 'look'), line('look', 'work', 'clear'), line('work', 'check')],
			exits: [{ from: 'check', when: 'success', result: 'done' }, { from: 'look', when: 'none', result: 'none' }, { from: 'look', when: 'unclear', result: 'none' }],
		} as WorkflowBlock;
		const { definition } = compile({
			schema: WORKFLOW_SCHEMA, name: 'Two', inputs: [], blocks: [block],
			nodes: [node('start', 'trigger.manual'), node('a', 'block.call', { block: 'review' }), node('b', 'block.call', { block: 'review' })],
			edges: [line('start', 'a'), line('a', 'b', 'done')],
		});
		const config = (id: string) => definition.nodes.find((one) => one.id === id)?.config;
		for (const call of ['a', 'b']) {
			expect(config(`${call}__check`)).toMatchObject({ labelsOf: `${call}__read`, aiOtherThan: `${call}__work` });
			expect(config(`${call}__look`)).toMatchObject({ pick: `${call}__work` });
		}
	});
});
