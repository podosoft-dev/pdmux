/**
 * A usage row may say which account its numbers belong to. The label comes from the
 * source (a usage wrapper), never from a credential; absent, the host's own label for
 * the provider stands in for it on the server.
 */
import { describe, expect, it } from 'vitest';
import { heartbeatSchema } from '../src/index.js';

describe('[TC-PDAUTO-019] a usage row may name its account', () => {
	it('[TC-PDAUTO-019] leaves the account absent when the source does not say', () => {
		const parsed = heartbeatSchema.parse({ ts: 1, usage: [{ provider: 'claude' }] });
		expect(parsed.usage[0]).not.toHaveProperty('account');
	});

	it('[TC-PDAUTO-019] carries a bounded label', () => {
		const parsed = heartbeatSchema.parse({ ts: 1, usage: [{ provider: 'claude', account: 'work' }] });
		expect(parsed.usage[0]?.account).toBe('work');
		expect(heartbeatSchema.safeParse({ ts: 1, usage: [{ provider: 'claude', account: '' }] }).success).toBe(false);
		expect(heartbeatSchema.safeParse({ ts: 1, usage: [{ provider: 'claude', account: 'a'.repeat(65) }] }).success).toBe(false);
	});
});
