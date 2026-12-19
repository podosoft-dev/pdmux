import { describe, expect, it } from 'vitest';
import { parseWorkflow, planRunContinue, renderTemplate, RUN_KEYS, traceWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

const HOST = '00000000-0000-4000-8000-000000000001';
const run = { id: '00000000-0000-4000-8000-0000000000a1', workflowId: '00000000-0000-4000-8000-0000000000b1', dryRun: true, continuedFromRunId: null };

/** start → label (a command given `args`) → choose (reads whether the run only tries) → real. */
const raw = (args: string[]): Record<string, unknown> => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Release',
	inputs: [],
	nodes: [
		{ id: 'start', type: 'trigger.manual', config: {} },
		{ id: 'label', type: 'host.exec', config: { hostId: HOST, command: 'deploy', args } },
		{ id: 'choose', type: 'condition', config: { left: '{{ run.dryRun }}', op: 'eq', right: 'true' } },
		{ id: 'real', type: 'host.exec', config: { hostId: HOST, command: 'deploy', args: ['--go'] } },
	].map((node) => ({ ...node, position: { x: 0, y: 0 } })),
	edges: [
		{ id: 'e0', from: 'start', to: 'label', when: 'success' },
		{ id: 'e1', from: 'label', to: 'choose', when: 'success' },
		{ id: 'e2', from: 'choose', to: 'real', when: 'false' },
	],
});

function parsed(args: string[]): WorkflowDefinition {
	const result = parseWorkflow(raw(args));
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

describe('a run\'s own values in a template', () => {
	it('[TC-PDFLOW-990] id, workflowId, dryRun and continuedFromRunId are the four, and any other name is refused where it is written', () => {
		expect([...RUN_KEYS]).toEqual(['id', 'workflowId', 'dryRun', 'continuedFromRunId']);
		const context = { inputs: {}, trigger: {}, nodes: {}, run };
		expect(renderTemplate('{{ run.id }}/{{ run.workflowId }}/{{ run.dryRun }}', context)).toMatchObject({ ok: true, value: `${run.id}/${run.workflowId}/true` });
		expect(parseWorkflow(raw(['--run', '{{ run.id }}', '{{ run.workflowId }}', '{{ run.dryRun }}'])).ok).toBe(true);

		for (const name of ['run.secret', 'run', 'run.id.length', 'run.organizationId', 'run.ID']) {
			const refused = parseWorkflow(raw(['--run', `{{ ${name} }}`]));
			expect(refused.ok, name).toBe(false);
			if (refused.ok) continue;
			expect(refused.issues, name).toEqual([expect.objectContaining({ code: 'TEMPLATE_SYNTAX', nodeId: 'label', path: expect.stringContaining('config.args') })]);
		}
		const named = parseWorkflow(raw(['{{ run.secret }}']));
		expect(named.ok ? '' : named.issues[0]?.message).toContain('id, workflowId, dryRun, continuedFromRunId');
	});

	it('[TC-PDAUTO-495] the run it continues is empty text and does not exist in a run that continues none', () => {
		const at = (continuedFromRunId: string | null) => renderTemplate('from={{ run.continuedFromRunId }}', { inputs: {}, trigger: {}, nodes: {}, run: { ...run, continuedFromRunId } });
		expect(at(null)).toEqual({ ok: true, value: 'from=', emptyParts: 1 });
		expect(at(run.id)).toEqual({ ok: true, value: `from=${run.id}`, emptyParts: 0 });
		// A run can be continued from a step that reads it, also one that was an ordinary run.
		const definition = parsed(['{{ run.continuedFromRunId }}']);
		expect(planRunContinue(definition, { steps: [], inputs: {}, trigger: null }, 'label').ok).toBe(true);
	});

	it('[TC-PDFLOW-991] a trace makes no id up: it says the value is settled when the run starts', () => {
		const result = traceWorkflow({ definition: parsed(['--run={{ run.id }}']), given: [{ nodeId: 'label', branch: 'success' }] });
		expect(result.unfilled.find((item) => item.nodeId === 'label')).toMatchObject({
			expression: '{{ run.id }}', code: 'TEMPLATE_MISSING', message: 'run.id is settled when the run starts', fails: false,
		});
		expect(result.visits.find((visit) => visit.nodeId === 'label')?.inputs.find((input) => input.field.startsWith('args'))?.value).toContain('{{ run.id }}');
		// Nor does it choose a way from one: whether the run only tries is not known either.
		expect(result.unfilled.find((item) => item.nodeId === 'choose')).toMatchObject({ expression: '{{ run.dryRun }}', fails: false });
		expect(result.visits.some((visit) => visit.nodeId === 'real')).toBe(false);
		// A path that is missing in the ordinary way keeps its own sentence.
		const other = traceWorkflow({ definition: parsed(['{{ trigger.body.ref }}']), given: [{ nodeId: 'label', branch: 'success' }] });
		expect(other.unfilled.find((item) => item.nodeId === 'label')?.message).toBe('Nothing at trigger.body.ref');
	});

	it('[TC-PDFLOW-986] a step that reads them can be continued from: the new run has its own', () => {
		const steps = [{ nodeId: 'start', status: 'succeeded' as const, output: {}, pass: 0 }];
		expect(planRunContinue(parsed(['{{ run.id }}']), { steps, inputs: {}, trigger: null }, 'label')).toMatchObject({ ok: true });
	});
});
