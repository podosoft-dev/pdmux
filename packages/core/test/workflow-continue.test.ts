import { describe, expect, it } from 'vitest';
import { continueNeedsConfirm, parseWorkflow, planRunContinue, WORKFLOW_SCHEMA, type ContinueSourceStep, type WorkflowDefinition } from '../src/index.js';

const at = { x: 0, y: 0 };

/**
 * start → pick → launch → ask → tests ─(failure)→ report
 *                                     └─(success)→ check(true: done, false: note)
 */
function definition(): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Flow',
		inputs: [{ key: 'issue', label: 'Issue', type: 'string', default: 'x' }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'launch', type: 'agent.start', config: { program: 'claude' }, position: at },
			{ id: 'ask', type: 'agent.prompt', config: { text: 'Fix {{ inputs.issue }}' }, position: at },
			{ id: 'tests', type: 'host.exec', config: { command: 'make', args: ['test'] }, position: at },
			{ id: 'report', type: 'notify', config: { title: 'Tests failed: {{ nodes.tests.output.exitCode }}' }, position: at },
			{ id: 'check', type: 'condition', config: { left: '{{ nodes.tests.output.stdout }}', op: 'contains', right: 'ok' }, position: at },
			{ id: 'done', type: 'notify', config: { title: 'Done {{ nodes.tests.output.exitCode }}' }, position: at },
			{ id: 'note', type: 'notify', config: { title: 'No' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'launch', when: 'success' },
			{ id: 'e3', from: 'launch', to: 'ask', when: 'success' },
			{ id: 'e4', from: 'ask', to: 'tests', when: 'success' },
			{ id: 'e5', from: 'tests', to: 'report', when: 'failure' },
			{ id: 'e6', from: 'tests', to: 'check', when: 'success' },
			{ id: 'e7', from: 'check', to: 'done', when: 'true' },
			{ id: 'e8', from: 'check', to: 'note', when: 'false' },
		],
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}

const pick = { nodeId: 'pick', status: 'succeeded', output: { hostId: 'h', sessionKey: '$1', leaseId: 'l1', sessionName: 'w1' } };
const inputs = { issue: 'sort' };

function plan(steps: ContinueSourceStep[], startNodeId: string, given: Record<string, unknown> = inputs): ReturnType<typeof planRunContinue> {
	return planRunContinue(definition(), { steps, inputs: given, trigger: null }, startNodeId);
}

describe('[TC-PDFLOW-074] continuing a closed run from a step', () => {
	it('carries what finished before the step and runs the step and everything after it', () => {
		const steps: ContinueSourceStep[] = [
			{ nodeId: 'start', status: 'succeeded' },
			pick,
			{ nodeId: 'launch', status: 'succeeded', output: { program: 'claude' } },
			{ nodeId: 'ask', status: 'succeeded' },
			{ nodeId: 'tests', status: 'failed', output: { exitCode: 2 } },
			{ nodeId: 'report', status: 'failed' },
		];
		const result = plan(steps, 'tests');
		expect(result).toEqual({ ok: true, carried: ['pick', 'launch', 'ask'], runs: ['tests', 'report', 'check', 'done', 'note'], confirm: false, sessionNode: 'pick', passes: {} });
	});

	it('carries a failure the workflow went on from, with its output for the steps after it', () => {
		const steps: ContinueSourceStep[] = [
			pick,
			{ nodeId: 'launch', status: 'succeeded' },
			{ nodeId: 'ask', status: 'succeeded' },
			{ nodeId: 'tests', status: 'failed', output: { exitCode: 2 } },
			{ nodeId: 'report', status: 'failed' },
		];
		expect(plan(steps, 'report')).toMatchObject({ ok: true, carried: ['pick', 'launch', 'ask', 'tests'], runs: ['report'] });
	});

	it('carries a condition with its branch, so the branch it did not take stays untaken', () => {
		const steps: ContinueSourceStep[] = [
			pick,
			{ nodeId: 'launch', status: 'succeeded' },
			{ nodeId: 'ask', status: 'succeeded' },
			{ nodeId: 'tests', status: 'succeeded', output: { exitCode: 0, stdout: 'ok' } },
			{ nodeId: 'check', status: 'succeeded', branch: 'true' },
			{ nodeId: 'done', status: 'failed' },
		];
		expect(plan(steps, 'done')).toMatchObject({ ok: true, carried: ['pick', 'launch', 'ask', 'tests', 'check'], runs: ['done'] });
		// The branch not taken was never the person's to start from.
		expect(plan(steps, 'note')).toMatchObject({ ok: false, code: 'NODE_NOT_READY' });
	});

	it('asks for a confirmation when the step types into a session or starts a program', () => {
		const steps: ContinueSourceStep[] = [pick, { nodeId: 'launch', status: 'cancelled' }];
		expect(plan(steps, 'launch')).toMatchObject({ ok: true, carried: ['pick'], confirm: true, sessionNode: 'pick' });
		expect(continueNeedsConfirm('agent.prompt')).toBe(true);
		expect(continueNeedsConfirm('agent.answer')).toBe(true);
		expect(continueNeedsConfirm('agent.wait')).toBe(false);
		expect(continueNeedsConfirm('host.exec')).toBe(false);
	});

	it('refuses the trigger, a node it does not have, and a step whose earlier steps did not finish', () => {
		expect(plan([], 'start')).toMatchObject({ ok: false, code: 'NODE_IS_TRIGGER' });
		expect(plan([], 'gone')).toMatchObject({ ok: false, code: 'NODE_NOT_FOUND' });
		// The launch was cancelled when the run ended: it did not finish, so the prompt after it cannot start.
		const cut = plan([pick, { nodeId: 'launch', status: 'cancelled' }], 'ask');
		expect(cut).toMatchObject({ ok: false, code: 'NODE_NOT_READY', nodeIds: ['launch'] });
	});

	it('refuses a step whose own templates this run cannot fill', () => {
		const steps: ContinueSourceStep[] = [pick, { nodeId: 'launch', status: 'succeeded' }];
		// `ask` reads inputs.issue: present, so it is ready …
		expect(plan(steps, 'ask')).toMatchObject({ ok: true, confirm: true });
		// … and refused when the run being continued has no such input.
		expect(plan(steps, 'ask', {})).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'inputs.issue' });
		// A carried output without the field the step reads is refused too.
		const thin = (status: string): ContinueSourceStep[] => [pick, { nodeId: 'launch', status: 'succeeded' }, { nodeId: 'ask', status: 'succeeded' }, { nodeId: 'tests', status, output: {} }];
		expect(plan(thin('succeeded'), 'check')).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'nodes.tests.output.stdout' });
		// … except in a text a person reads, which says the value is missing instead (`workflow-person-text.ts`).
		expect(plan(thin('failed'), 'report')).toMatchObject({ ok: true });
	});

	it('leaves the trigger data unchecked for a screen that is not given it, and nothing else', () => {
		const hooked = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Hook',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'tell', type: 'notify', config: { title: '{{ trigger.body.ref }}' }, position: at },
				{ id: 'more', type: 'notify', config: { title: '{{ trigger.body.ref }} {{ nodes.tell.output.sent }}' }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'tell', when: 'success' },
				{ id: 'e2', from: 'tell', to: 'more', when: 'success' },
			],
		});
		if (!hooked.ok) throw new Error('invalid');
		const run = { steps: [] as ContinueSourceStep[], inputs: {}, trigger: null };
		expect(planRunContinue(hooked.definition, run, 'tell')).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'trigger.body.ref' });
		expect(planRunContinue(hooked.definition, run, 'tell', { checkTrigger: false })).toMatchObject({ ok: true, runs: ['tell', 'more'] });
		expect(planRunContinue(hooked.definition, { ...run, trigger: { body: { ref: 'main' } } }, 'tell')).toMatchObject({ ok: true });
	});

	it('[TC-PDFLOW-569] continuing from a notify step that reads notify.held is not refused', () => {
		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Held',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'tell', type: 'notify', config: { title: 'Build', key: 'build', minIntervalMinutes: 10, message: 'Held {{ notify.held }}' }, position: at },
			],
			edges: [{ id: 'e1', from: 'start', to: 'tell', when: 'success' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const run = { steps: [] as ContinueSourceStep[], inputs: {}, trigger: null };
		expect(planRunContinue(parsed.definition, run, 'tell')).toMatchObject({ ok: true, runs: ['tell'] });
	});

	it('[TC-PDFLOW-596] refuses up front a notify step that names notify.held before a reference that cannot be filled, as it does without it', () => {
		const build = (message: string) => {
			const parsed = parseWorkflow({
				schema: WORKFLOW_SCHEMA,
				name: 'Held',
				inputs: [],
				nodes: [
					{ id: 'start', type: 'trigger.manual', config: {}, position: at },
					{ id: 'tell', type: 'notify', config: { title: 'Build', key: 'build', minIntervalMinutes: 10, message }, position: at },
				],
				edges: [{ id: 'e1', from: 'start', to: 'tell', when: 'success' }],
			});
			if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
			return parsed.definition;
		};
		const run = { steps: [] as ContinueSourceStep[], inputs: {}, trigger: null };
		const plain = planRunContinue(build('{{ trigger.body.ref }}'), run, 'tell');
		const first = planRunContinue(build('Held {{ notify.held }} of {{ trigger.body.ref }}'), run, 'tell');
		expect(plain).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'trigger.body.ref' });
		expect(first).toEqual(plain);
		const title = planRunContinue(build('{{ trigger.body.ref }} {{ notify.held }}'), run, 'tell');
		expect(title).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'trigger.body.ref' });
	});

	it('refuses a session step whose session the run did not keep', () => {
		const steps: ContinueSourceStep[] = [{ nodeId: 'pick', status: 'succeeded', output: {} }, { nodeId: 'launch', status: 'succeeded' }];
		expect(plan(steps, 'ask')).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'session' });
	});

	it('refuses when a branch the run did not finish, not after the step, would run as well', () => {
		const parallel = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Two',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'a', type: 'delay', config: { ms: 1_000 }, position: at },
				{ id: 'b', type: 'delay', config: { ms: 1_000 }, position: at },
				{ id: 'x', type: 'delay', config: { ms: 1_000 }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'a', when: 'success' },
				{ id: 'e2', from: 'a', to: 'b', when: 'success' },
				{ id: 'e3', from: 'start', to: 'x', when: 'success' },
			],
		});
		if (!parallel.ok) throw new Error('invalid');
		const steps: ContinueSourceStep[] = [{ nodeId: 'a', status: 'succeeded' }, { nodeId: 'b', status: 'failed' }, { nodeId: 'x', status: 'cancelled' }];
		expect(planRunContinue(parallel.definition, { steps, inputs: {}, trigger: null }, 'b')).toMatchObject({ ok: false, code: 'BRANCH_OPEN', nodeIds: ['x'] });
		// `x` is not after `a` either: only a new run runs both.
		expect(planRunContinue(parallel.definition, { steps, inputs: {}, trigger: null }, 'a')).toMatchObject({ ok: false, code: 'BRANCH_OPEN' });
		const done: ContinueSourceStep[] = [{ nodeId: 'a', status: 'succeeded' }, { nodeId: 'b', status: 'failed' }, { nodeId: 'x', status: 'succeeded' }];
		expect(planRunContinue(parallel.definition, { steps: done, inputs: {}, trigger: null }, 'b')).toMatchObject({ ok: true, carried: ['a', 'x'], runs: ['b'] });
	});
});

describe('[TC-PDFLOW-653] a continued run reads the issue the old run was about', () => {
	it('[TC-PDFLOW-653] a step reading subject.key and subject.url resolves once the run gives the subject it inherits', () => {
		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'Issue',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'tell', type: 'notify', config: { title: '{{ subject.key }}', message: '{{ subject.url }}' }, position: at },
			],
			edges: [{ id: 'e1', from: 'start', to: 'tell', when: 'success' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const run = { steps: [] as ContinueSourceStep[], inputs: {}, trigger: null };
		expect(planRunContinue(parsed.definition, run, 'tell')).toMatchObject({ ok: false, code: 'REFERENCE_UNRESOLVED', path: 'subject.key' });
		expect(planRunContinue(parsed.definition, { ...run, subject: null }, 'tell')).toMatchObject({ ok: false, path: 'subject.key' });
		expect(planRunContinue(parsed.definition, { ...run, subject: { key: 'acme/app#1', url: 'https://github.com/acme/app/issues/1' } }, 'tell')).toMatchObject({ ok: true, runs: ['tell'] });
	});
});
