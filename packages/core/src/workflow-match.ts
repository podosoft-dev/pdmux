/** The limits of a condition's `matches` test, and the check of its pattern that a save and a run share. */

/** The longest subject a `matches` test reads, and the longest pattern it accepts. */
export const MATCH_SUBJECT_MAX = 64 * 1024;
export const MATCH_PATTERN_MAX = 256;

/** Why a `matches` pattern is refused before it is matched (length, or not a regular expression), or null. */
export function matchPatternProblem(pattern: string): { code: 'BAD_PATTERN'; message: string } | null {
	if (pattern.length > MATCH_PATTERN_MAX) return { code: 'BAD_PATTERN', message: `A pattern is at most ${MATCH_PATTERN_MAX} characters` };
	try {
		// Compiling does not match anything, so it cannot backtrack.
		new RegExp(pattern);
	} catch {
		return { code: 'BAD_PATTERN', message: 'The pattern is not a regular expression' };
	}
	return null;
}


/**
 * The pattern a yes-or-no test may run in place of `pattern`: a bare `.*` or `.*?` at the start
 * or at the end of the whole pattern is dropped.
 *
 * ⚠ WHY. A search with no anchor tries every start, and a leading `.*` makes each start scan to
 * the end of its line: on one long line (minified JSON) that is the square of the line, 5 to 9 s
 * at 64 KiB for a pattern that reads `.*"id":"x"`. The answer is the same without it.
 *
 * ⚠ WHY THE ANSWER IS THE SAME. `test` only says whether some match exists. A match of `.*X` that
 * starts at `i` and has `X` at `j >= i` has a twin that starts at `j` and lets `.*` take nothing,
 * so `X` found anywhere is exactly `.*X` found. The same holds for `X.*` (the tail may be empty),
 * lazy or greedy, and for `.` with or without the `s`, `i` and `m` flags. The product never drops with the `u` flag: on Bun a `\B` beside an emoji answers differently there. It would not hold
 * if the pattern could see how much was consumed, so nothing is dropped when:
 * - the flags hold `u` (a `\B` beside an emoji answers differently on Bun), `y` (a sticky search starts only at one place) or `g` (it keeps a position);
 * - the pattern has a backreference anywhere (`\1`, `\k<name>`), a top-level `|` (the dot belongs
 *   to one branch only), or an anchor `^` or `$` next to the dot;
 * - a quantifier or a brace follows the leading dot (`.*+`, `.*{`), or an odd number of
 *   backslashes comes before the trailing one (it is an escaped dot).
 * Anything this cannot show equal is returned as it came. Do not use it where captured groups,
 * the match's text or its position are read.
 */
export function simplifyMatchPattern(pattern: string, flags = ''): string {
	if (flags.includes('y') || flags.includes('g') || flags.includes('u')) return pattern;
	if (!pattern.startsWith('.*') && !pattern.endsWith('.*') && !pattern.endsWith('.*?')) return pattern;
	// One pass: a top-level `|` or any backreference means "leave it".
	let depth = 0;
	let inClass = false;
	for (let at = 0; at < pattern.length; at++) {
		const char = pattern[at] as string;
		if (char === '\\') {
			const next = pattern[at + 1] ?? '';
			if (/[1-9]/.test(next) || (next === 'k' && !inClass)) return pattern;
			at++;
		} else if (inClass) {
			if (char === ']') inClass = false;
		} else if (char === '[') inClass = true;
		else if (char === '(') depth++;
		else if (char === ')') depth--;
		else if (char === '|' && depth === 0) return pattern;
	}
	let start = 0;
	let end = pattern.length;
	if (pattern.startsWith('.*')) {
		start = pattern.startsWith('.*?') ? 3 : 2;
		if (/^[*+?{^$]/.test(pattern.slice(start))) return pattern;
	}
	if (end > start && (pattern.slice(start, end).endsWith('.*') || pattern.slice(start, end).endsWith('.*?'))) {
		const tail = pattern.slice(start, end).endsWith('.*?') ? 3 : 2;
		const before = pattern.slice(start, end - tail);
		// An escaped dot (`\.*`) is a repeated literal dot, not a bare one.
		let slashes = 0;
		for (let at = before.length - 1; at >= 0 && before[at] === '\\'; at--) slashes++;
		if (slashes % 2 === 0 && !/[$^]$/.test(before) && !(before === '' && start === 0)) end -= tail;
	}
	if (start === 0 && end === pattern.length) return pattern;
	const rest = pattern.slice(start, end);
	// An anchor beside a dropped dot, or nothing left to search for, is not shown equal here.
	if (rest === '' || (start > 0 && /^[$^]/.test(rest)) || (end < pattern.length && /[$^]$/.test(rest))) return pattern;
	return rest;
}

/** The caller's answer for a pattern: whether `pattern` with `flags` is found in `subject`. Core builds no regular expression from a pattern it was given to match. */
export type PatternAsk = (pattern: string, flags: string, subject: string) => boolean;
