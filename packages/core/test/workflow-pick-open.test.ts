import { describe, expect, it } from 'vitest';

import { parseWorkflow, PICK_CLOSE_LEFT_HOURS, WORKFLOW_SCHEMA } from '../src/index';

const at = { x: 0, y: 0 };
const parsed = (config: Record<string, unknown>) =>
	parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Pick',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config, position: at },
		],
		edges: [{ id: 'e', from: 'start', to: 'pick', when: 'success' }],
	});
const refused = (config: Record<string, unknown>) => {
	const result = parsed(config);
	return result.ok ? [] : result.issues.map(({ path, code, nodeId }) => [path, code, nodeId]);
};

describe('[TC-PDAUTO-756] a session.pick that may open a session', () => {
	it('[TC-PDAUTO-756] is kept as written with an empty shell and a number of sessions', () => {
		const config = { want: 'shell', open: true, maxPerHost: 2, offered: 'available' };
		const result = parsed(config);
		expect(result.ok && result.definition.nodes[1]?.config).toEqual(config);
	});

	it.each([
		[{ want: 'shell', open: true }, 'maxPerHost', 'PICK_OPEN_NEEDS_LIMIT'],
		[{ want: 'idle', program: 'claude', open: true, maxPerHost: 1 }, 'open', 'PICK_OPEN_SHELL_ONLY'],
		[{ want: 'shell', open: true, maxPerHost: 1, offered: 'chosen' }, 'open', 'PICK_OPEN_CONTRADICTS'],
		[{ want: 'shell', open: 'yes', maxPerHost: 1 }, 'open', 'FIELD_INVALID'],
	])('[TC-PDAUTO-756] refuses %j at %s', (config, field, code) => {
		expect(refused(config)).toEqual([[`nodes[1].config.${field}`, code, 'pick']]);
	});

	it.each([{ want: 'shell' }, { want: 'shell', open: false }, { want: 'idle', program: 'claude', open: false, offered: 'chosen' }])('[TC-PDAUTO-756] asks nothing more of one that does not: %j', (config) => {
		expect(refused(config)).toEqual([]);
	});
});

describe('[TC-PDAUTO-790] how long a session that a failed run left is kept', () => {
	const open = { want: 'shell', open: true, maxPerHost: 2 };
	it.each([0, 1, 24, 168])('[TC-PDAUTO-790] takes %d hours', (closeLeftAfterHours) => {
		const result = parsed({ ...open, closeLeftAfterHours });
		expect(result.ok && result.definition.nodes[1]?.config).toEqual({ ...open, closeLeftAfterHours });
	});

	it.each([-1, 169, 1.5, '24', null])('[TC-PDAUTO-790] refuses %j', (closeLeftAfterHours) => {
		expect(refused({ ...open, closeLeftAfterHours })).toEqual([['nodes[1].config.closeLeftAfterHours', 'FIELD_INVALID', 'pick']]);
	});

	it.each([{ want: 'shell' }, { want: 'shell', open: false }, { want: 'idle', program: 'claude' }])('[TC-PDAUTO-790] is refused where nothing is opened, and never written there: %j', (config) => {
		const result = parsed(config);
		expect(result.ok && result.definition.nodes[1]?.config).toEqual(config);
		expect(refused({ ...config, closeLeftAfterHours: 24 })).toEqual([['nodes[1].config.closeLeftAfterHours', 'PICK_CLOSE_LEFT_NEEDS_OPEN', 'pick']]);
	});

	it('[TC-PDAUTO-790] left out, it stays left out: what that means is the server\'s to say', () => {
		const result = parsed(open);
		expect(result.ok && result.definition.nodes[1]?.config).toEqual(open);
		expect(PICK_CLOSE_LEFT_HOURS.default).toBe(24);
	});
});
