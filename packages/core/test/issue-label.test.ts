import { describe, expect, it } from 'vitest';
import { ISSUE_LABEL_PATTERN } from '../src/index.js';

describe('[TC-PDFLOW-654] an issue label is bounded in code points, as every bound on text is', () => {
	it('[TC-PDFLOW-654] takes 100 emoji and refuses 101, and still takes every label of 100 UTF-16 units', () => {
		expect(ISSUE_LABEL_PATTERN.test('\u{1F600}'.repeat(100))).toBe(true);
		expect(ISSUE_LABEL_PATTERN.test('\u{1F600}'.repeat(101))).toBe(false);
		expect(ISSUE_LABEL_PATTERN.test(`a${'\u{1F600}'.repeat(99)}`)).toBe(true);
		expect(ISSUE_LABEL_PATTERN.test(`${'x'.repeat(98)}\u{1F600}`)).toBe(true);
		expect(ISSUE_LABEL_PATTERN.test('x'.repeat(100))).toBe(true);
		expect(ISSUE_LABEL_PATTERN.test('x'.repeat(101))).toBe(false);
		expect(ISSUE_LABEL_PATTERN.test(' x')).toBe(false);
	});
});
