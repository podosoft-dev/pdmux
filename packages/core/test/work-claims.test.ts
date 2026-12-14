import { describe, expect, it } from 'vitest';
import {
	CLAIM_LIMITS,
	claimNameProblem,
	claimOverlap,
	claimPathProblem,
	claimPathsProblem,
	claimPatternsIntersect,
	claimRepoKey,
	claimRepoProblem,
	claimSegmentsIntersect,
} from '../src/work-claims.js';
import { textLength } from '../src/workflow-task.js';

describe('[TC-PDCOORD-001] the path dialect refuses what it cannot compare exactly, naming the rule', () => {
	it('takes literal paths, * inside a segment and ** as a whole segment', () => {
		for (const pattern of ['src/lib/a.ts', 'src/**', '**', '**/test/*.spec.ts', 'apps/*/src/**/*.svelte', 'src/routes/[slug]/+page.svelte', 'a{b,c}', 'file?.txt', '.github/workflows/*.yml']) {
			expect(claimPathProblem(pattern), pattern).toBeNull();
		}
	});

	it('refuses each rule with a sentence that names it', () => {
		const cases: Array<[string, RegExp]> = [
			['', /empty; leave the list empty/],
			['/src/lib', /starts with \//],
			['src//lib', /empty segment/],
			['src/lib/', /empty segment/],
			['src/../secret', /\. or \.\. segment/],
			['./src', /\. or \.\. segment/],
			['src/**.ts', /\*\* must be a whole segment/],
			['src/a**', /\*\* must be a whole segment/],
			['***', /\*\* must be a whole segment/],
			['src\\lib', /separate segments with \//],
			['src/\u0007', /control or invisible character/],
			['a'.repeat(CLAIM_LIMITS.path + 1), /longer than 300/],
		];
		for (const [pattern, sentence] of cases) expect(claimPathProblem(pattern), JSON.stringify(pattern)).toMatch(sentence);
		expect(claimPathProblem('a'.repeat(CLAIM_LIMITS.path))).toBeNull();
	});

	it('says which pattern of a list is wrong, and refuses more than 50', () => {
		expect(claimPathsProblem(['src/**', 'docs//x'])).toMatchObject({ code: 'CLAIM_PATH_INVALID', index: 1 });
		expect(claimPathsProblem(Array.from({ length: 51 }, (_, i) => `f${i}`))).toMatchObject({ code: 'CLAIM_PATHS_TOO_MANY' });
		expect(claimPathsProblem(Array.from({ length: 50 }, (_, i) => `f${i}`))).toBeNull();
		expect(claimPathsProblem([])).toBeNull();
	});

	it('bounds the segments of all patterns together, which bounds the cost of a comparison', () => {
		const deep = (i: number) => `${Array.from({ length: 9 }, () => 'd').join('/')}/f${i}`;
		expect(claimPathsProblem(Array.from({ length: 50 }, (_, i) => deep(i)))).toBeNull();
		const deeper = Array.from({ length: 50 }, (_, i) => `${deep(i)}/x/y`);
		expect(claimPathsProblem(deeper)).toMatchObject({ code: 'CLAIM_PATHS_TOO_MANY', message: expect.stringMatching(/512 segments together/) });
	});
});

describe('[TC-PDCOORD-002] a repository is a name, compared without letter case, and never a credential', () => {
	it('trims and ignores letter case', () => {
		expect(claimRepoKey('  GitHub.com/Org/Repo ')).toBe('github.com/org/repo');
		expect(claimRepoProblem(' org/repo ')).toBeNull();
	});

	it('refuses an empty, an overlong and a credential-bearing name', () => {
		expect(claimRepoProblem('   ')?.message).toMatch(/empty/);
		expect(claimRepoProblem('r'.repeat(CLAIM_LIMITS.repo + 1))?.message).toMatch(/longer than 200/);
		expect(claimRepoProblem('r'.repeat(CLAIM_LIMITS.repo))).toBeNull();
		for (const remote of ['https://x-access-token:ghp_secret@github.com/org/repo', 'ssh://git@github.com/org/repo.git', 'git@github.com:org/repo.git']) {
			expect(claimRepoProblem(remote), remote).toMatchObject({ code: 'CLAIM_REPO_INVALID', message: expect.stringMatching(/user name or password/) });
		}
		// A URL without a user is a name like any other.
		expect(claimRepoProblem('https://github.com/org/repo')).toBeNull();
		expect(claimRepoProblem('org/repo\nx')?.message).toMatch(/control or invisible character/);
	});
});

describe('[TC-PDCOORD-003] two segment patterns intersect exactly, with * on either side', () => {
	const cases: Array<[string, string, boolean]> = [
		['a.ts', 'a.ts', true],
		['a.ts', 'b.ts', false],
		['*.ts', 'a.ts', true],
		['*.ts', 'a.js', false],
		['*.ts', '*.js', false],
		['*.ts', 'a*', true],
		['a*', '*b', true],
		['a*', 'b*', false],
		['*a', '*b', false],
		['*', '*', true],
		['*', 'x', true],
		['a*b*c', '*bc', true],
		['a*c', 'ab*', true],
		['ab*', 'a*c', true],
		['x*y*z', 'x*z', true],
		['abc', 'a*c*', true],
		['abc', 'a*d', false],
		// Letter case is part of the name.
		['A.ts', 'a.ts', false],
		['*.TS', '*.ts', false],
	];
	for (const [a, b, expected] of cases) {
		it(`${a} vs ${b}: ${expected}`, () => {
			expect(claimSegmentsIntersect(a, b)).toBe(expected);
			expect(claimSegmentsIntersect(b, a)).toBe(expected);
		});
	}
});

describe('[TC-PDCOORD-004] two path patterns intersect exactly, with ** anywhere', () => {
	const cases: Array<[string, string, boolean, string]> = [
		['src/lib/a.ts', 'src/lib/a.ts', true, 'the same literal path'],
		['src/lib/a.ts', 'src/lib/b.ts', false, 'two literal siblings'],
		['src/lib/**', 'src/app/**', false, 'disjoint sibling folders'],
		['src/lib', 'src/lib/**', true, 'a folder and everything in it: ** may be zero segments'],
		['src/lib', 'src/lib/a.ts', false, 'a literal folder is not its files'],
		['src/lib', 'src/**', true, 'a prefix with ** at the end'],
		['**', 'docs/README.md', true, '** alone is everything'],
		['**/*.ts', 'src/a.ts', true, '** at the start'],
		['**/*.ts', 'a.ts', true, '** at the start, zero segments'],
		['**/*.ts', 'src/a.js', false, '** at the start, another extension'],
		['src/**/test', 'src/test', true, '** in the middle, zero segments'],
		['src/**/test', 'src/a/b/test', true, '** in the middle, several segments'],
		['src/**/test', 'src/a/b/tests', false, '** in the middle, another last name'],
		['a/**', '**/b', true, 'two **, a path both can name'],
		['a/b/**', '**/c/d', true, 'a witness longer than either pattern'],
		['a/*/**', '**/b/*', true, 'needs three segments'],
		['src/*', 'src/a/b', false, '* is one segment'],
		['src/*/x', 'src/**/y', false, 'different last names'],
		['*/*', '**/a.ts', true, 'two stars and a ** pattern'],
		['apps/*/src/**', 'apps/web/src/lib/x.svelte', true, 'a star segment with a ** tail'],
		['Src/**', 'src/**', false, 'paths keep their letter case'],
	];
	for (const [a, b, expected, why] of cases) {
		it(`${a} vs ${b}: ${expected} (${why})`, () => {
			expect(claimPatternsIntersect(a, b)).toBe(expected);
			expect(claimPatternsIntersect(b, a)).toBe(expected);
		});
	}
});

describe('[TC-PDCOORD-005] two claims overlap in one repository, between different owners', () => {
	const claim = (owner: string, paths: string[], repo = 'org/app') => ({ owner, repo, paths });

	it('names the overlapping pattern pairs', () => {
		expect(claimOverlap(claim('a', ['src/lib/**', 'docs/x.md']), claim('b', ['src/lib/a.ts', 'README.md']))).toEqual({
			pairs: [{ mine: 'src/lib/**', theirs: 'src/lib/a.ts' }],
			truncated: false,
		});
		expect(claimOverlap(claim('a', ['src/lib/**']), claim('b', ['src/app/**']))).toBeNull();
	});

	it('compares repositories without letter case, and never a claim with its own owner', () => {
		expect(claimOverlap(claim('a', ['x'], 'Org/App'), claim('b', ['x'], ' org/app'))).not.toBeNull();
		expect(claimOverlap(claim('a', ['x'], 'org/app'), claim('b', ['x'], 'org/other'))).toBeNull();
		expect(claimOverlap(claim('a', ['x']), claim('a', ['x']))).toBeNull();
	});

	it('reads an empty list as the whole repository, which overlaps everything', () => {
		expect(claimOverlap(claim('a', []), claim('b', ['deep/inside/file.ts']))?.pairs).toEqual([{ mine: '**', theirs: 'deep/inside/file.ts' }]);
		expect(claimOverlap(claim('a', []), claim('b', []))?.pairs).toEqual([{ mine: '**', theirs: '**' }]);
	});

	it('lists at most five pairs and says there were more', () => {
		const many = Array.from({ length: 8 }, (_, i) => `f${i}.ts`);
		const result = claimOverlap(claim('a', ['**']), claim('b', many));
		expect(result?.pairs).toHaveLength(CLAIM_LIMITS.overlapPairs);
		expect(result?.truncated).toBe(true);
		expect(claimOverlap(claim('a', ['**']), claim('b', many.slice(0, 5)))?.truncated).toBe(false);
	});
});

describe('[TC-PDCOORD-003] segment intersection agrees with brute force over every short name', () => {
	const names: string[] = [''];
	for (let length = 1; length <= 8; length += 1) {
		for (const prefix of names.filter((name) => name.length === length - 1)) names.push(`${prefix}a`, `${prefix}b`);
	}
	const patterns: string[] = [];
	const grow = (prefix: string): void => {
		if (prefix.length > 0) patterns.push(prefix);
		if (prefix.length < 4) for (const c of ['a', 'b', '*']) grow(prefix + c);
	};
	grow('');
	const toRegex = (pattern: string) => new RegExp(`^${pattern.replaceAll('*', '.*')}$`);

	it('for every pair of patterns over a, b and * up to four characters', () => {
		const matched = new Map(patterns.map((pattern) => [pattern, names.filter((name) => name.length > 0 && toRegex(pattern).test(name))]));
		let yes = 0;
		for (const a of patterns) {
			const set = new Set(matched.get(a));
			for (const b of patterns) {
				const brute = (matched.get(b) ?? []).some((name) => set.has(name));
				expect(claimSegmentsIntersect(a, b), `${a} vs ${b}`).toBe(brute);
				if (brute) yes += 1;
			}
		}
		expect(patterns.length).toBe(120);
		expect(yes).toBeGreaterThan(1000);
		expect(yes).toBeLessThan(120 * 120);
	});
});

/**
 * An independent matcher (one path against one pattern) and every path over a small
 * alphabet: the intersection says "yes" exactly when some enumerated path matches both.
 */
describe('[TC-PDCOORD-006] the intersection agrees with brute force over every short path', () => {
	const compiled = new Map<string, RegExp>();
	const segmentMatches = (pattern: string, name: string): boolean => {
		let regex = compiled.get(pattern);
		if (!regex) {
			regex = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
			compiled.set(pattern, regex);
		}
		return regex.test(name);
	};
	const matches = (pattern: string[], path: string[]): boolean => {
		if (pattern.length === 0) return path.length === 0;
		const [head, ...rest] = pattern;
		if (head === '**') return matches(rest, path) || (path.length > 0 && matches(pattern, path.slice(1)));
		return path.length > 0 && segmentMatches(head ?? '', path[0] ?? '') && matches(rest, path.slice(1));
	};
	// Names long enough to witness any pair of these segments (`a*` and `*b` need `ab`).
	const NAMES = ['a', 'b', 'ab', 'ba'];
	const SEGMENTS = ['a', 'b', '*', 'a*', '*b', '**'];
	const paths: string[][] = [[]];
	for (let length = 1; length <= 6; length += 1) {
		for (const prefix of paths.filter((path) => path.length === length - 1)) for (const name of NAMES) paths.push([...prefix, name]);
	}
	let seed = 20261214;
	const random = (n: number): number => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	const pattern = (): string => Array.from({ length: 1 + random(3) }, () => SEGMENTS[random(SEGMENTS.length)]).join('/');
	const matched = new Map<string, Uint8Array>();
	const matchesOf = (value: string): Uint8Array => {
		let found = matched.get(value);
		if (!found) {
			found = Uint8Array.from(paths, (path) => (matches(value.split('/'), path) ? 1 : 0));
			matched.set(value, found);
		}
		return found;
	};

	it('on 400 random pairs of patterns of up to three segments', () => {
		let agreed = 0;
		let overlapping = 0;
		for (let round = 0; round < 400; round += 1) {
			const a = pattern();
			const b = pattern();
			const left = matchesOf(a);
			const right = matchesOf(b);
			const brute = left.some((hit, index) => hit === 1 && right[index] === 1);
			expect(claimPatternsIntersect(a, b), `${a} vs ${b}`).toBe(brute);
			agreed += 1;
			if (brute) overlapping += 1;
		}
		expect(agreed).toBe(400);
		// Both answers were exercised.
		expect(overlapping).toBeGreaterThan(50);
		expect(overlapping).toBeLessThan(350);
	});
});

/** A GitHub key from the longest owner (39) and the longest repository name (100) GitHub allows. */
const LONGEST_GITHUB_KEY = `${'o'.repeat(39)}/${'r'.repeat(100)}#1234567`;

describe('[TC-PDFLOW-343] a claim\'s issue holds any subject key a tracker can produce', () => {
	it('[TC-PDFLOW-343] takes the longest GitHub key and 200 characters counted in code points, and refuses 201', () => {
		expect(LONGEST_GITHUB_KEY).toHaveLength(148);
		expect(claimNameProblem('issue', LONGEST_GITHUB_KEY)).toBeNull();
		expect(claimNameProblem('issue', 'x'.repeat(CLAIM_LIMITS.issue))).toBeNull();
		expect(claimNameProblem('issue', 'x'.repeat(CLAIM_LIMITS.issue + 1))).toMatchObject({ code: 'CLAIM_ISSUE_INVALID', message: 'The issue key is longer than 200 characters.' });
		// An emoji is one character, as the database counts it: 200 of them are 400 UTF-16 units and fit.
		expect(claimNameProblem('issue', '😀'.repeat(CLAIM_LIMITS.issue))).toBeNull();
		expect(claimNameProblem('issue', '😀'.repeat(CLAIM_LIMITS.issue + 1))?.code).toBe('CLAIM_ISSUE_INVALID');
		// Spaces around it are not counted.
		expect(claimNameProblem('issue', ` ${'x'.repeat(CLAIM_LIMITS.issue)} `)).toBeNull();
	});

	it('[TC-PDFLOW-343] counts every text bound of a claim the same way, in code points, with an emoji at each limit', () => {
		const emoji = (count: number): string => '😀'.repeat(count);
		expect(textLength(emoji(3))).toBe(3);
		expect(emoji(3)).toHaveLength(6);
		expect(claimRepoProblem(emoji(CLAIM_LIMITS.repo))).toBeNull();
		expect(claimRepoProblem(emoji(CLAIM_LIMITS.repo + 1))?.message).toMatch(/longer than 200/);
		expect(claimNameProblem('issue', emoji(CLAIM_LIMITS.issue))).toBeNull();
		expect(claimNameProblem('issue', emoji(CLAIM_LIMITS.issue + 1))?.code).toBe('CLAIM_ISSUE_INVALID');
		expect(claimNameProblem('branch', emoji(CLAIM_LIMITS.branch))).toBeNull();
		expect(claimNameProblem('branch', emoji(CLAIM_LIMITS.branch + 1))?.code).toBe('CLAIM_BRANCH_INVALID');
		expect(claimPathProblem(emoji(CLAIM_LIMITS.path))).toBeNull();
		expect(claimPathProblem(emoji(CLAIM_LIMITS.path + 1))).toMatch(/longer than 300/);
		// The limit sits after an emoji that straddles it in UTF-16 units: 199 letters and one emoji are 200 characters.
		expect(claimRepoProblem(`${'r'.repeat(CLAIM_LIMITS.repo - 1)}😀`)).toBeNull();
		expect(claimNameProblem('branch', `${'b'.repeat(CLAIM_LIMITS.branch - 1)}😀`)).toBeNull();
	});
});

describe('[TC-PDCOORD-086] a claim refuses control characters and characters that hide or reorder text in every text it keeps', () => {
	const unsafe = ['\u0000', '\u0007', '\u001b[2J', '\u007f', '\u009b', '\u061c', '\u200b', '\u200e', '\u202e', '\u2060', '\u2064', '\u2066', '\u2069', '\ufeff'];

	it('[TC-PDCOORD-086] refuses each in an issue key and a branch name, with the field\'s code and a sentence', () => {
		for (const character of unsafe) {
			const label = `U+${character.codePointAt(0)?.toString(16).padStart(4, '0')}`;
			expect(claimNameProblem('issue', `acme/app#1${character}2`), label).toMatchObject({
				code: 'CLAIM_ISSUE_INVALID',
				message: 'The issue key has a control or invisible character, a broken character, or more than 8 combining marks in a row.',
			});
			expect(claimNameProblem('branch', `fix/${character}x`), label).toMatchObject({ code: 'CLAIM_BRANCH_INVALID' });
		}
		// Letters of any script and an emoji are text.
		expect(claimNameProblem('issue', 'acme/app#12 \u00e9t\u00e9 \u{1f600}')).toBeNull();
		expect(claimNameProblem('branch', 'feature/\u00e9t\u00e9-\u{1f600}')).toBeNull();
	});

	it('[TC-PDCOORD-086] refuses the same set in a repository name and a path pattern, not only the controls', () => {
		for (const character of unsafe) {
			expect(claimRepoProblem(`acme/a${character}pp`)?.code).toBe('CLAIM_REPO_INVALID');
			expect(claimPathProblem(`src/${character}x`)).toMatch(/control or invisible character/);
		}
	});
});

describe('[TC-PDCOORD-096] a claim refuses half of a character, tag characters and a pile of marks in every text it keeps', () => {
	// Half of an emoji: what a UTF-16 cut elsewhere leaves. Stored, it failed the whole audit batch on PostgreSQL.
	const broken = ['\ud83d', '\ude00', '\u{E0041}', '\u2028', '\u00ad', `e${'\u0301'.repeat(9)}`];

	it('[TC-PDCOORD-096] refuses each in an issue key, a branch name, a repository name and a path pattern', () => {
		for (const text of broken) {
			const label = [...text].map((char) => char.codePointAt(0)?.toString(16)).join(' ');
			expect(claimNameProblem('issue', `acme/app#1${text}2`)?.code, label).toBe('CLAIM_ISSUE_INVALID');
			expect(claimNameProblem('branch', `fix/${text}x`)?.code, label).toBe('CLAIM_BRANCH_INVALID');
			expect(claimRepoProblem(`acme/a${text}pp`)?.code, label).toBe('CLAIM_REPO_INVALID');
			expect(claimPathProblem(`src/${text}x`), label).toMatch(/broken character/);
		}
	});

	it('[TC-PDCOORD-096] keeps ordinary emoji and eight stacked marks', () => {
		expect(claimNameProblem('issue', 'acme/app#12 \u2764\ufe0f \u{1F468}\u200d\u{1F469}\u200d\u{1F467}')).toBeNull();
		expect(claimNameProblem('branch', `fix/e${'\u0301'.repeat(8)}`)).toBeNull();
	});
});
