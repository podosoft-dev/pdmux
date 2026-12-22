import { describe, expect, it } from 'vitest';

import {
	CLEANUP_STEP_TYPES, edgeConditions, JUDGE_CHOICES_MAX, lookBranch, nodeRunReads, nodeRunSteps, ordinaryBranch, outcomeOfOutput, parseWorkflow, renderNodeFields, traceWorkflow, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA,
	type TraceGiven, type WorkflowDefinition, type WorkflowNode,
} from '../src/index';

type Raw = Record<string, unknown>;
type Edge = [from: string, to: string, when?: string];

const HOST = '11111111-1111-4111-8111-111111111111';
const CHOSEN = '{{ nodes.judge.output.hostId }}';
const look = (config: Raw = {}, extra: Raw = {}): Raw => ({ id: 'look', type: 'session.look', config: { pick: 'pick', ...config }, ...extra });
const judge = (config: Raw = {}, extra: Raw = {}): Raw => ({ id: 'judge', type: 'agent.judge', config: { hostId: HOST, prompt: 'Which host?', choicesFrom: 'look', ...config }, ...extra });
const pick = (config: Raw = {}, extra: Raw = {}): Raw => ({ id: 'pick', type: 'session.pick', config: { want: 'shell', program: 'claude', order: 'mostRemaining', prefer: CHOSEN, ...config }, ...extra });
/** Every way leads to the pick, a judge that failed too. */
const EVERY_WAY: Edge[] = [['start', 'look'], ['look', 'pick', 'clear'], ['look', 'pick', 'none'], ['look', 'judge', 'unclear'], ['judge', 'pick', 'decided'], ['judge', 'pick', 'failure']];

const read = (nodes: Raw[], edges: Edge[] = EVERY_WAY) =>
	parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Choose a host',
		inputs: [],
		nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, ...nodes].map((node, index) => ({ position: { x: 0, y: index * 100 }, ...node })),
		edges: edges.map(([from, to, when = 'success'], index) => ({ id: `e${index}`, from, to, when })),
	});
const issuesOf = (nodes: Raw[], edges?: Edge[]): Array<[string, string, string | undefined]> => {
	const result = read(nodes, edges);
	return result.ok ? [] : result.issues.map((issue) => [issue.path, issue.code, issue.nodeId]);
};
const flow = (nodes: Raw[] = [look(), judge(), pick()], edges?: Edge[]): WorkflowDefinition => {
	const result = read(nodes, edges);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
};
const nodeOf = (definition: WorkflowDefinition, id: string): WorkflowNode => definition.nodes.find((node) => node.id === id)!;

describe('a workflow that looks at the hosts before it picks one', () => {
	it('[TC-PDAUTO-613] is saved as written, with a judge between the look and the pick', () => {
		const definition = flow();
		expect(nodeOf(definition, 'look').config).toEqual({ pick: 'pick' });
		expect(nodeOf(definition, 'judge').config).toEqual({ hostId: HOST, prompt: 'Which host?', choicesFrom: 'look' });
		expect(nodeOf(definition, 'pick').config.prefer).toBe(CHOSEN);
	});

	it('[TC-PDAUTO-613] offers the branches of a look, and one of a judge that chooses a host', () => {
		const definition = flow();
		expect(edgeConditions(nodeOf(definition, 'look'))).toEqual(['success', 'failure', 'clear', 'unclear', 'none']);
		expect(edgeConditions(nodeOf(definition, 'judge'))).toEqual(['success', 'failure', 'decided']);
		expect(issuesOf([look(), judge(), pick()], [...EVERY_WAY.slice(0, 4), ['judge', 'pick', HOST]])).toEqual([['edges[4].when', 'EDGE_BAD_CONDITION', 'judge']]);
	});

	it.each([
		['with every setting', { closePct: 50, unclearWhen: ['unknown', 'close', 'busy'] }],
		['that calls only equal accounts close', { closePct: 0, unclearWhen: ['close'] }],
		['that is never unclear', { unclearWhen: [] }],
	])('[TC-PDAUTO-613] takes a look %s', (_name, config) => {
		expect(issuesOf([look(config), judge(), pick()])).toEqual([]);
	});

	it.each([
		['closePct', 51], ['closePct', -1], ['closePct', 2.5], ['closePct', '10'],
		['unclearWhen', ['unsure']], ['unclearWhen', 'close'], ['unclearWhen', ['unknown', 'close', 'busy', 'busy']],
		['pick', ''], ['pick', 7], ['pick', undefined], ['program', 'claude'],
	])('[TC-PDAUTO-613] refuses a look with %s %j', (name, value) => {
		expect(issuesOf([look({ [name]: value }), judge(), pick()]).some(([path, , nodeId]) => path.startsWith(`nodes[1].config.${name}`) && nodeId === 'look')).toBe(true);
	});

	it('[TC-PDAUTO-613] refuses a look whose pick is no session.pick, is not there, or ran before it', () => {
		const invalid = [['nodes[1].config.pick', 'LOOK_PICK_INVALID', 'look']];
		expect(issuesOf([look({ pick: 'judge' }), judge(), pick()])).toEqual(invalid);
		expect(issuesOf([look({ pick: 'gone' }), judge(), pick()])).toEqual(invalid);
		expect(issuesOf([look(), pick({ prefer: undefined })], [['start', 'pick'], ['pick', 'look']])).toEqual(invalid);
		// Beside it, on a way of its own: neither runs before the other.
		expect(issuesOf([look(), pick({ prefer: undefined })], [['start', 'pick'], ['start', 'look']])).toEqual(invalid);
	});

	it('[TC-PDAUTO-613] counts a pick behind a repeat group the look is in, and one in the same pass', () => {
		const inLoop = { group: 'loop' };
		const loop = { id: 'loop', type: 'repeat', config: { max: 2 } };
		expect(issuesOf([loop, look({}, inLoop), pick({ prefer: undefined })], [['start', 'loop'], ['loop', 'pick', 'done']])).toEqual([]);
		expect(issuesOf([loop, look({}, inLoop), judge({}, inLoop), pick({}, inLoop)], [['start', 'loop'], ...EVERY_WAY.slice(1)])).toEqual([]);
	});

	it('[TC-PDAUTO-613] refuses a judge whose look is no session.look or does not run before it', () => {
		const invalid = [['nodes[2].config.choicesFrom', 'JUDGE_CHOICES_FROM_INVALID', 'judge']];
		expect(issuesOf([look(), judge({ choicesFrom: 'pick' }), pick()])).toEqual(invalid);
		expect(issuesOf([look(), judge({ choicesFrom: 'gone' }), pick()])).toEqual(invalid);
		expect(issuesOf([look(), judge(), pick()], [['start', 'judge'], ['judge', 'look'], ['look', 'pick', 'clear']])).toEqual(invalid);
	});

	it.each([
		['choices', [{ id: 'yes', description: 'Yes' }, { id: 'no', description: 'No' }]],
		['votes', 3],
		['votes', 1],
		['undecided', 'yes'],
	])('[TC-PDAUTO-613] refuses %s beside choicesFrom (%j)', (name, value) => {
		expect(issuesOf([look(), judge({ [name]: value }), pick()])).toEqual([[`nodes[2].config.${name}`, 'JUDGE_CHOICES_FROM_ALONE', 'judge']]);
	});

	it('[TC-PDAUTO-613] still asks a judge without choicesFrom for its choices, and refuses a look in a clean-up', () => {
		expect(issuesOf([look(), judge({ choicesFrom: undefined }), pick({ prefer: undefined })], [['start', 'look'], ['look', 'judge', 'unclear'], ['judge', 'pick']])).toEqual([['nodes[2].config.choices', 'FIELD_REQUIRED', 'judge']]);
		expect(CLEANUP_STEP_TYPES).not.toContain('session.look');
	});
});

describe('the settings of a step that chooses among hosts, as a run and a trace read them', () => {
	const filled = (nodes: Record<string, { output: unknown }>): unknown => renderNodeFields(pick() as unknown as WorkflowNode, { inputs: {}, trigger: {}, nodes }, { first: true });

	it('[TC-PDAUTO-610] prefer is empty when the step it names did not run, and not a failure', () => {
		expect(filled({})).toMatchObject({ problems: [], fields: [{ field: 'prefer', value: '' }] });
		// A judge that failed left an output without a host.
		expect(filled({ judge: { output: {} } })).toMatchObject({ problems: [], fields: [{ field: 'prefer', value: '' }] });
		expect(filled({ judge: { output: { hostId: HOST } } })).toMatchObject({ problems: [], fields: [{ field: 'prefer', value: HOST }] });
	});

	it('[TC-PDAUTO-610] prefer reads only a step that succeeded, in a repeat group in the same pass, and any other setting the last output there is', () => {
		const context = { inputs: {}, trigger: {}, nodes: { judge: { output: { hostId: HOST } } }, unanswered: ['judge'] };
		expect(renderNodeFields(pick() as unknown as WorkflowNode, context, { first: true }).fields).toMatchObject([{ field: 'prefer', value: '' }]);
		expect(renderNodeFields({ type: 'notify', config: { title: CHOSEN } }, context, { first: true }).fields).toMatchObject([{ field: 'title', value: HOST }]);

		const inLoop = { group: 'loop' };
		const definition = flow([{ id: 'loop', type: 'repeat', config: { max: 2 } }, look({}, inLoop), judge({}, inLoop), pick({}, inLoop)], [['start', 'loop'], ...EVERY_WAY.slice(1), ['pick', 'loop']]);
		const trace = traceWorkflow({ definition, given: [{ nodeId: 'look', branch: 'unclear', pass: 1 }, { nodeId: 'judge', output: { hostId: HOST, hostLabel: 'a', reason: '' }, pass: 1 }, { nodeId: 'look', branch: 'clear', pass: 2 }] });
		const preferred = trace.visits.filter((visit) => visit.nodeId === 'pick').map((visit) => [visit.pass, visit.inputs.find((input) => input.field === 'prefer')?.value]);
		expect(preferred).toEqual([[1, HOST], [2, '']]);

		const script = { id: 'judge', type: 'host.exec', config: { hostId: HOST, command: 'choose', args: [] } };
		const failed = flow([look(), script, pick({ prefer: '{{ nodes.judge.output.stdout }}' })], [['start', 'look'], ['look', 'judge', 'unclear'], ['judge', 'pick'], ['judge', 'pick', 'failure']]);
		const went = traceWorkflow({ definition: failed, given: [{ nodeId: 'look', branch: 'unclear' }, { nodeId: 'judge', branch: 'failure', output: { exitCode: 1, stdout: 'h2' } }] });
		expect(went.visits.map((visit) => visit.status)).toEqual(['succeeded', 'succeeded', 'failed', 'succeeded']);
		expect(went.visits.at(-1)?.inputs.find((input) => input.field === 'prefer')?.value).toBe('');
	});

	it('[TC-PDAUTO-609] a look is clear, unclear or finds none, by its own output', () => {
		expect([lookBranch(0, []), lookBranch(0, ['busy']), lookBranch(2, []), lookBranch(2, ['close'])]).toEqual(['none', 'none', 'clear', 'unclear']);
		const node = nodeOf(flow(), 'look');
		expect(outcomeOfOutput(node, { hosts: [], count: 3, unclear: ['unknown'] })).toEqual({ phase: 'succeeded', branch: 'unclear' });
		expect(outcomeOfOutput(node, {})).toBeNull();
		expect(ordinaryBranch(node, flow())).toBe('clear');
	});

	it('[TC-PDAUTO-612] a judge that chose a host goes to decided, and needs the look to be run by itself', () => {
		const node = nodeOf(flow(), 'judge');
		expect(outcomeOfOutput(node, { hostId: HOST, hostLabel: 'a', reason: '' })).toEqual({ phase: 'succeeded', branch: 'decided' });
		expect(outcomeOfOutput(node, { choice: 'a' })).toBeNull();
		expect(ordinaryBranch(node, flow())).toBe('decided');
		expect(nodeRunReads(node)).toEqual([['nodes', 'look', 'output', 'hosts']]);
		expect(nodeRunSteps(node)).toEqual(['look']);
		expect(WORKFLOW_NODE_TYPES['agent.judge']?.fields.choices).toMatchObject({ required: true, unless: 'choicesFrom', maxLength: JUDGE_CHOICES_MAX });
	});

	it('[TC-PDAUTO-610] a trace stops at the look until it is told the way, and then fills prefer as a run would', () => {
		const definition = flow();
		expect(traceWorkflow({ definition }).end).toMatchObject({ kind: 'cannot-tell', nodeId: 'look' });
		const pickOf = (given: TraceGiven[]) => traceWorkflow({ definition, given }).visits.find((visit) => visit.nodeId === 'pick');
		expect(pickOf([{ nodeId: 'look', branch: 'clear' }])).toMatchObject({ status: 'succeeded', unfilled: [] });
		const decided = pickOf([{ nodeId: 'look', branch: 'unclear' }, { nodeId: 'judge', output: { hostId: HOST, hostLabel: 'a', reason: '' } }]);
		expect(decided?.inputs.find((input) => input.field === 'prefer')?.value).toBe(HOST);
	});
});

describe('[TC-PDWEB-556] a trace of a judge that chooses among the hosts of a look', () => {
	const choicesOf = (definition: WorkflowDefinition): unknown => {
		const trace = traceWorkflow({ definition, given: [{ nodeId: 'look', branch: 'unclear' }] });
		// The last of that name: what it is asked to choose from, after its settings as they are written.
		return trace.visits.find((visit) => visit.nodeId === 'judge')?.inputs.filter((input) => input.field === 'choices').at(-1);
	};

	it('[TC-PDWEB-556] gives where its choices come from as a code and the id of the look, with a sentence for a tool', () => {
		const input = choicesOf(flow());
		expect(input).toEqual({ field: 'choices', value: '[the hosts look finds: a trace looks at no host]', kind: 'placeholder', code: 'HOSTS_FROM_LOOK', of: 'look' });
	});

	it('[TC-PDWEB-556] and the answers written by hand by their ids', () => {
		const answers = judge({ choicesFrom: undefined, choices: [{ id: 'yes', description: 'Yes' }, { id: 'no', description: 'No' }] });
		const written = flow([look(), answers, pick({ prefer: undefined })], [...EVERY_WAY.slice(0, 4), ['judge', 'pick', 'yes'], ['judge', 'pick', 'no']]);
		expect(choicesOf(written)).toEqual({ field: 'choices', value: 'yes, no', kind: 'fixed' });
	});
});

it('[TC-PDAUTO-708] validates the session pool and the per-host limit on the pick the look names', () => {
	for (const config of [{}, { offered: 'available' }, { offered: 'chosen', maxPerHost: 1 }, { maxPerHost: 100 }]) {
		expect(read([look(), judge(), pick(config)]).ok).toBe(true);
	}
	for (const config of [{ offered: 'all' }, { offered: true }, ...[0, -1, 1.5, 101, '1'].map((maxPerHost) => ({ maxPerHost }))]) {
		expect(read([look(), judge(), pick(config)]).ok).toBe(false);
	}
	expect(read([look({ offered: 'chosen' }), judge(), pick()]).ok).toBe(false);
});
