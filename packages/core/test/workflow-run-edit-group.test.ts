import { describe, expect, it } from 'vitest';
import { applyRunEdit, parseWorkflow, RUN_EDIT_CHANGEABLE, RUN_EDIT_KEPT, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from '../src/index.js';

const at = { x: 0, y: 0 };
const none = new Set<string>();

/**
 * start → review(repeat, 3 passes) → end, and inside the group:
 * check -true→ nudge → wrap → (again) review; check -false→ wrap
 */
function grouped(): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Reports',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'review', type: 'repeat', config: { max: 3 }, position: at },
			{ id: 'check', type: 'condition', group: 'review', config: { left: '{{ repeat.review.pass }}', op: 'gt', right: '1' }, position: at },
			{ id: 'nudge', type: 'delay', group: 'review', name: 'Nudge', config: { ms: 1_000 }, timeoutMs: 5_000, position: at },
			{ id: 'wrap', type: 'notify', group: 'review', config: { title: 'Pass done' }, position: at },
			{ id: 'end', type: 'notify', config: { title: 'Finished' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'review', when: 'success' },
			{ id: 'e2', from: 'check', to: 'nudge', when: 'true' },
			{ id: 'e3', from: 'check', to: 'wrap', when: 'false' },
			{ id: 'e4', from: 'nudge', to: 'wrap', when: 'success' },
			{ id: 'e5', from: 'wrap', to: 'review', when: 'success' },
			{ id: 'e6', from: 'review', to: 'end', when: 'done' },
		],
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}

const groupOf = (definition: WorkflowDefinition, id: string): string | undefined => definition.nodes.find((node) => node.id === id)?.group;
const note = { type: 'notify', config: { title: 'Extra' } };

describe('a run edit inside a repeat group', () => {
	it('[TC-PDAUTO-201] changes retry, name, timeout and config of a step in a group and leaves it in the group', () => {
		const result = applyRunEdit(grouped(), { action: 'update', nodeId: 'nudge', node: { name: 'Nudge again', config: { ms: 2_000 }, timeoutMs: 9_000, retry: { attempts: 3, delayMs: 1_000 } } }, none);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const nudge = result.definition.nodes.find((node) => node.id === 'nudge');
		expect(nudge).toMatchObject({ group: 'review', name: 'Nudge again', timeoutMs: 9_000, retry: { attempts: 3, delayMs: 1_000 }, config: { ms: 2_000 } });
		expect(result.fields).toEqual(['config.ms', 'name', 'retry', 'timeoutMs']);
	});

	it('[TC-PDAUTO-202] leaves the group, its way out and its passes as they were', () => {
		const before = grouped();
		for (const edit of [
			{ action: 'update' as const, nodeId: 'nudge', node: { config: { ms: 3_000 } } },
			{ action: 'insert' as const, nodeId: 'nudge', position: 'after' as const, node: note },
		]) {
			const result = applyRunEdit(before, edit, none);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			// An insert pushes what follows it down the canvas, the group's node among it: its place is not what is compared.
			const bare = (node?: WorkflowNode) => ({ ...node, position: undefined });
			expect(bare(result.definition.nodes.find((node) => node.id === 'review'))).toEqual(bare(before.nodes.find((node) => node.id === 'review')));
			expect(result.definition.edges.find((edge) => edge.id === 'e6')).toEqual(before.edges.find((edge) => edge.id === 'e6'));
			expect(result.definition.edges.find((edge) => edge.id === 'e1')).toEqual(before.edges.find((edge) => edge.id === 'e1'));
		}
	});

	it('[TC-PDAUTO-203] a step put before or after a step in a group belongs to that group', () => {
		for (const position of ['before', 'after'] as const) {
			const result = applyRunEdit(grouped(), { action: 'insert', nodeId: 'nudge', position, node: note }, none);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(groupOf(result.definition, result.nodeId)).toBe('review');
		}
	});

	it('[TC-PDAUTO-204] before the first and after the last step it is still in the group; around the group itself it is outside', () => {
		const entry = applyRunEdit(grouped(), { action: 'insert', nodeId: 'check', position: 'before', node: note }, none);
		expect(entry.ok).toBe(true);
		if (entry.ok) expect(groupOf(entry.definition, entry.nodeId)).toBe('review');
		const last = applyRunEdit(grouped(), { action: 'insert', nodeId: 'wrap', position: 'after', node: note }, none);
		expect(last.ok).toBe(true);
		if (last.ok) {
			expect(groupOf(last.definition, last.nodeId)).toBe('review');
			// The "again" edge now leaves the new last step.
			expect(last.definition.edges.find((edge) => edge.to === 'review' && edge.from === last.nodeId)).toBeDefined();
		}
		const outsideBefore = applyRunEdit(grouped(), { action: 'insert', nodeId: 'review', position: 'before', node: note }, none);
		expect(outsideBefore.ok).toBe(true);
		if (outsideBefore.ok) {
			expect(groupOf(outsideBefore.definition, outsideBefore.nodeId)).toBeUndefined();
			// Only the way in from outside moves to it; the step's way back to the group stays.
			expect(outsideBefore.definition.edges.find((edge) => edge.id === 'e5')).toMatchObject({ from: 'wrap', to: 'review' });
			expect(outsideBefore.definition.edges.find((edge) => edge.id === 'e1')).toMatchObject({ from: 'start', to: outsideBefore.nodeId });
		}
		// After the group's own node is refused as after any step whose way on depends on its outcome (done, exhausted).
		const outsideAfter = applyRunEdit(grouped(), { action: 'insert', nodeId: 'review', position: 'after', node: note }, none);
		expect(outsideAfter).toMatchObject({ ok: false, code: 'NODE_BRANCHES' });
	});

	it('[TC-PDAUTO-205] taking a step out of a group joins its neighbours; the only step cannot go', () => {
		const result = applyRunEdit(grouped(), { action: 'delete', nodeId: 'nudge' }, none);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.definition.edges.some((edge) => edge.from === 'check' && edge.to === 'wrap' && edge.when === 'true')).toBe(true);

		const parsed = parseWorkflow({
			schema: WORKFLOW_SCHEMA,
			name: 'One',
			inputs: [],
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'loop', type: 'repeat', config: { max: 2 }, position: at },
				{ id: 'only', type: 'notify', group: 'loop', config: { title: 'x' }, position: at },
			],
			edges: [{ id: 'e1', from: 'start', to: 'loop', when: 'success' }, { id: 'e2', from: 'only', to: 'loop', when: 'success' }],
		});
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
		const refused = applyRunEdit(parsed.definition, { action: 'delete', nodeId: 'only' }, none);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.code).toBe('WORKFLOW_INVALID');
			expect(refused.issues?.map((issue) => issue.code)).toContain('REPEAT_EMPTY');
		}
	});

	it('[TC-PDAUTO-206] a group named in the edit does not move the step', () => {
		const node = { config: { ms: 3_000 }, group: 'elsewhere' } as unknown as { config: Record<string, unknown> };
		const result = applyRunEdit(grouped(), { action: 'update', nodeId: 'nudge', node }, none);
		expect(result.ok).toBe(true);
		if (result.ok) expect(groupOf(result.definition, 'nudge')).toBe('review');
	});

	it('[TC-PDAUTO-207] a step that has started cannot change, in a group as before', () => {
		const result = applyRunEdit(grouped(), { action: 'update', nodeId: 'nudge', node: { config: { ms: 3_000 } } }, new Set(['nudge']));
		expect(result).toMatchObject({ ok: false, code: 'NODE_STARTED' });
	});

	it('[TC-PDAUTO-208] every field of a step is either kept by an edit or changed by it, and an edit keeps the kept ones', () => {
		// A field added to WorkflowNode fails to compile here until it is placed in one list.
		const listed: Record<keyof WorkflowNode, 'kept' | 'changeable'> = {
			id: 'kept', type: 'kept', position: 'kept', group: 'kept',
			name: 'changeable', config: 'changeable', timeoutMs: 'changeable', retry: 'changeable', onError: 'changeable',
		};
		expect(Object.keys(listed).sort()).toEqual([...RUN_EDIT_KEPT, ...RUN_EDIT_CHANGEABLE].sort());
		for (const key of RUN_EDIT_KEPT) expect(listed[key]).toBe('kept');
		for (const key of RUN_EDIT_CHANGEABLE) expect(listed[key]).toBe('changeable');

		const result = applyRunEdit(grouped(), { action: 'update', nodeId: 'nudge', node: { config: { ms: 4_000 } } }, none);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const before = grouped().nodes.find((node) => node.id === 'nudge') as WorkflowNode;
		const after = result.definition.nodes.find((node) => node.id === 'nudge') as WorkflowNode;
		for (const key of RUN_EDIT_KEPT) expect(after[key]).toEqual(before[key]);
		// What an update leaves out is gone: it replaces the settings, it does not merge.
		expect(after.name).toBeUndefined();
		expect(after.timeoutMs).toBeUndefined();
	});
});
