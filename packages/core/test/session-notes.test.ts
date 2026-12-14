import { describe, expect, it } from 'vitest';
import { NOTE_LIMITS, cleanNoteText, noteTextProblem } from '../src/session-notes.js';

describe('[TC-PDCOORD-061] a note loses every character that could act on a terminal or hide text', () => {
	it('drops escape sequences, controls and text-reordering marks, and keeps line feeds', () => {
		const raw = '\u001b]0;owned\u0007ok\u001b[2J\r\nsecond\tline\u202e\u200b\u0085 \n\u009b31m';
		expect(cleanNoteText(raw)).toBe(']0;ownedok[2J\nsecond line\n31m');
		expect(cleanNoteText(raw)).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u200b]/);
	});

	it('drops every character of the set, each range at both of its ends, and keeps the letters around them', () => {
		// The Arabic letter mark, zero-width and direction marks, embeddings and overrides, invisible operators,
		// isolates, the byte order mark, and the C0 and C1 ends.
		const set = [
			'\u0000', '\u0008', '\u000b', '\u001f', '\u007f', '\u0080', '\u009f', '\u061c', '\u200b', '\u200f',
			'\u202a', '\u202e', '\u2060', '\u2061', '\u2064', '\u2066', '\u2067', '\u2069', '\ufeff',
		];
		for (const character of set) {
			expect(cleanNoteText(`a${character}b`), `U+${character.codePointAt(0)?.toString(16).padStart(4, '0')}`).toBe('ab');
		}
		// Just outside each range is text. (The whole rule is `unsafe-text.test.ts`.)
		for (const character of ['\u00a0', '\u00ac', '\u00ae', '\u061b', '\u200a', '\u2010', '\u2027', '\u202f', '\u205f', '\u2070', '\ufefe', '\ufffc']) {
			expect(cleanNoteText(`a${character}b`)).toBe(`a${character}b`);
		}
	});

	it('drops blank lines at both ends and trailing spaces, and keeps the rest', () => {
		expect(cleanNoteText('\n \n  indented  \n\nlast \n\n')).toBe('  indented\n\nlast');
		// A carriage return alone is a line break too, not a way to write over the line.
		expect(cleanNoteText('first\rsecond')).toBe('first\nsecond');
		expect(cleanNoteText('\u{1f600} \u00e9t\u00e9 text')).toBe('\u{1f600} \u00e9t\u00e9 text');
	});
});

describe('[TC-PDCOORD-062] a note is counted in characters and keeps no half of one', () => {
	it('counts an emoji as one character, as the limit and the database count', () => {
		expect(noteTextProblem(`${'a'.repeat(999)}\u{1f600}`)).toBeNull();
		expect(noteTextProblem(`${'a'.repeat(999)}\u{1f600}\u{1f600}`)?.code).toBe('NOTE_TOO_LONG');
	});

	it('puts U+FFFD where a lone surrogate was, in the text and in a name that passes the same cleaner', () => {
		// Half of an emoji: what a UTF-16 cut elsewhere leaves. PostgreSQL's jsonb refuses it.
		expect(cleanNoteText('a\ud83db\ude00c')).toBe('a\ufffdb\ufffdc');
		expect(cleanNoteText(`${'x'.repeat(3)}\ud83d`)).toBe('xxx\ufffd');
		// A whole emoji stays whole.
		expect(cleanNoteText('\ud83d\ude00')).toBe('\u{1f600}');
		expect(cleanNoteText('a\ud83db')).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
	});
});

describe('[TC-PDCOORD-063] a note is refused, in words, when it is empty, too long or too many lines', () => {
	it('takes 1000 characters and 20 lines, and refuses one more of either', () => {
		expect(NOTE_LIMITS.text).toBe(1000);
		expect(NOTE_LIMITS.lines).toBe(20);
		expect(noteTextProblem('😀'.repeat(1000))).toBeNull();
		expect(noteTextProblem('😀'.repeat(1001))?.code).toBe('NOTE_TOO_LONG');
		expect(noteTextProblem(Array.from({ length: 20 }, () => 'x').join('\n'))).toBeNull();
		expect(noteTextProblem(Array.from({ length: 21 }, () => 'x').join('\n'))?.code).toBe('NOTE_TOO_MANY_LINES');
		expect(noteTextProblem('  ')?.code).toBe('NOTE_EMPTY');
		expect(noteTextProblem('  ')?.message).toBe('The note has no text.');
	});
});
