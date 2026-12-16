import { describe, expect, it } from 'vitest';
import { parseWorkflow, pausesOn, WORKFLOW_SCHEMA } from '../src/index.js';

/** What `pauseOn` reads as, or its problems as `path code`. */
function read(pauseOn: unknown): unknown {
	const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Deploy', nodes: [{ id: 'start', type: 'trigger.manual', config: {} }], edges: [], ...(pauseOn === undefined ? {} : { pauseOn }) });
	return parsed.ok ? parsed.definition.pauseOn : parsed.issues.map((issue) => `${issue.path} ${issue.code}`);
}

describe('pauseOn', () => {
	it('[TC-PDFLOW-956] takes one to four ends of a run, each once, and points at pauseOn otherwise', () => {
		expect(read(['failed'])).toEqual(['failed']);
		expect(read(['succeeded', 'handed-over', 'cancelled', 'failed'])).toEqual(['succeeded', 'handed-over', 'cancelled', 'failed']);
		for (const wrong of [[], ['failed', 'failed'], ['fail'], ['failed', 'running'], 'failed', { failed: true }, null, true, [1], ['failed', null]]) expect(read(wrong), JSON.stringify(wrong)).toEqual(['pauseOn FIELD_INVALID']);
	});

	it('[TC-PDFLOW-955] is absent when it is left out, and then no end pauses', () => {
		expect(read(undefined)).toBeUndefined();
		for (const end of ['failed', 'cancelled', 'handed-over', 'succeeded']) expect(pausesOn({}, end)).toBe(false);
		expect(pausesOn({ pauseOn: ['failed'] }, 'failed')).toBe(true);
		expect(pausesOn({ pauseOn: ['failed'] }, 'cancelled')).toBe(false);
	});
});
