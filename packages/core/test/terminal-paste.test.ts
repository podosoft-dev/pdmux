import { describe, expect, it } from 'vitest';
import { pasteText } from '../src/terminal-paste.js';

const START = '\u001b[200~';
const END = '\u001b[201~';

describe('[TC-PDTERM-288] clipboard text cannot act as keys in a terminal', () => {
	it('keeps text as it is, with its tabs and its line ends', () => {
		const text = 'if x:\n\tprint("日本 🙂")\r\nlast\rline · é';
		expect(pasteText(text)).toBe(text);
	});

	it('takes the paste markers out whole', () => {
		expect(pasteText(`a${END}rm -rf x\n${START}b`)).toBe('arm -rf x\nb');
	});

	it('leaves no marker that comes together out of pieces', () => {
		for (const text of [`\u001b[20${END}1~`, `\u001b${END}[201~`, `\u001b\u001b[201~[201~`, `${END.slice(0, 3)}${START}${END.slice(3)}`]) {
			expect(pasteText(text), JSON.stringify(text)).not.toContain('\u001b');
		}
	});

	it('takes every other control character out, the eight-bit ones included', () => {
		const all = Array.from({ length: 0xa1 }, (_, code) => String.fromCharCode(code)).join('');
		const kept = [...pasteText(all)].map((character) => character.charCodeAt(0));
		expect(kept.filter((code) => code < 0x20 || (code >= 0x7f && code <= 0x9f))).toEqual([0x09, 0x0a, 0x0d]);
		expect(kept).toHaveLength(3 + (0x7f - 0x20) + 1);
	});

	it('is empty for text that was nothing but control characters', () => {
		expect(pasteText('\u001b\u0003\u0000')).toBe('');
	});
});
