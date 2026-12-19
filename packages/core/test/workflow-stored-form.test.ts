import { describe, expect, it } from 'vitest';
import { parseWorkflow, withoutPositions, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

/*
 * The stored form, as docs/WORKFLOWS.md §2.1 gives it to a script that compares a file in git with the
 * server: what was written comes back, but for the cases its table lists.
 */

const parse = (value: unknown): WorkflowDefinition => {
	const result = parseWorkflow(value);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
};

/** Every optional key the document has, with each one that has a default written out as that default. */
const full = {
	schema: WORKFLOW_SCHEMA,
	name: 'Deploy',
	description: '',
	inputs: [
		{ key: 'a', label: 'A', type: 'string', required: false },
		{ key: 'b', label: 'B', type: 'select', required: true, default: 'x', options: ['x', 'y'] },
		{ key: 'c', label: 'C', type: 'text' },
	],
	nodes: [
		{ id: 'start', type: 'trigger.manual', name: ' Start ', config: {} },
		{ id: 'loop', type: 'repeat', config: { max: 2 } },
		{ id: 'say', type: 'notify', group: 'loop', config: { title: ' {{ inputs.a }} ' }, timeoutMs: 5_000, retry: { attempts: 0, delayMs: 0 }, onError: 'stop' },
		{ id: 'end', type: 'handoff', config: { message: 'End', localized: { ko: { message: 'E' } } } },
	],
	edges: [
		{ id: 'e1', from: 'start', to: 'loop', when: 'success', main: true },
		{ id: 'e2', from: 'say', to: 'loop', when: 'success' },
	],
	concurrency: { maxRuns: 1, group: 'deploy', mode: 'exclusive', waitMinutes: 1440 },
	hostScope: { tags: [], hostIds: [] },
	allowBypass: false,
	requireStartApproval: false,
	onCancel: 'leave',
	pauseOn: ['failed', 'cancelled'],
	defaults: { any: { failure: 'end' }, kinds: { notify: { failure: 'end' } } },
};

describe('[TC-PDAUTO-513] required: false is kept as it was written', () => {
	it('and an input that says nothing about it stays so', () => {
		const inputs = parse(full).inputs;
		expect(inputs.map((input) => input.required)).toEqual([false, true, undefined]);
		expect('required' in inputs[2]!).toBe(false);
		// The text a save is compared by is the same after another round.
		expect(JSON.stringify(parse(JSON.parse(JSON.stringify(parse(full)))))).toBe(JSON.stringify(parse(full)));
	});
});

describe('[TC-PDAUTO-514] what is stored is what was written, but for the cases the documentation lists', () => {
	it('a document that writes out every optional key comes back whole, without positions', () => {
		expect(withoutPositions(parse(full))).toEqual(full);
	});

	it('omitting positions leaves out that key of each node and changes nothing in the definition it is given', () => {
		const definition = parse(full);
		const whole = JSON.stringify(definition);
		const bare = withoutPositions(definition);
		expect(bare.nodes.map((node) => 'position' in node)).toEqual([false, false, false, false]);
		expect({ ...bare, nodes: bare.nodes.map((node, index) => ({ ...node, position: definition.nodes[index]!.position })) }).toEqual(definition);
		expect(JSON.stringify(definition)).toBe(whole);
		// A setting of that name inside a config is not a card's place.
		const named = { nodes: [{ id: 'a', config: { position: 'top' }, position: { x: 1, y: 2 } }] };
		expect(withoutPositions(named)).toEqual({ nodes: [{ id: 'a', config: { position: 'top' } }] });
	});

	it('the listed cases: space around the name, lists and a config left out, defaults that name nothing', () => {
		const least = { schema: WORKFLOW_SCHEMA, nodes: [{ id: 'start', type: 'trigger.manual' }] };
		const stored = { schema: WORKFLOW_SCHEMA, name: 'Least', inputs: [], nodes: [{ id: 'start', type: 'trigger.manual', config: {} }], edges: [] };
		expect(withoutPositions(parse({ ...least, name: '  Least ' }))).toEqual(stored);
		expect(withoutPositions(parse({ ...least, name: 'Least', defaults: { any: {}, kinds: {} } }))).toEqual(stored);
		expect(withoutPositions(parse({ ...least, name: 'Least', defaults: {} }))).toEqual(stored);
		expect(withoutPositions(parse({ ...full, defaults: { any: { failure: 'end' }, kinds: { notify: {} } } })).defaults).toEqual({ any: { failure: 'end' } });
		// Under `layout: "auto"` the positions given are not the ones stored.
		const placed = { ...stored, layout: 'auto', nodes: [{ ...stored.nodes[0]!, position: { x: 7, y: 7 } }] };
		expect(parse(placed).nodes[0]!.position).toEqual({ x: 0, y: 0 });
	});

	it('an unknown key is refused wherever it stands, so none is dropped unseen', () => {
		const at = (change: (copy: typeof full) => void): string[] => {
			const copy = structuredClone(full);
			change(copy);
			const result = parseWorkflow(copy);
			return result.ok ? [] : result.issues.map((issue) => issue.code);
		};
		const more = (value: object): void => void Object.assign(value, { more: 1 });
		for (const change of [
			(copy: typeof full) => more(copy),
			(copy: typeof full) => more(copy.inputs[0]!),
			(copy: typeof full) => more(copy.nodes[0]!),
			(copy: typeof full) => more(copy.nodes[2]!.config),
			(copy: typeof full) => more(copy.nodes[2]!.retry!),
			(copy: typeof full) => more(copy.edges[0]!),
			(copy: typeof full) => more(copy.concurrency),
			(copy: typeof full) => more(copy.hostScope),
			(copy: typeof full) => more(copy.defaults),
		]) expect(at(change)).toContain('UNKNOWN_FIELD');
	});
});
