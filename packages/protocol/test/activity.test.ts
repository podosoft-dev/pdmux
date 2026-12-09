/**
 * A session's activity travels in the heartbeat. A heartbeat that fails
 * validation takes its host off the dashboard, so the field has to stay
 * optional and its words open in both directions of a version skew.
 */
import { describe, expect, it } from 'vitest';
import { heartbeatSchema, muxActivitySchema } from '../src/index.js';

describe('[TC-PDAUTO-005] session activity is an optional, open field of a heartbeat', () => {
	it('[TC-PDAUTO-005] leaves activity absent when an older agent did not look', () => {
		const parsed = heartbeatSchema.parse({ ts: 1_784_000_000, sessions: [{ name: 'plain' }] });
		expect(parsed.sessions[0]).not.toHaveProperty('activity');
	});

	it('[TC-PDAUTO-005] accepts a state and a source this server has never heard of', () => {
		const parsed = heartbeatSchema.parse({
			ts: 1_784_000_000,
			sessions: [{ name: 'work', activity: { state: 'compacting', source: 'telepathy' } }],
		});
		expect(parsed.sessions[0]?.activity).toEqual({ state: 'compacting', source: 'telepathy' });
	});

	it('[TC-PDAUTO-005] bounds every string so one session cannot bloat a frame', () => {
		expect(muxActivitySchema.safeParse({ state: '', source: 'hook' }).success).toBe(false);
		expect(muxActivitySchema.safeParse({ state: 'busy', source: 'hook', model: 'm'.repeat(129) }).success).toBe(false);
		expect(muxActivitySchema.safeParse({ state: 'busy', source: 'hook', since: -1 }).success).toBe(false);
	});
});
