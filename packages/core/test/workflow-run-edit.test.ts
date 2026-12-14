import { describe, expect, it } from 'vitest';
import { applyRunEdit, parseWorkflow, stepHasStarted, WORKFLOW_SCHEMA, type WorkflowDefinition } from '../src/index.js';

const at = { x: 0, y: 0 };

/** start → pick → hold → ask → check(true: done, false: note) */
function definition(): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Flow',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: { x: 0, y: 0 } },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: { x: 0, y: 100 } },
			{ id: 'hold', type: 'delay', config: { ms: 1_000 }, position: { x: 0, y: 150 } },
			{ id: 'ask', type: 'agent.prompt', config: { text: 'Fix it' }, position: { x: 0, y: 200 } },
			{ id: 'check', type: 'condition', config: { left: '{{ nodes.ask.output.textBytes }}', op: 'gt', right: '0' }, position: { x: 0, y: 300 } },
			{ id: 'done', type: 'notify', config: { title: 'ok' }, position: { x: 0, y: 400 } },
			{ id: 'note', type: 'notify', config: { title: 'empty' }, position: { x: 200, y: 400 } },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'hold', when: 'success' },
			{ id: 'e6', from: 'hold', to: 'ask', when: 'success' },
			{ id: 'e3', from: 'ask', to: 'check', when: 'success' },
			{ id: 'e4', from: 'check', to: 'done', when: 'true' },
			{ id: 'e5', from: 'check', to: 'note', when: 'false' },
		],
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}

const none = new Set<string>();
const manual = { type: 'approval', config: { title: 'Check by hand', options: [{ id: 'done', label: 'Done' }] } };

describe('run edits', () => {
	it('[TC-PDFLOW-017] a step the engine has taken once has started; a row it only made has not', () => {
		expect(stepHasStarted({ status: 'queued', startedAt: null, attempt: 0 })).toBe(false);
		expect(stepHasStarted({ status: 'queued', startedAt: '2026-12-09T00:00:00Z', attempt: 0 })).toBe(true);
		expect(stepHasStarted({ status: 'queued', startedAt: null, attempt: 1 })).toBe(true);
		for (const status of ['running', 'waiting', 'succeeded', 'failed', 'skipped', 'needs-attention']) {
			expect(stepHasStarted({ status, startedAt: null, attempt: 0 })).toBe(true);
		}
	});

	it('[TC-PDFLOW-017] an update replaces the settings and names what changed, never the values', () => {
		const result = applyRunEdit(definition(), { action: 'update', nodeId: 'ask', node: { config: { text: 'Fix it properly' }, timeoutMs: 60_000 } }, none);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.fields).toEqual(['config.text', 'timeoutMs']);
		const ask = result.definition.nodes.find((node) => node.id === 'ask');
		expect(ask).toMatchObject({ type: 'agent.prompt', config: { text: 'Fix it properly' }, timeoutMs: 60_000, position: { x: 0, y: 200 } });
	});

	it('[TC-PDFLOW-017] a started step, the trigger and a change of type are refused', () => {
		expect(applyRunEdit(definition(), { action: 'update', nodeId: 'ask', node: { config: { text: 'x' } } }, new Set(['ask']))).toMatchObject({ ok: false, code: 'NODE_STARTED' });
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'ask' }, new Set(['ask']))).toMatchObject({ ok: false, code: 'NODE_STARTED' });
		expect(applyRunEdit(definition(), { action: 'insert', nodeId: 'ask', position: 'before', node: manual }, new Set(['ask']))).toMatchObject({ ok: false, code: 'NODE_STARTED' });
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'start' }, none)).toMatchObject({ ok: false, code: 'NODE_IS_TRIGGER' });
		expect(applyRunEdit(definition(), { action: 'update', nodeId: 'ask', node: { type: 'notify', config: { title: 'x' } } }, none)).toMatchObject({ ok: false, code: 'NODE_TYPE_CHANGED' });
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'nope' }, none)).toMatchObject({ ok: false, code: 'NODE_NOT_FOUND' });
	});

	it('[TC-PDFLOW-017] a delete joins what led to the step to what it led to; one that would break a template is refused', () => {
		const result = applyRunEdit(definition(), { action: 'delete', nodeId: 'hold' }, none);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.definition.nodes.map((node) => node.id)).not.toContain('hold');
		expect(result.definition.edges).toContainEqual(expect.objectContaining({ from: 'pick', to: 'ask', when: 'success' }));
		// `ask` types into the session `pick` holds: without it the prompt has nowhere to go.
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'pick' }, none)).toMatchObject({ ok: false, code: 'WORKFLOW_INVALID' });
		// `check` reads `ask`'s output: taking `ask` out would leave a template naming nothing.
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'ask' }, none)).toMatchObject({ ok: false, code: 'WORKFLOW_INVALID' });
		// A step that branches is not joined across: which branch would the edge mean?
		expect(applyRunEdit(definition(), { action: 'delete', nodeId: 'check' }, none)).toMatchObject({ ok: false, code: 'NODE_BRANCHES' });
	});

	it('[TC-PDFLOW-017] an insert goes on the edges into or out of the step and pushes what follows down', () => {
		const before = applyRunEdit(definition(), { action: 'insert', nodeId: 'ask', position: 'before', node: manual }, none);
		expect(before.ok).toBe(true);
		if (!before.ok) return;
		expect(before.nodeId).toBe('approval');
		expect(before.definition.edges).toContainEqual(expect.objectContaining({ from: 'hold', to: 'approval', when: 'success' }));
		expect(before.definition.edges).toContainEqual(expect.objectContaining({ from: 'approval', to: 'ask', when: 'success' }));
		expect(before.definition.edges.some((edge) => edge.from === 'hold' && edge.to === 'ask')).toBe(false);
		expect(before.definition.nodes.find((node) => node.id === 'approval')?.position).toEqual({ x: 0, y: 200 });
		expect(before.definition.nodes.find((node) => node.id === 'ask')?.position).toEqual({ x: 0, y: 300 });
		expect(before.definition.nodes.find((node) => node.id === 'pick')?.position).toEqual({ x: 0, y: 100 });

		const after = applyRunEdit(before.definition, { action: 'insert', nodeId: 'ask', position: 'after', node: manual }, none);
		expect(after.ok).toBe(true);
		if (!after.ok) return;
		expect(after.nodeId).toBe('approval-2');
		expect(after.definition.edges).toContainEqual(expect.objectContaining({ from: 'ask', to: 'approval-2', when: 'success' }));
		expect(after.definition.edges).toContainEqual(expect.objectContaining({ from: 'approval-2', to: 'check', when: 'success' }));
		expect(applyRunEdit(definition(), { action: 'insert', nodeId: 'check', position: 'after', node: manual }, none)).toMatchObject({ ok: false, code: 'NODE_BRANCHES' });
		expect(applyRunEdit(definition(), { action: 'insert', nodeId: 'ask', position: 'after', node: { type: 'trigger.manual', config: {} } }, none)).toMatchObject({ ok: false, code: 'NODE_TYPE_INVALID' });
		// What a person inserts is checked like anything saved: an approval needs a title.
		expect(applyRunEdit(definition(), { action: 'insert', nodeId: 'ask', position: 'after', node: { type: 'approval', config: {} } }, none)).toMatchObject({ ok: false, code: 'WORKFLOW_INVALID' });
	});

	it('[TC-PDFLOW-017] the definition an edit starts from is not changed', () => {
		const original = definition();
		const copy = JSON.stringify(original);
		applyRunEdit(original, { action: 'insert', nodeId: 'ask', position: 'before', node: manual }, none);
		applyRunEdit(original, { action: 'delete', nodeId: 'hold' }, none);
		expect(JSON.stringify(original)).toBe(copy);
		expect(at).toEqual({ x: 0, y: 0 });
	});

	it('[TC-PDFLOW-292] deleting a step keeps the main mark on the edge that now leaves the source', () => {
		const base = definition();
		const marked = { ...base, edges: base.edges.map((edge) => (edge.id === 'e2' ? { ...edge, main: true as const } : edge)) };
		const result = applyRunEdit(marked, { action: 'delete', nodeId: 'hold' }, none);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.definition.edges.filter((edge) => edge.from === 'pick').map((edge) => [edge.to, edge.main])).toEqual([['ask', true]]);
	});
});
