import { describe, expect, it } from 'vitest';

import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index';

const at = { x: 0, y: 0 };
const parsed = (config: Record<string, unknown>) =>
	parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Pick',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell', ...config }, position: at },
		],
		edges: [{ id: 'e', from: 'start', to: 'pick', when: 'success' }],
	});

describe('[TC-PDAUTO-504] the order a session.pick tries hosts in is one of a few', () => {
	it.each(['listed', 'leastRecent'])('[TC-PDAUTO-504] takes %s and keeps it as written', (order) => {
		const result = parsed({ order });
		expect(result.ok && result.definition.nodes[1]?.config).toEqual({ want: 'shell', order });
	});

	it.each(['random', 'LeastRecent', '', 1, null, ['listed'], '{{ inputs.order }}'])('[TC-PDAUTO-504] refuses %j', (order) => {
		const result = parsed({ order });
		expect(result.ok ? [] : result.issues.map((issue) => [issue.path, issue.nodeId])).toEqual([['nodes[1].config.order', 'pick']]);
	});
});

describe('a session.pick that goes by what the accounts have left', () => {
	it('[TC-PDAUTO-713] keeps the optional account hold separate from the required program', () => {
		for (const holdAccount of [true, false]) {
			const config = { program: 'claude', order: 'mostRemaining', holdAccount };
			const result = parsed(config);
			expect(result.ok && result.definition.nodes[1]?.config).toEqual({ want: 'shell', ...config });
		}
		for (const holdAccount of ['false', 0, null, {}]) {
			const result = parsed({ program: 'claude', holdAccount });
			expect(result.ok ? [] : result.issues.map(({ path, code }) => [path, code])).toEqual([['nodes[1].config.holdAccount', 'FIELD_INVALID']]);
		}
		const missing = parsed({ order: 'mostRemaining', holdAccount: false });
		expect(missing.ok ? [] : missing.issues.map(({ code }) => code)).toEqual(['PICK_PROGRAM_REQUIRED']);
	});

	it.each(['shell', 'idle'])('[TC-PDAUTO-602] is kept as written, for %s', (want) => {
		const result = parsed({ want, order: 'mostRemaining', program: 'claude' });
		expect(result.ok && result.definition.nodes[1]?.config).toEqual({ want, order: 'mostRemaining', program: 'claude' });
	});

	it.each(['shell', 'idle'])('[TC-PDAUTO-605] is refused without the AI CLI whose account it is, for %s', (want) => {
		const result = parsed({ want, order: 'mostRemaining' });
		expect(result.ok ? [] : result.issues.map((issue) => [issue.path, issue.code, issue.nodeId])).toEqual([['nodes[1].config.program', 'PICK_PROGRAM_REQUIRED', 'pick']]);
	});

	it.each(['listed', 'leastRecent'])('[TC-PDAUTO-605] while %s needs none', (order) => {
		expect(parsed({ order }).ok).toBe(true);
	});
});

describe('[TC-PDAUTO-505] a session.pick that names no order', () => {
	it('[TC-PDAUTO-505] is saved without one', () => {
		const result = parsed({});
		expect(result.ok && result.definition.nodes[1]?.config).toEqual({ want: 'shell' });
	});
});
