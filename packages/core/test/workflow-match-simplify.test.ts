import { describe, expect, it } from 'vitest';

import { prepareMatch } from '../src/index.js';
import { simplifyMatchPattern } from '../src/workflow-match.js';

const PATTERNS = [
	'.*foo', 'foo.*', '.*foo.*', '.*?foo', 'foo.*?', '.*"id":"x"', '^.*foo', '.*foo$', 'foo\\.*', '.*(a)\\1', '.*a|b', 'a|.*b', '.*+', '.*', '.*.*', '(.*)foo',
	'.*[.*]x', '.*\\.*', '.*a.*b.*', '.*foo.*?', 'a.*b', '.*.', '.*{2}a', 'a.*$', '\\.*', '.*(?<n>a)\\k<n>', '.*(?<=a)b', '.*\\n', '.*\\s+x', '.*\\d{3}',
];
const TEXTS = ['', 'foo', 'xfoo', 'foox', 'a\nfoo', 'foo\nb', '"id":"x"', 'ab', 'aa', 'b', 'a.b', 'x.*', 'foo.', '\nfoo\n', 'a\n', 'xay', '..', 'a\\', 'abab', 'ba', '12 x', '123', 'aab', 'a\n\nb'];

describe('the yes-or-no form of a pattern', () => {
	it('[TC-PDFLOW-453] answers like the unchanged pattern on every text, flags and line breaks included', () => {
		let pairs = 0;
		let changed = 0;
		for (const pattern of PATTERNS) {
			for (const flags of ['', 'i', 'm', 's', 'u', 'ms']) {
				const simpler = simplifyMatchPattern(pattern, flags);
				if (simpler !== pattern) changed++;
				// Some of the list are not expressions at all (`.*+`); a pattern that does not compile is refused earlier.
				let same: RegExp;
				let short: RegExp;
				try {
					same = new RegExp(pattern, flags);
					short = new RegExp(simpler, flags);
				} catch {
					continue;
				}
				for (const text of TEXTS) {
					for (const subject of [text, text + text, `z${text}`, `${text}\n${text}`]) {
						pairs++;
						expect(short.test(subject), `${pattern} -> ${simpler} /${flags} on ${JSON.stringify(subject)}`).toBe(same.test(subject));
					}
				}
			}
		}
		expect(pairs).toBeGreaterThan(200);
		expect(changed).toBeGreaterThan(20);
	});

	it('[TC-PDFLOW-453] drops a bare dot-star at an end and nothing it cannot show equal', () => {
		expect(simplifyMatchPattern('.*"id":"x"')).toBe('"id":"x"');
		expect(simplifyMatchPattern('foo.*?')).toBe('foo');
		expect(simplifyMatchPattern('.*a.*b.*')).toBe('a.*b');
		for (const keep of ['^.*foo', 'a.*$', '.*(a)\\1', '.*(?<n>a)\\k<n>', '.*a|b', '.*+', '.*{2}a', 'foo\\.*', '.*', '(.*)foo']) {
			expect(simplifyMatchPattern(keep), keep).toBe(keep);
		}
		// A sticky or global search depends on where it starts.
		expect(simplifyMatchPattern('.*foo', 'y')).toBe('.*foo');
		expect(simplifyMatchPattern('.*foo', 'g')).toBe('.*foo');
	});

	it('[TC-PDFLOW-453] is what the condition uses, so a long single line is not quadratic', () => {
		const json = JSON.stringify({ items: Array.from({ length: 1700 }, (_, i) => ({ id: `row-${i}`, ok: i % 7 === 0 })), tail: 'x' });
		expect(json.length).toBeGreaterThan(40_000);
		expect(json.length).toBeLessThan(65_000);
		for (const pattern of ['.*"id":"row-1699"', '.*"tail":"x".*', '.*"ok":true,"id":"nope"']) {
			const prepared = prepareMatch(json, pattern);
			if (!prepared.ok) throw new Error('refused');
			const began = performance.now();
			const found = new RegExp(prepared.pattern).test(prepared.subject);
			expect(performance.now() - began).toBeLessThan(100);
			expect(found).toBe(pattern !== '.*"ok":true,"id":"nope"');
		}
	});
});
