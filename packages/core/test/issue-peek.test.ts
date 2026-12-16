import { describe, expect, it } from 'vitest';
import { parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

const at = { x: 0, y: 0 };

function parse(config: Record<string, unknown>) {
	return parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Look',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app', ...config }, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'About', message: 'It is {{ subject.key }}' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'find', when: 'success' },
			{ id: 'e2', from: 'find', to: 'tell', when: 'found' },
		],
	});
}

const refusals = (config: Record<string, unknown>): string[] => {
	const parsed = parse(config);
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
};

describe('[TC-PDFLOW-998] a find that only looks chooses nothing to take', () => {
	it('[TC-PDFLOW-998] refuses peek beside skip, and takes either alone', () => {
		expect(refusals({ peek: true, skip: { held: 'any' } })).toEqual(['FIELD_INVALID peek']);
		for (const config of [{ peek: true }, { peek: false, skip: { held: 'any' } }, { skip: { held: 'any' } }]) expect(refusals(config)).toEqual([]);
		expect(refusals({ peek: 'yes' })).toEqual(['FIELD_INVALID peek']);
	});

	it('[TC-PDAUTO-107] takes recentMinutes only beside peek, a whole number from 5 to 1440', () => {
		for (const recentMinutes of [5, 30, 1_440]) expect(refusals({ peek: true, recentMinutes })).toEqual([]);
		for (const recentMinutes of [4, 1_441, 7.5, '30', null]) expect(refusals({ peek: true, recentMinutes })).toEqual(['FIELD_INVALID recentMinutes']);
		expect(refusals({ recentMinutes: 30 })).toEqual(['FIELD_INVALID recentMinutes']);
		expect(refusals({ peek: false, recentMinutes: 30 })).toEqual(['FIELD_INVALID recentMinutes']);
	});
});

describe('[TC-PDFLOW-999] a trace goes the way the run goes', () => {
	it('[TC-PDFLOW-999] what a find that only looks was given does not become the subject', () => {
		const about = (config: Record<string, unknown>) => {
			const parsed = parse(config);
			if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
			const definition: WorkflowDefinition = parsed.definition;
			const result = traceWorkflow({ definition, given: [{ nodeId: 'find', branch: 'found', output: { found: true, key: 'acme/app#7' } }] });
			return result.visits.find((visit) => visit.nodeId === 'tell')?.inputs.find((input) => input.field === 'message')?.value;
		};
		expect(about({})).toBe('It is acme/app#7');
		expect(about({ peek: true })).not.toContain('acme/app#7');
	});
});
