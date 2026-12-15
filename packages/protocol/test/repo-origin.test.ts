import { describe, expect, it } from 'vitest';
import { repoSnapshotSchema } from '../src/index.js';

const base = { path: '/home/dev/app', name: 'app', ts: 1_800_000_000 };

describe('[TC-PDPROTO-056] the repository address is optional in both directions', () => {
	it('an older agent sends no address and the frame still parses, with none', () => {
		const parsed = repoSnapshotSchema.parse(base);
		expect(parsed.origin).toBeUndefined();
	});

	it('a newer agent sends one and this server keeps it', () => {
		expect(repoSnapshotSchema.parse({ ...base, origin: 'github.com/me/app' }).origin).toBe('github.com/me/app');
		expect(repoSnapshotSchema.parse({ ...base, origin: null }).origin).toBeNull();
	});

	it('an older server, which does not know the field, drops it and parses the rest', () => {
		const older = repoSnapshotSchema.omit({ origin: true });
		const parsed = older.parse({ ...base, origin: 'github.com/me/app' });
		expect(parsed).not.toHaveProperty('origin');
		expect(parsed.path).toBe(base.path);
	});
});
