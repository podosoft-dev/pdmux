import { describe, expect, it } from 'vitest';
import { parseWorkflow, renderNodeFields, WORKFLOW_SCHEMA } from '../src/index.js';

/** `issue.find`'s two conditions about the last comment, and the labels and status of `issue.update` as templates, as a definition may write them. */

const at = { x: 0, y: 0 };
const flow = (type: string, config: Record<string, unknown>) => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Issue',
	inputs: [{ key: 'team', label: 'Team', type: 'string' }],
	nodes: [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'step', type, config: { connection: 'tracker', ...config }, position: at },
	],
	edges: [{ id: 'e1', from: 'start', to: 'step', when: 'success' }],
});
const refusals = (type: string, config: Record<string, unknown>, stored = false): string[] => {
	const parsed = parseWorkflow(flow(type, config), { stored });
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
};
const kept = (type: string, config: Record<string, unknown>, stored = false): unknown => {
	const parsed = parseWorkflow(flow(type, config), { stored });
	return parsed.ok ? parsed.definition.nodes[1]?.config : parsed.issues;
};
const find = (config: Record<string, unknown>): string[] => refusals('issue.find', config);
const update = (config: Record<string, unknown>, stored = false): string[] => refusals('issue.update', { issue: 'OPS-1', ...config }, stored);

describe('[TC-PDAUTO-650] whose the last comment is and how old, as a definition writes them', () => {
	it('[TC-PDAUTO-650] keeps both beside peek and skip, each alone or together', () => {
		for (const config of [{ lastCommentBy: 'others' }, { lastCommentBy: 'connection', quietMinutes: 1 }, { quietMinutes: 1_440, peek: true }, { quietMinutes: 10, lastCommentBy: 'others', skip: { held: 'any' } }]) {
			expect(kept('issue.find', config)).toEqual({ connection: 'tracker', ...config });
		}
	});

	it('[TC-PDAUTO-650] refuses another word, minutes out of 1 to 1440, and either beside recentMinutes', () => {
		for (const lastCommentBy of ['me', '', 'Others', true, null]) expect(find({ lastCommentBy })).toEqual(['FIELD_INVALID lastCommentBy']);
		for (const quietMinutes of [0, 1_441, 1.5, '10', -1]) expect(find({ quietMinutes })).toEqual(['FIELD_INVALID quietMinutes']);
		const looking = { peek: true, recentMinutes: 30 };
		expect(find({ ...looking, lastCommentBy: 'others', quietMinutes: 5 })).toEqual(['FIELD_INVALID lastCommentBy', 'FIELD_INVALID quietMinutes']);
		expect(find(looking)).toEqual([]);
	});
});

describe('[TC-PDAUTO-651] the labels of issue.find are no templates, and those of issue.update are', () => {
	it('[TC-PDAUTO-651] issue.find refuses {{ in labels when it is saved, and loads what was saved before', () => {
		const config = { labels: ['ready', 'team-{{ inputs.team }}'] };
		expect(find(config)).toEqual(['ISSUE_LABEL_NOT_TEMPLATE labels']);
		expect(refusals('issue.find', config, true)).toEqual([]);
		expect(kept('issue.find', config, true)).toEqual({ connection: 'tracker', ...config });
		expect(find({ labels: ['{team}'] })).toEqual([]);
	});

	it('[TC-PDAUTO-651] issue.update takes a template as a label and as the status, longer than the value may be', () => {
		const config = { addLabels: ['team-{{ inputs.team }}', 'plain'], removeLabels: ['{{ inputs.team }}'], status: '{{ inputs.team }}' };
		expect(kept('issue.update', { issue: 'OPS-1', ...config })).toEqual({ connection: 'tracker', issue: 'OPS-1', ...config });
		expect(update({ status: `${' '.repeat(120)}{{ inputs.team }}` })).toEqual([]);
		expect(update({ addLabels: [`{{ inputs.team }}${'x'.repeat(300)}`] })).toEqual(['FIELD_INVALID addLabels[0]']);
		// A template that is none, and one that names no step of this workflow.
		expect(update({ addLabels: ['{{ inputs.team'] })).toEqual(['TEMPLATE_SYNTAX addLabels[0]']);
		expect(update({ status: '{{ nodes.later.output.state }}' })).toEqual(['TEMPLATE_UNKNOWN_NODE status']);
	});

	it('[TC-PDAUTO-651] a value without a template is held to the same rule as before', () => {
		for (const label of ['', ' x', 'x ', 'a,b', 'a"b', 'a\\b', 'a\nb', '🗂'.repeat(101), 5]) expect(update({ addLabels: ['ok', label] }), String(label)).toEqual(['FIELD_INVALID addLabels[1]']);
		expect(update({ addLabels: ['🗂'.repeat(100)], removeLabels: ['good first issue'], status: 'In review' })).toEqual([]);
		for (const status of ['x'.repeat(101), 'a\nb']) expect(update({ status })).toEqual(['FIELD_INVALID status']);
	});

	it('[TC-PDAUTO-651] what was saved while these were plain text still loads, whatever its braces hold', () => {
		for (const config of [{ addLabels: ['{{ nope'] }, { removeLabels: ['{{ nodes.gone.output.key }}'] }, { status: '{{ Done }}' }]) {
			expect(update(config, true)).toEqual([]);
			expect(kept('issue.update', { issue: 'OPS-1', ...config }, true)).toEqual({ connection: 'tracker', issue: 'OPS-1', ...config });
			expect(update(config).length, 'and is named when it is saved again').toBe(1);
		}
	});

	it('[TC-PDAUTO-651] an empty run input is refused in them, as in the issue itself', () => {
		const node = { type: 'issue.update', config: { issue: 'OPS-1', addLabels: ['team-{{ inputs.team }}'], status: '{{ inputs.team }}' } };
		const context = (team: string) => ({ inputs: { team }, trigger: {}, nodes: {} });
		expect(renderNodeFields(node, context(''), { first: true }).problems).toMatchObject([{ field: 'addLabels.0', code: 'TEMPLATE_MISSING' }]);
		expect(renderNodeFields(node, context('web'), { first: true })).toMatchObject({ problems: [], fields: [{ field: 'issue' }, { field: 'addLabels.0', value: 'team-web' }, { field: 'status', value: 'web' }] });
	});
});
