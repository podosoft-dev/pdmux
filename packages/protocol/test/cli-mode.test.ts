/**
 * A start can follow the CLI's own settings: `cli` sends no permission flag. It is a new value of
 * the dispatch's mode, so an agent built before it is sent `default` instead (the API's floor).
 */
import { describe, expect, it } from 'vitest';
import { agentDispatchSchema, agentDownstreamSchema } from '../src/index.js';

const commandId = '6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e';
const start = { commandId, backend: 'tmux', tmuxId: '$1', action: 'start', program: 'claude', timeoutMs: 1000 } as const;

describe('[TC-PDAUTO-292] the dispatch takes the cli mode', () => {
	it('[TC-PDAUTO-292] accepts cli on a start and keeps default as the value left out', () => {
		expect(agentDispatchSchema.parse({ ...start, permissionMode: 'cli' }).permissionMode).toBe('cli');
		expect(agentDownstreamSchema.parse({ type: 'dispatch', dispatch: { ...start, permissionMode: 'cli' } })).toMatchObject({ dispatch: { permissionMode: 'cli' } });
		expect(agentDispatchSchema.parse(start).permissionMode).toBe('default');
		expect(agentDispatchSchema.safeParse({ ...start, permissionMode: 'settings' }).success).toBe(false);
	});
});
