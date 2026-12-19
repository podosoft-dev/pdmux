import { describe, expect, it } from 'vitest';
import { parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA, type TraceRequest, type WorkflowDefinition } from '../src/index.js';

const at = { x: 0, y: 0 };
/** Finds an issue, reads one by its name, and says which one the run is about. */
function queue(first: 'find' | 'read'): WorkflowDefinition {
	const raw = {
		schema: WORKFLOW_SCHEMA,
		name: 'Queue',
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'owner/repo', order: 'oldest' }, position: at },
			{ id: 'read', type: 'issue.get', config: { connection: 'github', issue: 'AB-1' }, position: at },
			{ id: 'tell', type: 'notify', config: { title: 'About {{ subject.key }}', message: '{{ subject.url }}' }, position: at },
		],
		edges: (first === 'find' ? [['start', 'find', 'success'], ['find', 'read', 'found'], ['read', 'tell', 'success']] : [['start', 'read', 'success'], ['read', 'find', 'success'], ['find', 'tell', 'found']])
			.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
	};
	const parsed = parseWorkflow(raw);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}
const read = (output: Record<string, unknown>) => ({ nodeId: 'read', output });
const found = { nodeId: 'find', branch: 'found', output: { found: true, key: 'FOUND-2', url: 'https://x.test/FOUND-2' } };
const foundNothing = { nodeId: 'find', branch: 'found' };
const told = (first: 'find' | 'read', request: Omit<TraceRequest, 'definition'>): unknown[] => {
	const tell = traceWorkflow({ definition: queue(first), ...request }).visits.find((visit) => visit.nodeId === 'tell');
	return ['title', 'message'].map((field) => tell?.inputs.find((input) => input.field === field)?.value);
};
const NOT_GIVEN = ['About {{ subject.key }}', '{{ subject.url }}'];

describe('the issue a traced run is about', () => {
	it('[TC-PDAUTO-509] is the one a step reads, given or of a past run, as in a run', () => {
		const output = { key: ' AB-1 ', url: 'https://x.test/AB-1', title: 'A title' };
		expect(told('read', { given: [read(output), foundNothing] })).toEqual(['About AB-1', 'https://x.test/AB-1']);
		const past = { nodeId: 'read', pass: 0, status: 'succeeded', branch: null, output, cleanup: false, code: null, message: null };
		expect(told('read', { past: [past], given: [foundNothing] })).toEqual(['About AB-1', 'https://x.test/AB-1']);
		// The first one stays: the other step reads or finds another issue, and the run is still about this one.
		expect(told('read', { given: [read(output), found] })).toEqual(['About AB-1', 'https://x.test/AB-1']);
		expect(told('find', { given: [found, read(output)] })).toEqual(['About FOUND-2', 'https://x.test/FOUND-2']);
	});

	it('[TC-PDAUTO-509] is none of a step that failed, was not given, or names no issue a run would keep', () => {
		expect(told('read', { given: [read({ title: 'No key' }), foundNothing] })).toEqual(NOT_GIVEN);
		expect(told('read', { given: [read({ key: `${'x'.repeat(200)}😀` }), foundNothing] })).toEqual(NOT_GIVEN);
		expect(told('read', { given: [read({ key: `${'x'.repeat(199)}😀` }), foundNothing] })[0]).toBe(`About ${'x'.repeat(199)}😀`);
		expect(told('read', { given: [foundNothing] })).toEqual(NOT_GIVEN);
	});

	it('[TC-PDAUTO-508] is the one given, which no step replaces', () => {
		const subject = { key: 'GIVEN-3', url: null };
		expect(told('find', { subject, given: [found, read({ key: 'AB-1' })] })[0]).toBe('About GIVEN-3');
		expect(told('read', { subject, given: [read({ key: 'AB-1' }), found] })[0]).toBe('About GIVEN-3');
	});
});
