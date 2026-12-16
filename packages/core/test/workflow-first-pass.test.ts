import { describe, expect, it } from 'vitest';
import { emptySetting, notYetMessage, parseWorkflow, readNotYet, renderTemplate, renderTemplatePartial, traceWorkflow, WORKFLOW_SCHEMA, type TemplateContext, type WorkflowDefinition } from '../src/index.js';

type Raw = Record<string, unknown>;
const SAID = '{{ nodes.check.output.stdout }}';
const exec = (id: string, config: Raw = {}): Raw => ({ id, type: 'host.exec', group: 'loop', config: { hostId: '11111111-1111-4111-8111-111111111111', command: id, ...config } });

function looped(first: Raw, more: Raw[] = [], edges: Array<[string, string, string?]> = [[String(first.id), 'check']]): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA, name: 'Flow', inputs: [],
		nodes: [{ id: 'start', type: 'trigger.manual' }, { id: 'loop', type: 'repeat', config: { max: 2 } }, first, ...more, exec('check')].map((node) => ({ config: {}, position: { x: 0, y: 0 }, ...node })),
		edges: [['start', 'loop'], ...edges, ['check', 'loop', 'failure']].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? 'success' })),
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}

describe('[TC-PDAUTO-176] a trace of a command that reads a step which has not run', () => {
	it('[TC-PDAUTO-176] fails in the first pass, with the sentence the run would have', () => {
		for (const config of [{ args: [`work/${SAID}`] }, { args: [SAID] }, { cwd: SAID }]) {
			const trace = traceWorkflow({ definition: looped(exec('rm', config)) });
			const field = 'cwd' in config ? 'cwd' : 'args.0';
			const message = notYetMessage('nodes.check.output.stdout', { setting: field, group: 'loop' });
			expect(trace.end).toMatchObject({ kind: 'failed', code: 'TEMPLATE_MISSING' });
			expect(trace.unfilled).toMatchObject([{ nodeId: 'rm', pass: 1, field, expression: SAID, fails: true, message }]);
			expect(trace.visits.filter((visit) => visit.nodeId === 'check')).toEqual([]);
		}
	});

	it('[TC-PDAUTO-176] a prompt and a condition read it as empty, and nothing is listed', () => {
		const trace = traceWorkflow({ definition: looped({ id: 'keep', type: 'condition', group: 'loop', config: { left: `x${SAID}`, op: 'eq', right: 'x' } }) });
		expect(trace.visits.find((visit) => visit.nodeId === 'keep')).toMatchObject({ branch: 'true', unfilled: [] });
	});

	it('[TC-PDAUTO-176] a second pass whose value the trace was not given is listed, and not called a failure', () => {
		const definition = looped({ id: 'fresh', type: 'condition', group: 'loop', config: { left: '{{ repeat.loop.pass }}', op: 'eq', right: '1' } }, [exec('rm', { args: [SAID] })], [['fresh', 'check', 'true'], ['fresh', 'rm', 'false'], ['rm', 'check']]);
		const trace = traceWorkflow({ definition, given: [{ nodeId: 'check', branch: 'failure' }] });
		expect(trace.end.kind).toBe('succeeded');
		expect(trace.unfilled).toMatchObject([{ nodeId: 'rm', pass: 2, expression: SAID, fails: false, message: 'Nothing at nodes.check.output.stdout' }]);
		const told = traceWorkflow({ definition, given: [{ nodeId: 'check', branch: 'failure', output: { stdout: 'lint' } }] });
		expect(told.unfilled).toEqual([]);
		expect(told.visits.find((visit) => visit.nodeId === 'rm')?.inputs).toContainEqual({ field: 'args.0', value: 'lint', kind: 'rendered' });
	});
});

describe('[TC-PDAUTO-173] the sentence of a value that is not there yet', () => {
	const context = (nodes: TemplateContext['nodes'] = {}): TemplateContext => ({ inputs: {}, trigger: {}, nodes, loose: ['check'] });

	it('[TC-PDAUTO-173] is read back by the screen, also behind the step\'s name, and nothing else is taken for it', () => {
		const message = notYetMessage('nodes.check.output.stdout', { setting: 'args.1', group: 'loop' });
		const read = { setting: 'args.1', path: 'nodes.check.output.stdout', group: 'loop' };
		for (const said of [message, `rm: ${message}`, `loop: rm: ${message}`]) expect(readNotYet(said), said).toEqual(read);
		for (const said of [null, '', 'Nothing at nodes.check.output.stdout', 'inputs.x is empty, and this setting needs a value there']) expect(readNotYet(said)).toBeNull();
	});

	it('[TC-PDAUTO-173] is said for a step that has not finished, and not for one that finished without the value', () => {
		const at = emptySetting({ type: 'host.exec', group: 'loop' }, 'args', SAID, 'args.0');
		expect(renderTemplate(SAID, context(), { empty: at })).toMatchObject({ ok: false, code: 'TEMPLATE_MISSING', path: 'nodes.check.output.stdout', message: notYetMessage('nodes.check.output.stdout', { setting: 'args.0', group: 'loop' }) });
		expect(renderTemplate(SAID, context({ check: { output: null } }), { empty: at })).toMatchObject({ ok: false, message: 'Nothing at nodes.check.output.stdout' });
		expect(renderTemplatePartial(`a${SAID}`, context(), { empty: at })).toMatchObject({ value: `a${SAID}`, missing: ['nodes.check.output.stdout'], why: [notYetMessage('nodes.check.output.stdout', { setting: 'args.0', group: 'loop' })] });
		expect(renderTemplate(`a${SAID}`, context(), { empty: 'allow' })).toEqual({ ok: true, value: 'a', emptyParts: 1 });
	});
});
