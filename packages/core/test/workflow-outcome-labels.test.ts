import { describe, expect, it } from 'vitest';
import { execOutcomes, givenBranchProblem, outcomeLabel, outcomeNameLabel, parseWorkflow, taskOutcomes, traceWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '11111111-1111-4111-8111-111111111111';

function flow(exec: Record<string, unknown>[], task: Record<string, unknown>[]): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Labels',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'run', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes: exec }, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'idle' }, position: at },
			{ id: 'work', type: 'agent.task', config: { text: 'Write DONE on the first line of {{ task.resultPath }}', result: 'line', outcomes: task }, position: at },
		],
		edges: [
			{ id: 'e0', from: 'start', to: 'run', when: 'success' },
			{ id: 'e1', from: 'run', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'work', when: 'success' },
		],
	};
}

const codes = (raw: Record<string, unknown>): string[] => {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.path}:${issue.code}`);
};

describe('[TC-PDFLOW-609] an outcome may carry labels, checked as an approval option\'s are', () => {
	const good = { name: 'stale', when: { exit: 2 }, labels: { ko: 'ko-old' } };

	it('accepts labels on a command\'s and a task\'s outcome, and keeps them', () => {
		const raw = flow([good], [{ name: 'done', pattern: '^DONE', labels: { ko: 'ko-finished', ja: 'ja-complete' } }]);
		const parsed = parseWorkflow(raw);
		expect(parsed.ok ? [] : parsed.issues).toEqual([]);
		if (!parsed.ok) return;
		const run = parsed.definition.nodes.find((node) => node.id === 'run')!;
		const work = parsed.definition.nodes.find((node) => node.id === 'work')!;
		expect(execOutcomes(run.config)[0]?.labels).toEqual({ ko: 'ko-old' });
		expect(taskOutcomes(work.config)[0]?.labels).toEqual({ ko: 'ko-finished', ja: 'ja-complete' });
	});

	it('refuses a language that is not a code, an empty or too long label, and too many languages', () => {
		const at80 = 'é'.repeat(80);
		expect(codes(flow([{ ...good, labels: { 'KOR!': 'x' } }], [{ name: 'done', pattern: '^D' }])).some((entry) => entry.includes('labels'))).toBe(true);
		expect(codes(flow([{ ...good, labels: { ko: '' } }], [{ name: 'done', pattern: '^D' }])).some((entry) => entry.includes('labels.ko'))).toBe(true);
		expect(codes(flow([{ ...good, labels: { ko: at80 } }], [{ name: 'done', pattern: '^D' }]))).toEqual([]);
		// An emoji (two code units) at the cut: 79 letters and an emoji is 81 units, so it is refused as an option's label is.
		expect(codes(flow([{ ...good, labels: { ko: `${'é'.repeat(79)}\u{1F600}` } }], [{ name: 'done', pattern: '^D' }])).some((entry) => entry.includes('labels.ko'))).toBe(true);
		expect(codes(flow([good], [{ name: 'done', pattern: '^D', labels: { ko: 'x'.repeat(81) } }])).some((entry) => entry.includes('labels.ko'))).toBe(true);
		const many = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`l${String.fromCharCode(97 + index)}`, 'x']));
		expect(codes(flow([{ ...good, labels: many }], [{ name: 'done', pattern: '^D' }])).some((entry) => entry.includes('labels'))).toBe(true);
	});

	it('leaves a definition without labels exactly as it was', () => {
		const parsed = parseWorkflow(flow([{ name: 'stale', when: { exit: 2 } }], [{ name: 'done', pattern: '^D' }]));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const run = parsed.definition.nodes.find((node) => node.id === 'run')!;
		expect(execOutcomes(run.config)).toEqual([{ name: 'stale', when: { exit: 2 } }]);
	});
});

describe('[TC-PDFLOW-610] the words a reader sees for an outcome: the label in their language, else the name', () => {
	const outcome = { name: 'done', pattern: '^D', labels: { ko: 'ko-finished' } };

	it('picks the label of the language, the name in another or none, and ignores the region', () => {
		expect(outcomeLabel(outcome, 'ko')).toBe('ko-finished');
		expect(outcomeLabel(outcome, 'ko-KR')).toBe('ko-finished');
		expect(outcomeLabel(outcome, 'en')).toBe('done');
		expect(outcomeLabel(outcome, null)).toBe('done');
		expect(outcomeLabel({ name: 'done' }, 'ko')).toBe('done');
		expect(outcomeLabel('done', 'ko')).toBe('');
	});

	it('finds an outcome by its name in a step\'s config, and keeps any other name as it is', () => {
		const config = { outcomes: [outcome, { name: 'blocked', pattern: '^B' }] };
		expect(outcomeNameLabel(config, 'done', 'ko')).toBe('ko-finished');
		expect(outcomeNameLabel(config, 'blocked', 'ko')).toBe('blocked');
		expect(outcomeNameLabel(config, 'success', 'ko')).toBe('success');
		expect(outcomeNameLabel(undefined, 'done', 'ko')).toBe('done');
	});
});

describe('[TC-PDFLOW-612] the trace and the given branches keep using the outcome\'s name', () => {
	it('follows a given outcome by its name, and refuses its label as a branch', () => {
		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Trace',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'run', type: 'host.exec', config: { hostId: HOST, command: 'p', outcomes: [{ name: 'stale', when: { exit: 2 }, labels: { ko: 'ko-old' } }] }, position: at },
				{ id: 'a', type: 'notify', config: { title: 'a' }, position: at },
			],
			edges: [{ id: 'e0', from: 'start', to: 'run', when: 'success' }, { id: 'e1', from: 'run', to: 'a', when: 'stale' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const traced = traceWorkflow({ definition: parsed.definition, given: [{ nodeId: 'run', branch: 'stale' }] });
		expect(traced.visits.map((visit) => visit.nodeId)).toEqual(['start', 'run', 'a']);
		expect(givenBranchProblem(parsed.definition, [{ nodeId: 'run', branch: 'ko-old' }])).toContain('cannot take');
	});
});
