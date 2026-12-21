import { describe, expect, it } from 'vitest';
import { issueStateValues, parseWorkflow, planRunContinue, stateChange, stateFits, traceWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

/** What a workflow remembers of each issue, as a definition writes it, a template reads it and a trace shows it. */

const at = { x: 0, y: 0 };
type Config = Record<string, unknown>;
const document = (nodes: Array<{ id: string; type: string; config: Config }>, issues: unknown = { state: ['judged', 'watch'] }): Config => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Issue',
	inputs: [],
	...(issues === null ? {} : { issues }),
	nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, ...nodes].map((node) => ({ ...node, position: at })),
	edges: nodes.map((node, index) => ({ id: `e${index}`, from: nodes[index - 1]?.id ?? 'start', to: node.id, when: nodes[index - 1]?.type === 'condition' ? 'true' : 'success' })),
});
const refusals = (value: unknown): string[] => {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
};
const parsed = (value: unknown): WorkflowDefinition => {
	const result = parseWorkflow(value);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
};
const set = (values: unknown): { id: string; type: string; config: Config } => ({ id: 'remember', type: 'subject.set', config: { values } });
const say = (message: string): { id: string; type: string; config: Config } => ({ id: 'tell', type: 'notify', config: { title: 'Issue', message } });
const find = (state: unknown, more: Config = {}): { id: string; type: string; config: Config } => ({ id: 'find', type: 'issue.find', config: { connection: 'tracker', state, ...more } });

describe('[TC-PDAUTO-654] the names a workflow remembers values under', () => {
	it('[TC-PDAUTO-654] are kept, and a definition without them has no such key', () => {
		expect(parsed(document([set({ judged: 'x', watch: '' })])).issues).toEqual({ state: ['judged', 'watch'] });
		for (const none of [null, {}, { state: [] }]) expect(parsed(document([say('x')], none))).not.toHaveProperty('issues');
	});

	it('[TC-PDAUTO-654] are 16 at most, each once and each a plain name', () => {
		const names = Array.from({ length: 17 }, (_, index) => `n${index}`);
		expect(refusals(document([say('x')], { state: names }))).toEqual(['FIELD_INVALID issues.state']);
		expect(refusals(document([say('x')], { state: names.slice(1) }))).toEqual([]);
		for (const bad of ['Judged', '1st', 'a-b', '', 'a'.repeat(33), '__proto__', 7]) expect(refusals(document([say('x')], { state: [bad] }))).toEqual(['SUBJECT_STATE_NAME issues.state[0]']);
		expect(refusals(document([say('x')], { state: ['a', 'a'] }))).toEqual(['SUBJECT_STATE_NAME issues.state[1]']);
		expect(refusals(document([say('x')], { state: ['a'], stage: [] }))).toEqual(['UNKNOWN_FIELD issues.stage']);
	});

	it('[TC-PDAUTO-654] a name that is not listed is refused when the workflow is saved, in a template, a condition, a step and a filter', () => {
		expect(refusals(document([say('{{ subject.state.judged }} {{ subject.key }}')]))).toEqual([]);
		for (const path of ['subject.state.other', 'subject.state', 'subject.state.judged.length', 'subject.judged', 'subject.state.constructor']) {
			expect([path, refusals(document([say(`{{ ${path} }}`)]))]).toEqual([path, ['TEMPLATE_UNKNOWN_SUBJECT message']]);
		}
		expect(refusals(document([say('{{ subject.state.judged }}')], null))).toEqual(['TEMPLATE_UNKNOWN_SUBJECT message']);
		expect(refusals(document([{ id: 'ask', type: 'condition', config: { left: '{{ subject.state.other }}', op: 'exists' } }]))).toEqual(['TEMPLATE_UNKNOWN_SUBJECT left']);
		expect(refusals(document([set({ other: 'x' })]))).toEqual(['SUBJECT_STATE_UNKNOWN values.other']);
		expect(refusals(document([set({ judged: '{{ subject.state.other }}' })]))).toEqual(['TEMPLATE_UNKNOWN_SUBJECT values']);
		expect(refusals(document([find({ other: { is: '' } })]))).toEqual(['SUBJECT_STATE_UNKNOWN state.other']);
	});

	it('[TC-PDAUTO-654] a value never written is an empty text, and is refused where an empty input is', () => {
		const context = { inputs: {}, trigger: {}, nodes: {}, subject: { state: issueStateValues(['judged'], {}) } };
		const args = (text: string): Config => document([{ id: 'run', type: 'host.exec', config: { command: 'rm', args: [text], hostId: '3f2b8c1e-0000-4000-8000-000000000001' } }], { state: ['judged'] });
		const traced = (value: Config, subjectState: Record<string, string>): unknown => traceWorkflow({ definition: parsed(value), subjectState }).unfilled.map(({ code, expression }) => [code, expression]);
		expect(context.subject.state).toEqual({ judged: '' });
		expect(traced(args('work/{{ subject.state.judged }}'), { judged: '' })).toEqual([['TEMPLATE_MISSING', '{{ subject.state.judged }}']]);
		expect(traced(args('work/{{ subject.state.judged }}'), { judged: 'a' })).toEqual([]);
		expect(traced(document([say('[{{ subject.state.judged }}]')]), { judged: '' })).toEqual([]);
	});

	it('[TC-PDAUTO-654] a run can be continued from a step that reads one', () => {
		const definition = parsed(document([set({ judged: '1' }), say('{{ subject.state.judged }}')]));
		const steps = [{ nodeId: 'start', nodeType: 'trigger.manual', status: 'succeeded', pass: 0, branch: null, output: {} }, { nodeId: 'remember', nodeType: 'subject.set', status: 'succeeded', pass: 0, branch: null, output: {} }];
		const plan = planRunContinue(definition, { steps: steps as unknown as Parameters<typeof planRunContinue>[1]['steps'], inputs: {}, trigger: {}, subject: null }, 'tell');
		expect(plan).toMatchObject({ ok: true });
	});
});

describe('[TC-PDAUTO-653] what subject.set would write', () => {
	it('[TC-PDAUTO-653] 500 characters fit, counted as a person counts them, and one more is refused and not cut', () => {
		const fits = '🗂'.repeat(500);
		expect(stateChange([['judged', fits], ['watch', '']])).toEqual({ ok: true, values: { judged: fits }, cleared: ['watch'] });
		expect(stateChange([['judged', `${fits}a`]])).toEqual({ ok: false, name: 'judged', length: 501 });
	});

	it('[TC-PDAUTO-653] names one value or more, each a text', () => {
		expect(refusals(document([set({})]))).toEqual(['FIELD_INVALID values']);
		expect(refusals(document([set('judged')]))).toEqual(['FIELD_INVALID values']);
		expect(refusals(document([set({ judged: 7 })]))).toEqual(['FIELD_INVALID values.judged']);
		expect(refusals(document([{ ...set({}), config: {} }]))).toEqual(['FIELD_REQUIRED values']);
	});
});

describe('[TC-PDAUTO-655] the state filter of issue.find', () => {
	it('[TC-PDAUTO-655] takes one of is and isNot for each name, as text and not a template', () => {
		expect(refusals(document([find({ watch: { is: '' }, judged: { isNot: '@lastComment' } })]))).toEqual([]);
		for (const bad of [{ is: '', isNot: '' }, {}, 'x', { is: 7 }, { are: '' }, { is: '{{ subject.key }}' }, { is: 'a'.repeat(501) }]) expect(refusals(document([find({ judged: bad })]))).toEqual(['FIELD_INVALID state.judged']);
		expect(refusals(document([find({ judged: { is: '' } }, { peek: true })]))).toEqual([]);
		expect(refusals(document([find({ judged: { is: '' } }, { peek: true, recentMinutes: 5 })]))).toEqual(['FIELD_INVALID state']);
	});

	it('[TC-PDAUTO-655] without a comment and without a value both are empty, so they are the same', () => {
		expect([stateFits('', { is: '@lastComment' }), stateFits('', { isNot: '@lastComment' })]).toEqual([true, false]);
		expect([stateFits('7', { isNot: '@lastComment' }, '8'), stateFits('8', { isNot: '@lastComment' }, '8'), stateFits('7', { isNot: '@lastComment' })]).toEqual([true, false, true]);
		expect([stateFits('a', { is: 'a' }), stateFits('a', { is: '' }), stateFits('a', { isNot: '' })]).toEqual([true, false, true]);
	});
});

describe('[TC-PDAUTO-658] a trace of what is remembered', () => {
	it('[TC-PDAUTO-658] a name that was not given is said to be not given, and a later step reads what subject.set would have written', () => {
		const read = document([say('[{{ subject.state.judged }}]')]);
		expect(traceWorkflow({ definition: parsed(read) }).unfilled).toMatchObject([{ expression: '{{ subject.state.judged }}' }]);
		const written = traceWorkflow({ definition: parsed(document([set({ judged: 'new {{ subject.key }}', watch: '' }), say('[{{ subject.state.judged }}] [{{ subject.state.watch }}]')])), subject: { key: 'OPS-1', url: null }, subjectState: { judged: 'old', watch: 'y' } });
		expect(written.unfilled).toEqual([]);
		expect(written.visits.find((visit) => visit.nodeId === 'tell')?.inputs).toContainEqual(expect.objectContaining({ field: 'message', value: '[new OPS-1] []' }));
		expect(written.visits.find((visit) => visit.nodeId === 'remember')?.inputs).toContainEqual(expect.objectContaining({ field: 'values.judged', value: 'new OPS-1' }));
	});
});
