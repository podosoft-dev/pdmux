import { describe, expect, it } from 'vitest';
import {
	PATH_CANDIDATE_LINE_MAX,
	PATH_CANDIDATES_PER_LINE,
	findJoinedPathCandidate,
	findPathCandidates,
	pathContinuationOf,
	pathFragmentAtEnd,
	type PathCandidate,
} from '../src/path-candidates.js';

/** The one candidate a line holds, or a failure that says what came back instead. */
function only(text: string): PathCandidate {
	const found = findPathCandidates(text);
	expect(found, `candidates in ${JSON.stringify(text)}`).toHaveLength(1);
	return found[0] as PathCandidate;
}

describe('[TC-PDFILE-045] terminal output: which words are asked about as files', () => {
	describe('forms', () => {
		const forms: [string, string][] = [
			['/abs/dir/x.ts', '/abs/dir/x.ts'],
			['~/notes/todo.md', '~/notes/todo.md'],
			['./x', './x'],
			['../x/y.png', '../x/y.png'],
			['src/lib/file.ext', 'src/lib/file.ext'],
			['package.json', 'package.json'],
			['main.go', 'main.go'],
			['C:\\dir\\x.ts', 'C:\\dir\\x.ts'],
			['dir\\x.ts', 'dir\\x.ts'],
			['Makefile', 'Makefile'],
			['Dockerfile', 'Dockerfile'],
			['go.mod', 'go.mod'],
			['.gitignore', '.gitignore'],
			['bin/run', 'bin/run'],
			['node_modules/@types/node/index.d.ts', 'node_modules/@types/node/index.d.ts'],
			// Hangul names, written as escapes: the public repository's audit refuses Korean characters.
			['\ubb38\uc11c/\ubcf4\uace0\uc11c.md', '\ubb38\uc11c/\ubcf4\uace0\uc11c.md'],
			['\ud68c\uc758\ub85d.txt', '\ud68c\uc758\ub85d.txt'],
			['src/\ud55c\uae00 \uc774\ub984', 'src/\ud55c\uae00'],
		];
		for (const [text, path] of forms) {
			it(`reads ${JSON.stringify(text)} as ${JSON.stringify(path)}`, () => {
				const found = findPathCandidates(text)[0];
				expect(found?.path).toBe(path);
				expect(found?.start).toBe(0);
			});
		}
	});

	describe('line and column suffixes', () => {
		const suffixes: [string, string, number, number | undefined, number][] = [
			// text, path, line, column, end
			['src/a.ts:12', 'src/a.ts', 12, undefined, 11],
			['src/a.ts:12:5', 'src/a.ts', 12, 5, 13],
			['src/a.ts:12-20', 'src/a.ts', 12, undefined, 14],
			['src/a.cpp(12,5)', 'src/a.cpp', 12, 5, 15],
			['src/a.cpp(12)', 'src/a.cpp', 12, undefined, 13],
			['README.md#L12', 'README.md', 12, undefined, 13],
			['README.md#L12-L20', 'README.md', 12, undefined, 17],
			['src/a.ts:12:5:', 'src/a.ts', 12, 5, 13],
		];
		for (const [text, path, line, column, end] of suffixes) {
			it(`reads ${JSON.stringify(text)}`, () => {
				const found = only(text);
				expect(found).toMatchObject({ path, line, start: 0, end });
				expect(found.column).toBe(column);
			});
		}

		it('reads the Python traceback form and keeps the link on the path', () => {
			const text = '  File "/srv/app/main.py", line 42, in <module>';
			const found = only(text);
			expect(found).toMatchObject({ path: '/srv/app/main.py', line: 42 });
			expect(text.slice(found.start, found.end)).toBe('/srv/app/main.py');
		});

		it('reads a stack frame inside parentheses', () => {
			const text = '    at render (src/lib/view.ts:88:13)';
			const found = only(text);
			expect(found).toMatchObject({ path: 'src/lib/view.ts', line: 88, column: 13 });
			expect(text.slice(found.start, found.end)).toBe('src/lib/view.ts:88:13');
		});

		it('reads a compiler error line', () => {
			const found = only('src/main.rs:10:3: error: expected `;`');
			expect(found).toMatchObject({ path: 'src/main.rs', line: 10, column: 3 });
		});
	});

	describe('surroundings are not part of the path', () => {
		const wrapped: [string, string][] = [
			['"src/a.ts"', 'src/a.ts'],
			["'src/a.ts'", 'src/a.ts'],
			['`src/a.ts`', 'src/a.ts'],
			['[src/a.ts]', 'src/a.ts'],
			['(src/a.ts)', 'src/a.ts'],
			['<src/a.ts>', 'src/a.ts'],
			['see src/a.ts.', 'src/a.ts'],
			['src/a.ts, then', 'src/a.ts'],
			['src/a.ts;', 'src/a.ts'],
			['src/a.ts:', 'src/a.ts'],
			['src/a.ts)', 'src/a.ts'],
			['--file=src/a.ts', 'src/a.ts'],
		];
		for (const [text, path] of wrapped) {
			it(`finds ${JSON.stringify(path)} in ${JSON.stringify(text)}`, () => {
				const found = only(text);
				expect(found.path).toBe(path);
				expect(text.slice(found.start, found.start + path.length)).toBe(path);
			});
		}
	});

	describe('not files', () => {
		const words = [
			'https://example.com/a/b.ts',
			'http://localhost:5001/x.md',
			'ssh://host/srv/x.ts',
			'user@example.com',
			'git@github.com:owner/repo.git',
			'1.2.3',
			'v1.2.3',
			'2026/12/13',
			'1/2',
			'12:30:05',
			'100/200',
			'--color/auto',
			'-rw-r--r--',
			'src/',
			'../',
			'...',
			'report.xyzzy',
			'hello',
			'bundle.tar.gz',
			'archive.zip',
			'agent.exe',
			'e.g.',
			'',
		];
		for (const word of words) {
			it(`does not ask about ${JSON.stringify(word)}`, () => {
				expect(findPathCandidates(word)).toEqual([]);
			});
		}
	});

	describe('alternates', () => {
		it('offers the path without a diff side prefix', () => {
			const found = findPathCandidates('diff --git a/src/x.ts b/src/x.ts');
			expect(found.map((one) => [one.path, one.alternates])).toEqual([
				['a/src/x.ts', ['src/x.ts']],
				['b/src/x.ts', ['src/x.ts']],
			]);
		});

		it('offers the decoded path of a file URL', () => {
			const found = only('file:///home/me/%ED%95%9C/x%20y.md');
			expect(found.alternates).toEqual(['/home/me/\ud55c/x y.md']);
		});

		it('has none for an ordinary path', () => {
			expect(only('src/a.ts').alternates).toEqual([]);
		});
	});

	describe('indices are UTF-16 positions in the text', () => {
		it('places a path after Korean text and an emoji', () => {
			const text = '\uc218\uc815\ud568 🎉 src/\uc571.ts:3 \ub05d';
			const found = only(text);
			expect(text.slice(found.start, found.end)).toBe('src/\uc571.ts:3');
			expect(found).toMatchObject({ path: 'src/\uc571.ts', line: 3 });
		});

		it('finds several paths on one line, in order', () => {
			const text = 'M  apps/web/a.svelte  M  packages/ui/b.ts';
			expect(findPathCandidates(text).map((one) => text.slice(one.start, one.end))).toEqual([
				'apps/web/a.svelte',
				'packages/ui/b.ts',
			]);
		});
	});

	describe('wrapped text', () => {
		it('reads a long path that a narrow pane wrapped, once the rows are joined', () => {
			const path = `${'very-long-directory-name/'.repeat(6)}final-file.ts`;
			const text = `error in ${path}:7`;
			const found = only(text);
			expect(found).toMatchObject({ path, line: 7, start: 9, end: text.length });
		});
	});

	describe('caps', () => {
		it(`stops at ${PATH_CANDIDATES_PER_LINE} candidates per line`, () => {
			const text = Array.from({ length: 20 }, (_, index) => `f${index}.ts`).join(' ');
			const found = findPathCandidates(text);
			expect(found).toHaveLength(PATH_CANDIDATES_PER_LINE);
			expect(found.at(-1)?.path).toBe('f7.ts');
		});

		it(`finds nothing in a line longer than ${PATH_CANDIDATE_LINE_MAX} characters`, () => {
			const text = `src/a.ts ${'x'.repeat(PATH_CANDIDATE_LINE_MAX)}`;
			expect(findPathCandidates(text)).toEqual([]);
			expect(findPathCandidates(text.slice(0, PATH_CANDIDATE_LINE_MAX))).toHaveLength(1);
		});
	});
});

describe('[TC-PDUI-293] text glued to the end of a path', () => {
	const path = '/tmp/s/notes.md';

	it('keeps the whole word and adds the path cut before a Korean particle', () => {
		const found = only(`${path}\uc5d0 \uc800\uc7a5`);
		expect(found.path).toBe(`${path}\uc5d0`);
		expect(found.alternates).toEqual([path]);
		// Where the cut ends, so a link made from it covers the path and not the particle.
		expect(found.cut).toEqual({ path, end: path.length });
	});

	it('cuts before a particle that a comma follows', () => {
		const found = only(`wrote ${path}\ub97c, then`);
		expect(found.path).toBe(`${path}\ub97c`);
		expect(found.alternates).toEqual([path]);
	});

	it('cuts before full-width punctuation', () => {
		for (const mark of ['\u3002', '\uff0c', '\u300d', '\uff09']) {
			const found = only(`${path}${mark}`);
			expect(found.alternates, mark).toEqual([path]);
		}
	});

	it('cuts before a `:line-line` suffix, and takes the line from it', () => {
		const found = only(`${path}:14-17\ub97c \ubd24\ub2e4`);
		expect(found.alternates).toEqual([path]);
		expect(found.cut?.end).toBe(path.length + ':14-17'.length);
		expect(found.line).toBe(14);
	});

	it('takes the line and column of a `:line:col` suffix', () => {
		const found = only(`${path}:14:5\uc5d0\uc11c`);
		expect(found.alternates).toEqual([path]);
		expect(found).toMatchObject({ line: 14, column: 5 });
	});

	it('adds nothing to a real non-ASCII name', () => {
		for (const real of ['/home/me/\uba54\ubaa8/\uacc4\ud68d.md', '~/\ud55c\uae00.md', 'src/\uc571.ts:3']) {
			expect(only(real).alternates, real).toEqual([]);
		}
	});

	it('adds nothing when the ASCII part is not a file yet', () => {
		expect(only('/home/me/notes\uc5d0.md').alternates).toEqual([]);
	});

	it('adds nothing to a path that ends where the word does', () => {
		expect(only(`see ${path}, ok`).alternates).toEqual([]);
	});

	it('asks at most three spellings of one word, so a line stays under 24 questions', () => {
		const found = only('a/src/x.ts\uc744');
		expect(found.alternates).toEqual(['src/x.ts\uc744', 'a/src/x.ts']);
		expect(1 + found.alternates.length).toBeLessThanOrEqual(3);
	});
});

describe('[TC-PDUI-294] a path a program split over two rows', () => {
	const whole = '/tmp/claude-1000/s/scratchpad/auto-1214/claude-home-writes.md';

	it('finds the fragment that ends a row', () => {
		expect(pathFragmentAtEnd('  wrote /tmp/claude-1000/s/scratchpad/auto-1214/claude-  ')).toEqual({
			text: '/tmp/claude-1000/s/scratchpad/auto-1214/claude-',
			start: 8,
		});
		expect(pathFragmentAtEnd('wrote dir/sub/')).toMatchObject({ text: 'dir/sub/' });
		expect(pathFragmentAtEnd('wrote ./x-')).toMatchObject({ text: './x-' });
		expect(pathFragmentAtEnd('wrote ~/x-')).toMatchObject({ text: '~/x-' });
	});

	it('takes no fragment from a row that ends in an ordinary word', () => {
		expect(pathFragmentAtEnd('this is plain prose')).toBeNull();
		expect(pathFragmentAtEnd('')).toBeNull();
	});

	it('reads the continuation after an indent and one margin mark', () => {
		expect(pathContinuationOf('    home-writes.md')).toEqual({ text: 'home-writes.md', start: 4 });
		expect(pathContinuationOf('\u2502   home-writes.md more')).toEqual({ text: 'home-writes.md', start: 4 });
		expect(pathContinuationOf('| home-writes.md')).toEqual({ text: 'home-writes.md', start: 2 });
		// Only one mark is skipped.
		expect(pathContinuationOf('\u2502 \u2502 x.md')?.text).toBe('\u2502');
	});

	it('joins a split after a dash', () => {
		const joined = findJoinedPathCandidate('/tmp/claude-1000/s/scratchpad/auto-1214/claude-', 'home-writes.md');
		expect(joined?.path).toBe(whole);
	});

	it('joins a split right after a slash', () => {
		expect(findJoinedPathCandidate('/tmp/claude-1000/s/scratchpad/auto-1214/', 'claude-home-writes.md')?.path).toBe(whole);
	});

	it('keeps a line suffix on the second row', () => {
		const joined = findJoinedPathCandidate('src/lib/very-long-', 'name.ts:12:3');
		expect(joined).toMatchObject({ path: 'src/lib/very-long-name.ts', line: 12, column: 3 });
	});

	it('offers nothing for a false join', () => {
		expect(findJoinedPathCandidate('/tmp/claude-1000/s/scratchpad/auto-1214/', 'The')).toBeNull();
		expect(findJoinedPathCandidate('/tmp/x/a.md', 'and')).toBeNull();
		expect(findJoinedPathCandidate('plain', 'home-writes.md')).toBeNull();
		expect(findJoinedPathCandidate('/tmp/x/', '')).toBeNull();
	});
});
