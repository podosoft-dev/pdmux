/**
 * Pasting the clipboard into a terminal from a phone: the key row's Paste key, the panel for a
 * browser that does not let a page read, and the line that says when nothing was pasted.
 *
 * The panes here run the real xterm, so what is read is what the pane would put on the wire. What a
 * real browser allows at which moment of a touch is `geometry/phone-paste.spec.ts`'s claim: jsdom
 * has no clipboard and no notion of a person's action.
 */
import { Blob } from 'node:buffer';
import { cleanup, render } from '@testing-library/svelte';
import { tick, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASKED_MS, readClipboard } from '../src/adapters/clipboard-read.js';
import type { TerminalAdapter, TerminalOpenTarget } from '../src/adapters/terminal-adapter.js';
import TerminalPane from '../src/components/TerminalPane.svelte';
import recordings from './fixtures/iphone-korean-typing.json' with { type: 'json' };
import { playPhone, type PhoneRow } from './fixtures/phone-keyboard.js';

const START = '\u001b[200~';
const END = '\u001b[201~';
const HAN = (recordings.basic as PhoneRow[]).slice(0, 14);
const later = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));

type Item = Pick<ClipboardItem, 'types' | 'getType'>;
/** One thing on the clipboard, in the forms a browser offers it in. jsdom's Blob cannot be read. */
const item = (forms: Record<string, string>): Item => ({
	types: Object.keys(forms),
	getType: async (type) => new Blob([forms[type]!], { type }) as unknown as globalThis.Blob,
});

/** A read the test answers when it wants to, as a person in front of Safari's bubble does. */
function clipboard() {
	const asked: { yes: (what: string | Item[]) => void; no: (error: unknown) => void }[] = [];
	const read = vi.fn(() => new Promise<Item[]>((done, no) => void asked.push({ yes: (what) => done(typeof what === 'string' ? [item({ 'text/plain': what })] : what), no })));
	const readText = vi.fn(() => Promise.reject(new Error('a second question to the person')));
	Object.defineProperty(navigator, 'clipboard', { value: { read, readText }, configurable: true });
	return { read, readText, asked };
}
const refusal = (): DOMException => new DOMException('', 'NotAllowedError');

beforeEach(() => {
	// The browser pieces xterm asks for at start-up and jsdom does not have.
	vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined }));
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
	cleanup();
	document.body.replaceChildren();
	Reflect.deleteProperty(navigator, 'clipboard');
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function pane(over: Partial<ComponentProps<typeof TerminalPane>> = {}) {
	const wire: string[] = [];
	const host: Record<string, (text: string) => void> = {};
	const exits: Record<string, () => void> = {};
	const link = { up: true };
	const adapter: TerminalAdapter = {
		open: ({ session = '' }: TerminalOpenTarget) => ({
			send: (data) => void wire.push(`${session}:${data}`),
			canSend: () => link.up,
			resize: () => undefined,
			onData: (listener) => {
				host[session] = listener;
				return () => undefined;
			},
			onExit: (listener) => {
				exits[session] = () => listener(0);
				return () => undefined;
			},
			close: () => undefined,
		}),
	};
	const slot = { id: 's1', hostId: 'h1', kind: 'attach' as const, session: 'one' };
	const view = render(TerminalPane, { props: { slot, index: 0, hostName: 'alpha', adapter, focused: true, solo: true, keyBar: true, ...over } });
	const root = view.container;
	const ready = async (session: string): Promise<void> => {
		await vi.waitFor(() => expect(host[session]).toBeDefined());
		await later();
	};
	await ready('one');
	const find = <T extends HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);
	const at = (target: Element, type: string): Event => {
		const event = new MouseEvent(type, { bubbles: true, cancelable: true });
		target.dispatchEvent(event);
		return event;
	};
	/** Turn to the key and put a finger on it and off it again. jsdom draws every box at 0,0. */
	const press = async (): Promise<void> => {
		if (!find('[data-pdmux-key="paste"]')) {
			at(find('[data-pdmux-keyset-next]')!, 'pointerdown');
			await tick();
		}
		const key = find('[data-pdmux-key="paste"]')!;
		at(key, 'pointerdown');
		at(key, 'pointerup');
	};
	return {
		...view,
		wire,
		link,
		slot,
		ready,
		find,
		press,
		say: async (text: string, session = 'one') => {
			host[session]?.(text);
			await later();
		},
		end: (session = 'one') => exits[session]?.(),
		terminal: () => [...root.querySelectorAll<HTMLTextAreaElement>('textarea.xterm-helper-textarea')].at(-1)!,
		panel: () => find('[data-pdmux-paste-panel]'),
		field: () => find<HTMLTextAreaElement>('[data-pdmux-paste-field]')!,
		note: () => find('[data-pdmux-paste-note]')?.getAttribute('data-pdmux-paste-note') ?? null,
	};
}

/** What a phone's own "Paste" does in a field. */
function phonePastes(field: HTMLTextAreaElement, text: string): void {
	const event = new Event('paste', { bubbles: true, cancelable: true });
	Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
	field.dispatchEvent(event);
}

describe('[TC-PDTERM-288] the Paste key', () => {
	it('reads inside the pointerup and sends the text as one bracketed paste with no Enter', async () => {
		const { read, asked } = clipboard();
		const view = await pane();
		await view.say('\u001b[?2004h');
		await view.press();
		// Nothing was awaited since the event: the browser would not answer a later call.
		expect(read).toHaveBeenCalledTimes(1);
		asked[0]!.yes('first\nsecond\r\n\tthird');
		await later();
		expect(view.wire).toEqual([`one:${START}first\rsecond\r\tthird${END}`]);
		expect([view.note(), view.panel()]).toEqual([null, null]);
	});

	it('wraps nothing for a program that did not ask for it, as the engine does on a desktop', async () => {
		const { asked } = clipboard();
		const view = await pane();
		await view.press();
		asked[0]!.yes('ls -la');
		await later();
		expect(view.wire).toEqual(['one:ls -la']);
	});

	it('does not let the text end the paste early or press a key', async () => {
		const { asked } = clipboard();
		const view = await pane();
		await view.say('\u001b[?2004h');
		await view.press();
		asked[0]!.yes(`safe${END}\nrm -rf x\n\u0003\u009b201~\u001b[A`);
		await later();
		expect(view.wire).toEqual([`one:${START}safe\rrm -rf x\r201~[A${END}`]);
	});

	it('sends the character that is still being built first', async () => {
		const { asked } = clipboard();
		const view = await pane();
		view.terminal().focus();
		playPhone(view.terminal(), HAN);
		expect(view.wire).toEqual([]);
		await view.press();
		asked[0]!.yes('abc');
		await later();
		expect(view.wire).toEqual([`one:${String.fromCodePoint(0xd55c)}`, 'one:abc']);
	});

	it('reads once and pastes once however often it is pressed while the browser asks', async () => {
		const { read, asked } = clipboard();
		const view = await pane();
		await view.press();
		await view.press();
		await view.press();
		expect(read).toHaveBeenCalledTimes(1);
		asked[0]!.yes('once');
		await later();
		expect(view.wire).toEqual(['one:once']);
		// And the key is ready for the next one, also after a no.
		await view.press();
		asked[1]!.no(refusal());
		await later();
		await view.press();
		expect(read).toHaveBeenCalledTimes(3);
	});

	it('leaves the focus where it is, with the keyboard open and with it closed', async () => {
		for (const open of [true, false]) {
			const { asked } = clipboard();
			const view = await pane();
			if (open) view.terminal().focus();
			const active = document.activeElement;
			expect(active === view.terminal()).toBe(open);
			const focus = vi.spyOn(HTMLElement.prototype, 'focus');
			await view.press();
			asked[0]!.yes('abc');
			await later();
			expect(document.activeElement, `keyboard open: ${open}`).toBe(active);
			expect(focus, 'on Android a focus opens a closed keyboard').not.toHaveBeenCalled();
			focus.mockRestore();
			view.unmount();
		}
	});
});

describe('[TC-PDTERM-288] one question to the browser', () => {
	const read = (...items: Item[]) => readClipboard({ read: async () => items as ClipboardItem[], readText: () => Promise.reject(new Error('asked twice')) });

	it('takes the text, also where there is a picture as well and wherever it is', async () => {
		expect(await read(item({ 'text/html': '<b>a</b>', 'text/plain': 'a\nb' }))).toEqual({ kind: 'text', text: 'a\nb' });
		expect(await read(item({ 'image/png': 'png', 'text/plain': 'caption' }))).toEqual({ kind: 'text', text: 'caption' });
		expect(await read(item({ 'image/png': 'png' }), item({ 'text/plain': 'second' }))).toEqual({ kind: 'text', text: 'second' });
	});

	it('[TC-PDTERM-290] names a picture with its type and its data, and nothing for anything else', async () => {
		const picture = await read(item({ 'text/plain': '', 'text/html': '<img>', 'image/png': 'the data' }));
		expect(picture).toMatchObject({ kind: 'picture', type: 'image/png' });
		expect(picture.kind === 'picture' && (await picture.blob.text())).toBe('the data');
		expect(await read()).toEqual({ kind: 'nothing' });
		expect(await read(item({ 'text/html': '<b>a</b>' }))).toEqual({ kind: 'nothing' });
		for (const name of ['DataError', 'NotFoundError']) {
			expect(await readClipboard({ read: () => Promise.reject(new DOMException('', name)) }), name).toEqual({ kind: 'nothing' });
		}
	});

	it('uses readText only where there is no read', async () => {
		expect(await readClipboard({ readText: async () => 'old browser' })).toEqual({ kind: 'text', text: 'old browser' });
		expect(await readClipboard({ readText: async () => '' })).toEqual({ kind: 'nothing' });
		expect(await readClipboard({ readText: () => Promise.reject(refusal()) })).toEqual({ kind: 'refused', asked: false });
	});
});

describe('[TC-PDTERM-289] a browser that does not let the page read gets a field to paste into', () => {
	it('tells a refusal nobody was asked about from a person who said no, by the time it took', async () => {
		const rejected = (name: string, ms: number) => {
			let now = 1000;
			return readClipboard({ read: async () => { now += ms; throw new DOMException('', name); } }, () => now);
		};
		expect(await readClipboard({})).toEqual({ kind: 'unsupported' });
		expect(await rejected('NotAllowedError', 12)).toEqual({ kind: 'refused', asked: false });
		expect(await rejected('NotAllowedError', ASKED_MS - 1)).toEqual({ kind: 'refused', asked: false });
		expect(await rejected('NotAllowedError', ASKED_MS)).toEqual({ kind: 'refused', asked: true });
		expect(await rejected('NotAllowedError', 3000)).toEqual({ kind: 'refused', asked: true });
	});

	it('opens without a clipboard API and after a refusal, and the text goes the same way', async () => {
		for (const api of [false, true]) {
			const asked = api ? clipboard().asked : null;
			const view = await pane();
			await view.say('\u001b[?2004h');
			await view.press();
			asked?.[0]!.no(refusal());
			await later();
			expect(view.panel(), `clipboard API: ${api}`).not.toBeNull();
			expect(document.activeElement, 'the field has the keyboard').toBe(view.field());
			phonePastes(view.field(), `one\n${END}two`);
			await tick();
			expect(view.wire).toEqual([`one:${START}one\rtwo${END}`]);
			expect([view.panel(), view.note()]).toEqual([null, null]);
			view.unmount();
		}
	});

	it('does not open on somebody who just said no', async () => {
		const { asked } = clipboard();
		const view = await pane();
		await view.press();
		await later(ASKED_MS + 30);
		asked[0]!.no(refusal());
		await later();
		expect([view.panel(), view.note(), view.wire]).toEqual([null, 'dismissed', []]);
	});

	it('sends nothing when it is closed, and gives the focus back only to a terminal that had it', async () => {
		for (const had of [true, false]) {
			for (const how of ['Escape', 'the button'] as const) {
				const view = await pane();
				if (had) view.terminal().focus();
				await view.press();
				await later();
				view.field().value = 'typed by mistake';
				view.field().dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
				if (how === 'Escape') view.field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
				else view.find('[data-pdmux-paste-close]')!.click();
				await later();
				expect([view.panel(), view.wire, view.note()], how).toEqual([null, [], null]);
				expect(document.activeElement === view.terminal(), `${how}, the terminal had the focus: ${had}`).toBe(had);
				view.unmount();
			}
		}
	});

	it('sends what a keyboard put into the field without a paste event, when asked to', async () => {
		const view = await pane();
		await view.press();
		await later();
		expect(view.find('[data-pdmux-paste-insert]'), 'nothing to insert yet').toBeNull();
		// A keyboard's own clipboard commits its text like typed text.
		view.field().value = 'from the keyboard\nline 2';
		view.field().dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'from the keyboard\nline 2', bubbles: true }));
		await tick();
		expect(view.wire, 'it is not known to be a paste').toEqual([]);
		view.find('[data-pdmux-paste-insert]')!.click();
		await tick();
		expect([view.wire, view.panel()]).toEqual([['one:from the keyboard\rline 2'], null]);
	});

	it('takes a paste that says it is one only after it is in the field', async () => {
		const view = await pane();
		await view.press();
		await later();
		view.field().value = 'late';
		view.field().dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }));
		await tick();
		expect([view.wire, view.panel()]).toEqual([['one:late'], null]);
	});

	it('closes when the pane shows another session, and when the key row goes', async () => {
		const view = await pane();
		await view.press();
		await later();
		expect(view.panel()).not.toBeNull();
		await view.rerender({ slot: { ...view.slot, session: 'two' } });
		await view.ready('two');
		expect(view.panel(), 'it was for the session that left').toBeNull();
		await view.press();
		await later();
		expect(view.panel()).not.toBeNull();
		await view.rerender({ solo: false });
		expect(view.panel()).toBeNull();
		await view.rerender({ solo: true });
		expect(view.panel(), 'it came back by itself').toBeNull();
		expect(view.wire).toEqual([]);
	});
});

describe('[TC-PDTERM-290] nothing is pasted into the dark', () => {
	it('says that there is no text: an empty clipboard, a picture, control characters alone', async () => {
		for (const answer of ['', '\u0000\u001b', [], [item({ 'image/png': 'a picture' })]]) {
			const { asked } = clipboard();
			const view = await pane();
			await view.press();
			asked[0]!.yes(answer);
			await later();
			expect([view.wire, view.note(), view.panel()], JSON.stringify(answer)).toEqual([[], 'empty', null]);
			expect(view.find('[data-pdmux-paste-note]')!.closest('[aria-live="polite"]')).not.toBeNull();
			view.unmount();
		}
	});

	it('sends the text to neither session when the pane shows another one by then', async () => {
		const { read, asked } = clipboard();
		const view = await pane();
		await view.press();
		await view.rerender({ slot: { ...view.slot, session: 'two' } });
		await view.ready('two');
		asked[0]!.yes('secret');
		await later();
		expect([view.wire, view.note()]).toEqual([[], 'moved']);
		// The new session has a key of its own: it does not wait for the old answer.
		await view.press();
		expect(read).toHaveBeenCalledTimes(2);
		asked[1]!.yes('mine');
		await later();
		expect([view.wire, view.note()]).toEqual([['two:mine'], null]);
	});

	it('a read that never ends in the session that left does not block the next one', async () => {
		const { read, asked } = clipboard();
		const view = await pane();
		await view.press();
		await view.rerender({ slot: { ...view.slot, session: 'two' } });
		await view.ready('two');
		await view.press();
		expect(read).toHaveBeenCalledTimes(2);
		asked[0]!.yes('old');
		await later();
		expect([view.wire, view.note()], 'the old answer is nobody’s').toEqual([[], null]);
		asked[1]!.yes('new');
		await later();
		expect(view.wire).toEqual(['two:new']);
	});

	it('sends nothing to a pane that left the screen, and says so when it is back', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
		try {
			const { asked } = clipboard();
			const view = await pane();
			await view.press();
			await view.rerender({ onScreen: false });
			asked[0]!.yes('secret');
			await vi.advanceTimersByTimeAsync(20_000);
			expect([view.wire, view.note()]).toEqual([[], 'moved']);
			await view.rerender({ onScreen: true });
			expect(view.note(), 'the line was gone before anybody saw it').toBe('moved');
			await vi.advanceTimersByTimeAsync(6_000);
			expect(view.note(), 'the line stayed for good').toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it('sends nothing when the terminal is cut off, ended or not attached by then', async () => {
		const ways: Record<string, (view: Awaited<ReturnType<typeof pane>>) => unknown> = {
			'the server is away': (view) => view.rerender({ connectionLost: true }),
			'the access ended': (view) => view.rerender({ transport: 'ended' }),
			'the program exited': (view) => view.end(),
			'the socket is away': (view) => void (view.link.up = false),
		};
		for (const [name, way] of Object.entries(ways)) {
			const { asked } = clipboard();
			const view = await pane();
			view.terminal().focus();
			await view.press();
			await way(view);
			asked[0]!.yes('secret');
			await later();
			expect([view.wire, view.note()], name).toEqual([[], 'lost']);
			view.unmount();
		}
	});

	it('does not even read for a pane that is cut off, and refuses as for any key', async () => {
		const { read } = clipboard();
		const view = await pane();
		await view.press();
		read.mockClear();
		await view.rerender({ connectionLost: true });
		await view.press();
		expect(read).not.toHaveBeenCalled();
		expect(view.find('[data-pdmux-refused]')?.getAttribute('data-pdmux-refused')).toBe('true');
	});

	it('is not there for a person who may only look, and sends nothing when that happens meanwhile', async () => {
		const { asked } = clipboard();
		const view = await pane();
		await view.press();
		await view.rerender({ readOnly: true });
		expect(view.find('[data-pdmux-key]')).toBeNull();
		asked[0]!.yes('secret');
		await later();
		expect([view.wire, view.note()]).toEqual([[], 'lost']);
		const mouse = await pane({ keyBar: false });
		expect([mouse.find('[data-pdmux-key]'), mouse.find('.pdmux-paste')]).toEqual([null, null]);
	});

	it('keeps the text out of the page and the console', async () => {
		const said = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
		const { asked } = clipboard();
		const view = await pane();
		await view.press();
		asked[0]!.yes('hunter2');
		await later();
		await view.press();
		view.link.up = false;
		asked[1]!.yes('hunter2');
		await later();
		expect(view.wire).toEqual(['one:hunter2']);
		expect(view.container.innerHTML).not.toContain('hunter2');
		expect([...view.container.querySelectorAll('textarea')].map((field) => field.value).join('')).not.toContain('hunter2');
		expect(JSON.stringify(said.flatMap((spy) => spy.mock.calls))).not.toContain('hunter2');
	});
});
