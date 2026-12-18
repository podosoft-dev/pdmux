import { describe, expect, it } from 'vitest';

import * as root from '../src/index.js';
import {
	SHARE_LEVEL_RANK,
	createShareInputSchema,
	levelFitsResource,
	listSharingSchema,
	shareRecordSchema,
	sharedSessionSchema,
	updateShareInputSchema,
} from '../src/shares.js';

const HOST = '11111111-1111-4111-8111-111111111111';
const WORKFLOW = '22222222-2222-4222-8222-222222222222';

describe('share schemas', () => {
	it('[TC-PDTEAM-013] accept only view, operate or run, and only the levels that fit the resource', () => {
		expect(createShareInputSchema.parse({ resourceType: 'host', hostId: HOST, teamId: 't1' })).toMatchObject({ level: 'view' });
		expect(createShareInputSchema.parse({ resourceType: 'session', hostId: HOST, sessionKey: 'n-1', teamId: 't1', level: 'operate' }).level).toBe('operate');
		expect(createShareInputSchema.parse({ resourceType: 'workflow', workflowId: WORKFLOW, teamId: 't1', level: 'run' }).level).toBe('run');
		expect(createShareInputSchema.safeParse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: 'run' }).success).toBe(false);
		expect(createShareInputSchema.safeParse({ resourceType: 'workflow', workflowId: WORKFLOW, teamId: 't1', level: 'operate' }).success).toBe(false);
		expect(createShareInputSchema.safeParse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: 'admin' }).success).toBe(false);
		expect(createShareInputSchema.safeParse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: '' }).success).toBe(false);
		expect(createShareInputSchema.safeParse({ resourceType: 'session', hostId: HOST, teamId: 't1' }).success).toBe(false);
		expect(updateShareInputSchema.safeParse({ level: 'home' }).success).toBe(false);
		expect(levelFitsResource('host', 'operate')).toBe(true);
		expect(levelFitsResource('session', 'run')).toBe(false);
		expect(levelFitsResource('workflow', 'operate')).toBe(false);
	});

	it('[TC-PDTEAM-164] carry the operate confirmation as a boolean, on a new share and on a level change', () => {
		expect(createShareInputSchema.parse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: 'operate', confirmOperate: true }).confirmOperate).toBe(true);
		expect(createShareInputSchema.parse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: 'operate' }).confirmOperate).toBeUndefined();
		expect(createShareInputSchema.safeParse({ resourceType: 'host', hostId: HOST, teamId: 't1', level: 'operate', confirmOperate: 'yes' }).success).toBe(false);
		expect(updateShareInputSchema.parse({ level: 'operate', confirmOperate: true })).toEqual({ level: 'operate', confirmOperate: true });
		expect(updateShareInputSchema.safeParse({ level: 'operate', confirmOperate: 1 }).success).toBe(false);
	});

	it('[TC-PDTEAM-021] rank operate and run above view, so the higher of two teams wins', () => {
		expect(SHARE_LEVEL_RANK.operate).toBeGreaterThan(SHARE_LEVEL_RANK.view);
		expect(SHARE_LEVEL_RANK.run).toBeGreaterThan(SHARE_LEVEL_RANK.view);
	});

	it('[TC-PDTEAM-013] describe a share record and stay out of the agent contract', () => {
		const record = {
			id: '33333333-3333-4333-8333-333333333333', resourceType: 'host', hostId: HOST, sessionKey: null, workflowId: null,
			homeScope: 'personal:u1', teamId: 't1', level: 'view', grantedBy: 'u1', createdAt: '2026-12-17T00:00:00.000Z',
		};
		expect(shareRecordSchema.parse(record)).toEqual(record);
		// The root is what the Go agent's schema is generated from.
		expect(Object.keys(root).filter((name) => /share/i.test(name))).toEqual([]);
	});

	it('[TC-PDTEAM-133] describe where a list entry comes from, the team it came through and the teams it is shared with, outside the agent contract', () => {
		const team = { teamId: 't1', teamName: 'Ops', level: 'operate' };
		expect(listSharingSchema.parse({ origin: 'team', share: team })).toEqual({ origin: 'team', share: team });
		expect(listSharingSchema.parse({ origin: 'personal', sharedWith: [team] })).toEqual({ origin: 'personal', sharedWith: [team] });
		expect(listSharingSchema.safeParse({ origin: 'mine' }).success).toBe(false);
		expect(listSharingSchema.safeParse({ origin: 'team', share: { ...team, level: 'admin' } }).success).toBe(false);
		const session = { hostId: HOST, hostLabel: 'box', sessionKey: WORKFLOW, origin: 'team', share: { ...team, level: 'view' } };
		expect(sharedSessionSchema.parse(session)).toEqual(session);
		expect(sharedSessionSchema.parse({ ...session, name: 'build' })).toEqual({ ...session, name: 'build' });
		expect(sharedSessionSchema.safeParse({ ...session, name: '' }).success).toBe(false);
		expect(sharedSessionSchema.safeParse({ ...session, name: 'x'.repeat(129) }).success).toBe(false);
		expect(Object.keys(root).filter((name) => /origin|sharing|sharedSession/i.test(name))).toEqual([]);
	});
});
