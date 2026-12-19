import { describe, expect, it } from 'vitest';
import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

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
