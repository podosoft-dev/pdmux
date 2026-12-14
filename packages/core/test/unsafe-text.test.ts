import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dropUnsafeText, hasUnsafeText } from '../src/unsafe-text';

/** The cases the agent's cleaner is tested against too (`agent/internal/cli/unsafe_text_test.go`). */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/unsafe-text.json', import.meta.url), 'utf8')) as {
	unsafeRanges: [string, string][];
	cases: { name: string; input: string; lines?: boolean; cleaned: string; refused: boolean }[];
};

describe('[TC-PDCOORD-094] text drawn on other screens loses what hides or misleads, and keeps ordinary emoji', () => {
	for (const testCase of fixture.cases) {
		it(testCase.name, () => {
			expect(dropUnsafeText(testCase.input, { lines: testCase.lines === true })).toBe(testCase.cleaned);
			expect(hasUnsafeText(testCase.input)).toBe(testCase.refused);
		});
	}

	it('keeps nothing it refuses: what it cleaned is refused no more, unless a line feed was kept', () => {
		for (const testCase of fixture.cases) {
			if (testCase.lines) continue;
			// A lone surrogate becomes U+FFFD, which is text.
			expect(hasUnsafeText(testCase.cleaned), testCase.name).toBe(false);
		}
	});
});

describe('[TC-PDCOORD-095] every code point alone is refused exactly when the shared ranges list it', () => {
	it('agrees with the ranges the agent is tested against, from U+0000 to U+10FFFF', () => {
		const ranges = fixture.unsafeRanges.map(([first, last]) => [Number.parseInt(first, 16), Number.parseInt(last, 16)] as const);
		const listed = (cp: number) => ranges.some(([first, last]) => cp >= first && cp <= last);
		const wrong: string[] = [];
		for (let cp = 0; cp <= 0x10ffff; cp += 1) {
			if (cp >= 0xd800 && cp <= 0xdfff) continue;
			const char = String.fromCodePoint(cp);
			const dropped = dropUnsafeText(char, { lines: false }) === '';
			if (dropped !== listed(cp) || hasUnsafeText(char) !== listed(cp)) wrong.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
		}
		expect(wrong.slice(0, 20)).toEqual([]);
	});
});
