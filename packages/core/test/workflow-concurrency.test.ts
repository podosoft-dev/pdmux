import { describe, expect, it } from 'vitest';
import { GROUP_NOTICE_MINUTES, GROUP_WAIT_MINUTES, parseWorkflow, WORKFLOW_SCHEMA, workflowGroup } from '../src/index.js';

function workflow(concurrency: unknown): Record<string, unknown> {
	return { schema: WORKFLOW_SCHEMA, name: 'Deploy', inputs: [], nodes: [{ id: 'start', type: 'trigger.manual', position: { x: 0, y: 0 }, config: {} }], edges: [], ...(concurrency === undefined ? {} : { concurrency }) };
}

/** The problems as `path code`, or the concurrency that was kept. */
function read(concurrency: unknown): unknown {
	const result = parseWorkflow(workflow(concurrency));
	return result.ok ? result.definition.concurrency : result.issues.map((issue) => `${issue.path} ${issue.code}`);
}

describe('[TC-PDFLOW-936] a lock group in a definition', () => {
	it('keeps a group with its mode and waits, beside maxRuns or alone', () => {
		const whole = { maxRuns: 3, group: 'release', mode: 'shared', waitMinutes: 0, noticeMinutes: 10 };
		expect(read(whole)).toEqual(whole);
		expect(read({ group: 'r-1', mode: 'exclusive' })).toEqual({ group: 'r-1', mode: 'exclusive' });
		expect(read({ group: `a${'b'.repeat(47)}`, mode: 'shared', waitMinutes: 10_080, noticeMinutes: 10_080 })).toMatchObject({ waitMinutes: 10_080 });
	});

	it('refuses the parts of a group without a group, each at its key', () => {
		expect(read({ maxRuns: 1, mode: 'shared', waitMinutes: 5, noticeMinutes: 20 })).toEqual([
			'concurrency.mode CONCURRENCY_GROUP_REQUIRED', 'concurrency.waitMinutes CONCURRENCY_GROUP_REQUIRED', 'concurrency.noticeMinutes CONCURRENCY_GROUP_REQUIRED',
		]);
	});

	it('refuses a group that does not say how it is used', () => {
		expect(read({ group: 'release' })).toEqual(['concurrency.mode CONCURRENCY_MODE_REQUIRED']);
	});

	it('refuses a wrong name or value at its key', () => {
		for (const group of ['Release', '1st', '', 'a b', `a${'b'.repeat(48)}`, '{{ inputs.group }}', 7]) expect(read({ group, mode: 'shared' })).toEqual(['concurrency.group FIELD_INVALID']);
		expect(read({ group: 'release', mode: 'alone' })).toEqual(['concurrency.mode FIELD_INVALID']);
		for (const waitMinutes of [-1, 10_081, 1.5, '5']) expect(read({ group: 'release', mode: 'shared', waitMinutes })).toEqual(['concurrency.waitMinutes FIELD_INVALID']);
		for (const noticeMinutes of [9, 10_081, null]) expect(read({ group: 'release', mode: 'shared', noticeMinutes })).toEqual(['concurrency.noticeMinutes FIELD_INVALID']);
		expect(read({ group: 'release', mode: 'shared', queue: true })).toEqual(['concurrency.queue UNKNOWN_FIELD']);
	});

	it('[TC-PDFLOW-935] reads a definition without a group as before', () => {
		expect(read(undefined)).toBeUndefined();
		expect(read({ maxRuns: 1 })).toEqual({ maxRuns: 1 });
		expect(read({})).toEqual(['concurrency FIELD_INVALID']);
		expect(read('release')).toEqual(['concurrency FIELD_INVALID']);
		for (const maxRuns of [0, 101, '1']) expect(read({ maxRuns })).toEqual(['concurrency.maxRuns FIELD_INVALID']);
	});

	it('fills in how long a run waits', () => {
		expect(workflowGroup({ concurrency: { group: 'release', mode: 'shared' } })).toEqual({ name: 'release', mode: 'shared', waitMinutes: GROUP_WAIT_MINUTES, noticeMinutes: GROUP_NOTICE_MINUTES });
		expect([GROUP_WAIT_MINUTES, GROUP_NOTICE_MINUTES]).toEqual([24 * 60, 4 * 60]);
		expect(workflowGroup({ concurrency: { maxRuns: 1 } })).toBeNull();
	});
});
