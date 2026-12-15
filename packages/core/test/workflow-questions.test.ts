import { describe, expect, it } from 'vitest';
import { parseWorkflow, questionsProblems, QUESTIONS_MAX, readQuestions, WORKFLOW_SCHEMA } from '../src/index.js';

const at = { x: 0, y: 0 };

function flow(type: 'agent.task' | 'agent.wait', config: Record<string, unknown>): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Questions',
		inputs: [{ key: 'goal', label: 'Goal', type: 'text' }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'idle' }, position: at },
			{ id: 'step', type, config: { session: 'pick', ...(type === 'agent.task' ? { text: 'Tidy the README' } : {}), ...config }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'step', when: 'success' },
		],
	};
}

const codes = (raw: Record<string, unknown>): string[] => {
	const parsed = parseWorkflow(raw);
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path}`);
};

describe('[TC-PDFLOW-646] questions on a task or a wait is checked when it is saved', () => {
	it('takes { by: ai } with rules and max on both steps, and nothing changes without it', () => {
		for (const type of ['agent.task', 'agent.wait'] as const) {
			expect(codes(flow(type, {}))).toEqual([]);
			expect(codes(flow(type, { questions: { by: 'ai' } }))).toEqual([]);
			expect(codes(flow(type, { questions: { by: 'ai', rules: 'Never allow a push. Goal: {{ inputs.goal }}', max: 50 } }))).toEqual([]);
		}
		expect(readQuestions({})).toBeNull();
		expect(readQuestions({ questions: { by: 'ai' } })).toEqual({ by: 'ai', rules: null, max: QUESTIONS_MAX.default, model: null, personMinutes: null });
		expect(readQuestions({ questions: { by: 'ai', rules: 'Only tests', max: 3 } })).toEqual({ by: 'ai', rules: 'Only tests', max: 3, model: null, personMinutes: null });
	});

	it('refuses another answerer, a max out of range, rules too long, unknown settings and a rules template that reads nothing real', () => {
		expect(codes(flow('agent.task', { questions: { by: 'person' } }))).toEqual(['FIELD_INVALID nodes[2].config.questions.by']);
		expect(codes(flow('agent.wait', { questions: { by: 'ai', max: 0 } }))).toEqual(['FIELD_INVALID nodes[2].config.questions.max']);
		expect(codes(flow('agent.wait', { questions: { by: 'ai', max: 201 } }))).toEqual(['FIELD_INVALID nodes[2].config.questions.max']);
		expect(codes(flow('agent.task', { questions: { by: 'ai', rules: 'x'.repeat(4_001) } }))).toEqual(['FIELD_INVALID nodes[2].config.questions.rules']);
		expect(codes(flow('agent.task', { questions: { by: 'ai', always: true } }))).toEqual(['FIELD_INVALID nodes[2].config.questions.always']);
		expect(codes(flow('agent.task', { questions: 'ai' }))).toEqual(['FIELD_INVALID nodes[2].config.questions']);
		expect(codes(flow('agent.task', { questions: { by: 'ai', rules: 'Goal: {{ inputs.nothing }}' } }))).toContain('TEMPLATE_UNKNOWN_INPUT nodes[2].config.questions');
	});

	it('[TC-PDFLOW-646] max counts judge calls, 1 to 200, default 60, and an optional model name', () => {
		expect(readQuestions({ questions: { by: 'ai' } })).toEqual({ by: 'ai', rules: null, max: 60, model: null, personMinutes: null });
		expect(readQuestions({ questions: { by: 'ai', max: 200, model: 'haiku' } })).toMatchObject({ max: 200, model: 'haiku' });
		expect(questionsProblems({ by: 'ai', max: 201 }).map((p) => p.field)).toEqual(['max']);
		expect(questionsProblems({ by: 'ai', model: '--tools x' }).map((p) => p.field)).toEqual(['model']);
		expect(QUESTIONS_MAX).toEqual({ min: 1, max: 200, default: 60 });
	});
});
