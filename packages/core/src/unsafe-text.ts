/**
 * Text somebody else wrote that pdmux draws on other people's screens or hands to a program that
 * reads it: a note and its sender's name, a claim's repository, issue, branch, paths and session
 * name. What must not get through is anything that is not shown but is still read, or that changes
 * how the text around it is shown.
 *
 * Unsafe:
 * - every code point of the categories Cc, Cf, Zl and Zp and every Default_Ignorable_Code_Point
 *   (`UNSAFE_RANGES`): controls (ESC starts an escape sequence), direction overrides and isolates,
 *   zero-width characters, the soft hyphen, the combining grapheme joiner, Hangul fillers, variation
 *   selectors, the interlinear annotation characters, the line and paragraph separators, and the tag
 *   characters (U+E0000 to U+E0FFF), which no screen shows and a model reads;
 * - a lone surrogate (half of a character);
 * - a combining mark (Mn, Me) past `MAX_MARKS` in a row.
 *
 * Kept although listed, so ordinary emoji survive: U+FE0F directly after a kept symbol (So, Sk,
 * Sm) outside ASCII, or between a keycap's base (`0`-`9`, `#`, `*`) and U+20E3; U+200D directly
 * after such a symbol or such a U+FE0F. Anywhere else they are unsafe: no ASCII symbol (`+`, `<`,
 * `=`, `>`, `|`, `~`, `^`, the backtick) has an emoji form.
 *
 * ⚠ ONE RULE FOR EVERY KIND OF SHARED TEXT, ON BOTH SIDES. A claim refuses what this rule finds
 * (`hasUnsafeText`); a note drops it (`dropUnsafeText`). The agent cleans what it prints with the
 * same rule (`agent/internal/cli/unsafe_text.go`), so text an older server stored cannot reach a
 * terminal raw either. Both are tested against one set of cases, `test/fixtures/unsafe-text.json`.
 *
 * ⚠ THE RANGES ARE WRITTEN OUT, NOT READ FROM `\p{…}`. The runtimes' Unicode tables differ (the
 * agent's Go has Unicode 15.0, the server's Bun 17.0); written out, the two sides refuse the same
 * code points whatever runtime they are built with. Marks and symbols do come from the runtime:
 * they only decide the run of marks and the emoji exceptions.
 */
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
	[0x0000, 0x001f],
	[0x007f, 0x009f],
	[0x00ad, 0x00ad],
	[0x034f, 0x034f],
	[0x0600, 0x0605],
	[0x061c, 0x061c],
	[0x06dd, 0x06dd],
	[0x070f, 0x070f],
	[0x0890, 0x0891],
	[0x08e2, 0x08e2],
	[0x115f, 0x1160],
	[0x17b4, 0x17b5],
	[0x180b, 0x180f],
	[0x200b, 0x200f],
	[0x2028, 0x202e],
	[0x2060, 0x206f],
	[0x3164, 0x3164],
	[0xfe00, 0xfe0f],
	[0xfeff, 0xfeff],
	[0xffa0, 0xffa0],
	[0xfff0, 0xfffb],
	[0x110bd, 0x110bd],
	[0x110cd, 0x110cd],
	[0x13430, 0x1343f],
	[0x1bca0, 0x1bca3],
	[0x1d173, 0x1d17a],
	[0xe0000, 0xe0fff],
];

/** Combining marks kept in a row; the rest are unsafe. Enough for any script's stacked accents. */
export const MAX_MARKS = 8;

const ZWJ = 0x200d;
const EMOJI_SELECTOR = 0xfe0f;
const KEYCAP = 0x20e3;
const REPLACEMENT = 0xfffd;
const MARK = /[\p{Mn}\p{Me}]/u;
const SYMBOL = /[\p{So}\p{Sk}\p{Sm}]/u;
const KEYCAP_BASES = '0123456789#*';

function listed(cp: number): boolean {
	let low = 0;
	let high = UNSAFE_RANGES.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const [first, last] = UNSAFE_RANGES[middle]!;
		if (cp < first) high = middle - 1;
		else if (cp > last) low = middle + 1;
		else return true;
	}
	return false;
}

/** What a kept code point lets follow it: a symbol a selector or a joiner, a keycap base a selector before U+20E3. */
type Before = 'none' | 'symbol' | 'selector' | 'keycap';

function before(cp: number, char: string): Before {
	if (cp === EMOJI_SELECTOR) return 'selector';
	// ⚠ NOT AN ASCII SYMBOL: none has an emoji form, so a selector or a joiner after one only hides.
	if (cp < 0x80) return KEYCAP_BASES.includes(char) ? 'keycap' : 'none';
	return SYMBOL.test(char) ? 'symbol' : 'none';
}

/** `value` with every unsafe code point dropped (a lone surrogate replaced by U+FFFD), and whether there was one. */
function scan(value: string, lines: boolean): { text: string; unsafe: boolean } {
	let text = '';
	let unsafe = false;
	let marks = 0;
	let previous: Before = 'none';
	for (let index = 0; index < value.length; ) {
		const cp = value.codePointAt(index)!;
		const size = cp > 0xffff ? 2 : 1;
		const char = value.slice(index, index + size);
		index += size;
		if (cp >= 0xd800 && cp <= 0xdfff) {
			unsafe = true;
			text += String.fromCharCode(REPLACEMENT);
			marks = 0;
			previous = 'symbol';
			continue;
		}
		if (cp === 0x0a && lines) {
			text += char;
			marks = 0;
			previous = 'none';
			continue;
		}
		let keep = !listed(cp);
		if (!keep && cp === EMOJI_SELECTOR) keep = previous === 'symbol' || (previous === 'keycap' && value.codePointAt(index) === KEYCAP);
		else if (!keep && cp === ZWJ) keep = previous === 'symbol' || previous === 'selector';
		if (keep && cp >= 0x300 && MARK.test(char)) {
			if (marks >= MAX_MARKS) keep = false;
			else marks += 1;
		} else if (keep) {
			marks = 0;
		}
		if (!keep) {
			unsafe = true;
			previous = 'none';
			continue;
		}
		text += char;
		previous = before(cp, char);
	}
	return { text, unsafe };
}

/** Whether `value` holds anything the rule above finds: a claim refuses it. */
export function hasUnsafeText(value: string): boolean {
	return scan(value, false).unsafe;
}

/**
 * `value` with everything the rule above finds dropped, and a lone surrogate replaced by U+FFFD.
 * `lines` keeps the line feed, for text that keeps its lines.
 */
export function dropUnsafeText(value: string, options: { lines: boolean }): string {
	return scan(value, options.lines).text;
}
