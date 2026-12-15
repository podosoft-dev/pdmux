import { describe, expect, it } from 'vitest';
import { APPROVAL_APPROVERS_MAX, APPROVAL_FACT_VALUE_MAX, APPROVAL_FACTS_MAX, approvalApprovers, fillApprovalFacts, oneLineFact, parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowIssue } from '../src/index.js';

function flow(config: Record<string, unknown>): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'facts',
		inputs: [{ key: 'target', label: 'Target', type: 'string' }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: { x: 0, y: 0 } },
			{ id: 'cmd', type: 'notify', config: { title: 'built' }, position: { x: 0, y: 100 } },
			{ id: 'ask', type: 'approval', config: { title: 'Ship?', options: [{ id: 'go', label: 'Go' }], ...config }, position: { x: 0, y: 200 } },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'cmd', when: 'success' },
			{ id: 'e2', from: 'cmd', to: 'ask', when: 'success' },
		],
	};
}

function issuesOf(config: Record<string, unknown>): WorkflowIssue[] {
	const parsed = parseWorkflow(flow(config));
	return parsed.ok ? [] : parsed.issues;
}

const fact = (label: string, value: string, labels?: Record<string, string>) => ({ label, value, ...(labels ? { labels } : {}) });

describe('approval facts and approvers', () => {
	it('[TC-PDFLOW-629] checks facts and approvers on save: at most 8 facts and 10 members, each well formed', () => {
		expect(issuesOf({ facts: [fact('Branch', '{{ inputs.target }}', { ko: '브랜치' })], approvers: ['user_a', 'user-b'] })).toEqual([]);
		const many = Array.from({ length: APPROVAL_FACTS_MAX + 1 }, (_, index) => fact(`F${index}`, 'x'));
		expect(issuesOf({ facts: many }).map((issue) => [issue.path, issue.code])).toEqual([['nodes[2].config.facts', 'FIELD_INVALID']]);
		const bad = issuesOf({ facts: [{ label: '', value: 'x' }, { label: 'L', value: '{{ nodes.' }, { label: 'L', value: 'x', labels: { korean: 'x' } }, { label: 'L', value: 'x', link: 'y' }] });
		expect(bad.map((issue) => issue.path)).toEqual(
			expect.arrayContaining(['nodes[2].config.facts[0].label', 'nodes[2].config.facts[1].value', 'nodes[2].config.facts[2].labels.korean', 'nodes[2].config.facts[3].link']),
		);
		const crowd = Array.from({ length: APPROVAL_APPROVERS_MAX + 1 }, (_, index) => `user${index}`);
		expect(issuesOf({ approvers: crowd }).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
		expect(issuesOf({ approvers: ['same', 'same'] }).map((issue) => issue.code)).toEqual(['DUPLICATE_ID']);
		expect(issuesOf({ approvers: ['has space'] }).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
		expect(approvalApprovers({ approvers: ['a', 'a', 'b', 7] })).toEqual(['a', 'b']);
	});

	it('[TC-PDFLOW-630] fills each fact as one line cut on code points, and one that names nothing is not given without failing', () => {
		const emoji = '😀'.repeat(APPROVAL_FACT_VALUE_MAX + 5);
		const context = { inputs: { notes: 'line one\r\nline two\tend', long: `a${emoji}` }, trigger: {}, nodes: {} };
		const filled = fillApprovalFacts({ facts: [fact('Notes', '{{ inputs.notes }}'), fact('Long', '{{ inputs.long }}'), fact('Gone', '{{ nodes.cmd.output.stdout }}', { ko: '결과' })] }, context);
		expect(filled[0]).toEqual({ label: 'Notes', value: 'line one line two end' });
		// The cut lands inside the emoji run: 200 code points, never half a surrogate pair.
		expect([...(filled[1]?.value ?? '')].length).toBe(APPROVAL_FACT_VALUE_MAX);
		expect(filled[1]?.value?.endsWith('😀')).toBe(true);
		expect(filled[2]).toEqual({ label: 'Gone', labels: { ko: '결과' }, value: null });
		expect(oneLineFact('  a\n\n b  ')).toBe('a b');
		// What a step put out that is not shown but still read, or that turns the text after it around, is dropped
		// by the rule every shared text follows (`unsafe-text.ts`); the other line breaks are spaces too.
		expect(oneLineFact('ok\u202Egnp.exe\u200B\u2066x\u2069\vy\u0085z\u00AD')).toBe('okgnp.exex y z');
		expect(oneLineFact('\u200B\u202E')).toBe('');

		const parsed = parseWorkflow(flow({ facts: [fact('Target', '{{ inputs.target }}'), fact('Output', '{{ nodes.cmd.output.stdout }}')] }));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const visit = traceWorkflow({ definition: parsed.definition as WorkflowDefinition, inputs: { target: 'web' } }).visits.find((item) => item.nodeId === 'ask');
		expect(visit?.inputs).toEqual(expect.arrayContaining([
			{ field: 'facts.0', value: 'Target: web', kind: 'rendered' },
			{ field: 'facts.1', value: 'Output', kind: 'placeholder' },
		]));
		expect(visit?.inputs.some((input) => input.field === 'facts')).toBe(false);
	});
});
