import { describe, expect, it } from 'vitest';
import { ISSUE_SKIP_COUNT_STATUSES, parseWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

const at = { x: 0, y: 0 };

/** What saving a find with this `skip` block is refused for, as code and path under the node's config. */
function refusals(skip: Record<string, unknown>, config: Record<string, unknown> = {}, options: { stored?: boolean } = {}): string[] {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Queue',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app', skip, ...config }, position: at },
		],
		edges: [{ id: 'e1', from: 'start', to: 'find', when: 'success' }],
	}, options);
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
}

it('[TC-PDAUTO-660] asks for persistent tries only with remember: always', () => {
	expect(refusals({ maxAttempts: 1, remember: 'always' })).toEqual([]);
	for (const remember of ['never', '', true, false, null]) expect(refusals({ remember })).toEqual(['FIELD_INVALID skip.remember']);
});

describe('[TC-PDFLOW-783] skip.countStatuses names at least one ending, each once, beside a limit', () => {
	it('takes any of the four, and the reset beside it', () => {
		expect(refusals({ maxAttempts: 3, countStatuses: ['failed', 'cancelled'], resetOnChange: true })).toEqual([]);
		expect(refusals({ maxAttempts: 3, countStatuses: [...ISSUE_SKIP_COUNT_STATUSES], resetOnChange: false })).toEqual([]);
		expect(ISSUE_SKIP_COUNT_STATUSES).toEqual(['succeeded', 'failed', 'cancelled', 'handed-over']);
	});

	it('[TC-PDFLOW-783] refuses an empty list, and what is no list', () => {
		for (const countStatuses of [[], 'failed', { failed: true }, null]) expect(refusals({ maxAttempts: 3, countStatuses })).toEqual(['FIELD_INVALID skip.countStatuses']);
	});

	it('[TC-PDFLOW-784] refuses a status a run does not end with, at its place in the list', () => {
		expect(refusals({ maxAttempts: 3, countStatuses: ['failed', 'running'] })).toEqual(['FIELD_INVALID skip.countStatuses[1]']);
		expect(refusals({ maxAttempts: 3, countStatuses: [3] })).toEqual(['FIELD_INVALID skip.countStatuses[0]']);
	});

	it('[TC-PDFLOW-785] refuses the same status twice', () => {
		expect(refusals({ maxAttempts: 3, countStatuses: ['failed', 'cancelled', 'failed'] })).toEqual(['FIELD_INVALID skip.countStatuses[2]']);
	});

	it('[TC-PDFLOW-786] refuses it without maxAttempts, which it would mean nothing to', () => {
		expect(refusals({ countStatuses: ['failed'], cooldownMinutes: 30 })).toEqual(['FIELD_INVALID skip.countStatuses']);
	});

	it('[TC-PDFLOW-787] refuses resetOnChange without maxAttempts, and one that is no yes or no', () => {
		expect(refusals({ resetOnChange: true })).toEqual(['FIELD_INVALID skip.resetOnChange']);
		expect(refusals({ maxAttempts: 3, resetOnChange: 'yes' })).toEqual(['FIELD_INVALID skip.resetOnChange']);
	});
});

describe('[TC-PDFLOW-887] skip.createdBefore takes one value, alone or beside the others', () => {
	it('[TC-PDFLOW-887] "enabled", and nothing else', () => {
		expect(refusals({ createdBefore: 'enabled' })).toEqual([]);
		expect(refusals({ held: 'any', maxAttempts: 3, createdBefore: 'enabled' })).toEqual([]);
		for (const createdBefore of ['2026-12-01', true, null, '{{ workflow.enabledAt }}']) expect(refusals({ createdBefore })).toEqual(['FIELD_INVALID skip.createdBefore']);
	});
});

describe('[TC-PDFLOW-891] jql is no template', () => {
	it('[TC-PDFLOW-891] refuses one that holds {{, at its place, and takes braces that are none', () => {
		for (const jql of ['created >= "{{ inputs.since }}"', 'text ~ "{{"']) expect(refusals({}, { connection: 'jira', project: 'OPS', jql })).toEqual(['FIELD_INVALID jql']);
		expect(refusals({}, { connection: 'jira', project: 'OPS', jql: 'text ~ "{a}"' })).toEqual([]);
	});

	it('[TC-PDFLOW-891] a workflow saved with one before still loads, so it runs as it did', () => {
		expect(refusals({}, { connection: 'jira', project: 'OPS', jql: 'text ~ "{{"' }, { stored: true })).toEqual([]);
	});
});
