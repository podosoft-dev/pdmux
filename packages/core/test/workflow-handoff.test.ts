import { describe, expect, it } from 'vitest';
import {
	cleanupKindRefusal,
	edgeConditions,
	handoffMessage,
	HANDOFF_TYPE,
	notifySeverityOf,
	parseWorkflow,
	planRunContinue,
	PDMUX_NOTIFY_EVENTS,
	WORKFLOW_SCHEMA,
	type ContinueSourceStep,
	type WorkflowDefinition,
} from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '00000000-0000-4000-8000-000000000001';

/** start → pick → build ─(failure)→ person (hand-over); build ─(success)→ done. */
function handedOver(): Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] } {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Build',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'build', type: 'host.exec', config: { command: 'make' }, position: at },
			{
				id: 'person',
				type: HANDOFF_TYPE,
				config: { message: 'The build stopped at {{ nodes.build.output.exitCode }}', localized: { de: { message: 'Der Bau ist stehen geblieben' } } },
				position: at,
			},
			{ id: 'done', type: 'notify', config: { title: 'Built' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'build', when: 'success' },
			{ id: 'e3', from: 'build', to: 'person', when: 'failure' },
			{ id: 'e4', from: 'build', to: 'done', when: 'success' },
		],
	};
}

function codes(value: unknown): string[] {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues.map((issue) => issue.code);
}

function parsed(value: unknown): WorkflowDefinition {
	const result = parseWorkflow(value);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

describe('[TC-PDFLOW-088] a hand-over ends a path for a person', () => {
	it('is a step with a message in more languages that nothing follows', () => {
		expect(codes(handedOver())).toEqual([]);
		expect(edgeConditions({ type: HANDOFF_TYPE, config: {} })).toEqual([]);

		const next = handedOver();
		next.edges.push({ id: 'e5', from: 'person', to: 'done', when: 'success' });
		expect(codes(next)).toEqual(['HANDOFF_IS_END']);

		// `continue` would follow success edges a hand-over cannot have and end the run as a success.
		const keepGoing = handedOver();
		(keepGoing.nodes[3] as Record<string, unknown>).onError = 'continue';
		expect(codes(keepGoing)).toEqual(['FIELD_INVALID']);

		const silent = handedOver();
		(silent.nodes[3] as { config: Record<string, unknown> }).config = {};
		expect(codes(silent)).toEqual(['FIELD_REQUIRED']);

		// Only the message is translated: there is no title to translate.
		const titled = handedOver();
		(titled.nodes[3] as { config: Record<string, unknown> }).config.localized = { de: { title: 'Titel' } };
		expect(codes(titled)).toEqual(['UNKNOWN_FIELD']);
	});

	it('is not a clean-up step: the clean-up runs after the end and cannot hand the run over', () => {
		expect(cleanupKindRefusal(HANDOFF_TYPE)).toMatch(/cannot hand the run over/);
		const cleanup = handedOver();
		cleanup.nodes.push({ id: 'clean', type: 'cleanup.start', config: {}, position: at }, { id: 'again', type: HANDOFF_TYPE, config: { message: 'x' }, position: at });
		cleanup.edges.push({ id: 'c1', from: 'clean', to: 'again', when: 'success' });
		expect(codes(cleanup)).toEqual(['CLEANUP_KIND']);
	});

	it('says its message in the reader language the author wrote, else as written', () => {
		const output = { message: 'The build stopped at 2', localized: { de: { message: 'Der Bau ist stehen geblieben' } } };
		expect(handoffMessage(output, 'de-DE')).toBe('Der Bau ist stehen geblieben');
		expect(handoffMessage(output, 'en')).toBe('The build stopped at 2');
		expect(handoffMessage(output, 'ja')).toBe('The build stopped at 2');
		expect(handoffMessage(null, 'en')).toBe('');
	});

	it('is announced as its own warning event, so a notifier rule can route it apart from a failure', () => {
		expect(PDMUX_NOTIFY_EVENTS.map((entry) => entry.event)).toContain('workflow.run.handed-over');
		expect(notifySeverityOf('workflow.run.handed-over')).toBe('warning');
	});

	it('is never carried into a continued run: carried, it would end the new run before it starts', () => {
		// A second branch beside the build, cut off when the run was handed over.
		const raw = handedOver();
		raw.nodes.push({ id: 'lint', type: 'host.exec', config: { hostId: HOST, command: 'lint' }, position: at });
		raw.edges.push({ id: 'e6', from: 'pick', to: 'lint', when: 'success' });
		const definition = parsed(raw);
		const steps: ContinueSourceStep[] = [
			{ nodeId: 'start', status: 'succeeded' },
			{ nodeId: 'pick', status: 'succeeded', output: { hostId: HOST, sessionKey: '$1', leaseId: 'l1' } },
			{ nodeId: 'build', status: 'failed', output: { exitCode: 2 } },
			{ nodeId: 'person', status: 'succeeded', output: { message: 'x' } },
			{ nodeId: 'lint', status: 'cancelled' },
		];
		// From the failed build of a run without the second branch: the hand-over is after it and
		// runs again only if the build fails again.
		const single = steps.filter((step) => step.nodeId !== 'lint');
		expect(planRunContinue(parsed(handedOver()), { steps: single, inputs: {}, trigger: null }, 'build')).toMatchObject({ ok: true, carried: ['pick'], runs: ['build', 'person', 'done'] });
		// From the cut-off branch: the old hand-over stays behind, so the failed build would reach it
		// again in the new run, beside the branch asked for. That is refused, not run unasked.
		expect(planRunContinue(definition, { steps, inputs: {}, trigger: null }, 'lint')).toMatchObject({ ok: false, code: 'BRANCH_OPEN', nodeIds: ['person'] });
	});
});
