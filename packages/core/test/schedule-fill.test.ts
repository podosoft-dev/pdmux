import { describe, expect, it } from 'vitest';

import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index';

const at = { x: 0, y: 0 };
const takes = { connection: 'github', project: 'acme/app', skip: { held: 'workflow' } };
const parsed = (trigger: Record<string, unknown>, find: Record<string, unknown> | null = takes, concurrency: Record<string, unknown> | undefined = { maxRuns: 3 }) =>
	parseWorkflow({
		schema: WORKFLOW_SCHEMA,
		name: 'Queue',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.schedule', config: { cron: '*/10 * * * *', ...trigger }, position: at },
			find ? { id: 'find', type: 'issue.find', config: find, position: at } : { id: 'find', type: 'session.pick', config: { want: 'shell' }, position: at },
		],
		edges: [{ id: 'e', from: 'start', to: 'find', when: 'success' }],
		...(concurrency ? { concurrency } : {}),
	});
const refused = (...given: Parameters<typeof parsed>) => {
	const result = parsed(...given);
	return result.ok ? [] : result.issues.map(({ path, code, nodeId }) => [path, code, nodeId]);
};
const at0 = (code: string) => ['nodes[0].config.fill', code, 'start'];

describe('[TC-PDAUTO-773] a schedule that fills the free places', () => {
	it.each([{ held: 'workflow' }, { held: 'any', maxAttempts: 2 }])('[TC-PDAUTO-773] is kept as written with a limit and a find that takes its issue: %j', (skip) => {
		const result = parsed({ fill: true }, { ...takes, skip });
		expect(result.ok && result.definition.nodes[0]?.config).toEqual({ cron: '*/10 * * * *', fill: true });
	});

	it('[TC-PDAUTO-773] is refused without maxRuns, also beside a lock group', () => {
		expect(refused({ fill: true }, takes, null as never)).toEqual([at0('SCHEDULE_FILL_NEEDS_LIMIT')]);
		expect(refused({ fill: true }, takes, { group: 'release', mode: 'shared' })).toEqual([at0('SCHEDULE_FILL_NEEDS_LIMIT')]);
	});

	it.each([
		['no find', null],
		['a find that only looks', { connection: 'github', project: 'acme/app', peek: true }],
		['a find that passes nothing over', { connection: 'github', project: 'acme/app' }],
		['a find that takes what others hold', { ...takes, skip: { held: 'off', maxAttempts: 2 } }],
		['a find that does not say', { ...takes, skip: { maxAttempts: 2 } }],
	])('[TC-PDAUTO-773] is refused with %s', (_what, find) => {
		expect(refused({ fill: true }, find)).toEqual([at0('SCHEDULE_FILL_NEEDS_FIND')]);
	});

	it('[TC-PDAUTO-773] is refused in a lock group whose runs go alone, and not in a shared one', () => {
		expect(refused({ fill: true }, takes, { maxRuns: 3, group: 'release', mode: 'exclusive' })).toEqual([at0('SCHEDULE_FILL_EXCLUSIVE')]);
		expect(refused({ fill: true }, takes, { maxRuns: 3, group: 'release', mode: 'shared' })).toEqual([]);
	});

	it('[TC-PDAUTO-773] takes true or false only', () => {
		expect(refused({ fill: 'yes' })).toEqual([at0('FIELD_INVALID')]);
	});

	it.each([{}, { fill: false }])('[TC-PDAUTO-778] asks nothing of a schedule without it: %j', (trigger) => {
		expect(refused(trigger, null, null as never)).toEqual([]);
		expect(refused(trigger, takes, { maxRuns: 1, group: 'release', mode: 'exclusive' })).toEqual([]);
	});
});
