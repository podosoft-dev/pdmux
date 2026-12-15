import { describe, expect, it } from 'vitest';
import { SEEN_OVERLAP_LIMITS, seenFreshnessSec, seenOverlaps, seenRepoOrigin, type SeenCheckout } from '../src/seen-overlaps.js';

const checkout = (over: Partial<SeenCheckout> & Pick<SeenCheckout, 'repoId' | 'hostId'>): SeenCheckout => ({
	name: 'app',
	branch: 'main',
	origin: 'github.com/me/app',
	files: ['src/a.ts'],
	filesComplete: true,
	...over,
});

describe('[TC-PDCOORD-109] the server takes an address only in the form the agent makes', () => {
	it('keeps host/path, with a port that is not the scheme\'s own', () => {
		for (const value of ['github.com/me/app', 'git.example.org:2222/team/sub/app', 'git.example.org/dépôt/appli']) expect(seenRepoOrigin(value)).toBe(value);
	});

	it('drops anything a credential, a query or an unsafe character could hide in', () => {
		for (const value of [
			'', 'github.com', 'https://github.com/me/app', 'git@github.com:me/app', 'user:tok@github.com/me/app', 'GitHub.com/me/app',
			'github.com/me/app.git', 'github.com/me/app/', 'github.com//app', 'github.com/../app', 'github.com/me/app?token=x',
			'github.com/me/app#x', 'github.com/me/a b', 'github.com/me/app‮', 'github.com/me/app​', 'github.com/me/ㅤ',
			`github.com/${'x'.repeat(SEEN_OVERLAP_LIMITS.origin)}`, 42, null,
		]) expect(seenRepoOrigin(value), String(value)).toBeNull();
	});

	it('counts the cap in code points', () => {
		const emojiSafe = `h.io/${'é'.repeat(SEEN_OVERLAP_LIMITS.origin - 5)}`;
		expect(seenRepoOrigin(emojiSafe)).toBe(emojiSafe);
		expect(seenRepoOrigin(`${emojiSafe}é`)).toBeNull();
	});
});

describe('[TC-PDCOORD-110] two hosts with the same changed file in one repository are a seen overlap', () => {
	it('pairs checkouts on different hosts by address, not by folder name, without letter case', () => {
		const result = seenOverlaps([
			checkout({ repoId: 'r1', hostId: 'h1', files: ['src/a.ts', 'README.md'] }),
			checkout({ repoId: 'r2', hostId: 'h2', name: 'app-copy', origin: 'github.com/Me/App', branch: 'feat', files: ['src/a.ts', 'src/b.ts'] }),
			// Same folder name, another repository: never paired.
			checkout({ repoId: 'r3', hostId: 'h3', origin: 'github.com/other/app', files: ['src/a.ts'] }),
			// Same repository on the same host: not between hosts.
			checkout({ repoId: 'r4', hostId: 'h1', files: ['src/a.ts'] }),
			// Same repository, no common file.
			checkout({ repoId: 'r5', hostId: 'h4', files: ['docs/x.md'] }),
		]);
		expect(result.more).toBe(false);
		expect(result.overlaps.map((o) => [o.a.repoId, o.b.repoId])).toEqual([['r1', 'r2'], ['r4', 'r2']]);
		expect(result.overlaps[0]).toMatchObject({ files: ['src/a.ts'], count: 1, countAtLeast: false, sameBranch: false });
	});

	it('says the same branch, and nothing at all when there is no overlap', () => {
		expect(seenOverlaps([checkout({ repoId: 'r1', hostId: 'h1' }), checkout({ repoId: 'r2', hostId: 'h2' })]).overlaps[0]?.sameBranch).toBe(true);
		expect(seenOverlaps([checkout({ repoId: 'r1', hostId: 'h1' }), checkout({ repoId: 'r2', hostId: 'h2', files: ['b'] })])).toEqual({ overlaps: [], more: false });
	});

	it('counts a report as fresh for two Git passes, at least five minutes', () => {
		expect(seenFreshnessSec(120)).toBe(300);
		expect(seenFreshnessSec(600)).toBe(1200);
	});
});

describe('[TC-PDCOORD-111] past a bound the answer says "at least"', () => {
	it('a cut file list makes the count "at least", and the files shown are bounded', () => {
		const many = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(2, '0')}.ts`);
		const result = seenOverlaps([checkout({ repoId: 'r1', hostId: 'h1', files: many }), checkout({ repoId: 'r2', hostId: 'h2', files: many, filesComplete: false })]);
		expect(result.overlaps[0]).toMatchObject({ count: 30, countAtLeast: true });
		expect(result.overlaps[0]?.files).toHaveLength(SEEN_OVERLAP_LIMITS.filesShown);
		const capped = seenOverlaps([checkout({ repoId: 'r1', hostId: 'h1', files: many }), checkout({ repoId: 'r2', hostId: 'h2', files: many })], { ...SEEN_OVERLAP_LIMITS, filesPerCheckout: 5 });
		expect(capped.overlaps[0]).toMatchObject({ count: 5, countAtLeast: true });
	});

	it('stops at the pair bound and says there are more', () => {
		const hosts = Array.from({ length: 8 }, (_, i) => checkout({ repoId: `r${i}`, hostId: `h${i}` }));
		const result = seenOverlaps(hosts);
		expect(result.overlaps).toHaveLength(SEEN_OVERLAP_LIMITS.pairs);
		expect(result.more).toBe(true);
		expect(seenOverlaps(hosts.slice(0, 6)).more).toBe(false);
	});
});
