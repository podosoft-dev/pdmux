/**
 * An account whose windows have all reset is not an account nobody measured. Both have no
 * windows; only the first says when the last of them reset.
 */
import { describe, expect, it } from 'vitest';
import { heartbeatSchema } from '../src/index.js';

const row = (extra: Record<string, unknown>) =>
	heartbeatSchema.parse({ ts: 1_797_218_400, usage: [{ provider: 'codex', windows: [], ...extra }] }).usage[0];

describe('[TC-PDAGENT-546] a usage row may say when its last window reset', () => {
	it('[TC-PDAGENT-546] carries the reset beside no windows, with the time of the measurement', () => {
		expect(row({ ts: 1_796_900_000, resetAt: 1_797_200_000 })).toEqual({
			provider: 'codex',
			processes: 0,
			ts: 1_796_900_000,
			windows: [],
			resetAt: 1_797_200_000,
		});
	});

	it('[TC-PDAGENT-546] leaves the key out when no budget was read', () => {
		expect(row({ processes: 1 })).not.toHaveProperty('resetAt');
	});

	it('[TC-PDAGENT-546] takes epoch seconds and nothing else', () => {
		for (const resetAt of [null, '2026-12-13T00:00:00Z', 1.5, -1]) {
			expect(heartbeatSchema.safeParse({ ts: 1, usage: [{ provider: 'codex', resetAt }] }).success).toBe(false);
		}
	});
});
