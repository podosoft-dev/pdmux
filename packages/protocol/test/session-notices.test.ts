/**
 * Notifications a program in a terminal raised travel in the heartbeat. The text is the
 * program's, and a heartbeat that fails validation takes its host off the dashboard, so
 * the field is optional, the source is an open string and every cap is stated here.
 */
import { describe, expect, it } from 'vitest';
import { SESSION_NOTICE_CAPS, agentUpstreamSchema, heartbeatSchema, sessionNoticeSchema } from '../src/index.js';

const session = '6f1c1d2e-0000-4000-8000-000000000001';

describe('[TC-PDPROTO-020] program notices are an optional part of the heartbeat', () => {
	it('[TC-PDPROTO-020] leaves the key absent when there are none', () => {
		expect(heartbeatSchema.parse({ ts: 1 })).not.toHaveProperty('notices');
	});

	it('[TC-PDPROTO-020] carries each source, with and without text, and accepts a source it has never heard of', () => {
		const notices = [
			{ session, at: 1_765_615_000_123, source: 'osc9', body: 'Build finished' },
			{ session, at: 1_765_615_000_124, source: 'osc777', title: 'Title', body: 'Body' },
			{ session: '$3', at: 1_765_615_000_125, source: 'bell' },
			{ session, at: 1_765_615_000_126, source: 'somethingnew', title: 'x' },
		];
		expect(heartbeatSchema.parse({ ts: 1, notices }).notices).toEqual(notices);
	});

	it('[TC-PDPROTO-020] counts text caps in code points, as the agent cuts them', () => {
		const { titleMaxChars, bodyMaxChars } = SESSION_NOTICE_CAPS;
		const ok = (notice: Record<string, unknown>) => sessionNoticeSchema.safeParse({ session, at: 1, source: 'osc99', ...notice }).success;
		expect(ok({ title: 'a'.repeat(titleMaxChars) })).toBe(true);
		expect(ok({ title: 'a'.repeat(titleMaxChars + 1) })).toBe(false);
		expect(ok({ body: '\uD55C'.repeat(bodyMaxChars) })).toBe(true);
		// An emoji outside the BMP is one code point (two UTF-16 units), so the
		// agent, which counts runes, and this schema agree on where the cap is.
		expect(ok({ title: '\u{1F389}'.repeat(titleMaxChars) })).toBe(true);
		expect(ok({ title: '\u{1F389}'.repeat(titleMaxChars + 1) })).toBe(false);
		expect(ok({ body: 'b'.repeat(bodyMaxChars + 1) })).toBe(false);
	});

	it('[TC-PDPROTO-020] rejects a malformed notice and more than one batch', () => {
		const ok = (notice: Record<string, unknown>) => sessionNoticeSchema.safeParse(notice).success;
		expect(ok({ session: '', at: 1, source: 'bell' })).toBe(false);
		expect(ok({ session: 's'.repeat(129), at: 1, source: 'bell' })).toBe(false);
		expect(ok({ session, at: 1.5, source: 'bell' })).toBe(false);
		expect(ok({ session, at: -1, source: 'bell' })).toBe(false);
		expect(ok({ session, at: 1, source: '' })).toBe(false);
		expect(ok({ session, at: 1, source: 's'.repeat(17) })).toBe(false);
		const batch = (count: number) => Array.from({ length: count }, (_, i) => ({ session, at: i, source: 'bell' }));
		expect(heartbeatSchema.safeParse({ ts: 1, notices: batch(SESSION_NOTICE_CAPS.maxPerHeartbeat) }).success).toBe(true);
		expect(heartbeatSchema.safeParse({ ts: 1, notices: batch(SESSION_NOTICE_CAPS.maxPerHeartbeat + 1) }).success).toBe(false);
	});

	it('[TC-PDPROTO-020] is stripped, not rejected, by a server whose heartbeat has no such key', () => {
		// A server built before the field parses the heartbeat with the schema minus
		// this key. zod objects strip unknown keys, so the rest of the beat still lands.
		const older = agentUpstreamSchema.options.find((option) => option.shape.type.value === 'heartbeat');
		expect(older).toBeDefined();
		const legacy = heartbeatSchema.omit({ notices: true });
		const parsed = legacy.safeParse({ ts: 1, sessions: [{ name: 'work' }], notices: [{ session, at: 1, source: 'bell' }] });
		expect(parsed.success).toBe(true);
		expect(parsed.data).not.toHaveProperty('notices');
		expect(parsed.data?.sessions).toHaveLength(1);
	});
});
