/**
 * A definition at its limits: what is accepted and refused, and that checking and tracing it grows with its size and not with
 * the cube of it. The check runs in the server on every save and in the editor on every change, so both wait for it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ancestorsOf, effectiveEdges, graphOrder, parseWorkflow, sessionNodeOf, traceWorkflow, WORKFLOW_LIMITS, WORKFLOW_SCHEMA, type TraceGiven, type WorkflowDefinition, type WorkflowGraph, type WorkflowNode } from '../src/index.js';

type Raw = Record<string, unknown>;
const at = { x: 0, y: 0 };
const edge = (from: string, to: string, when = 'success'): Raw => ({ id: `${from}-${to}-${when}`, from, to, when });

/**
 * `count` nodes in one long run, of the kinds whose checks ask most of the graph: prompts on the one session, conditions that
 * read a step far behind them, commands on the session's host, and checks of what the run changed. Every step's failure and
 * wait goes to one step, by lines or by the workflow's defaults.
 */
function large(count: number, by: 'lines' | 'defaults'): Raw {
	const nodes: Raw[] = [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
		{ id: 'person', type: 'handoff', config: { message: 'Stopped' }, position: at },
	];
	const edges: Raw[] = [edge('start', 'pick')];
	if (by === 'lines') edges.push(edge('pick', 'person', 'failure'));
	const steps = count - nodes.length;
	for (let i = 0; i < steps; i++) {
		const id = `s${i}`;
		const back = i < 4 ? 'pick' : `s${Math.floor(i / 4) * 2}`;
		const kinds: Raw[] = [
			{ type: 'agent.prompt', config: { text: `Go on with {{ nodes.${back}.output.value }}` } },
			{ type: 'condition', config: { left: `{{ nodes.${back}.output.value }}`, op: 'exists' } },
			{ type: 'host.exec', config: { command: 'true', args: [`{{ nodes.${back}.output.value }}`] } },
			{ type: 'session.check', config: { rules: [{ id: 'mine', kind: 'git', test: 'clean', scope: 'run' }] } },
		];
		nodes.push({ id, position: at, ...kinds[i % 4] });
		edges.push(edge(i === 0 ? 'pick' : `s${i - 1}`, id, i % 4 === 2 ? 'true' : 'success'));
		if (by === 'lines') edges.push(edge(id, 'person', 'failure'));
	}
	return { schema: WORKFLOW_SCHEMA, name: 'Large', inputs: [], nodes, edges, ...(by === 'defaults' ? { defaults: { any: { failure: 'person' } } } : {}) };
}

function parsed(raw: Raw): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues.slice(0, 5)));
	return result.definition;
}

function refused(raw: Raw): Array<{ path: string; code: string; over?: unknown; message: string }> {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues.filter((issue) => issue.over !== undefined).map(({ path, code, over, message }) => ({ path, code, over, message }));
}

describe('[TC-PDAUTO-682] a definition holds 200 nodes, 400 edges and 4,000 characters of description', () => {
	it('is accepted at each limit, and one past it is refused with how many there are', () => {
		expect(WORKFLOW_LIMITS).toMatchObject({ nodes: 200, edges: 400, description: 4_000 });
		expect(parsed(large(200, 'defaults')).nodes).toHaveLength(200);
		expect(refused(large(214, 'defaults'))[0]).toEqual({ path: 'nodes', code: 'TOO_MANY_NODES', over: { count: 214, limit: 200 }, message: 'A workflow has at most 200 nodes; this one has 214, 14 too many' });
		expect(refused(large(201, 'defaults')).map((issue) => issue.code)).toEqual(['TOO_MANY_NODES']);

		// 200 nodes with two lines each: one more than the limit, and then exactly the limit.
		const full = large(200, 'lines');
		const lines = full.edges as Raw[];
		for (let i = 0; lines.length < 401; i++) lines.push(edge(`s${i * 4 + 1}`, 'person', 'false'));
		expect(refused(full)).toEqual([{ path: 'edges', code: 'TOO_MANY_EDGES', over: { count: 401, limit: 400 }, message: 'A workflow has at most 400 edges; this one has 401, 1 too many' }]);
		lines.pop();
		expect(parsed(full).edges).toHaveLength(400);

		const told = { ...large(10, 'defaults'), description: 'x'.repeat(4_000) };
		expect(parsed(told).description).toHaveLength(4_000);
		expect(refused({ ...told, description: 'x'.repeat(4_003) })).toEqual([{ path: 'description', code: 'DESCRIPTION_TOO_LONG', over: { count: 4_003, limit: 4_000 }, message: 'A workflow has at most 4000 characters of description; this one has 4003, 3 too many' }]);
	});

	it('is the same number in the documentation and in what MCP tells a caller', () => {
		const said = `${WORKFLOW_LIMITS.nodes} nodes`;
		const text = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
		const limits = /^Limits: [\s\S]*?\n\n/m.exec(text('../../../docs/WORKFLOWS.md'))?.[0] ?? '';
		const tool = /A document holds at most [^.]*\./.exec(text('../../mcp/src/server.ts'))?.[0] ?? '';
		for (const place of [limits, tool]) {
			expect(place).toContain(said);
			expect(place).toContain(`${WORKFLOW_LIMITS.edges} edges`);
			expect(place).toContain(`${WORKFLOW_LIMITS.description.toLocaleString('en-US')} characters`);
		}
	});
});

/**
 * How many array elements `run` is handed, by the array methods and by `for … of`. ⚠ COUNTED, NOT TIMED: the count is the same on
 * a slow machine and a busy one, and a look at the whole graph for every step shows in it at once.
 */
function looked(run: () => void): number {
	const proto = Array.prototype as unknown as Record<PropertyKey, (this: unknown[], ...args: unknown[]) => unknown>;
	const names: PropertyKey[] = ['filter', 'find', 'findIndex', 'some', 'every', 'map', 'flatMap', 'forEach', 'indexOf', 'includes', Symbol.iterator];
	const own: Array<(this: unknown[], ...args: unknown[]) => unknown> = [];
	for (let i = 0; i < names.length; i++) own[i] = proto[names[i]!]!;
	let count = 0;
	for (let i = 0; i < names.length; i++) {
		const real = own[i]!;
		proto[names[i]!] = function (...args) {
			count += this.length;
			return real.apply(this, args);
		};
	}
	try {
		run();
	} finally {
		for (let i = 0; i < names.length; i++) proto[names[i]!] = own[i]!;
	}
	return count;
}

const MOST = WORKFLOW_LIMITS.nodes;
// At 200 nodes both operations read the default 198 times. Rebuilding the graph for every
// query or visit raised that to 39,798 for ancestors and 79,200 for the trace.
const MAX_DEFAULT_READS = 3 * MOST;

function successfulSteps(definition: WorkflowDefinition): TraceGiven[] {
	return definition.nodes.flatMap((node) => {
		if (node.type === 'trigger.manual' || node.type === 'handoff') return [];
		const branch = node.type === 'condition' ? 'true' : node.type === 'session.check' ? 'pass' : 'success';
		return [{ nodeId: node.id, branch, output: { value: 'x' } }];
	});
}

// Expanding defaults reads the failure target once per eligible step. Rebuilding the graph at each
// step makes that count quadratic, which can hide in the total work of a check or trace.
function countedDefaults(): { definition: WorkflowDefinition; reads: () => number } {
	const definition = parsed(large(MOST, 'defaults'));
	const defaults = definition.defaults?.any;
	if (!defaults?.failure) throw new Error('Expected a default failure target');
	const target = defaults.failure;
	let reads = 0;
	Object.defineProperty(defaults, 'failure', {
		get(): string {
			reads++;
			return target;
		},
	});
	return { definition, reads: () => reads };
}

describe('[TC-PDAUTO-683] checking and tracing a definition at its limit is within the time there is', () => {
	it('shares the incoming edges across ancestor queries for all steps', () => {
		const { definition, reads } = countedDefaults();
		const order = graphOrder(definition);
		const afterStart = definition.nodes.filter((node) => order.ancestors(node.id).has('start'));
		expect(afterStart).toHaveLength(MOST - 1);
		expect(reads()).toBeLessThan(MAX_DEFAULT_READS);
	});

	it('shares the default edges across trace visits and follows one at the last step', () => {
		const { definition, reads } = countedDefaults();
		const given = successfulSteps(definition);
		given.at(-1)!.branch = 'failure';
		const trace = traceWorkflow({ definition, given });
		expect(trace.visits).toHaveLength(MOST);
		expect(trace.end).toMatchObject({ kind: 'handed-over', nodeId: 'person' });
		expect(reads()).toBeLessThan(MAX_DEFAULT_READS);
	});

	for (const by of ['lines', 'defaults'] as const) {
		it(`the check of twice the nodes looks at about four times as much, not eight (${by})`, () => {
			const work = [MOST / 2, MOST].map((count) => {
				const raw = large(count, by);
				return looked(() => parseWorkflow(raw));
			});
			// Measured: 2.7 and 3.4 times. Before the graph was read once for all nodes it was 8 times.
			expect(work[1]! / work[0]!).toBeLessThan(5);
			expect(work[1]!).toBeLessThan(CHECK_WORK);
		});

		it(`the trace of a run through every node there may be ends where the run does, not at its time limit (${by})`, () => {
			const definition = parsed(large(MOST, by));
			const given = successfulSteps(definition);
			let result: ReturnType<typeof traceWorkflow> | null = null;
			const work = looked(() => {
				result = traceWorkflow({ definition, given });
			});
			expect(result!.end.kind).toBe('succeeded');
			expect(result!.visits).toHaveLength(MOST - 1);
			expect(work).toBeLessThan(TRACE_WORK);
		});
	}

	/** Comes before `nodeId`, worked out the long way round: follow every edge backwards until nothing is added. */
	function before(graph: WorkflowGraph, nodeId: string): Set<string> {
		const repeats = new Set(graph.nodes.filter((node) => node.type === 'repeat').map((node) => node.id));
		const groupOf = (id: string): string | undefined => graph.nodes.find((node) => node.id === id)?.group;
		const pairs = effectiveEdges(graph).filter((line) => !(groupOf(line.from) === line.to && repeats.has(line.to))).map((line) => [line.from, line.to] as const);
		for (const group of repeats) {
			const inside = graph.nodes.filter((node) => node.group === group).map((node) => node.id);
			const first = inside.filter((id) => !pairs.some(([from, to]) => to === id && inside.includes(from)));
			if (first.length === 1) pairs.push([group, first[0]!]);
		}
		const found = new Set<string>();
		for (let grew = true; grew; ) {
			grew = false;
			for (const [from, to] of pairs) {
				if ((to === nodeId || found.has(to)) && !found.has(from)) {
					found.add(from);
					grew = true;
				}
			}
		}
		// Whatever comes after a repeat group comes after all of it.
		for (const group of repeats) if (found.has(group) && groupOf(nodeId) !== group) for (const node of graph.nodes) if (node.group === group) found.add(node.id);
		return found;
	}

	it('what comes before a step is what following every edge backwards finds, on graphs with loops, groups, defaults and edges to nowhere', () => {
		for (let seed = 1; seed <= 150; seed++) {
			let state = seed * 2_654_435_761;
			const random = (below: number): number => {
				state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 1_013_904_223) | 0;
				return Math.abs(state) % below;
			};
			const ids = Array.from({ length: 6 + random(14) }, (_, i) => `n${i}`);
			const nodes = ids.map((id, i): WorkflowNode => ({ id, type: i === 0 ? 'trigger.manual' : i % 7 === 3 ? 'repeat' : i % 5 === 1 ? 'session.pick' : 'condition', config: {}, position: at }) as WorkflowNode);
			for (const node of nodes) {
				const group = nodes[random(nodes.length)]!;
				if (group.type === 'repeat' && node.type !== 'repeat' && node.type !== 'trigger.manual') node.group = group.id;
			}
			const edges = Array.from({ length: ids.length + random(ids.length) }, (_, i) => ({ id: `e${i}`, from: ids[random(ids.length)]!, to: random(12) === 0 ? 'nowhere' : ids[random(ids.length)]!, when: ['success', 'failure', 'true', 'false'][random(4)]! }));
			const graph: WorkflowGraph = { nodes, edges, defaults: { any: { failure: ids[random(ids.length)]! } } };
			const order = graphOrder(graph);
			for (const node of nodes) {
				const expected = [...before(graph, node.id)].sort();
				expect({ seed, node: node.id, found: [...ancestorsOf(graph, node.id)].sort() }).toEqual({ seed, node: node.id, found: expected });
				expect([...order.ancestors(node.id)].sort()).toEqual(expected);
				const picks = nodes.filter((pick) => pick.type === 'session.pick' && expected.includes(pick.id));
				expect(sessionNodeOf(graph, node)).toBe(picks.length === 1 ? picks[0]!.id : null);
				expect(order.sessionNode(node)).toBe(picks.length === 1 ? picks[0]!.id : null);
			}
		}
	});

	it('a definition changed in place is read as it is now', () => {
		const definition = parsed(large(12, 'defaults'));
		expect(ancestorsOf(definition, 's4').has('s2')).toBe(true);
		expect(sessionNodeOf(definition, definition.nodes.find((node) => node.id === 's4')!)).toBe('pick');
		definition.edges = definition.edges.filter((line) => line.to !== 's3');
		expect(ancestorsOf(definition, 's4')).toEqual(new Set(['s3']));
		expect(sessionNodeOf(definition, definition.nodes.find((node) => node.id === 's4')!)).toBeNull();
		definition.edges.push({ id: 'again', from: 's2', to: 's3', when: 'success' });
		expect(ancestorsOf(definition, 's4').has('pick')).toBe(true);
	});
});

/**
 * Elements looked at for 200 nodes, about three times what was measured: at most 228,225 for a check and 1,119,835 for a trace.
 * Before the graph was read once for all nodes they were 45 million, and 32 to 49 million.
 */
const CHECK_WORK = 700_000;
const TRACE_WORK = 3_500_000;
