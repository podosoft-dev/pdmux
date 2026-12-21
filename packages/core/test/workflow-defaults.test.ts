import { describe, expect, it } from 'vitest';
import {
	ancestorsOf,
	effectiveEdges,
	followedEdges,
	hasBranchEdge,
	inheritedEdges,
	parseWorkflow,
	planRunContinue,
	sessionNodeOf,
	takenEdges,
	workflowFrontier,
	WORKFLOW_LIMITS,
	WORKFLOW_SCHEMA,
	type StepState,
	type WorkflowDefinition,
} from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '00000000-0000-4000-8000-000000000001';

type Raw = Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };

/**
 * start → pick → prompt → wait → check ─(true)→ done. Nothing is drawn for a failure, a wait
 * that ends on a question, or a check that comes out false: the defaults say where those go.
 */
function issueFlow(defaults?: unknown, drawn = false): Raw {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Issue',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'prompt', type: 'agent.prompt', config: { text: 'Fix it' }, position: at },
			{ id: 'wait', type: 'agent.wait', config: {}, position: at },
			{ id: 'check', type: 'condition', config: { left: '{{ nodes.wait.output.state }}', op: 'eq', right: 'idle' }, position: at },
			{ id: 'done', type: 'notify', config: { title: 'Done' }, position: at },
			{ id: 'person', type: 'handoff', config: { message: 'Over to you after {{ nodes.pick.output.sessionKey }}' }, position: at },
			{ id: 'ask', type: 'notify', config: { title: 'It asks' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'prompt', when: 'success' },
			{ id: 'e3', from: 'prompt', to: 'wait', when: 'success' },
			{ id: 'e4', from: 'wait', to: 'check', when: 'success' },
			{ id: 'e5', from: 'check', to: 'done', when: 'true' },
			{ id: 'e6', from: 'ask', to: 'person', when: 'success' },
			// Drawn, the two lines the defaults otherwise give: valid with no defaults at all.
			...(drawn
				? [
						{ id: 'e7', from: 'wait', to: 'ask', when: 'waiting' },
						{ id: 'e8', from: 'prompt', to: 'person', when: 'failure' },
					]
				: []),
		],
		...(defaults === undefined ? {} : { defaults }),
	};
}

const DEFAULTS = { any: { failure: 'person' }, kinds: { 'agent.wait': { waiting: 'ask' }, condition: { false: 'person' } } };

function codes(value: unknown): string[] {
	const result = parseWorkflow(value);
	return result.ok ? [] : result.issues.map((issue) => issue.code);
}

function issuesOf(value: unknown): Array<{ path: string; code: string }> {
	const result = parseWorkflow(value);
	return result.ok ? [] : result.issues.map(({ path, code }) => ({ path, code }));
}

function parsed(value: unknown): WorkflowDefinition {
	const result = parseWorkflow(value);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

function inherited(definition: WorkflowDefinition): string[] {
	return inheritedEdges(definition).map((edge) => `${edge.from}:${edge.when}>${edge.to}/${edge.scope}`);
}

describe('[TC-PDFLOW-094] default branches are read in their shape, and an empty one is no default', () => {
	it('keeps them as written, drops an empty one, and refuses what is not a map of branch names to node ids', () => {
		expect(parsed(issueFlow(DEFAULTS)).defaults).toEqual(DEFAULTS);
		expect(parsed(issueFlow({}, true)).defaults).toBeUndefined();
		expect('defaults' in parsed(issueFlow({ any: {} }, true))).toBe(false);
		expect(codes(issueFlow([], true))).toEqual(['FIELD_INVALID']);
		expect(issuesOf(issueFlow({ any: { failure: 'person' }, other: {} }, true))).toEqual([{ path: 'defaults.other', code: 'UNKNOWN_FIELD' }]);
		expect(issuesOf(issueFlow({ any: { Failure: 'person', waiting: 'no such id!' } }, true)).map((issue) => issue.code)).toEqual(['FIELD_INVALID', 'FIELD_INVALID']);
		// A row the editor added before a person picked where it goes.
		expect(issuesOf(issueFlow({ any: { failure: '' } }, true))).toEqual([{ path: 'defaults.any.failure', code: 'FIELD_REQUIRED' }]);
		const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`b${index}`, 'person']));
		expect(issuesOf(issueFlow({ any: many }, true))).toEqual([{ path: 'defaults.any', code: 'FIELD_INVALID' }]);
	});

	it('names only node types it knows, and no key reaches an object prototype', () => {
		expect(issuesOf(issueFlow({ kinds: { 'agent.nap': { failure: 'person' } } }, true))).toEqual([{ path: 'defaults.kinds["agent.nap"]', code: 'DEFAULT_UNKNOWN_KIND' }]);
		const hostile = JSON.parse('{"kinds":{"__proto__":{"failure":"person"},"constructor":{"failure":"person"}},"any":{"constructor":"person"}}') as unknown;
		expect(codes(issueFlow(hostile, true))).toEqual(['DEFAULT_UNKNOWN_KIND', 'DEFAULT_UNKNOWN_KIND', 'DEFAULT_UNKNOWN_BRANCH']);
		expect(({} as Record<string, unknown>).failure).toBeUndefined();
	});
});

describe('[TC-PDFLOW-095] defaults are checked on the graph they make', () => {
	it('refuses success, a branch the kind lacks, a missing or wrong target, a crossing into the clean-up, and a loop', () => {
		expect(issuesOf(issueFlow({ any: { success: 'person' } }, true))).toEqual([{ path: 'defaults.any.success', code: 'DEFAULT_SUCCESS' }]);
		expect(issuesOf(issueFlow({ kinds: { notify: { waiting: 'person' } } }, true))).toEqual([{ path: 'defaults.kinds["notify"].waiting', code: 'DEFAULT_UNKNOWN_BRANCH' }]);
		// A branch some node type offers is a branch, even with no such step here yet.
		expect(issuesOf(issueFlow({ any: { found: 'person' } }, true))).toEqual([]);
		expect(issuesOf(issueFlow({ any: { maybe: 'person' } }, true))).toEqual([{ path: 'defaults.any.maybe', code: 'DEFAULT_UNKNOWN_BRANCH' }]);
		expect(issuesOf(issueFlow({ any: { failure: 'nobody' } }, true))).toEqual([{ path: 'defaults.any.failure', code: 'DEFAULT_UNKNOWN_NODE' }]);
		expect(issuesOf(issueFlow({ any: { failure: 'start' } }, true))).toEqual([{ path: 'defaults.any.failure', code: 'DEFAULT_BAD_TARGET' }]);

		const withCleanup = issueFlow({ any: { failure: 'reset' } }, true);
		withCleanup.nodes.push({ id: 'clean', type: 'cleanup.start', config: {}, position: at }, { id: 'reset', type: 'host.exec', config: { hostId: HOST, command: 'git' }, position: at });
		withCleanup.edges.push({ id: 'c1', from: 'clean', to: 'reset', when: 'success' });
		expect(issuesOf(withCleanup)).toEqual([{ path: 'defaults.any.failure', code: 'DEFAULT_CROSSES_CLEANUP' }]);
		expect(issuesOf({ ...withCleanup, defaults: { any: { failure: 'clean' } } })).toEqual([{ path: 'defaults.any.failure', code: 'DEFAULT_CROSSES_CLEANUP' }]);

		// One default leading back up the drawn edges never applies; two that lead to each other make a loop.
		const loop = issueFlow({ kinds: { 'agent.wait': { waiting: 'ask' }, notify: { failure: 'fix' }, 'host.exec': { failure: 'ask' } } });
		loop.nodes.push({ id: 'fix', type: 'host.exec', config: { hostId: HOST, command: 'make' }, position: at });
		expect(issuesOf(loop)).toEqual([
			{ path: 'defaults', code: 'DEFAULT_CYCLE' },
			{ path: 'defaults', code: 'DEFAULT_CYCLE' },
		]);
		expect(codes(issueFlow({ any: { failure: 'prompt' } }, true))).toEqual([]);
	});

	it('takes a step only a default leads to as reached, and does not count defaults toward the edge limit', () => {
		// `ask` (and through it the hand-over) is reached only by the wait's default.
		expect(codes(issueFlow(DEFAULTS))).toEqual([]);
		expect(codes(issueFlow({ any: { failure: 'person' } }))).toEqual(['ORPHAN']);
		// A template may read a step before it on a default branch, as on a drawn one.
		expect(ancestorsOf(parsed(issueFlow(DEFAULTS)), 'person')).toEqual(new Set(['start', 'pick', 'prompt', 'wait', 'check', 'done', 'ask']));

		// 197 checks in a row, each drawn true and false (and the first five a failure): 400 drawn edges.
		const nodes: Record<string, unknown>[] = [{ id: 'start', type: 'trigger.manual', config: {}, position: at }];
		const edges: Record<string, unknown>[] = [{ id: 'e0', from: 'start', to: 'c0', when: 'success' }];
		for (let index = 0; index < 197; index++) {
			nodes.push({ id: `c${index}`, type: 'condition', config: { left: '1', op: 'eq', right: '1' }, position: at });
			edges.push({ id: `t${index}`, from: `c${index}`, to: index < 196 ? `c${index + 1}` : 'end', when: 'true' });
			edges.push({ id: `f${index}`, from: `c${index}`, to: 'catch', when: 'false' });
			if (index < 5) edges.push({ id: `x${index}`, from: `c${index}`, to: 'catch', when: 'failure' });
		}
		nodes.push({ id: 'end', type: 'notify', config: { title: 'End' }, position: at }, { id: 'catch', type: 'notify', config: { title: 'Caught' }, position: at });
		const full = parsed({ schema: WORKFLOW_SCHEMA, name: 'Full', inputs: [], nodes, edges, defaults: { any: { failure: 'catch' } } });
		expect(full.edges).toHaveLength(WORKFLOW_LIMITS.edges);
		expect(effectiveEdges(full).length).toBeGreaterThan(WORKFLOW_LIMITS.edges);
	});
});

describe('[TC-PDFLOW-096] which default a step inherits: its own edge, then its kind, then every step', () => {
	it('gives each open branch one edge, by precedence, never to itself, its own successors, a trigger, a clean-up or a hand-over', () => {
		const definition = parsed(issueFlow(DEFAULTS));
		expect(inherited(definition)).toEqual([
			'pick:failure>person/any',
			'prompt:failure>person/any',
			'wait:failure>person/any',
			'wait:waiting>ask/kind',
			'check:failure>person/any',
			'check:false>person/kind',
			'done:failure>person/any',
			'ask:failure>person/any',
			// Not the trigger, and not the hand-over: it ends the path.
		]);
		expect(effectiveEdges(definition).find((edge) => edge.from === 'wait' && edge.when === 'waiting')).toEqual({ id: 'default:wait:waiting', from: 'wait', to: 'ask', when: 'waiting' });

		// The step's own edge wins; onError: continue takes no failure default.
		const own = issueFlow(DEFAULTS);
		own.edges.push({ id: 'e7', from: 'prompt', to: 'ask', when: 'failure' });
		(own.nodes[1] as { onError?: string }).onError = 'continue';
		expect(inherited(parsed(own)).filter((line) => line.startsWith('prompt:') || line.startsWith('pick:'))).toEqual([]);

		// A kind's default that cannot apply here falls through to the one for every step.
		// `done` cannot fail into itself; neither it nor `ask` into `prompt`, which leads to both.
		const through = parsed(issueFlow({ any: { failure: 'person' }, kinds: { notify: { failure: 'done' }, 'agent.wait': { waiting: 'ask' } } }));
		expect(inherited(through).filter((line) => line.startsWith('done:') || line.startsWith('ask:'))).toEqual(['done:failure>person/any', 'ask:failure>done/kind']);
		const back = parsed(issueFlow({ any: { failure: 'person' }, kinds: { notify: { failure: 'prompt' } } }, true));
		expect(inherited(back).filter((line) => line.startsWith('ask:') || line.startsWith('done:'))).toEqual(['done:failure>person/any', 'ask:failure>person/any']);
	});

	it('changes nothing for a definition without defaults: the same edges, the same frontier', () => {
		const plain = parsed(issueFlow(undefined, true));
		expect('defaults' in plain).toBe(false);
		// The very array: every runtime function reads the graph through effectiveEdges.
		expect(effectiveEdges(plain)).toBe(plain.edges);
		expect(inheritedEdges(plain)).toEqual([]);
		const states = new Map<string, StepState>([
			['start', { phase: 'succeeded' }],
			['pick', { phase: 'succeeded' }],
			['prompt', { phase: 'succeeded' }],
			['wait', { phase: 'succeeded' }],
			['check', { phase: 'failed' }],
		]);
		expect(workflowFrontier(plain, states)).toEqual({ ready: [], dead: ['ask', 'done', 'person'], unhandled: ['check'], complete: true });
	});

	it('runs a default as it runs the same edge drawn', () => {
		const drawn = parsed(issueFlow(undefined, true));
		const inheriting = parsed(issueFlow({ any: { failure: 'person' }, kinds: { 'agent.wait': { waiting: 'ask' } } }));
		const cases: Array<Array<[string, StepState]>> = [
			[['start', { phase: 'succeeded' }], ['pick', { phase: 'succeeded' }], ['prompt', { phase: 'failed' }]],
			[['start', { phase: 'succeeded' }], ['pick', { phase: 'succeeded' }], ['prompt', { phase: 'succeeded' }], ['wait', { phase: 'succeeded', branch: 'waiting' }]],
		];
		for (const states of cases) {
			const map = new Map(states);
			expect(workflowFrontier(inheriting, map).ready).toEqual(workflowFrontier(drawn, map).ready);
			expect(followedEdges(inheriting, map).map((edge) => [edge.from, edge.to, edge.when])).toEqual(followedEdges(drawn, map).map((edge) => [edge.from, edge.to, edge.when]));
		}
	});
});

describe('[TC-PDFLOW-097] a run takes a default exactly as a drawn edge', () => {
	const definition = parsed(issueFlow(DEFAULTS));
	const node = (id: string) => definition.nodes.find((candidate) => candidate.id === id)!;

	it('follows an inherited failure instead of failing the run, and a wait has the waiting branch it inherits', () => {
		const states = new Map<string, StepState>([
			['start', { phase: 'succeeded' }],
			['pick', { phase: 'succeeded' }],
			['prompt', { phase: 'failed' }],
		]);
		const frontier = workflowFrontier(definition, states);
		expect(frontier.unhandled).toEqual([]);
		expect(frontier.ready).toEqual(['person']);
		expect(takenEdges(definition, node('prompt'), { phase: 'failed' })).toEqual({ edges: ['default:prompt:failure'], unhandled: false });
		expect(followedEdges(definition, states).map((edge) => edge.id)).toEqual(['e1', 'e2', 'default:prompt:failure']);

		expect(hasBranchEdge(definition, node('wait'), 'waiting')).toBe(true);
		expect(hasBranchEdge(definition, node('wait'), 'interrupted')).toBe(false);
		expect(hasBranchEdge({ nodes: definition.nodes, edges: definition.edges }, node('wait'), 'waiting')).toBe(false);

		// A check that comes out false goes to the hand-over; true still takes its own edge.
		expect(takenEdges(definition, node('check'), { phase: 'succeeded', branch: 'false' }).edges).toEqual(['default:check:false']);
		expect(takenEdges(definition, node('check'), { phase: 'succeeded', branch: 'true' }).edges).toEqual(['e5']);
	});

	it('finds the session and plans a continue over the same graph', () => {
		expect(sessionNodeOf(definition, node('person'))).toBe('pick');
		const steps = [
			{ nodeId: 'start', status: 'succeeded', output: {} },
			{ nodeId: 'pick', status: 'succeeded', output: { hostId: 'h', sessionKey: '$1', leaseId: 'l1', sessionName: 'w1' } },
			{ nodeId: 'prompt', status: 'failed', output: null },
			{ nodeId: 'person', status: 'succeeded', output: { message: 'Over to you after $1' } },
		];
		const plan = planRunContinue(definition, { steps, inputs: {}, trigger: null }, 'prompt');
		expect(plan).toMatchObject({ ok: true, carried: ['pick'], runs: ['prompt', 'wait', 'check', 'done', 'person', 'ask'] });
	});
});
