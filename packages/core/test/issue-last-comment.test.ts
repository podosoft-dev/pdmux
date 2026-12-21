import { describe, expect, it } from 'vitest';
import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index.js';

/** `issue.find`'s two conditions about the last comment, as a definition may write them. */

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
