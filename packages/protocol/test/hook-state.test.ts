/**
 * Whether each AI CLI has pdmux's hooks travels in a heartbeat, and only there. The key is
 * optional so an older agent's heartbeat stays valid, the state is an open string so a newer
 * agent's value is not a rejected frame, and nothing but the state, event counts and a version
 * string is in the shape.
 */
import { describe, expect, it } from 'vitest';
import { heartbeatSchema, hookProgramSchema, hookStateSchema } from '../src/index.js';

describe('[TC-PDPROTO-028] the hook state is one optional field of the heartbeat', () => {
	it('[TC-PDPROTO-028] leaves the key absent for an agent that does not send it', () => {
		expect(heartbeatSchema.parse({ ts: 1 })).not.toHaveProperty('hookState');
	});

	it('[TC-PDPROTO-028] carries state, event counts and a version, and fills a missing version with null', () => {
		const parsed = heartbeatSchema.parse({
			ts: 1,
			hookState: {
				checkedAt: 1_785_000_000,
				programs: [
					{ id: 'claude', state: 'partial', found: 8, expected: 10, version: '2.1.346' },
					{ id: 'opencode', state: 'installed' },
				],
			},
		});
		expect(parsed.hookState?.programs).toEqual([
			{ id: 'claude', state: 'partial', found: 8, expected: 10, version: '2.1.346' },
			{ id: 'opencode', state: 'installed', version: null },
		]);
	});

	it('[TC-PDPROTO-028] keeps a state a newer agent adds as data, not as a rejected heartbeat', () => {
		expect(hookProgramSchema.safeParse({ id: 'claude', state: 'stale' }).success).toBe(true);
	});

	it('[TC-PDPROTO-028] bounds every string and count so one host cannot bloat a frame', () => {
		expect(hookProgramSchema.safeParse({ id: '', state: 'absent' }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'claude', state: '' }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'claude', state: 'x'.repeat(17) }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'claude', state: 'absent', found: 65 }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'claude', state: 'absent', found: -1 }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'claude', state: 'absent', version: 'v'.repeat(65) }).success).toBe(false);
		const program = { id: 'p', state: 'absent' };
		expect(hookStateSchema.safeParse({ checkedAt: 1, programs: Array(8).fill(program) }).success).toBe(true);
		expect(hookStateSchema.safeParse({ checkedAt: 1, programs: Array(9).fill(program) }).success).toBe(false);
	});

	it('[TC-PDPROTO-028] an older server, which does not know the key, strips it and keeps the rest', () => {
		// zod objects strip unknown keys: a server built before the field parses the beat without it.
		const older = heartbeatSchema.omit({ hookState: true });
		const parsed = older.parse({ ts: 1, hookState: { checkedAt: 1, programs: [] } });
		expect(parsed).not.toHaveProperty('hookState');
		expect(parsed.ts).toBe(1);
	});
});

describe('[TC-PDPROTO-057] a partial install names its missing events, bounded; a program without them still parses', () => {
	it('[TC-PDPROTO-057] takes up to 64 names of 1 to 64 characters, and a program without the field', () => {
		expect(hookProgramSchema.parse({ id: 'claude', state: 'partial', found: 9, expected: 11, missing: ['StopFailure', 'Interrupt'] }).missing).toEqual(['StopFailure', 'Interrupt']);
		expect(hookProgramSchema.parse({ id: 'claude', state: 'partial', found: 9, expected: 11 })).not.toHaveProperty('missing');
		expect(hookProgramSchema.safeParse({ id: 'c', state: 'partial', missing: Array(64).fill('x'.repeat(64)) }).success).toBe(true);
		expect(hookProgramSchema.safeParse({ id: 'c', state: 'partial', missing: Array(65).fill('Stop') }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'c', state: 'partial', missing: ['x'.repeat(65)] }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'c', state: 'partial', missing: [''] }).success).toBe(false);
		expect(hookProgramSchema.safeParse({ id: 'c', state: 'partial', missing: [7] }).success).toBe(false);
	});
});
