/**
 * Korean typed straight into the terminal on a phone.
 *
 * The recordings of a real iPhone are played into the shipped adapter with the real xterm, and what
 * is read is what the pane would put on the wire. jsdom has no layout, so where the held character
 * is DRAWN is the browser spec's claim (`geometry/direct-input.spec.ts`).
 */
import { cleanup, render } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalAdapter, TerminalOpenTarget } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import { REPLACE_WAIT_MS } from '../src/adapters/terminal-field-input.js';
import TerminalPane from '../src/components/TerminalPane.svelte';
import recordings from './fixtures/iphone-korean-typing.json' with { type: 'json' };
import { playPhone, type PhoneRow } from './fixtures/phone-keyboard.js';

const DEL = '\u007f';
const open: TerminalSurface[] = [];

beforeEach(() => {
	// The two browser pieces xterm asks for at start-up and jsdom does not have.
	vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined }));
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
	cleanup();
	for (const surface of open.splice(0)) surface.dispose();
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

async function terminal(): Promise<{ surface: TerminalSurface; host: HTMLElement; field: HTMLTextAreaElement; sent: string[]; held: () => string }> {
	const { createXtermSurface } = await import('../src/adapters/terminal-surface.js');
	const host = document.createElement('div');
	document.body.append(host);
	const surface = await createXtermSurface(host);
	open.push(surface);
	const sent: string[] = [];
	surface.onData((data) => void sent.push(data));
	const field = host.querySelector('textarea') as HTMLTextAreaElement;
	field.focus();
	return { surface, host, field, sent, held: () => host.querySelector('.pdmux-unsent')?.textContent ?? '' };
}

/** What a shell would be left with: an erase takes one character off. */
const typed = (sent: readonly string[]): string => {
	const line: string[] = [];
	for (const character of sent.join('')) character === DEL ? line.pop() : line.push(character);
	return line.join('');
};
const rows = (name: keyof typeof recordings): PhoneRow[] => recordings[name] as PhoneRow[];
const HAN: PhoneRow[] = rows('basic').slice(0, 14);
const letters = /[\u3131-\u318e]/u;
/** One key as a desktop or a phone sends a named key. */
const press = (field: HTMLElement, key: string, keyCode: number, init: KeyboardEventInit = {}): KeyboardEvent => {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	Object.defineProperty(event, 'keyCode', { value: keyCode });
	field.dispatchEvent(event);
	return event;
};
const edit = (field: HTMLTextAreaElement, value: string, inputType: string, data: string | null, init: InputEventInit = {}): void => {
	field.dispatchEvent(new InputEvent('beforeinput', { inputType, data, bubbles: true, composed: true, ...init }));
	field.value = value;
	field.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true, composed: true, ...init }));
};
const paste = (field: HTMLTextAreaElement, text: string): void => {
	const event = new Event('paste', { bubbles: true, cancelable: true });
	Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
	field.dispatchEvent(event);
	edit(field, field.value + text, 'insertFromPaste', null);
};
/** One key of a keyboard that gives the letter in `keypress`, and the edits it makes. */
const letter = (key: string, ...edits: PhoneRow[]): PhoneRow[] => [['keydown', key, 'Unidentified', 0], ['keypress', key, 'Unidentified', key.charCodeAt(0)], ...edits, ['keyup', key, 'Unidentified', 0]];
const insert = (text: string, value: string): PhoneRow => ['insertText', text, value];
const remove = (value: string): PhoneRow => ['deleteContentBackward', null, value];
const turn = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe('an iPhone recording, played into the real terminal', () => {
	it('[TC-PDTERM-223] sends the words and no letter or erase', async () => {
		const { field, sent, held } = await terminal();
		expect(playPhone(field, rows('basic'))).toEqual([]);
		expect(sent.join('')).toBe('한글 테스');
		expect(held()).toBe('트');
		field.blur();
		expect(sent).toEqual(['한', '글', ' ', '테', '스', '트']);
		expect(held()).toBe('');
	});

	it('[TC-PDTERM-224] sends a syllable once the next one has begun, and what is held with it is the field', async () => {
		const { field, sent, held } = await terminal();
		const seen: string[] = [];
		for (const row of rows('moving')) {
			playPhone(field, [row]);
			if (!String(row[0]).startsWith('insert')) continue;
			expect(sent.join('') + held(), `after ${String(row[1])}`).toBe(String(row[2]).replaceAll('\u00a0', ' '));
			seen.push(held());
		}
		// The consonant of the first syllable began the second: one character out, the other still held.
		expect(seen.slice(seen.indexOf('핫'), seen.indexOf('핫') + 4)).toEqual(['핫', '세', '셍', '요']);
	});

	it('[TC-PDTERM-230] sends the other recordings in order, finished text only', async () => {
		const wanted = { moving: '안녕하세요 값이 없어요 닭은', enter: '확인\r네', mixed: 'ls 폴더 abc 12 끝' } as const;
		for (const [name, text] of Object.entries(wanted) as [keyof typeof wanted, string][]) {
			const { field, sent } = await terminal();
			expect(playPhone(field, rows(name)), name).toEqual([]);
			field.blur();
			expect(sent.join(''), name).toBe(text);
		}
	});

	it('[TC-PDTERM-230] erases what was sent and not what was held, whichever way the phone erases', async () => {
		// Ten Backspaces after two syllables, three Enters, nine more Backspaces, then a word. The
		// terminal holds one of the two syllables, so the field takes one press (or three, letter by
		// letter) and the terminal gets the rest.
		for (const [backspace, field] of [['character', 1], ['letter', 3]] as const) {
			const t = await terminal();
			playPhone(t.field, rows('erase'), { backspace });
			t.field.blur();
			expect(t.sent.join(''), backspace).toBe(`한${DEL.repeat(10 - field)}\r\r\r${DEL.repeat(9)}다시`);
		}
	});

	it('[TC-PDTERM-223] is not sent twice by a keyboard that names no key', async () => {
		const { field, sent } = await terminal();
		for (const row of rows('moving')) {
			playPhone(field, [row], { unnamed: true });
			// xterm reads the field itself a moment after such a key.
			if (row[0] === 'keyup') await turn(2);
		}
		await turn();
		field.blur();
		expect(typed(sent)).toBe('안녕하세요 값이 없어요 닭은');
		expect(sent.join('')).not.toMatch(letters);
		expect(sent).not.toContain(DEL);
	});
});

describe('[TC-PDTERM-223] other keyboards that write a syllable without announcing it', () => {
	it('takes the dots of a ten-key keyboard as part of the syllable', async () => {
		for (const dot of ['·', '•', '‥', 'ㆍ', 'ᆢ']) {
			const { field, sent, held } = await terminal();
			playPhone(field, letter('ㄱ', insert('ㄱ', 'ㄱ')));
			playPhone(field, letter(dot, insert(dot, `ㄱ${dot}`)));
			expect([sent, held()], dot).toEqual([[], `ㄱ${dot}`]);
			playPhone(field, letter('ㅣ', remove('ㄱ'), remove(''), insert('거', '거')));
			expect([sent, held()], dot).toEqual([[], '거']);
			press(field, 'Enter', 13);
			expect(sent, dot).toEqual(['거', '\r']);
		}
	});

	/** The first syllable on a hardware keyboard: `keydown` has the letter and a key code of its own. */
	const CODES: Record<string, number> = { ㅎ: 71, ㅏ: 75, ㄴ: 83 };
	const hardware = HAN.map((row): PhoneRow => (row[0] === 'keydown' ? ['keydown', row[1] ?? '', 'Key', CODES[String(row[1])] ?? 0] : row));

	it('takes the letters of a hardware keyboard from the field, not from its keydown', async () => {
		const { field, sent, held } = await terminal();
		expect(hardware.filter((row) => row[0] === 'keydown').map((row) => row[3])).toEqual([71, 75, 83]);
		expect(playPhone(field, hardware)).toEqual([]);
		expect([sent, held()]).toEqual([[], '한']);
		press(field, 'Enter', 13);
		expect(sent).toEqual(['한', '\r']);
	});

	it('and leaves its chords to the terminal', async () => {
		const { field, sent } = await terminal();
		playPhone(field, hardware);
		press(field, 'ㅎ', 71, { ctrlKey: true });
		press(field, 'ㅎ', 71, { altKey: true });
		expect(sent).toEqual(['한', '\u0007', '\u001bg']);
	});
});

describe('[TC-PDTERM-225] the held character goes out first, once', () => {
	const enders: [string, string, (t: Awaited<ReturnType<typeof terminal>>) => void][] = [
		['Enter', '\r', ({ field }) => void press(field, 'Enter', 13)],
		['Shift+Enter', '\n', ({ field }) => void press(field, 'Enter', 13, { shiftKey: true })],
		['Tab', '\t', ({ field }) => void press(field, 'Tab', 9)],
		['Escape', '\u001b', ({ field }) => void press(field, 'Escape', 27)],
		['an arrow', '\u001b[A', ({ field }) => void press(field, 'ArrowUp', 38)],
		['a Latin letter', 'a', ({ field }) => void press(field, 'a', 65)],
		['a digit', '1', ({ field }) => void press(field, '1', 49)],
		['Ctrl+C', '\u0003', ({ field }) => void press(field, 'c', 67, { ctrlKey: true })],
		['Ctrl+Backspace', '\b', ({ field }) => void press(field, 'Backspace', 8, { ctrlKey: true })],
		['a paste', '붙임', ({ field }) => paste(field, '붙임')],
		['a space', ' ', ({ field }) => void playPhone(field, [['keydown', ' ', 'Space', 32], ['keypress', ' ', 'Space', 32], ['insertText', ' ', '한\u00a0'], ['keyup', ' ', 'Space', 32]])],
		['leaving', '', ({ field }) => field.blur()],
		['the pane sending something itself', '', ({ surface }) => surface.releaseInput?.()],
		['the end of the terminal', '', ({ surface }) => surface.dispose()],
	];
	for (const [name, after, run] of enders) {
		it(name, async () => {
			const t = await terminal();
			playPhone(t.field, HAN);
			expect(t.sent).toEqual([]);
			run(t);
			expect(t.sent).toEqual(after ? ['한', after] : ['한']);
			expect(t.held()).toBe('');
			// And it is over: leaving now has nothing more to send.
			t.field.blur();
			expect(t.sent).toEqual(after ? ['한', after] : ['한']);
		});
	}

	it('but neither Shift nor a key the terminal does not know ends it', async () => {
		const t = await terminal();
		playPhone(t.field, HAN);
		press(t.field, 'Shift', 16);
		press(t.field, 'Unidentified', 0);
		press(t.field, 'Process', 229);
		await turn();
		expect(t.sent).toEqual([]);
		expect(t.held()).toBe('한');
	});

	it("nor does the terminal's own answer", async () => {
		const t = await terminal();
		playPhone(t.field, HAN);
		t.surface.write('\u001b[6n');
		await turn();
		expect(t.sent).toEqual(['\u001b[1;1R']);
		expect(t.held()).toBe('한');
	});

	it('also when something else takes the field over', async () => {
		const t = await terminal();
		playPhone(t.field, HAN);
		// What xterm does with a selection on some platforms: the text goes into the field.
		t.field.value = '고른 글';
		playPhone(t.field, HAN);
		t.field.blur();
		expect(t.sent).toEqual(['한', '한']);
	});

	it('and a character the field never got is not taken for one that was erased', async () => {
		const t = await terminal();
		playPhone(t.field, HAN);
		// The terminal sent the space, and the browser did not insert it.
		playPhone(t.field, [['keydown', ' ', 'Space', 32], ['keypress', ' ', 'Space', 32], ['keyup', ' ', 'Space', 32]]);
		playPhone(t.field, HAN);
		await turn(REPLACE_WAIT_MS + 20);
		t.field.blur();
		expect(t.sent).toEqual(['한', ' ', '한']);
	});

	it('and typing goes on after it as a new syllable', async () => {
		const t = await terminal();
		playPhone(t.field, HAN);
		press(t.field, 'ArrowLeft', 37);
		expect(t.field.value).toBe('');
		playPhone(t.field, HAN);
		t.field.blur();
		expect(t.sent).toEqual(['한', '\u001b[D', '한']);
	});
});

describe('[TC-PDTERM-226] erasing', () => {
	it('sends nothing for the character that was never sent', async () => {
		const { field, sent, held } = await terminal();
		playPhone(field, HAN);
		playPhone(field, [['keydown', 'Backspace', 'Backspace', 8], ['keyup', 'Backspace', 'Backspace', 8]], { backspace: 'letter' });
		expect([sent, held()]).toEqual([[], '하']);
		playPhone(field, [['keydown', 'Backspace', 'Backspace', 8], ['keyup', 'Backspace', 'Backspace', 8]]);
		expect([sent, held()]).toEqual([[], '']);
		field.blur();
		expect(sent).toEqual([]);
	});

	it('erases as many characters as the keyboard took out of the sent text', async () => {
		const { field, sent } = await terminal();
		edit(field, '안녕하세요 여러분', 'insertText', '안녕하세요 여러분');
		expect(sent).toEqual(['안녕하세요 여러']);
		// The keyboard erases by the word: the held character and two that were sent.
		edit(field, '안녕하세요 ', 'deleteWordBackward', null);
		expect(sent).toHaveLength(1);
		await turn(REPLACE_WAIT_MS + 20);
		expect(sent.slice(1)).toEqual([DEL, DEL]);
	});

	it('tells a correction as the part that changed, never as an erase and the same text', async () => {
		const { field, sent } = await terminal();
		edit(field, '안녕하세요', 'insertText', '안녕하세요');
		for (const value of ['안녕하세', '안녕하', '안녕', '안', '']) edit(field, value, 'deleteContentBackward', null);
		edit(field, '안녕하십니까', 'insertText', '안녕하십니까');
		await turn(REPLACE_WAIT_MS + 20);
		expect(sent).toEqual(['안녕하세', DEL, '십니']);
		field.blur();
		expect(typed(sent)).toBe('안녕하십니까');
	});

	it('does not let another key overtake an erase that was waiting', async () => {
		const { field, sent } = await terminal();
		edit(field, '가나다', 'insertText', '가나다');
		edit(field, '가', 'deleteContentBackward', null);
		press(field, 'Enter', 13);
		expect(sent).toEqual(['가나', DEL, '\r']);
		await turn(REPLACE_WAIT_MS + 20);
		expect(sent).toHaveLength(3);
	});
});

describe('[TC-PDTERM-227] what is not Hangul', () => {
	it('goes out as it is typed, and nothing is drawn', async () => {
		const { field, sent, held } = await terminal();
		for (const [key, code] of [['l', 76], ['7', 55], ['/', 191]] as const) {
			press(field, key, code);
			field.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
		}
		// An emoji and a suggested word arrive with no key at all.
		edit(field, '👩\u200d💻', 'insertText', '👩\u200d💻');
		edit(field, '👩\u200d💻hello ', 'insertText', 'hello ');
		expect(sent).toEqual(['l', '7', '/', '👩\u200d💻', 'hello ']);
		expect(held()).toBe('');
	});

	it('goes out at once when it is a dot and no Hangul is being written', async () => {
		const { field, sent, held } = await terminal();
		playPhone(field, letter('·', insert('·', '·')));
		expect([sent, held()]).toEqual([['·'], '']);
		// After a finished word as well.
		playPhone(field, HAN);
		playPhone(field, [['keydown', ' ', 'Space', 32], ['keypress', ' ', 'Space', 32], insert(' ', '한\u00a0'), ['keyup', ' ', 'Space', 32]]);
		playPhone(field, letter('•', insert('•', '한 •')));
		expect([sent, held()]).toEqual([['·', '한', ' ', '•'], '']);
	});

	it('goes out once and in order right after Hangul too', async () => {
		const { field, sent } = await terminal();
		playPhone(field, HAN);
		edit(field, `${field.value}👍`, 'insertText', '👍');
		edit(field, `${field.value}ok`, 'insertText', 'ok');
		expect(sent.join('')).toBe('한👍ok');
	});

	it('follows the keyboard that turns two spaces into a full stop', async () => {
		const { field, sent } = await terminal();
		playPhone(field, HAN);
		const space: PhoneRow[] = [['keydown', ' ', 'Space', 32], ['keypress', ' ', 'Space', 32], ['insertText', ' ', '한\u00a0'], ['keyup', ' ', 'Space', 32]];
		playPhone(field, space);
		playPhone(field, [space[0]!, space[1]!]);
		edit(field, '한', 'deleteContentBackward', null);
		edit(field, '한. ', 'insertText', '. ');
		expect(typed(sent)).toBe('한. ');
	});
});

describe('[TC-PDTERM-228] the held character on the screen', () => {
	it('is drawn while it is held, outside the accessibility tree, and gone when sent or erased', async () => {
		const { field, host, held } = await terminal();
		playPhone(field, HAN);
		expect(held()).toBe('한');
		expect(host.querySelectorAll('.pdmux-unsent[aria-hidden="true"]')).toHaveLength(1);
		press(field, 'Enter', 13);
		expect(host.querySelector('.pdmux-unsent')).toBeNull();
		playPhone(field, HAN);
		playPhone(field, [['keydown', 'Backspace', 'Backspace', 8]]);
		expect(host.querySelector('.pdmux-unsent')).toBeNull();
	});
});

describe('[TC-PDTERM-229] a keyboard that announces composition is left to xterm', () => {
	const compose = (field: HTMLTextAreaElement, steps: readonly string[], inputType: string, last: 'before' | 'after' | 'replaced' = 'before'): void => {
		const start = field.value;
		field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		for (const [index, step] of steps.entries()) {
			press(field, 'Process', 229, { isComposing: index > 0 });
			field.dispatchEvent(new CompositionEvent('compositionupdate', { data: step, bubbles: true }));
			edit(field, start + step, inputType, step, { isComposing: true });
		}
		const done = steps.at(-1) ?? '';
		// Some take the unfinished text out first, and put the finished text in after the end.
		if (last === 'replaced') edit(field, start, 'deleteCompositionText', null, { isComposing: true });
		field.dispatchEvent(new CompositionEvent('compositionend', { data: done, bubbles: true }));
		// Some engines report the commit once more, after the end.
		if (last === 'after') edit(field, start + done, inputType, done);
		if (last === 'replaced') edit(field, start + done, 'insertText', done);
	};

	for (const [name, steps, type] of [
		['Korean on a computer or Android', ['ㅎ', '하', '한'], 'insertCompositionText'],
		['Korean from an engine that reports plain inserts', ['ㅎ', '하', '한'], 'insertText'],
		['Japanese', ['k', 'か', '蚊'], 'insertCompositionText'],
		['Chinese', ['h', 'ha', '好'], 'insertCompositionText'],
	] as const) {
		for (const last of ['before', 'after', 'replaced'] as const) {
			it(`${name}${{ before: '', after: ', reported again after the end', replaced: ', inserted after the end' }[last]}`, async () => {
				const { field, sent, held } = await terminal();
				for (let count = 0; count < 2; count += 1) {
					compose(field, steps, type, last);
					expect(held()).toBe('');
					await turn();
				}
				await turn(150);
				expect(sent).toEqual([steps.at(-1), steps.at(-1)]);
			});
		}
	}

	it('keeps undo and redo to the field, as before', async () => {
		const { field, sent, held } = await terminal();
		compose(field, ['ㅎ', '하', '한'], 'insertCompositionText');
		await turn();
		edit(field, '', 'historyUndo', null);
		edit(field, '한', 'historyRedo', null);
		expect(held()).toBe('');
		await turn(REPLACE_WAIT_MS + 20);
		field.blur();
		expect(sent).toEqual(['한']);
	});

	it('takes over from a held character without losing or repeating it', async () => {
		const { field, sent } = await terminal();
		playPhone(field, HAN);
		compose(field, ['k', 'か'], 'insertCompositionText');
		await turn(150);
		expect(sent).toEqual(['한', 'か']);
	});
});

it('[TC-PDTERM-225] a character kept through a lost connection goes nowhere when the terminal is taken down', async () => {
	const { surface, field, sent, held } = await terminal();
	playPhone(field, HAN);
	surface.setInputState?.('lost');
	expect(held()).toBe('한');
	surface.releaseInput?.();
	surface.dispose();
	expect(sent).toEqual([]);
});

describe('a terminal pane', () => {
	/** The wire of every connection the pane opened, in one list, so order across sessions shows. */
	async function pane(over: Partial<ComponentProps<typeof TerminalPane>> = {}) {
		const wire: string[] = [];
		const exits: Record<string, () => void> = {};
		const adapter: TerminalAdapter = {
			open: ({ session }: TerminalOpenTarget) => ({
				send: (data) => void wire.push(`${session}:${data}`),
				resize: () => undefined,
				onData: () => () => undefined,
				onExit: (listener) => {
					exits[session ?? ''] = () => listener(0);
					return () => undefined;
				},
				close: () => void wire.push(`${session} closed`),
			}),
		};
		const slot = { id: 's1', hostId: 'h1', kind: 'attach' as const, session: 'one' };
		const view = render(TerminalPane, { props: { slot, index: 0, hostName: 'alpha', adapter, focused: true, solo: true, keyBar: true, ...over } });
		const field = async (): Promise<HTMLTextAreaElement> => {
			await vi.waitFor(() => expect(view.container.querySelector('textarea.xterm-helper-textarea')).not.toBeNull());
			await turn();
			const found = [...view.container.querySelectorAll<HTMLTextAreaElement>('textarea.xterm-helper-textarea')].at(-1) as HTMLTextAreaElement;
			found.focus();
			return found;
		};
		return { ...view, wire, slot, field, end: (session: string) => exits[session]?.() };
	}
	const held = (root: HTMLElement): string => root.querySelector('.pdmux-unsent')?.textContent ?? '';

	it('[TC-PDTERM-225] sends the held character before a key of the key row', async () => {
		const { container, wire, field } = await pane();
		playPhone(await field(), HAN);
		expect(held(container)).toBe('한');
		container.querySelector('[data-pdmux-key="up"]')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
		expect(wire).toEqual(['one:한', 'one:\u001b[A']);
		expect(held(container)).toBe('');
	});

	it('[TC-PDTERM-225] gives the held character to the session it was typed into', async () => {
		const { rerender, wire, slot, field, unmount } = await pane();
		playPhone(await field(), HAN);
		await rerender({ slot: { ...slot, session: 'two' } });
		expect(wire).toEqual(['one:한', 'one closed']);
		playPhone(await field(), HAN);
		unmount();
		expect(wire).toEqual(['one:한', 'one closed', 'two:한', 'two closed']);
	});

	/** The refusal the pane shows for what was typed while it is cut off. */
	const refused = (root: HTMLElement): string | null => root.querySelector('[data-pdmux-refused]')?.getAttribute('data-pdmux-refused') ?? null;
	/** A different syllable from the one that is kept, so a mix-up of the two shows. */
	const GEUL = rows('basic').slice(14, 28);

	it('[TC-PDTERM-225] keeps the character that was held when the connection was lost, and sends it first', async () => {
		const { container, rerender, wire, field } = await pane();
		const typing = await field();
		playPhone(typing, HAN);
		await rerender({ connectionLost: true });
		expect([wire, held(container), refused(container)], 'it is kept, not refused').toEqual([[], '한', 'false']);
		// What is typed now is refused, and shown to be; it neither sends nor changes what is kept.
		playPhone(typing, GEUL);
		await turn();
		expect([wire, held(container), refused(container)]).toEqual([[], '한', 'true']);
		press(typing, 'Backspace', 8);
		press(typing, 'a', 65);
		press(typing, 'Enter', 13);
		typing.blur();
		typing.focus();
		expect([wire, held(container)]).toEqual([[], '한']);
		await rerender({ connectionLost: false });
		expect([wire, held(container)], 'it goes out by itself').toEqual([['one:한'], '']);
		playPhone(typing, HAN);
		press(typing, 'Enter', 13);
		expect(wire, 'once, and typing goes on').toEqual(['one:한', 'one:한', 'one:\r']);
	});

	it('[TC-PDTERM-225] keeps it through a second loss, until the socket is back', async () => {
		const { container, rerender, wire, field } = await pane();
		const typing = await field();
		playPhone(typing, HAN);
		await rerender({ connectionLost: true, transport: 'reconnecting' });
		// The server answers again, and the terminals of this host have not attached yet.
		await rerender({ connectionLost: false });
		typing.blur();
		typing.focus();
		expect([wire, held(container)], 'a character sent now would be dropped').toEqual([[], '한']);
		await rerender({ connectionLost: true });
		await rerender({ connectionLost: false, transport: 'open' });
		expect([wire, held(container)]).toEqual([['one:한'], '']);
	});

	it('[TC-PDTERM-225] sends what was kept ahead of anything typed before the socket is back', async () => {
		for (const [name, run, after] of [
			['a key', (typing: HTMLTextAreaElement) => void press(typing, 'Enter', 13), ['one:\r']],
			['a paste', (typing: HTMLTextAreaElement) => paste(typing, '붙임'), ['one:붙임']],
			['the key row', (typing: HTMLTextAreaElement) => void typing.closest('[data-pdmux-pane]')?.querySelector('[data-pdmux-key="up"]')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })), ['one:\u001b[A']],
			['more Korean', (typing: HTMLTextAreaElement) => edit(typing, '가나', 'insertText', '가나'), ['one:가']],
		] as const) {
			const { rerender, wire, field, unmount } = await pane();
			const typing = await field();
			playPhone(typing, HAN);
			await rerender({ connectionLost: true, transport: 'connecting' });
			await rerender({ connectionLost: false });
			run(typing);
			expect(wire, name).toEqual(['one:한', ...after]);
			unmount();
		}
	});

	it('[TC-PDTERM-225] drops the kept character when the pane moves on or closes while disconnected', async () => {
		const { container, rerender, wire, slot, field, unmount } = await pane();
		playPhone(await field(), HAN);
		await rerender({ connectionLost: true });
		await rerender({ slot: { ...slot, session: 'two' } });
		const next = await field();
		expect(held(container)).toBe('');
		await rerender({ connectionLost: false });
		expect(wire).toEqual(['one closed']);
		playPhone(next, HAN);
		await rerender({ connectionLost: true });
		unmount();
		expect(wire).toEqual(['one closed', 'two closed']);
	});

	it('[TC-PDTERM-226] drops an erase that was waiting when the connection was lost', async () => {
		const { container, rerender, wire, field } = await pane();
		const typing = await field();
		edit(typing, '가나다', 'insertText', '가나다');
		edit(typing, '가', 'deleteContentBackward', null);
		await rerender({ connectionLost: true });
		await turn(REPLACE_WAIT_MS + 20);
		await rerender({ connectionLost: false });
		await turn(REPLACE_WAIT_MS + 20);
		expect([wire, held(container), refused(container)]).toEqual([['one:가나'], '', null]);
		playPhone(typing, HAN);
		press(typing, 'Enter', 13);
		expect(wire).toEqual(['one:가나', 'one:한', 'one:\r']);
	});

	it('[TC-PDTERM-225] refuses and draws nothing new on a pane that starts disconnected', async () => {
		const { container, rerender, wire, field } = await pane({ connectionLost: true });
		playPhone(await field(), HAN);
		await turn();
		expect([wire, held(container), refused(container)]).toEqual([[], '', 'true']);
		await rerender({ connectionLost: false });
		playPhone(await field(), HAN);
		expect([wire, held(container)]).toEqual([[], '한']);
	});

	it('[TC-PDTERM-225] sends, keeps and draws no Korean once the session has ended', async () => {
		const { container, rerender, wire, slot, field, end } = await pane();
		const typing = await field();
		playPhone(typing, HAN);
		end('one');
		await turn();
		expect([wire, held(container)], 'what was held').toEqual([[], '']);
		playPhone(typing, HAN);
		expect([wire, held(container)], 'what is typed').toEqual([[], '']);
		await rerender({ connectionLost: true });
		await rerender({ connectionLost: false });
		typing.blur();
		expect(wire).toEqual([]);
		// The next session of the same pane is not the one that ended.
		await rerender({ slot: { ...slot, session: 'two' } });
		const next = await field();
		playPhone(next, HAN);
		expect(held(container)).toBe('한');
		press(next, 'Enter', 13);
		expect(wire).toEqual(['one closed', 'two:한', 'two:\r']);
	});

	it('[TC-PDTERM-225] drops what was kept when the session turns out to have ended', async () => {
		const { container, rerender, wire, field, end } = await pane();
		playPhone(await field(), HAN);
		await rerender({ connectionLost: true });
		expect(held(container)).toBe('한');
		end('one');
		await turn();
		await rerender({ connectionLost: false });
		expect([wire, held(container)]).toEqual([[], '']);
	});
});
