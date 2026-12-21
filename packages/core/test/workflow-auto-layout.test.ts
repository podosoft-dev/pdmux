import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crowdedCards, FRAME_HEADER, frameBox, layoutPositions, mainPath, NODE_HEIGHT, NODE_WIDTH, parseWorkflow, ROW_GAP, WORKFLOW_LIMITS, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

type Raw = { schema: string; name: string; inputs: unknown[]; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; [key: string]: unknown };

/** start -> pick -> release, and a notice on pick's failure. Positions as given, or none. */
function chain(positions: Array<{ x: number; y: number } | undefined> = [undefined, undefined, undefined, undefined], extra: Record<string, unknown> = {}): Raw {
	const nodes = [
		{ id: 'start', type: 'trigger.manual', config: {} },
		{ id: 'pick', type: 'session.pick', config: { want: 'shell' } },
		{ id: 'release', type: 'lease.release', config: {} },
		{ id: 'tell', type: 'notify', config: { title: 'Failed' } },
	];
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Chain',
		inputs: [],
		nodes: nodes.map((node, index) => (positions[index] ? { ...node, position: positions[index] } : node)),
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'release', when: 'success' },
			{ id: 'e3', from: 'pick', to: 'tell', when: 'failure' },
		],
		...extra,
	};
}

const parsed = (raw: unknown): WorkflowDefinition => {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
};

const far = [{ x: 900, y: 40 }, { x: -50, y: 7 }, { x: 3, y: 3 }, { x: 4, y: 4 }];

describe('[TC-PDFLOW-276] positions are optional: none, all, auto, or refused', () => {
	it('keeps the given positions as they are when every node has one and there is no layout key', () => {
		const definition = parsed(chain(far));
		expect(definition.nodes.map((node) => node.position)).toEqual(far);
		expect('layout' in definition).toBe(false);
	});

	it('places every node when none has a position, adds no layout key, and then keeps what a person moves', () => {
		const definition = parsed(chain());
		expect('layout' in definition).toBe(false);
		expect(definition.nodes.map((node) => node.position)).toEqual(
			[...layoutPositions({ ...definition, nodes: definition.nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })) }).values()],
		);
		expect(new Set(definition.nodes.map((node) => `${node.position.x},${node.position.y}`)).size).toBe(4);
		// Moved by a person and saved again: no `layout`, so the move stays.
		const moved = { ...definition, nodes: definition.nodes.map((node) => (node.id === 'tell' ? { ...node, position: { x: 777, y: 5 } } : node)) };
		expect(parsed(moved).nodes.find((node) => node.id === 'tell')?.position).toEqual({ x: 777, y: 5 });
	});

	it('places every node again on every parse under layout auto, ignoring the positions it was given, and keeps the key', () => {
		const definition = parsed(chain(far, { layout: 'auto' }));
		expect(definition.layout).toBe('auto');
		expect(definition.nodes.map((node) => node.position)).not.toEqual(far);
		const sameWithoutPositions = parsed(chain(undefined, { layout: 'auto' }));
		expect(definition.nodes.map((node) => node.position)).toEqual(sameWithoutPositions.nodes.map((node) => node.position));
		// Stable: parse the parsed definition again, and an export of it again.
		expect(parsed(definition).nodes).toEqual(definition.nodes);
		expect(parsed(JSON.parse(JSON.stringify(definition)))).toEqual(definition);
	});

	it('refuses some positions and not others, with an issue on each node that lacks one and the three ways out', () => {
		const result = parseWorkflow(chain([{ x: 0, y: 0 }, undefined, { x: 5, y: 5 }, undefined]));
		expect(result.ok).toBe(false);
		const issues = result.ok ? [] : result.issues;
		expect(issues.map((issue) => [issue.path, issue.code, issue.nodeId])).toEqual([
			['nodes[1].position', 'POSITION_MISSING', 'pick'],
			['nodes[3].position', 'POSITION_MISSING', 'tell'],
		]);
		expect(issues[0]?.message).toContain('give every node a position, give none, or set layout to "auto"');
	});

	it('accepts the same mixed definition under layout auto, and refuses any other layout value', () => {
		expect(parseWorkflow(chain([{ x: 0, y: 0 }, undefined, undefined, undefined], { layout: 'auto' })).ok).toBe(true);
		for (const layout of ['manual', true, null, 1]) {
			const result = parseWorkflow(chain(far, { layout }));
			expect(result.ok ? [] : result.issues.map((issue) => issue.path)).toEqual(['layout']);
		}
	});

	it('still refuses a position that is not { x, y }', () => {
		const raw = chain(far);
		raw.nodes[0]!.position = { x: 'a', y: 1 };
		const result = parseWorkflow(raw);
		expect(result.ok ? [] : result.issues.map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
	});

	it('keeps a repeat group around its steps after automatic placement', () => {
		const definition = parsed({
			schema: WORKFLOW_SCHEMA,
			name: 'Repeat',
			inputs: [],
			layout: 'auto',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {} },
				{ id: 'review', type: 'repeat', config: { max: 3 } },
				{ id: 'check', type: 'approval', group: 'review', config: { title: 'Good?', options: [{ id: 'ok', label: 'OK' }, { id: 'again', label: 'Again' }] } },
				{ id: 'fix', type: 'notify', group: 'review', config: { title: 'Fix' } },
				{ id: 'person', type: 'handoff', config: { message: 'Look at it' } },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'review', when: 'success' },
				{ id: 'e2', from: 'check', to: 'fix', when: 'again' },
				{ id: 'e3', from: 'fix', to: 'review', when: 'success' },
				{ id: 'e4', from: 'review', to: 'person', when: 'exhausted' },
			],
		});
		const at = new Map(definition.nodes.map((node) => [node.id, node.position] as const));
		const frame = frameBox(definition, definition.nodes.find((node) => node.id === 'review')!);
		// Every step is inside the frame, the group's own node is at its corner, and the card after the group is below it.
		for (const id of ['check', 'fix']) {
			const step = at.get(id)!;
			expect(step.x).toBeGreaterThanOrEqual(frame.x);
			expect(step.y).toBeGreaterThanOrEqual(frame.y + FRAME_HEADER);
			expect(step.x + NODE_WIDTH).toBeLessThanOrEqual(frame.x + frame.width);
			expect(step.y + NODE_HEIGHT).toBeLessThanOrEqual(frame.y + frame.height);
		}
		expect(at.get('review')).toEqual({ x: frame.x, y: frame.y });
		expect(at.get('person')!.y).toBeGreaterThanOrEqual(frame.y + frame.height);
		expect(crowdedCards(definition)).toEqual([]);
	});

	it('[TC-PDFLOW-293] a frame holds its steps by design: that is no crowd, and only the steps of one level are compared', () => {
		const definition = parsed({
			schema: WORKFLOW_SCHEMA,
			name: 'Frames',
			inputs: [],
			layout: 'auto',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {} },
				{ id: 'review', type: 'repeat', config: { max: 3 } },
				{ id: 'check', type: 'notify', group: 'review', config: { title: 'Check' } },
				{ id: 'fix', type: 'notify', group: 'review', config: { title: 'Fix' } },
				{ id: 'tell', type: 'notify', config: { title: 'Tell' } },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'review', when: 'success' },
				{ id: 'e2', from: 'check', to: 'fix', when: 'success' },
				{ id: 'e3', from: 'review', to: 'tell', when: 'success' },
			],
		});
		const at = (id: string, other: string): Pick<WorkflowDefinition, 'nodes'> => {
			const position = definition.nodes.find((node) => node.id === other)!.position;
			return { nodes: definition.nodes.map((node) => (node.id === id ? { ...node, position } : node)) };
		};
		const step = definition.nodes.find((node) => node.id === 'check')!;
		const frame = frameBox(definition, definition.nodes.find((node) => node.id === 'review')!);
		expect(step.position.x >= frame.x && step.position.y >= frame.y && step.position.y + NODE_HEIGHT <= frame.y + frame.height).toBe(true);
		expect(crowdedCards(definition)).toEqual([]);
		// Two steps of one level on one place are a crowd, inside the frame and outside it.
		expect(crowdedCards(at('fix', 'check'))).toEqual(['check', 'fix']);
		expect(crowdedCards(at('start', 'tell'))).toEqual(['start', 'tell']);
		// A card outside on a step inside meets the frame, its own level, and never the step.
		expect(crowdedCards(at('tell', 'check'))).toEqual(['review', 'tell']);
	});
});

describe('[TC-PDFLOW-277] an edge states the main path with main: true', () => {
	const withMain = (edges: Array<Record<string, unknown>>): Raw => ({ ...chain(far), edges });
	const codes = (raw: Raw): string[] => {
		const result = parseWorkflow(raw);
		return result.ok ? [] : result.issues.map((issue) => `${issue.code} ${issue.path}`);
	};

	it('keeps main on the edge it is given on', () => {
		const definition = parsed(withMain([
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'release', when: 'success', main: true },
			{ id: 'e3', from: 'pick', to: 'tell', when: 'failure' },
		]));
		expect(definition.edges.map((edge) => edge.main)).toEqual([undefined, true, undefined]);
	});

	it('refuses main on a failure edge, main twice from one node, and a value other than true', () => {
		const edges = (...extra: Array<Record<string, unknown>>): Array<Record<string, unknown>> => [{ id: 'e1', from: 'start', to: 'pick', when: 'success' }, ...extra];
		expect(codes(withMain(edges({ id: 'e2', from: 'pick', to: 'release', when: 'success' }, { id: 'e3', from: 'pick', to: 'tell', when: 'failure', main: true })))).toEqual(['EDGE_MAIN_ON_FAILURE edges[2].main']);
		expect(codes(withMain(edges(
			{ id: 'e2', from: 'pick', to: 'release', when: 'success', main: true },
			{ id: 'e3', from: 'pick', to: 'tell', when: 'failure' },
			{ id: 'e4', from: 'start', to: 'tell', when: 'success', main: true },
			{ id: 'e5', from: 'start', to: 'release', when: 'success', main: true },
		)))).toEqual(['EDGE_MAIN_TWICE edges[4].main']);
		for (const main of [false, 'yes', 1]) {
			expect(codes(withMain(edges({ id: 'e2', from: 'pick', to: 'release', when: 'success', main }, { id: 'e3', from: 'pick', to: 'tell', when: 'failure' })))).toEqual(['FIELD_INVALID edges[1].main']);
		}
	});
});

type Node = Record<string, unknown>;
type Edge = Record<string, unknown>;

const flowOf = (nodes: Node[], edges: Edge[], extra: Record<string, unknown> = {}): WorkflowDefinition =>
	parsed({ schema: WORKFLOW_SCHEMA, name: 'Generated', inputs: [], layout: 'auto', nodes, edges, ...extra });

const test = (id: string): Node => ({ id, type: 'condition', config: { left: '{{ nodes.start.output }}', op: 'exists' } });
const step = (id: string): Node => ({ id, type: 'notify', config: { title: id } });
const link = (from: string, to: string, when = 'success'): Edge => ({ id: `${from}-${to}-${when}`, from, to, when });

/** The most nodes on any path from the trigger, counted by dynamic programming over the graph as written. */
function longestPath(definition: WorkflowDefinition): number {
	const out = new Map<string, string[]>();
	for (const edge of definition.edges) out.set(edge.from, [...(out.get(edge.from) ?? []), edge.to]);
	const memo = new Map<string, number>();
	const length = (id: string): number => {
		const known = memo.get(id);
		if (known !== undefined) return known;
		const value = 1 + Math.max(0, ...(out.get(id) ?? []).map(length));
		memo.set(id, value);
		return value;
	};
	return length('start');
}

/** `count` tests in a row; each `true` side goes to a handler, each `false` side to the next test. */
function conditionChain(count: number, handler: 'own' | 'shared' | 'shared-two'): WorkflowDefinition {
	const nodes: Node[] = [{ id: 'start', type: 'trigger.manual', config: {} }, ...Array.from({ length: count }, (_, i) => test(`c${i + 1}`)), step('done')];
	const edges: Edge[] = [link('start', 'c1')];
	if (handler === 'shared') nodes.push(step('blocked'));
	if (handler === 'shared-two') nodes.push(step('blocked'), step('blocked2'));
	if (handler === 'shared-two') edges.push(link('blocked', 'blocked2'));
	for (let i = 1; i <= count; i++) {
		if (handler === 'own') {
			nodes.push(step(`h${i}`));
			edges.push(link(`c${i}`, `h${i}`, 'true'));
		} else {
			edges.push(link(`c${i}`, 'blocked', 'true'));
		}
		edges.push(link(`c${i}`, i === count ? 'done' : `c${i + 1}`, 'false'));
	}
	return flowOf(nodes, edges);
}

describe('[TC-PDFLOW-278] the main path follows the longest way out of a condition and the edge that says main', () => {
	// Two sizes are enough for the rule: one handler per test makes 48 tests 98 nodes, a shared one 78 tests about 80.
	for (const [handler, count] of [['own', 48], ['shared', 78], ['shared-two', 78]] as const) {
		it(`stands a chain of ${count} conditions with ${handler === 'own' ? 'a one-step handler each' : handler === 'shared' ? 'one shared handler' : 'a shared handler of two steps'} in a column as long as its longest path`, () => {
			const definition = conditionChain(count, handler);
			const main = mainPath(definition);
			expect(main.length).toBe(longestPath(definition));
			expect(main.length).toBe(count + 2 + (handler === 'shared-two' ? 1 : 0));
			expect(main.slice(1, count + 1)).toEqual(Array.from({ length: count }, (_, i) => `c${i + 1}`));
			// And the cards stand there: the main column is one x, one row after another.
			const at = new Map(definition.nodes.map((node) => [node.id, node.position] as const));
			expect(new Set(main.map((id) => at.get(id)!.x)).size).toBe(1);
			expect(main.map((id) => at.get(id)!.y)).toEqual(main.map((_, row) => row * (NODE_HEIGHT + ROW_GAP)));
		});
	}

	it('keeps a longer detour that comes back in the main column, and says so', () => {
		const definition = flowOf(
			[{ id: 'start', type: 'trigger.manual', config: {} }, test('c'), step('extra'), step('target')],
			[link('start', 'c'), link('c', 'target', 'true'), link('c', 'extra', 'false'), link('extra', 'target')],
		);
		expect(mainPath(definition)).toEqual(['start', 'c', 'extra', 'target']);
	});

	it('takes true when both sides of a condition lead equally far', () => {
		const definition = flowOf(
			[{ id: 'start', type: 'trigger.manual', config: {} }, test('c'), step('no'), step('yes')],
			[link('start', 'c'), link('c', 'no', 'false'), link('c', 'yes', 'true')],
		);
		expect(mainPath(definition)).toEqual(['start', 'c', 'yes']);
	});

	it('keeps the first own branch as the go-ahead at every other node: a wait keeps idle over the longer waiting detour', () => {
		const definition = flowOf(
			[{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'pick', type: 'session.pick', config: { want: 'shell' } }, { id: 'wait', type: 'agent.wait', config: { session: 'pick' } }, { id: 'asked', type: 'approval', config: { title: 'Go on?', options: [{ id: 'continue', label: 'Continue' }, { id: 'stop', label: 'Stop' }] } }, step('verify')],
			[link('start', 'pick'), link('pick', 'wait'), link('wait', 'verify', 'idle'), link('wait', 'asked', 'waiting'), link('asked', 'verify', 'continue')],
		);
		expect(mainPath(definition)).toEqual(['start', 'pick', 'wait', 'verify']);
	});

	it('weighs success and a first own branch the same: the one that leads further wins, a tie goes to the edge written first', () => {
		const nodes = [{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'pick', type: 'session.pick', config: { want: 'shell' } }, { id: 'wait', type: 'agent.wait', config: { session: 'pick' } }, step('next'), step('long'), step('long2')];
		const base = [link('start', 'pick'), link('pick', 'wait')];
		// The branch `idle` continues for two more cards; `success` leads to one: the branch wins, as it did before.
		expect(mainPath(flowOf(nodes, [...base, link('wait', 'next', 'success'), link('wait', 'long', 'idle'), link('long', 'long2')]))).toEqual(['start', 'pick', 'wait', 'long', 'long2']);
		// The other way round, and written the other way round: still the longer one.
		expect(mainPath(flowOf(nodes, [...base, link('wait', 'long', 'idle'), link('long', 'long2'), link('wait', 'next', 'success')]))).toEqual(['start', 'pick', 'wait', 'long', 'long2']);
		expect(mainPath(flowOf(nodes, [...base, link('wait', 'next', 'idle'), link('wait', 'long', 'success'), link('long', 'long2')]))).toEqual(['start', 'pick', 'wait', 'long', 'long2']);
		// Equally far: the edge written first.
		expect(mainPath(flowOf(nodes.slice(0, 5), [...base, link('wait', 'next', 'success'), link('wait', 'long', 'idle')]))).toEqual(['start', 'pick', 'wait', 'next']);
		expect(mainPath(flowOf(nodes.slice(0, 5), [...base, link('wait', 'long', 'idle'), link('wait', 'next', 'success')]))).toEqual(['start', 'pick', 'wait', 'long']);
	});

	it('follows the edge marked main before everything, a longer side of a condition included', () => {
		const nodes = [{ id: 'start', type: 'trigger.manual', config: {} }, test('c'), step('short'), step('long'), step('long2')];
		const conditionOnly = flowOf(nodes, [link('start', 'c'), { ...link('c', 'short', 'false'), main: true }, link('c', 'long', 'true'), link('long', 'long2')]);
		expect(mainPath(conditionOnly)).toEqual(['start', 'c', 'short']);
		const unmarked = flowOf(nodes, [link('start', 'c'), link('c', 'short', 'false'), link('c', 'long', 'true'), link('long', 'long2')]);
		expect(mainPath(unmarked)).toEqual(['start', 'c', 'long', 'long2']);
	});

	it('never follows a failure while another edge leaves the node', () => {
		const definition = flowOf(
			[{ id: 'start', type: 'trigger.manual', config: {} }, step('a'), step('b'), step('c'), step('d')],
			[link('start', 'a'), link('a', 'b', 'failure'), link('b', 'c'), link('c', 'd'), link('a', 'd')],
		);
		expect(mainPath(definition)).toEqual(['start', 'a', 'd']);
	});
});

describe('[TC-PDFLOW-284] placing a definition at the node and edge limits is fast, and a draft with a cycle ends', () => {
	/** 200 nodes and 400 edges: a chain, a test at every third step with both sides leading on, and a failure line from every step into one card. */
	function atTheLimit(): WorkflowDefinition {
		const nodes: Node[] = [{ id: 'start', type: 'trigger.manual', config: {} }, step('blocked')];
		const edges: Edge[] = [link('start', 's1')];
		const steps = WORKFLOW_LIMITS.nodes - 2;
		for (let i = 1; i <= steps; i++) nodes.push(i % 3 === 0 ? test(`s${i}`) : step(`s${i}`));
		for (let i = 1; i <= steps; i++) {
			const node = nodes.find((candidate) => candidate.id === `s${i}`)!;
			const next = i === steps ? 'blocked' : `s${i + 1}`;
			if (node.type === 'condition') {
				edges.push(link(`s${i}`, next, 'true'), link(`s${i}`, i + 2 > steps ? 'blocked' : `s${i + 2}`, 'false'));
			} else {
				edges.push(link(`s${i}`, next));
			}
			if (i <= 134) edges.push(link(`s${i}`, 'blocked', 'failure'));
		}
		return parsed({ schema: WORKFLOW_SCHEMA, name: 'Limit', inputs: [], nodes: nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })), edges });
	}

	it('places 200 nodes and about 400 edges in well under a second', () => {
		const definition = atTheLimit();
		expect(definition.nodes.length).toBe(WORKFLOW_LIMITS.nodes);
		expect(definition.edges.length).toBeGreaterThan(WORKFLOW_LIMITS.edges - 10);
		expect(definition.edges.length).toBeLessThanOrEqual(WORKFLOW_LIMITS.edges);
		layoutPositions(definition);
		const started = performance.now();
		for (let round = 0; round < 5; round++) layoutPositions(definition);
		const each = (performance.now() - started) / 5;
		expect(each).toBeLessThan(250);
	});

	it('ends on a draft with a cycle, and on a node joined to nothing', () => {
		const definition: WorkflowDefinition = {
			schema: WORKFLOW_SCHEMA,
			name: 'Cycle',
			inputs: [],
			nodes: ['start', 'a', 'b', 'c', 'lone'].map((id) => ({ id, type: id === 'start' ? 'trigger.manual' : 'notify', config: { title: id }, position: { x: 0, y: 0 } })),
			edges: [{ id: 'e1', from: 'start', to: 'a', when: 'success' }, { id: 'e2', from: 'a', to: 'b', when: 'success' }, { id: 'e3', from: 'b', to: 'c', when: 'success' }, { id: 'e4', from: 'c', to: 'a', when: 'success' }],
		};
		expect(layoutPositions(definition).size).toBe(5);
		expect(mainPath(definition)).toEqual(['start', 'a', 'b', 'c']);
	});
});

describe('[TC-PDFLOW-286] the generated definition in docs/WORKFLOWS.md is one the parser accepts and places', () => {
	it('parses the example, with no position anywhere, into placed cards with the marked edge as the main path', () => {
		const text = readFileSync(new URL('../../../docs/WORKFLOWS.md', import.meta.url), 'utf8');
		const block = /<!-- generated-example -->\n```json\n([\s\S]*?)\n```/.exec(text)?.[1];
		expect(block).toBeDefined();
		const raw = JSON.parse(block ?? '{}') as Raw;
		expect(JSON.stringify(raw)).not.toContain('position');
		const definition = parsed(raw);
		expect(definition.layout).toBe('auto');
		expect(mainPath(definition)).toEqual(['start', 'pick', 'check', 'done']);
		expect(new Set(definition.nodes.map((node) => `${node.position.x},${node.position.y}`)).size).toBe(5);
	});
});
