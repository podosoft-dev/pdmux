import { describe, expect, it } from 'vitest';
import { parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

const waiting = { id: 'waiting', label: 'Waiting', jira: { statuses: ['1', '2'] }, github: { state: 'open' } };
const working = { id: 'working', label: 'Working', jira: { statuses: ['3'] }, github: { state: 'open', label: 'In Progress' } };
const done = { id: 'done', label: 'Done', peopleOnly: true, jira: { statuses: ['4'] }, github: { state: 'closed' } };
const stages = [waiting, working, done];
function read(type: string, config: Record<string, unknown>, entries: unknown = stages) {
	const position = { x: 0, y: 0 };
	return parseWorkflow({
		schema: WORKFLOW_SCHEMA, name: 'Queue', inputs: [], issues: { stages: entries, state: ['seen'] },
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position },
			{ id: 'step', type, config: { connection: 'tracker', ...config }, position },
		],
		edges: [{ id: 'e', from: 'start', to: 'step', when: 'success' }],
	});
}
function errors(...args: Parameters<typeof read>) {
	const result = read(...args);
	return result.ok ? [] : result.issues.map(({ code }) => code);
}

describe('workflow issue stages', () => {
	it('[TC-PDAUTO-667] a trace never assumes that an issue moved', () => {
		const result = read('issue.move', { issue: 'OPS-1', from: ['waiting'], to: 'working' });
		if (!result.ok) throw new Error(JSON.stringify(result.issues));
		const trace = traceWorkflow({ definition: result.definition });
		expect(trace.undecided).toMatchObject([{ nodeId: 'step' }]);
		expect(trace.visits.find((visit) => visit.nodeId === 'step')?.branch).toBeNull();
	});

	it('[TC-PDAUTO-661] keeps all stages next to remembered names, even in a long workflow', () => {
		const extra = Array.from({ length: 55 }, (_, i) => ({ id: 'step-' + i, label: 'Step ' + i, jira: { statuses: [String(i + 100)] } }));
		const entries = [...stages, ...extra];
		const result = read('issue.find', { stage: entries.map(({ id }) => id) }, entries);
		expect(result.ok && result.definition.issues).toEqual({ stages: entries, state: ['seen'] });
	});
	it('[TC-PDAUTO-661] checks stage ids, tracker mappings and references before starting', () => {
		for (const entry of [
			{ id: 'waiting', jira: { statuses: ['5'] } }, { id: 'other', jira: { statuses: ['2'] } },
			{ id: 'other', github: { state: 'open', label: 'in progress' } }, { id: 'other', github: { state: 'closed' } },
		]) expect(errors('issue.find', {}, [...stages, entry])).toContain('STAGES_OVERLAP');
		for (const bad of [{ id: 'unmapped' }, { id: 'bad', jira: { statuses: ['1) OR x'] } }, { ...working, peopleOnly: 'no' }]) {
			expect(errors('issue.find', {}, [bad])).toContain('FIELD_INVALID');
		}
		expect(errors('issue.find', { stage: ['gone'] })).toContain('STAGE_UNKNOWN');
		expect(errors('issue.move', { to: 'gone' })).toContain('STAGE_UNKNOWN');
	});
	it('[TC-PDAUTO-662] can select unassigned issues from a named stage', () => {
		expect(errors('issue.find', { stage: ['waiting'], assignee: '@none' })).toEqual([]);
	});
	it('[TC-PDAUTO-664] refuses moves and literal updates into a stage only a person may set', () => {
		expect(errors('issue.move', { from: ['waiting'], to: 'working', assignee: '@me' })).toEqual([]);
		for (const config of [{ to: 'done' }, { to: 'working', from: ['done'] }]) expect(errors('issue.move', config)).toContain('STAGE_PEOPLE_ONLY');
		expect(errors('issue.update', { issue: 'BUG-1', status: 'closed:not_planned' })).toContain('STAGE_PEOPLE_ONLY');
		expect(errors('issue.update', { issue: 'BUG-1', addLabels: ['in progress'] }, [waiting, { ...working, peopleOnly: true }])).toContain('STAGE_PEOPLE_ONLY');
	});
	it('[TC-PDAUTO-724] checks stage names directly and validates references inside a destination', () => {
		expect(errors('issue.move', { to: '{{ inputs.step }}' }).length).toBeGreaterThan(0);
		expect(errors('issue.move', { to: '{{ subject.state.seen }}' })).toEqual([]);
		expect(errors('issue.move', { to: '{{ invalid' })).toContain('TEMPLATE_SYNTAX');
		expect(errors('issue.move', { to: '{{ subject.state.seen }}' }, [done])).toContain('STAGE_UNKNOWN');
	});
	it('[TC-PDAUTO-668] keeps a project mapping and refuses an ambiguous option', () => {
		const project = { owner: 'sample', number: 4, fieldId: 789, optionId: '47fc9ee4' };
		const review = { id: 'review', github: { state: 'open', project } };
		expect(errors('issue.find', { stage: ['review'] }, [review])).toEqual([]);
		expect(errors('issue.find', {}, [review, { ...review, id: 'other' }])).toContain('STAGES_OVERLAP');
		expect(errors('issue.find', {}, [{ ...review, github: { state: 'open', project: { ...project, number: -1 } } }])).toContain('FIELD_INVALID');
	});
	it('[TC-PDAUTO-677] a count only looks, and cannot take the issue', () => {
		expect(errors('issue.find', { count: true, stage: ['working'], peek: true })).toEqual([]);
		expect(errors('issue.find', { count: true })).toContain('FIELD_INVALID');
	});
});
