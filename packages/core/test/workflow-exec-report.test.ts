import { describe, expect, it } from 'vitest';
import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

type Json = Record<string, unknown>;

/** A command followed by a node of another kind, with `config` beside what each needs. */
function issuesOf(command: Json, other: Json = {}): Array<{ code: string; nodeId?: string; path: string }> {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Report',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', position: { x: 0, y: 0 }, config: {} },
			{ id: 'work', type: 'host.exec', position: { x: 0, y: 0 }, config: { hostId: '11111111-1111-4111-8111-111111111111', command: 'ask', ...command } },
			{ id: 'tell', type: 'notify', position: { x: 0, y: 0 }, config: { title: 'Done', message: 'Done', ...other } }
		],
		edges: [
			{ id: 'a', from: 'start', to: 'work', when: 'success' },
			{ id: 'b', from: 'work', to: 'tell', when: 'success' }
		]
	});
	return parsed.ok ? [] : parsed.issues;
}

describe('a command that reports', () => {
	it('[TC-PDAUTO-369] report is true or false on a host.exec', () => {
		expect(issuesOf({ report: true })).toEqual([]);
		expect(issuesOf({ report: false })).toEqual([]);
		expect(issuesOf({})).toEqual([]);
		for (const value of ['true', 1, null, {}, ['costUsd'], '{{ inputs.report }}']) {
			expect(issuesOf({ report: value })).toEqual([expect.objectContaining({ code: 'FIELD_INVALID', nodeId: 'work', path: 'nodes[1].config.report' })]);
		}
	});

	it('[TC-PDAUTO-369] and is refused on a step of another kind, which is named', () => {
		const issues = issuesOf({ report: true }, { report: true });
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({ code: 'UNKNOWN_FIELD', nodeId: 'tell', path: 'nodes[2].config.report' });
	});
});
