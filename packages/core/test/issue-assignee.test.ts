import { describe, expect, it } from 'vitest';
import { ISSUE_ASSIGNEE_NONE, parseWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

const at = { x: 0, y: 0 };

function refusals(assignee: unknown): string[] {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Back',
		inputs: [{ key: 'who', label: 'Who', type: 'string' }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app' }, position: at },
			{ id: 'back', type: 'issue.update', config: { connection: 'github', issue: '{{ nodes.find.output.key }}', comment: 'Back', assignee }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'find', when: 'success' },
			{ id: 'e2', from: 'find', to: 'back', when: 'found' },
		],
	});
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path}`);
}

describe('[TC-PDFLOW-810] the assignee is cleared by @none alone', () => {
	it('[TC-PDFLOW-810] takes @none and refuses null and an empty name', () => {
		expect(ISSUE_ASSIGNEE_NONE).toBe('@none');
		expect(refusals(ISSUE_ASSIGNEE_NONE)).toEqual([]);
		for (const assignee of [null, '', [], false]) expect(refusals(assignee), JSON.stringify(assignee)).toEqual(['FIELD_INVALID nodes[2].config.assignee']);
	});

	it('[TC-PDFLOW-811] is no template: neither an issue\'s text nor a run\'s input can say it', () => {
		for (const assignee of ['{{ nodes.find.output.title }}', '{{ inputs.who }}', '{{inputs.who}}', '@{{ inputs.who }}']) expect(refusals(assignee), assignee).toEqual(['FIELD_INVALID nodes[2].config.assignee']);
	});
});
