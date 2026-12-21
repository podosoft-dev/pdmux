/**
 * A picture put into a terminal: where it comes in, what the pane pastes for it, and when it pastes nothing.
 *
 * The panes here run the real xterm, so what is read is what the pane would put on the wire. The app's half
 * (drawing a photo smaller, the upload, the words for a refusal) and the looks are the claims of
 * `apps/web/test/session-picture-ui`, in a real browser with a real clipboard.
 */
import { cleanup, render } from '@testing-library/svelte';
import { tick, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalAccess, TerminalAdapter, TerminalOpenTarget } from '../src/adapters/terminal-adapter.js';
import { ctrlVPastes } from '../src/adapters/terminal-surface.js';
import TerminalPane from '../src/components/TerminalPane.svelte';
import type { PictureAnswer, PictureSending } from '../src/types.js';

const START = '\u001b[200~';
const END = '\u001b[201~';
const IDS: Record<string, string> = { one: '11111111-1111-4111-8111-111111111111', two: '22222222-2222-4222-8222-222222222222' };
const at = (name: string): string => `/home/ann/.cache/pdmux-images/${name}.png`;
const later = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));
const photo = (name: string, type = 'image/png'): File => new File([name], name, { type });

/** WebKit drops the tap's click when pointerdown is cancelled. jsdom's click() skips both down events. */
function clickKeepingFocus(button: HTMLElement): void {
	const options = { bubbles: true, cancelable: true };
	const down = Object.assign(new MouseEvent('pointerdown', options), { pointerType: 'touch' });
	expect(button.dispatchEvent(down), 'let a tap produce a click').toBe(true);
	expect(button.dispatchEvent(new MouseEvent('mousedown', options)), 'keep the keyboard on the field').toBe(false);
	button.click();
}

beforeEach(() => {
	// The browser pieces xterm asks for at start-up and jsdom does not have.
	vi.stubGlobal('matchMedia', () => ({ matches: false, addListener: () => undefined, removeListener: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined }));
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
	cleanup();
	Reflect.deleteProperty(navigator, 'clipboard');
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

interface Asked {
	session: string | undefined;
	picture: Blob;
	sending: PictureSending;
	answer: (with_: PictureAnswer) => Promise<void>;
}

async function pane(over: Partial<ComponentProps<typeof TerminalPane>> = {}) {
	const wire: string[] = [];
	const link = { up: true };
	const host: Record<string, (text: string) => void> = {};
	const ends: Record<string, () => void> = {};
	let access: (next: TerminalAccess) => void = () => undefined;
	let restored: () => void = () => undefined;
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
				ends[session] = () => listener(0);
				return () => undefined;
			},
			onAccess: (listener) => {
				access = listener;
				return () => undefined;
			},
			onRestored: (listener) => {
				restored = () => listener({ reason: 'reboot' });
				return () => undefined;
			},
			close: () => undefined,
		}),
	};
	/** What the app was asked to store, answered when the test wants it. */
	const asked: Asked[] = [];
	const onPicture = vi.fn(
		(slot: { sessionId?: string }, picture: Blob, sending: PictureSending) =>
			new Promise<PictureAnswer>((done, no) => {
				sending.signal.addEventListener('abort', () => no(new DOMException('Aborted', 'AbortError')));
				asked.push({ session: slot.sessionId, picture, sending, answer: async (with_) => { done(with_); await later(); } });
			}),
	);
	const slot = (name: string) => ({ id: 's1', hostId: 'h1', kind: 'attach' as const, backend: 'native' as const, session: name, sessionId: IDS[name]! });
	const view = render(TerminalPane, { props: { slot: slot('one'), index: 0, hostName: 'alpha', adapter, focused: true, onPicture, ...over } });
	const root = view.container;
	await vi.waitFor(() => expect(Object.keys(host).length).toBeGreaterThan(0));
	for (const say of Object.values(host)) say('\u001b[?2004h');
	await later();
	const find = <T extends HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);
	const field = (): HTMLTextAreaElement => [...root.querySelectorAll<HTMLTextAreaElement>('textarea.xterm-helper-textarea')].at(-1)!;
	const brings = (type: string, data: object, target: Element): Event => {
		const event = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: data });
		target.dispatchEvent(event);
		return event;
	};
	return {
		...view,
		wire,
		link,
		asked,
		onPicture,
		find,
		field,
		slot,
		show: async (name: string) => {
			await view.rerender({ slot: slot(name) });
			await vi.waitFor(() => expect(host[name]).toBeDefined());
			host[name]!('\u001b[?2004h');
			await later();
		},
		end: (name = 'one') => ends[name]?.(),
		access: (next: TerminalAccess) => access(next),
		restore: () => restored(),
		paste: async (files: File[], text = '') => {
			const event = brings('paste', { getData: (type: string) => (type === 'text/plain' ? text : ''), files }, field());
			await tick();
			return event;
		},
		drag: async (type: 'dragenter' | 'dragover' | 'dragleave' | 'drop', files: File[], types = ['Files']) => {
			const event = brings(type, { types, files, items: files.map((file) => ({ kind: 'file', type: file.type })), dropEffect: 'none' }, find('[data-pdmux-surface]')!);
			await tick();
			return event;
		},
		choose: async (files: File[]) => {
			const input = find<HTMLInputElement>('[data-pdmux-picture-file]')!;
			Object.defineProperty(input, 'files', { value: files, configurable: true });
			input.dispatchEvent(new Event('change', { bubbles: true }));
			await tick();
		},
		line: () => find('.pdmux-picture')?.getAttribute('data-pdmux-picture') ?? null,
		said: () => find('.pdmux-picture-text')?.textContent ?? '',
		press: async (name: string) => {
			const button = find<HTMLButtonElement>(`[data-pdmux-picture-act="${name}"]`);
			expect(button, `the line offers "${name}"`).not.toBeNull();
			clickKeepingFocus(button!);
			await later();
		},
		offers: () => [...root.querySelectorAll('[data-pdmux-picture-act]')].map((node) => node.getAttribute('data-pdmux-picture-act')),
	};
}

describe('[TC-PDTERM-297] what a picture becomes in the terminal', () => {
	it('is its path, escaped, as one paste with nothing around it and no Enter', async () => {
		const view = await pane();
		await view.paste([photo('shot.png')]);
		expect(view.wire, 'nothing goes in before it is on the host').toEqual([]);
		await view.asked[0]!.answer({ path: '/home/ann b/.cache/pdmux-images/p.png' });
		expect(view.wire).toEqual([`one:${START}/home/ann\\ b/.cache/pdmux-images/p.png${END}`]);
		expect(view.line()).toBeNull();
	});

	it('is a paste of its own for each of several, one after another and in their order', async () => {
		const view = await pane();
		const files = [photo('a.png'), photo('b.png'), photo('c.png')];
		await view.choose(files);
		for (const [index, file] of files.entries()) {
			expect(view.asked, 'the next one waits for the one before').toHaveLength(index + 1);
			expect(view.asked[index]!.picture).toBe(file);
			expect(view.said()).toBe(`Sending picture ${index + 1} of 3`);
			await view.asked[index]!.answer({ path: at(`p${index}`) });
		}
		expect(view.wire).toEqual([0, 1, 2].map((index) => `one:${START}${at(`p${index}`)}${END}`));
	});

	it.each(['', 'home/p.png', '/home/a\r/p.png', `/home/${END}ls\r/p.png`])('is nothing when the host answers %j', async (path) => {
		const view = await pane();
		await view.paste([photo('shot.png')]);
		await view.asked[0]!.answer({ path });
		expect(view.wire).toEqual([]);
		expect(view.line()).toBe('failed');
		expect(view.offers()).toEqual(['close']);
	});
});

describe('[TC-PDTERM-298] the ways in', () => {
	it('a paste with a picture and no text sends the picture, and no empty paste', async () => {
		const view = await pane();
		const event = await view.paste([photo('shot.png')]);
		expect(view.asked).toHaveLength(1);
		expect(view.asked[0]!.session).toBe(IDS.one);
		expect(event.defaultPrevented).toBe(true);
		expect(view.wire).toEqual([]);
	});

	it('a paste with both is the text', async () => {
		const view = await pane();
		await view.paste([photo('chart.png')], 'a\tb');
		expect(view.onPicture).not.toHaveBeenCalled();
		expect(view.wire).toEqual([`one:${START}a\tb${END}`]);
	});

	it('a file dropped on the pane goes the same way, and the browser does not open it', async () => {
		const view = await pane({ focused: false, onFocus: vi.fn() });
		expect((await view.drag('dragover', [photo('shot.png')])).defaultPrevented).toBe(true);
		expect(view.find('[data-pdmux-picture-drop]')).not.toBeNull();
		await view.drag('dragleave', []);
		expect(view.find('[data-pdmux-picture-drop]')).toBeNull();
		await view.drag('dragenter', [photo('shot.png')]);
		expect((await view.drag('drop', [photo('shot.png')])).defaultPrevented).toBe(true);
		expect(view.find('[data-pdmux-picture-drop]')).toBeNull();
		await view.asked[0]!.answer({ path: at('p') });
		expect(view.wire).toEqual([`one:${START}${at('p')}${END}`]);
	});

	it('the hint stays away for a file that is no picture, for text, and for a card dragged in the page', async () => {
		const view = await pane();
		expect((await view.drag('dragover', [photo('notes.pdf', 'application/pdf')])).defaultPrevented, 'the page is not left for it').toBe(true);
		expect(view.find('[data-pdmux-picture-drop]')).toBeNull();
		expect((await view.drag('dragover', [], ['text/plain'])).defaultPrevented).toBe(false);
		expect((await view.drag('drop', [], ['text/plain'])).defaultPrevented).toBe(false);
		expect(view.onPicture).not.toHaveBeenCalled();
	});

	it('the picker names the types it takes, so that an iPhone turns a photo into one of them', async () => {
		const view = await pane();
		const input = view.find<HTMLInputElement>('[data-pdmux-picture-file]')!;
		expect(input.accept).toBe('image/png,image/jpeg,image/webp');
		expect(input.multiple).toBe(true);
	});

	it('the phone\'s Paste key sends a picture when the clipboard holds nothing else', async () => {
		const view = await pane({ solo: true, keyBar: true });
		const blob = photo('copied', 'image/png');
		const item = { types: ['text/html', 'image/png'], getType: async () => blob };
		Object.defineProperty(navigator, 'clipboard', { value: { read: async () => [item] }, configurable: true });
		const on = (target: Element, type: string): boolean => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
		if (!view.find('[data-pdmux-key="paste"]')) {
			on(view.find('[data-pdmux-keyset-next]')!, 'pointerdown');
			await tick();
		}
		const key = view.find('[data-pdmux-key="paste"]')!;
		on(key, 'pointerdown');
		on(key, 'pointerup');
		await later();
		expect(view.asked.map((one) => one.picture)).toEqual([blob]);
		expect(view.find('[data-pdmux-paste-note]')).toBeNull();
	});

	it('the panel of a page that may not read the clipboard offers the picker beside its field', async () => {
		const view = await pane({ solo: true, keyBar: true });
		const on = (target: Element, type: string): boolean => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
		if (!view.find('[data-pdmux-key="paste"]')) {
			on(view.find('[data-pdmux-keyset-next]')!, 'pointerdown');
			await tick();
		}
		on(view.find('[data-pdmux-key="paste"]')!, 'pointerdown');
		on(view.find('[data-pdmux-key="paste"]')!, 'pointerup');
		await later();
		const opened = vi.spyOn(view.find<HTMLInputElement>('[data-pdmux-picture-file]')!, 'click').mockImplementation(() => undefined);
		clickKeepingFocus(view.find('[data-pdmux-paste-picture]')!);
		expect(opened).toHaveBeenCalledTimes(1);
	});

	it('a pane to view has none of them, also one that became so after it opened', async () => {
		for (const later_ of [false, true]) {
			const view = await pane(later_ ? {} : { readOnly: true });
			if (later_) {
				view.access('read-only');
				await later();
			}
			await view.paste([photo('shot.png')]);
			expect((await view.drag('dragover', [photo('shot.png')])).defaultPrevented).toBe(false);
			expect(view.find('[data-pdmux-picture-drop]')).toBeNull();
			await view.drag('drop', [photo('shot.png')]);
			expect(view.onPicture).not.toHaveBeenCalled();
			expect(view.wire).toEqual([]);
			cleanup();
		}
	});

	it('without an app that takes pictures everything is as it was', async () => {
		const view = await pane({ onPicture: undefined });
		expect(view.find('.pdmux-picture')).toBeNull();
		expect((await view.drag('dragover', [photo('shot.png')])).defaultPrevented).toBe(false);
		expect((await view.paste([photo('shot.png')])).defaultPrevented).toBe(false);
	});

	it('a temporary terminal says that it takes none', async () => {
		const view = await pane({ slot: { id: 's1', hostId: 'h1', kind: 'shell', session: '' } });
		await view.paste([photo('shot.png')]);
		expect(view.onPicture).not.toHaveBeenCalled();
		expect(view.said()).toBe('A temporary terminal takes no pictures. Open a session.');
	});

	it('a session its host has not named yet says to try again, and sends nothing', async () => {
		const view = await pane({ slot: { id: 's1', hostId: 'h1', kind: 'new', backend: 'native', session: 'one' } });
		await view.paste([photo('shot.png')]);
		expect(view.onPicture).not.toHaveBeenCalled();
		expect(view.said()).toBe('This session is still being opened. Try again in a moment.');
	});
});

describe('[TC-PDTERM-299] Ctrl+V', () => {
	/** Press it, and say whether the browser was left to paste. */
	function press(field: HTMLElement, over: KeyboardEventInit = {}): boolean {
		const event = new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true, ...over });
		Object.defineProperty(event, 'keyCode', { value: 86 });
		field.dispatchEvent(event);
		return !event.defaultPrevented;
	}

	it.each(['claude', 'codex', 'opencode', 'gemini'])('is the browser\'s paste while %s holds the terminal', async (profile) => {
		const view = await pane({ activity: { state: 'idle', profile, program: profile } });
		expect(press(view.field())).toBe(true);
		expect(view.wire).toEqual([]);
	});

	it.each([
		['a shell', { state: 'shell' }],
		['an editor', { state: 'program', program: 'vim' }],
		['ssh', { state: 'program', program: 'ssh' }],
		['a program nobody named', null],
	])('goes to the program in %s', async (_name, activity) => {
		const view = await pane({ activity });
		expect(press(view.field())).toBe(false);
		expect(view.wire).toEqual(['one:\u0016']);
	});

	it('follows the program in front', async () => {
		const view = await pane({ activity: { state: 'shell' } });
		press(view.field());
		await view.rerender({ activity: { state: 'busy', profile: 'claude' } });
		expect(press(view.field())).toBe(true);
		await view.rerender({ activity: { state: 'shell' } });
		press(view.field());
		expect(view.wire).toEqual(['one:\u0016', 'one:\u0016']);
	});

	it('changes nothing on a Mac, an iPhone or an iPad, whose paste is Cmd+V', async () => {
		for (const platform of ['MacIntel', 'iPhone', 'iPad']) expect(ctrlVPastes({ platform }), platform).toBe(false);
		for (const platform of ['Win32', 'Linux x86_64', 'Linux armv81', '']) expect(ctrlVPastes({ platform }), platform).toBe(true);
		const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
		const view = await pane({ activity: { state: 'idle', profile: 'claude' } });
		expect(press(view.field())).toBe(false);
		expect(view.wire).toEqual(['one:\u0016']);
		platform.mockRestore();
	});
});

describe('[TC-PDTERM-300] while a picture goes up', () => {
	it('shows how much is done, and typing goes on', async () => {
		const view = await pane();
		await view.paste([photo('shot.png')]);
		expect(view.line()).toBe('sending');
		view.asked[0]!.sending.onShare(0.406);
		await tick();
		expect(view.find('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('40');
		expect(view.find('[role="progressbar"]')?.textContent).toBe('40%');
		view.field().dispatchEvent(Object.assign(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }), {}));
		const enter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
		Object.defineProperty(enter, 'keyCode', { value: 13 });
		view.field().dispatchEvent(enter);
		expect(view.wire).toEqual(['one:\r']);
	});

	it('Cancel stops it and those that came with it, and nothing is pasted', async () => {
		const view = await pane();
		await view.choose([photo('a.png'), photo('b.png')]);
		const first = view.asked[0]!;
		await view.press('cancel');
		expect(first.sending.signal.aborted).toBe(true);
		await first.answer({ path: at('late') });
		expect(view.asked).toHaveLength(1);
		expect(view.wire).toEqual([]);
		expect(view.line()).toBeNull();
	});

	it('a failure says why, and "Try again" sends the same picture and then those after it', async () => {
		const view = await pane();
		const files = [photo('a.png'), photo('b.png')];
		await view.choose(files);
		await view.asked[0]!.answer({ problem: 'The host is not connected.', again: true });
		expect(view.said()).toBe('The host is not connected.');
		expect(view.asked, 'the second does not overtake the first').toHaveLength(1);
		await view.press('again');
		expect(view.asked[1]!.picture).toBe(files[0]);
		await view.asked[1]!.answer({ path: at('a') });
		expect(view.asked[2]!.picture).toBe(files[1]);
		await view.asked[2]!.answer({ path: at('b') });
		expect(view.wire).toEqual([`one:${START}${at('a')}${END}`, `one:${START}${at('b')}${END}`]);
	});

	it('what cannot get better offers no "Try again", and a thrown answer is a failure with one', async () => {
		const view = await pane();
		await view.paste([photo('a.gif', 'image/gif')]);
		await view.asked[0]!.answer({ problem: 'Only PNG.', again: false });
		expect(view.offers()).toEqual(['close']);
		await view.press('close');
		expect(view.line()).toBeNull();
		view.onPicture.mockRejectedValueOnce(new Error('secret-name.png'));
		await view.paste([photo('b.png')]);
		await later();
		expect(view.said()).toBe('The picture could not be added.');
		expect(view.offers()).toEqual(['again', 'close']);
	});

	it.each([
		['another session is shown', 'another terminal was opened meanwhile', (view: Awaited<ReturnType<typeof pane>>) => view.show('two')],
		['the host reopened the session as a new shell', 'another terminal was opened meanwhile', async (view: Awaited<ReturnType<typeof pane>>) => view.restore()],
		['the pane left the screen', 'another terminal was opened meanwhile', (view: Awaited<ReturnType<typeof pane>>) => view.rerender({ onScreen: false })],
		['the connection is away', 'this terminal is not connected', async (view: Awaited<ReturnType<typeof pane>>) => void (view.link.up = false)],
		['the server is away', 'this terminal is not connected', (view: Awaited<ReturnType<typeof pane>>) => view.rerender({ connectionLost: true })],
		['the program ended', 'this terminal is not connected', async (view: Awaited<ReturnType<typeof pane>>) => view.end()],
		['the share went down to view', 'you can only view this terminal now', async (view: Awaited<ReturnType<typeof pane>>) => view.access('read-only')],
	])('nothing is pasted when %s by then, and the path is offered', async (_name, why, change) => {
		const copied: string[] = [];
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
		const view = await pane();
		await view.choose([photo('a.png'), photo('b.png')]);
		await change(view);
		await later();
		await view.asked[0]!.answer({ path: '/home/a b/p.png' });
		expect(view.wire).toEqual([]);
		expect(view.said()).toBe(`The picture is on the host, but it was not added: ${why}.`);
		expect(view.asked, 'the second one was for the same terminal').toHaveLength(1);
		await view.press('copy');
		expect(copied).toEqual(['/home/a\\ b/p.png']);
		expect(view.find('[data-pdmux-picture-act="copy"]')?.textContent).toBe('Copied');
		await view.press('close');
		expect(view.line()).toBeNull();
	});

	it('shows the path where the browser does not copy it', async () => {
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => Promise.reject(new Error('no')) }, configurable: true });
		document.execCommand = () => false;
		const view = await pane();
		await view.paste([photo('a.png')]);
		view.link.up = false;
		await view.asked[0]!.answer({ path: at('p') });
		await view.press('copy');
		expect(view.said()).toContain(at('p'));
		Reflect.deleteProperty(document, 'execCommand');
	});

	it('is not sent at all from a terminal that is not connected', async () => {
		const view = await pane();
		view.link.up = false;
		await view.paste([photo('a.png')]);
		expect(view.onPicture).not.toHaveBeenCalled();
		expect(view.said()).toBe('The picture was not added: this terminal is not connected.');
	});

	it('a second paste meanwhile goes after the first, and a pane that is closed stops what is on its way', async () => {
		const view = await pane();
		await view.paste([photo('a.png')]);
		await view.paste([photo('b.png')]);
		expect(view.asked).toHaveLength(1);
		await view.asked[0]!.answer({ path: at('a') });
		expect(view.asked).toHaveLength(2);
		view.unmount();
		expect(view.asked[1]!.sending.signal.aborted).toBe(true);
	});

	it('the next picture takes the place of what is left standing about the last one', async () => {
		const view = await pane();
		await view.paste([photo('a.png')]);
		await view.asked[0]!.answer({ problem: 'No.', again: true });
		await view.paste([photo('b.png')]);
		expect(view.line()).toBe('sending');
		await view.asked[1]!.answer({ path: at('b') });
		expect(view.line()).toBeNull();
		expect(view.wire).toEqual([`one:${START}${at('b')}${END}`]);
	});
});

describe('[TC-PDTERM-302] a terminal that shows another place', () => {
	it('is asked about once before anything is sent', async () => {
		const view = await pane({ activity: { state: 'program', program: 'ssh' } });
		await view.choose([photo('a.png'), photo('b.png')]);
		expect(view.line()).toBe('ask');
		expect(view.onPicture).not.toHaveBeenCalled();
		await view.press('anyway');
		await view.asked[0]!.answer({ path: at('a') });
		await view.asked[1]!.answer({ path: at('b') });
		expect(view.wire).toHaveLength(2);
		await view.paste([photo('c.png')]);
		expect(view.line(), 'the next one is asked about again').toBe('ask');
		await view.press('cancel');
		expect(view.asked).toHaveLength(2);
		expect(view.line()).toBeNull();
	});
});
