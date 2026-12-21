/**
 * A host can make a terminal send: it answers queries, reports a passing pointer and the focus.
 * None of that is a person using the screen. The cases are those of the agent's own rule
 * (`agent/internal/session`, `TestTypingLeavesTerminalAnswersOut` and `TestClipboardRecipient`).
 */
import { describe, expect, it } from 'vitest';
import { isMouseUse, isTerminalUse } from '../src/terminal-use.js';

describe('[TC-PDWEB-486] what counts as using a terminal', () => {
	it.each([
		'\u001b[?1;2c', '\u001b[?6c', '\u001b[>0;276;0c', '\u001bP!|00000000\u001b\\', '\u001b[0n', '\u001b[12;40R', '\u001b[?12;40R', '\u001b[?12;40;1R',
		'\u001b[?2004;1$y', '\u001b[2;2$y', '\u001b[?0u', '\u001b[8;24;80t', '\u001b[4;600;800t', '\u001b[6;16;8t',
		'\u001b]10;rgb:d2d2/d2d2/d2d2\u001b\\', '\u001b]11;rgb:2b2b/2b2b/2b2b\u0007', '\u001b]4;1;rgb:cdcd/0000/0000\u001b\\',
		'\u001bP>|xterm.js(5.5.0)\u001b\\', '\u001bP1$r0m\u001b\\', '\u001bP0$r\u001b\\',
		'\u001b[?1;2c\u001b[>0;276;0c',
		'\u001b[<35;5;5M\u001b[?1;2c\u001b[I',
	])('not an answer the terminal gives by itself: %j', (data) => {
		expect(isTerminalUse(data)).toBe(false);
	});

	it.each([
		['the focus', '\u001b[I'], ['the focus lost', '\u001b[O'],
		['a pointer passing over', '\u001b[<35;5;5M'], ['with Shift', '\u001b[<39;5;5M'], ['with Alt', '\u001b[<43;5;5M'], ['with Ctrl', '\u001b[<51;5;5M'],
		['the same, older report', '\u001b[MC!!'],
		['the wheel', '\u001b[<64;5;5M'], ['the wheel down with Shift', '\u001b[<69;5;5M'], ['nothing', ''],
	])('not %s', (_name, data) => {
		expect(isTerminalUse(data)).toBe(false);
	});

	it('not what the wheel sends, whatever its bytes', () => {
		expect(isTerminalUse('\u001b[A', 'wheel')).toBe(false);
	});

	it.each([
		['a press', '\u001b[<0;5;5M'], ['a drag', '\u001b[<32;5;5M'], ['a release', '\u001b[<0;5;5m'], ['a drag with Shift', '\u001b[<36;5;5M'],
		['the right button with Ctrl', '\u001b[<18;5;5M'], ['a move, then a press', '\u001b[<35;5;5M\u001b[<0;5;5M'],
		['an older press', '\u001b[M !!'], ['an older release', '\u001b[M#!!'], ['an older press far to the right', '\u001b[M \u{1F389}!'],
	])('%s of the mouse', (_name, data) => {
		expect(isTerminalUse(data)).toBe(true);
	});

	it.each([
		'x', '\uD55C\uAE00', '\r', '\u001b', '\u001b[A', '\u001b[1;5A', '\u001b[15~', '\u001b[Z', '\u001bOR', '\u001bP', '\u001b[3~', '\u001b[97;5u',
		'\u001b[200~\u001b[?1;2c\u001b[201~', '\u001b[200~\u001b[<35;5;5M\u001b[201~', '\u001b[?1;2cx',
	])('a key or a paste: %j', (data) => {
		expect(isTerminalUse(data)).toBe(true);
	});
});

describe('[TC-PDTERM-280] a mouse report that travels as numbers', () => {
	it('[TC-PDTERM-280] counts as the same report does as text', () => {
		for (let button = 0; button <= 95; button += 1) expect(isMouseUse(button), `button ${button}`).toBe(isTerminalUse(`\u001b[<${button};5;5M`));
		expect([0, 3, 32, 64, 35].map(isMouseUse)).toEqual([true, true, true, false, false]);
	});
});
