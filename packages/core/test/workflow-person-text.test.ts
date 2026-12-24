import { describe, expect, it } from 'vitest';
import {
	missingRule, parseWorkflow, planRunContinue, renderNodeFields, renderTemplate, renderTemplatePartial, traceWorkflow, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA,
	type TemplateContext, type TraceGiven, type TraceResult, type WorkflowDefinition,
} from '../src/index.js';

type Raw = Record<string, unknown>;
const HOST = '11111111-1111-4111-8111-111111111111';
const SAID = '{{ nodes.check.output.stdout }}';
const FAILED: TraceGiven = { nodeId: 'first', branch: 'failure' };
const command = (id: string, config: Raw = {}, extra: Raw = {}): Raw => ({ id, type: 'host.exec', config: { hostId: HOST, command: id, ...config }, ...extra });

function made(nodes: Raw[], edges: Array<[string, string, string?]>, extra: Raw = {}): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA, name: 'Flow', inputs: [],
		nodes: [{ id: 'start', type: 'trigger.manual' }, ...nodes].map((node) => ({ config: {}, position: { x: 0, y: 0 }, ...node })),
		edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? 'success' })),
		...extra,
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}

/** `first`, then `check`; `first`'s failure goes past `check`, to `after`. */
const straight = (after: Raw): WorkflowDefinition => made([command('first'), command('check'), { id: 'after', ...after }], [['start', 'first'], ['first', 'check'], ['first', 'after', 'failure'], ['check', 'after']]);
/** The same inside a repeat group, with `after` on the group's failure. */
const looped = (after: Raw, inside: Raw[] = [], edges: Array<[string, string, string?]> = []): WorkflowDefinition => made(
	[{ id: 'loop', type: 'repeat', config: { max: 3 } }, command('first', {}, { group: 'loop' }), command('check', {}, { group: 'loop' }), ...inside, { id: 'after', ...after }],
	[['start', 'loop'], ['first', 'check'], ['check', 'loop', 'failure'], ['loop', 'after', 'failure'], ...edges],
);
const seen = (trace: TraceResult): Raw | undefined => trace.visits.find((visit) => visit.nodeId === 'after') as unknown as Raw | undefined;
const removing = { type: 'host.exec', config: { hostId: HOST, command: 'rm', args: ['-rf', `work/${SAID}`] } };
const telling = { type: 'notify', config: { title: 'Stopped', message: `check said: ${SAID}` } };

describe('[TC-PDAUTO-171] every setting that holds a template says what a missing value does to it', () => {
	// ⚠ THE WHOLE LIST, NOT A SAMPLE: `mark` is a text a person reads, `empty` a setting whose absence is an answer, and everything else
	// fails the step. A new template setting is missing here until somebody decides which it is.
	const MARK = ['approval.localized', 'approval.message', 'approval.title', 'handoff.localized', 'handoff.message', 'issue.move.comment', 'issue.update.comment', 'notify.message', 'notify.title'];
	const EMPTY = ['claim.check.paths', 'claim.set.branch', 'claim.set.issue', 'claim.set.paths', 'session.pick.prefer', 'session.tag.tags'];
	const ERROR = [
		'agent.answer.text', 'agent.judge.ai', 'agent.judge.cwd', 'agent.judge.prompt', 'agent.prompt.text', 'agent.run.ai', 'agent.run.cwd', 'agent.run.prompt', 'agent.start.cwd', 'agent.task.nudge', 'agent.task.questions', 'agent.task.text', 'agent.wait.questions',
		// Its facts say "not given" themselves (`approval-facts.ts`).
		'approval.facts',
		'claim.check.repo', 'claim.release.repo', 'claim.set.repo', 'condition.left', 'condition.right', 'host.exec.args', 'host.exec.cwd', 'host.exec.outcomes', 'http.request.body', 'http.request.path',
		'issue.get.issue', 'issue.get.save', 'issue.move.issue', 'issue.move.to', 'issue.update.addLabels', 'issue.update.issue', 'issue.update.removeLabels', 'issue.update.status', 'notify.key', 'session.pick.ai',
	];
	const HOLDS = new Set(['template', 'templates', 'json', 'localized', 'save', 'execOutcomes', 'questions', 'facts']);

	it('[TC-PDAUTO-171] lists them all', () => {
		const found: Record<string, string[]> = { mark: [], empty: [], error: [] };
		for (const [type, spec] of Object.entries(WORKFLOW_NODE_TYPES)) {
			for (const [name, field] of Object.entries(spec.fields)) if (HOLDS.has(field.kind)) found[missingRule({ type, config: {} }, name)]?.push(`${type}.${name}`);
		}
		expect({ mark: found.mark?.sort(), empty: found.empty?.sort(), error: found.error?.sort() }).toEqual({ mark: MARK, empty: EMPTY, error: ERROR });
		expect(missingRule({ type: 'condition', config: { op: 'exists' } }, 'left')).toBe('empty');
	});

	it('[TC-PDAUTO-171] only a step\'s output is marked, in the text a step sends and in the one a trace shows', () => {
		const context: TemplateContext = { inputs: {}, trigger: {}, nodes: { check: { output: { stdout: '' } } } };
		expect(renderTemplate('a {{ nodes.gone.output.x }} b {{ nodes.check.output.y }}{{ nodes.check.output.stdout }}', context, { missing: 'mark' })).toMatchObject({ ok: true, value: 'a — b —' });
		expect(renderTemplatePartial('a {{ nodes.gone.output.x }}', context, { missing: 'mark' })).toMatchObject({ value: 'a —', missing: ['nodes.gone.output.x'], marked: ['nodes.gone.output.x'] });
		for (const path of ['inputs.x', 'trigger.body.x', 'subject.key', 'repeat.loop.pass', 'end.code', 'notify.held']) {
			expect(renderTemplate(`a {{ ${path} }}`, context, { missing: 'mark' }), path).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING', path });
			expect(renderTemplatePartial(`a {{ ${path} }}`, context, { missing: 'mark' }), path).toMatchObject({ value: `a {{ ${path} }}`, missing: [path], marked: [] });
		}
		expect(renderNodeFields({ type: 'session.tag', config: { tags: [SAID] } }, { inputs: {}, trigger: {}, nodes: {} }, { first: true })).toMatchObject({ problems: [], fields: [{ field: 'tags.0', value: '' }] });
		// Inside a group that is running, a step that has not run yet reads empty, as it always has.
		expect(renderNodeFields({ type: 'notify', config: { title: `[${SAID}]` } }, { inputs: {}, trigger: {}, nodes: {}, loose: ['check'] }, { first: true })).toMatchObject({ problems: [], fields: [{ value: '[]' }] });
	});
});

describe('[TC-PDAUTO-168] a trace past a step that did not run', () => {
	it('[TC-PDAUTO-168] says that a command which reads it fails, in a group and outside one', () => {
		for (const definition of [straight(removing), looped(removing)]) {
			const trace = traceWorkflow({ definition, given: [FAILED] });
			expect(trace.end).toMatchObject({ kind: 'failed', nodeId: 'after', code: 'TEMPLATE_MISSING' });
			expect(seen(trace)).toMatchObject({ status: 'failed', code: 'TEMPLATE_MISSING', unfilled: [{ field: 'args.1', expression: SAID, fails: true }] });
		}
	});

	it('[TC-PDAUTO-168] says that a notification which reads it goes out, and what is missing from it', () => {
		for (const definition of [straight(telling), looped(telling)]) {
			const trace = traceWorkflow({ definition, given: [FAILED] });
			expect(trace.end.kind).toBe('succeeded');
			expect(seen(trace)).toMatchObject({ status: 'succeeded', unfilled: [{ field: 'message', expression: SAID, fails: false, marked: true }] });
			expect((seen(trace)?.inputs as Array<{ field: string; value: string }>).find((input) => input.field === 'message')?.value).toBe('check said: —');
		}
	});

	it('[TC-PDAUTO-168] a condition that asks whether it is there answers no', () => {
		const trace = traceWorkflow({ definition: straight({ type: 'condition', config: { left: SAID, op: 'exists' } }), given: [FAILED] });
		expect(seen(trace)).toMatchObject({ branch: 'false', unfilled: [] });
	});

	it('[TC-PDAUTO-168] a step it visited without its output stays "not given", and nothing fails', () => {
		for (const after of [removing, telling]) {
			const trace = traceWorkflow({ definition: straight(after) });
			expect(trace.end.kind).toBe('succeeded');
			expect(seen(trace)).toMatchObject({ status: 'succeeded', unfilled: [{ expression: SAID, fails: false }] });
			expect((seen(trace)?.unfilled as Raw[])[0]).not.toHaveProperty('marked');
		}
	});

	it('[TC-PDAUTO-168] reads what an earlier pass said when the last one failed before it', () => {
		const given: TraceGiven[] = [{ nodeId: 'check', pass: 1, branch: 'failure', output: { stdout: 'two tests fail' } }, { ...FAILED, pass: 2 }];
		expect(seen(traceWorkflow({ definition: looped(telling), given }))).toMatchObject({ status: 'succeeded', unfilled: [] });
		expect(traceWorkflow({ definition: looped(removing), given }).end.kind).toBe('succeeded');
	});

	it('[TC-PDAUTO-168] a step beside the one that failed might have run by then, so it is not given', () => {
		// `quick` starts with `first` and `check2` follows it: in a run, `check2` may have finished before `first` failed.
		const beside = (text: string): WorkflowDefinition => looped({ type: 'host.exec', config: { hostId: HOST, command: 'rm', args: [text] } }, [
			{ id: 'open', type: 'delay', config: { ms: 1000 }, group: 'loop' }, command('quick', {}, { group: 'loop' }), command('check2', {}, { group: 'loop' }),
		], [['open', 'first'], ['open', 'quick'], ['quick', 'check2']]);
		expect(traceWorkflow({ definition: beside('{{ nodes.check2.output.stdout }}'), given: [FAILED] }).end.kind).toBe('succeeded');
		expect(traceWorkflow({ definition: beside(SAID), given: [FAILED] }).end).toMatchObject({ kind: 'failed', code: 'TEMPLATE_MISSING' });
		// The same in the run's own clean-up, after a failure nothing catches.
		const cleaned = made(
			[command('first'), command('check'), command('quick'), command('check2'), { id: 'clean', type: 'cleanup.start' }, command('rm', { args: ['{{ nodes.check2.output.stdout }}'] }), command('rm2', { args: [SAID] })],
			[['start', 'first'], ['start', 'quick'], ['first', 'check'], ['quick', 'check2'], ['clean', 'rm'], ['clean', 'rm2']],
		);
		const trace = traceWorkflow({ definition: cleaned, given: [FAILED] });
		expect(trace.visits.filter((visit) => visit.cleanup).map((visit) => [visit.nodeId, visit.status])).toEqual([['clean', 'succeeded'], ['rm', 'succeeded'], ['rm2', 'failed']]);
	});

	it('[TC-PDAUTO-168] a step beside the reader in its group may have run by then, so it is not given', () => {
		// Both start when `open` ends. The walk comes to the reader first; in a run either may be the quicker one.
		const inside = { group: 'loop' };
		const beside = (text: string): WorkflowDefinition => made(
			[{ id: 'loop', type: 'repeat', config: { max: 1 } }, { id: 'open', type: 'delay', config: { ms: 1000 }, ...inside }, command('reader', { args: [text] }, inside), command('other', {}, inside), command('next', {}, inside)],
			[['start', 'loop'], ['open', 'reader'], ['open', 'other'], ['reader', 'next']],
		);
		const read = (text: string): TraceResult => traceWorkflow({ definition: beside(text), inputs: {} });
		const trace = read('{{ nodes.other.output.stdout }}');
		expect(trace.visits.map((visit) => visit.nodeId)).toEqual(['start', 'loop', 'open', 'reader', 'other', 'next']);
		expect(trace.end.kind).toBe('succeeded');
		expect(trace.unfilled).toMatchObject([{ nodeId: 'reader', fails: false }]);
		// One that comes after the reader has not run for certain.
		expect(read('{{ nodes.next.output.stdout }}').end).toMatchObject({ kind: 'failed', code: 'TEMPLATE_MISSING' });
	});
});

describe('[TC-PDAUTO-169] continuing from a text with a value that is not there', () => {
	const steps = [{ nodeId: 'start', status: 'succeeded' }, { nodeId: 'first', status: 'failed' }, { nodeId: 'after', status: 'failed' }];
	it('[TC-PDAUTO-169] is allowed for a text a person reads, and still refused for a command', () => {
		const plan = (after: Raw): ReturnType<typeof planRunContinue> => planRunContinue(straight(after), { steps, inputs: {}, trigger: null }, 'after');
		expect(plan(telling)).toMatchObject({ ok: true, runs: ['after'] });
		expect(plan(removing)).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED' });
		expect(plan({ type: 'notify', config: { title: 'x', key: SAID, minIntervalMinutes: 5 } })).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED' });
	});
});
