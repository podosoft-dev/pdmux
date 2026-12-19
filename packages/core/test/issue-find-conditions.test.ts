import { describe, expect, it } from 'vitest';
import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

/** `issue.find`'s `withoutLabels` and `fromMembers`, as a definition that is saved may write them. */

const at = { x: 0, y: 0 };
const document = (config: Record<string, unknown>) => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Find',
	inputs: [],
	nodes: [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app', ...config }, position: at },
	],
	edges: [{ id: 'e1', from: 'start', to: 'find', when: 'success' }],
});

const refusals = (config: Record<string, unknown>): string[] => {
	const parsed = parseWorkflow(document(config));
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
};

describe('[TC-PDAUTO-441] a saved definition may name labels to leave out and ask for members', () => {
	it('[TC-PDAUTO-441] takes up to 10 labels that labels takes too, and keeps both settings as they were written', () => {
		const ten = Array.from({ length: 10 }, (_, n) => `hold ${n}`);
		for (const config of [{ withoutLabels: ten }, { withoutLabels: ['wontfix'], labels: ['bug'], fromMembers: true }, { fromMembers: false, peek: true, recentMinutes: 30, withoutLabels: ['x'] }]) {
			const parsed = parseWorkflow(document(config));
			expect(parsed.ok && parsed.definition.nodes[1]?.config).toEqual({ connection: 'github', project: 'acme/app', ...config });
		}
	});

	it('[TC-PDAUTO-441] refuses a label that is none, an eleventh, and a fromMembers that is not true or false', () => {
		expect(refusals({ withoutLabels: ['ok', 'a,b'] })).toEqual(['FIELD_INVALID withoutLabels[1]']);
		for (const label of ['', ' x', 'a"b', 'x'.repeat(101), 5]) expect(refusals({ withoutLabels: [label] })).toEqual(['FIELD_INVALID withoutLabels[0]']);
		expect(refusals({ withoutLabels: 'hold' })).toEqual(['FIELD_INVALID withoutLabels']);
		expect(refusals({ withoutLabels: Array.from({ length: 11 }, (_, n) => `l${n}`) })).toEqual(['FIELD_INVALID withoutLabels']);
		for (const fromMembers of ['true', 1, null, ['MEMBER']]) expect(refusals({ fromMembers })).toEqual(['FIELD_INVALID fromMembers']);
	});

	it('[TC-PDAUTO-441] refuses a label that is asked for and left out, whatever its case', () => {
		expect(refusals({ labels: ['bug', 'Ready'], withoutLabels: ['hold', 'READY'] })).toEqual(['ISSUE_LABELS_CONTRADICT withoutLabels']);
		expect(refusals({ labels: ['ready'], withoutLabels: ['not ready'] })).toEqual([]);
	});

	it('[TC-PDAUTO-463] refuses a template as a label to leave out: compared as written it leaves nothing out', () => {
		expect(refusals({ withoutLabels: ['hold', '{{ inputs.hold }}'] })).toEqual(['ISSUE_LABEL_NOT_TEMPLATE withoutLabels']);
		expect(refusals({ withoutLabels: ['{hold}'] })).toEqual([]);
	});

	it('[TC-PDAUTO-441] a definition from before, with neither, loads as it was', () => {
		const config = { connection: 'github', project: 'acme/app', labels: ['bug', 'BUG'], author: 'octo', order: 'newest', skip: { held: 'workflow' } };
		for (const stored of [true, false]) {
			const parsed = parseWorkflow(document(config), { stored });
			expect(parsed.ok && parsed.definition.nodes[1]?.config).toEqual(config);
		}
	});
});
