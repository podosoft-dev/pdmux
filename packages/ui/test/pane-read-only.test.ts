/**
 * A pane the person reaches at view level (a team shares the host or the session with them to watch)
 * offers no input: what is typed or pressed is not sent, and the soft-keyboard row is not drawn.
 * The server refuses such input too; this locks the package's half. Which panes are view level is the app's to say.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { tick } from 'svelte';
import { type HistoryLine, type TerminalLayout, type TerminalSlot, defaultLayout } from '@pdmux/core';
import type { TerminalAccess, TerminalAdapter, TerminalConnection, TerminalOpenTarget } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalGrid from '../src/components/TerminalGrid.svelte';
import TerminalPane from '../src/components/TerminalPane.svelte';

afterEach(() => {
	cleanup();
	Reflect.deleteProperty(navigator, 'clipboard');
});

function surface(lines: HistoryLine[] = []): { factory: () => TerminalSurface; type: (data: string) => void; wheel: (direction: -1 | 1) => void } {
	const wheels = new Set<(direction: -1 | 1, lines?: number) => boolean | void>();
	const listeners = new Set<(data: string, source?: 'wheel') => void>();
	const value: TerminalSurface = {
		write: () => undefined,
		fit: () => ({ cols: 80, rows: 24 }),
		focus: () => undefined,
		scrollPages: () => undefined,
		canScroll: () => false,
		readHistory: () => ({ lines, scrollback: false }),
		onScrollbackRequest: (listener) => { wheels.add(listener); return () => wheels.delete(listener); },
		onGesture: () => () => undefined,
		onData: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => undefined,
	};
	return { factory: () => value, type: (data) => { for (const listener of listeners) listener(data); }, wheel: (direction) => { for (const listener of wheels) listener(direction); } };
}

class RecordingAdapter implements TerminalAdapter {
	readonly sent: string[] = [];
	readonly opened: TerminalOpenTarget[] = [];
	private readonly access = new Set<(access: TerminalAccess) => void>();
	private readonly exits = new Set<(code: number | null) => void>();
	open(target: TerminalOpenTarget): TerminalConnection {
		this.opened.push(target);
		this.access.clear();
		this.exits.clear();
		return {
			send: (data: string) => this.sent.push(data),
			resize: () => undefined,
			onData: () => () => undefined,
			onExit: (listener) => { this.exits.add(listener); return () => this.exits.delete(listener); },
			onAccess: (listener) => { this.access.add(listener); return () => this.access.delete(listener); },
			close: () => undefined,
		};
	}
	/** What the relay passes on from the server: the pane went down to read-only, or its share ended (then the exit). */
	tell(access: TerminalAccess): void {
		for (const listener of this.access) listener(access);
		if (access === 'ended') for (const listener of this.exits) listener(null);
	}
}

const SLOT = { id: 's1', hostId: 'h1', kind: 'attach' as const, session: 'main' };
const t = (_key: string, fallback: string): string => fallback;

async function mounted(props: Record<string, unknown>, lines: HistoryLine[] = []) {
	const typing = surface(lines);
	const adapter = new RecordingAdapter();
	const view = render(TerminalPane, {
		props: { slot: SLOT, index: 0, hostName: 'alpha', adapter, createSurface: typing.factory, focused: true, keyBar: true, solo: true, t, ...props },
	});
	for (let attempt = 0; attempt < 50 && adapter.opened.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
	await tick();
	return { view, typing, adapter };
}

describe('[TC-PDTEAM-137] a pane reached at view level offers no input', () => {
	it('sends nothing typed, draws no key row and says it is read only; an ordinary pane again once it is not', async () => {
		const { view, typing, adapter } = await mounted({ readOnly: true });
		typing.type('rm -rf ~\r');
		await tick();
		expect(adapter.sent).toEqual([]);
		expect(view.queryByTestId('terminal-keys')).toBeNull();
		expect(view.container.querySelector('[data-pdmux-pane]')?.getAttribute('data-pdmux-read-only')).toBe('true');
		// Not a lost connection: nothing is covered and no refusal pulses.
		expect(view.container.querySelector('[data-pdmux-lost]')).toBeNull();
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')?.textContent).toContain('Read only. This terminal is shared with you to view.');
	});

	it('[TC-PDTEAM-181] a share that goes up leaves the open pane read only until it is reopened, then it types', async () => {
		const { view, typing, adapter } = await mounted({ readOnly: true });
		await view.rerender({ readOnly: false });
		typing.type('ls\r');
		await tick();
		// The server never widens an open pane: what would be dropped is not offered.
		expect(adapter.sent).toEqual([]);
		expect(view.container.querySelector('[data-pdmux-pane]')?.getAttribute('data-pdmux-read-only')).toBe('true');
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')?.textContent).toContain('Read only until reopened.');
		const reopen = view.container.querySelector<HTMLButtonElement>('[data-pdmux-read-only-reopen]');
		expect(reopen?.textContent).toBe('Reopen');

		reopen?.click();
		for (let attempt = 0; attempt < 50 && adapter.opened.length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
		await tick();
		expect(adapter.opened).toHaveLength(2);
		typing.type('ls\r');
		expect(adapter.sent).toEqual(['ls\r']);
		expect(view.queryByTestId('terminal-keys')).not.toBeNull();
		expect(view.container.querySelector('[data-pdmux-pane]')?.hasAttribute('data-pdmux-read-only')).toBe(false);
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')).toBeNull();
	});

	it('[TC-PDTEAM-181] the server narrowing an open operate pane makes it read only at once, with the mark', async () => {
		const { view, typing, adapter } = await mounted({ readOnly: false });
		typing.type('a');
		adapter.tell('read-only');
		await tick();
		typing.type('b');
		expect(adapter.sent).toEqual(['a']);
		expect(view.container.querySelector('[data-pdmux-pane]')?.getAttribute('data-pdmux-read-only')).toBe('true');
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')).not.toBeNull();
		expect(view.queryByTestId('terminal-keys')).toBeNull();
	});

	it('[TC-PDTEAM-182] a pane whose share ended says so, not that its session or host is gone', async () => {
		const { view, adapter } = await mounted({ readOnly: false });
		adapter.tell('ended');
		// The host left the grid with the share: the pane still says why it closed, not "not reachable".
		await view.rerender({ reachable: false });
		await tick();
		expect(view.container.querySelector('[data-pdmux-access-ended]')?.textContent).toContain('Your access to this session ended.');
		expect(view.container.querySelector('[data-pdmux-missing]')).toBeNull();
		expect(view.container.querySelector('[data-pdmux-pane]')?.classList.contains('pdmux-unreachable')).toBe(false);
	});

	it('[TC-PDTEAM-182] a pane whose share ended shows no reconnecting line while the socket is away', async () => {
		const { view, adapter } = await mounted({ readOnly: false });
		adapter.tell('ended');
		// The terminal's socket drops with the share; the host has not left the list yet.
		await view.rerender({ transport: 'reconnecting', reachable: true });
		await tick();
		expect(view.container.querySelector('[data-pdmux-access-ended]')?.textContent).toContain('Your access to this session ended.');
		expect(view.container.querySelector('[data-pdmux-transport]')).toBeNull();
	});

	it('[TC-PDTEAM-182] a view pane whose share ended offers no reopen once the share list drops it', async () => {
		const { view, adapter } = await mounted({ readOnly: true });
		adapter.tell('ended');
		await view.rerender({ readOnly: false });
		await tick();
		expect(view.container.querySelector('[data-pdmux-access-ended]')?.textContent).toContain('Your access to this session ended.');
		expect(view.container.querySelector('[data-pdmux-read-only-reopen]')).toBeNull();
	});

	it('[TC-PDTEAM-182] a view pane on a terminal whose access ended offers no reopen once the share list drops it', async () => {
		const { view } = await mounted({ readOnly: true });
		await view.rerender({ transport: 'ended' });
		await view.rerender({ readOnly: false });
		await tick();
		// Reopening opens nothing on a terminal the server ended: the button would do nothing.
		expect(view.container.querySelector('[data-pdmux-read-only-reopen]')).toBeNull();
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')?.textContent ?? '').not.toContain('Read only until reopened.');
	});

	it('[TC-PDTEAM-182] the grid keeps naming an open pane\'s host after the host leaves the list', async () => {
		const layout: TerminalLayout = { ...defaultLayout(), slots: [SLOT] };
		const view = render(TerminalGrid, {
			props: { layout, hosts: [{ id: 'h1', name: 'alpha', online: true }], adapter: new RecordingAdapter(), createSurface: surface().factory, t },
		});
		await tick();
		const head = (): string[] => [...view.container.querySelectorAll('.pdmux-pane-host')].map((node) => node.textContent ?? '');
		expect(head()).toContain('alpha');
		// The share ended: the host is no longer listed, and its id is no name for a person.
		await view.rerender({ hosts: [] });
		await tick();
		expect(head()).toContain('alpha');
		expect(head()).not.toContain('h1');
	});

	it('the grid makes read only exactly the panes the app names', async () => {
		const layout: TerminalLayout = {
			...defaultLayout(),
			mode: 'split2',
			slots: [SLOT, { id: 's2', hostId: 'h2', kind: 'attach', session: 'main' }],
		};
		const hosts = [{ id: 'h1', name: 'alpha', online: true }, { id: 'h2', name: 'beta', online: true }];
		const view = render(TerminalGrid, {
			props: { layout, hosts, adapter: new RecordingAdapter(), createSurface: surface().factory, t, readOnlyFor: (slot: TerminalSlot) => slot.hostId === 'h2' },
		});
		await tick();
		const marked = [...view.container.querySelectorAll('[data-pdmux-read-only="true"]')].map((pane) => pane.getAttribute('data-pdmux-pane'));
		expect(marked).toEqual(['s2']);
	});
});

describe('[TC-PDTEAM-095] a view pane offers no tool to type with', () => {
	it('[TC-PDTEAM-095] on a phone it draws no key row, sends nothing typed or pasted, and marks itself in the page\'s words', async () => {
		// The app's translation, not the package's English: the mark is read through `t`.
		const words: Record<string, string> = { 'pdmux.pane.readOnly': 'Read only, in the app words.' };
		const translate = (key: string, fallback: string): string => words[key] ?? fallback;
		const { view, typing, adapter } = await mounted({ readOnly: true, keyBar: true, solo: true, t: translate });
		// A paste reaches the pane as one bracketed write, like typing.
		typing.type('\u001b[200~rm -rf ~\r\u001b[201~');
		typing.type('ls\r');
		await tick();
		expect(adapter.sent).toEqual([]);
		expect(view.queryByTestId('terminal-keys')).toBeNull();
		expect(view.container.querySelector('[data-pdmux-read-only-mark]')?.textContent?.trim()).toBe('Read only, in the app words.');
	});
});

describe('[TC-PDTEAM-096] a view pane can still be read and copied', () => {
	it('[TC-PDTEAM-096] its output opens in the sheet and the sheet copies it to the clipboard', async () => {
		const copied: string[] = [];
		// jsdom has no clipboard; the browser's is what a person copies with.
		Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
		const asked: string[] = [];
		const onReadHistory = async (slot: TerminalSlot): Promise<{ lines: HistoryLine[]; scrollback: boolean }> => {
			asked.push(slot.id);
			return { lines: ['$ make', 'build ok'], scrollback: true };
		};
		const { view } = await mounted({ readOnly: true, onReadHistory }, ['$ make']);
		view.container.querySelector<HTMLButtonElement>('[data-pdmux-history]')?.click();
		for (let attempt = 0; attempt < 50 && view.queryByText('build ok') === null; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
		// The history is read (a view-level read on the server); no input or copy-mode is needed for it.
		expect(asked).toEqual(['s1']);
		view.getByTestId('terminal-history-copy').click();
		for (let attempt = 0; attempt < 50 && copied.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
		expect(copied).toEqual(['$ make\nbuild ok']);
	});
});

describe('[TC-PDTEAM-096] a view pane never asks the server for copy-mode', () => {
	it('[TC-PDTEAM-096] it draws no scroll-back button and the wheel sends no scroll-back request; an operate pane still does', async () => {
		const asked: string[] = [];
		const onScrollback = (_slot: TerminalSlot, action: 'enter' | 'exit'): void => { asked.push(action); };
		const view = await mounted({ readOnly: true, onScrollback });
		expect(view.view.container.querySelector('[data-pdmux-scrollback]')).toBeNull();
		view.typing.wheel(-1);
		await tick();
		expect(asked).toEqual([]);
		expect(view.view.container.querySelector('[data-pdmux-scroll-hint]')).toBeNull();
		cleanup();

		const operate = await mounted({ readOnly: false, onScrollback });
		expect(operate.view.container.querySelector('[data-pdmux-scrollback]')).not.toBeNull();
		operate.typing.wheel(-1);
		await tick();
		expect(asked).toEqual(['enter']);
	});
});
