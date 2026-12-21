/**
 * Text a browser pastes into a terminal itself: the shortcut, its menu, the middle button on Linux.
 * All of them are one `paste` event at the terminal, and what is read here is what the pane would put
 * on the wire from the real xterm. That the event comes from a real key press is
 * `geometry/desktop-paste.spec.ts`'s claim: jsdom has no clipboard.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalAdapter } from '../src/adapters/terminal-adapter.js';
import TerminalPane from '../src/components/TerminalPane.svelte';
import recordings from './fixtures/iphone-korean-typing.json' with { type: 'json' };
import { playPhone, type PhoneRow } from './fixtures/phone-keyboard.js';

const START = '\u001b[200~';
const END = '\u001b[201~';
const later = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));

beforeEach(() => {
	// The browser pieces xterm asks for at start-up and jsdom does not have.
	vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined }));
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function pane({ bracketed = true } = {}) {
	const wire: string[] = [];
	let say: ((text: string) => void) | undefined;
	const adapter: TerminalAdapter = {
		open: () => ({
			send: (data) => void wire.push(data),
			resize: () => undefined,
			onData: (listener) => {
				say = listener;
				return () => undefined;
			},
			onExit: () => () => undefined,
			close: () => undefined,
		}),
	};
	const view = render(TerminalPane, { props: { slot: { id: 's1', hostId: 'h1', kind: 'attach', session: 'one' }, index: 0, hostName: 'alpha', adapter, focused: true } });
	await vi.waitFor(() => expect(say).toBeDefined());
	if (bracketed) say!('\u001b[?2004h');
	await later();
	const field = view.container.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea')!;
	return {
		wire,
		field,
		/** The event of a paste, at the terminal's field or, after a click on its text, at the terminal. */
		paste(text: string, at: Element = field): Event {
			const event = new Event('paste', { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'clipboardData', { value: { getData: (type: string) => (type === 'text/plain' ? text : ''), items: [], files: [], types: ['text/plain'] } });
			at.dispatchEvent(event);
			return event;
		},
		screen: view.container.querySelector('.xterm')!,
	};
}

describe('[TC-PDTERM-308] text pasted by the browser', () => {
	it('cannot end a bracketed paste early and go on as typing', async () => {
		const view = await pane();
		view.paste(`safe${END}\nrm -rf x\n${START}more\u009b201~\u0003\u001b[A`);
		expect(view.wire).toEqual([`${START}safe\rrm -rf x\rmore201~[A${END}`]);
	});

	it('is cleaned in a paste that comes to the terminal and not to its field', async () => {
		const view = await pane();
		view.paste(`a${END}b`, view.screen);
		expect(view.wire).toEqual([`${START}ab${END}`]);
	});

	it('presses no key in a program that asked for no bracketed paste', async () => {
		const view = await pane({ bracketed: false });
		view.paste('one\u001b\u0003\u0016two');
		expect(view.wire).toEqual(['onetwo']);
		view.paste('\u0003\u001b');
		expect(view.wire, 'nothing is left of it, and nothing is sent').toHaveLength(1);
	});

	it('keeps its line ends, its tabs and every character that is text', async () => {
		const view = await pane();
		view.paste('a\n\tb\r\nc\rd \ud55c\uae00 👩‍💻 \u00a0.');
		expect(view.wire).toEqual([`${START}a\r\tb\rc\rd \ud55c\uae00 👩‍💻 \u00a0.${END}`]);
	});

	it('goes in as one piece however long it is, and does not stay in the field', async () => {
		const view = await pane();
		const text = 'a line of a log\n'.repeat(65_536);
		const event = view.paste(text);
		expect(view.wire).toHaveLength(1);
		expect(view.wire[0]!.length).toBe(text.length + START.length + END.length);
		expect(event.defaultPrevented, 'the browser does not put it into the field as well').toBe(true);
		expect(view.field.value).toBe('');
	});

	it('goes in after the character that is still being built', async () => {
		const view = await pane();
		view.field.focus();
		playPhone(view.field, (recordings.basic as PhoneRow[]).slice(0, 14));
		const typed = view.wire.join('');
		view.paste('x');
		const all = view.wire.join('');
		expect(all.endsWith(`${START}x${END}`)).toBe(true);
		const held = all.slice(typed.length, -`${START}x${END}`.length);
		expect(held, 'one finished syllable was held back').toMatch(/^[\uac00-\ud7a3]$/);
	});
});
