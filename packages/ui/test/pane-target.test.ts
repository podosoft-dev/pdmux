/**
 * A terminal belongs to one host, one session and one kind, whatever the id of its slot.
 *
 * Every layout counts its panes from the same first id, so the layout that takes the place of another one
 * (a sign-in, a sign-out, a workspace, an edit of another device) names other sessions under the same ids.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { adoptNativeSession, defaultLayout, type GridHost, type TerminalLayout, type TerminalSlot } from '@pdmux/core';
import type { TerminalAdapter, TerminalConnection, TerminalOpenTarget } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalGrid from '../src/components/TerminalGrid.svelte';

afterEach(cleanup);

const LOCAL = '11111111-1111-4111-8111-111111111111';
const CHECKOUT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

const HOSTS: GridHost[] = [
	{ id: 'here', name: 'this computer', online: true, sessions: [] },
	{ id: 'server', name: 'build box', online: true, sessions: [] },
];

const native = (id: string, hostId: string, session: string, sessionId?: string): TerminalSlot =>
	sessionId ? { id, hostId, kind: 'attach', session, backend: 'native', sessionId, intent: 'attach' } : { id, hostId, kind: 'new', session, backend: 'native', intent: 'ensure' };

const layoutOf = (...slots: TerminalSlot[]): TerminalLayout => ({ ...defaultLayout(), mode: 'split4', slots });

interface Opened {
	target: TerminalOpenTarget;
	sent: string[];
	closed: boolean;
	/** The tmux ids this terminal was told are its own. */
	told: string[];
	/** The keys of a person in the surface this terminal was drawn on. */
	type: (data: string) => void;
	disposed: () => boolean;
	resolve: (sessionId: string) => void;
}

/** A surface for each pane, as in a browser, and an adapter that keeps what reached each terminal. */
function terminals() {
	const opened: Opened[] = [];
	let drawn: { type: (data: string) => void; disposed: () => boolean } | null = null;
	const createSurface = (): TerminalSurface => {
		const listeners = new Set<(data: string) => void>();
		let disposed = false;
		drawn = { type: (data) => { for (const listener of listeners) listener(data); }, disposed: () => disposed };
		return {
			write: () => undefined, fit: () => ({ cols: 80, rows: 24 }), focus: () => undefined, scrollPages: () => undefined, canScroll: () => false,
			readHistory: () => ({ lines: [], scrollback: false }), onScrollbackRequest: () => () => undefined, onGesture: () => () => undefined,
			onData: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
			dispose: () => { disposed = true; },
		};
	};
	const adapter: TerminalAdapter = {
		open(target): TerminalConnection {
			const sessions = new Set<(id: string) => void>();
			const entry: Opened = { target, sent: [], closed: false, told: [], type: drawn!.type, disposed: drawn!.disposed, resolve: (id) => { for (const listener of [...sessions]) listener(id); } };
			opened.push(entry);
			return {
				send: (data) => { entry.sent.push(data); }, resize: () => undefined, onData: () => () => undefined, onExit: () => () => undefined,
				onSession: (listener) => { sessions.add(listener); return () => sessions.delete(listener); },
				resolveTmuxSession: (id) => { entry.told.push(id); },
				close: () => { entry.closed = true; },
			};
		},
	};
	return { opened, adapter, createSurface };
}

const settle = async (): Promise<void> => { for (let turn = 0; turn < 6; turn += 1) { await tick(); await new Promise((resolve) => setTimeout(resolve, 0)); } };

async function grid(layout: TerminalLayout, more: Record<string, unknown> = {}) {
	const made = terminals();
	const view = render(TerminalGrid, { props: { layout, hosts: HOSTS, adapter: made.adapter, createSurface: made.createSurface, sweepMs: 0, ...more } });
	await settle();
	return { ...made, view, show: async (next: TerminalLayout, props: Record<string, unknown> = {}) => { await view.rerender({ layout: next, ...props }); await settle(); } };
}

const title = (container: HTMLElement): string => container.querySelector('.pdmux-pane-title, [data-pdmux-pane]')?.textContent ?? '';
const reached = (entry: Opened): [string, string | undefined] => [entry.target.hostId, entry.target.sessionId ?? entry.target.session];

describe('[TC-PDDESKTOP-098] a pane types into the session its title names, whatever its slot id', () => {
	it('closes the signed-out terminal when the account layout has another session under the same id', async () => {
		const { opened, show, view } = await grid(layoutOf(native('slot-1', 'here', 'main', LOCAL)));
		opened[0]!.type('before');
		await show(layoutOf(native('slot-1', 'server', 'checkout-api', CHECKOUT)));
		expect(title(view.container)).toContain('checkout-api');
		expect(title(view.container)).toContain('build box');
		expect(title(view.container)).not.toContain('this computer');
		expect(opened.map(reached)).toEqual([['here', LOCAL], ['server', CHECKOUT]]);
		expect([opened[0]!.closed, opened[0]!.disposed()]).toEqual([true, true]);
		// A key that was on its way to the old surface goes nowhere.
		opened[0]!.type('late');
		opened[1]!.type('after');
		expect([opened[0]!.sent, opened[1]!.sent]).toEqual([['before'], ['after']]);

		// And back: signed out, the pane is this computer's again.
		await show(layoutOf(native('slot-1', 'here', 'main', LOCAL)));
		expect(reached(opened[2]!)).toEqual(['here', LOCAL]);
		expect(opened[1]!.closed).toBe(true);
	});

	it('closes the old terminal in the same draw as the title, before anything can be typed', async () => {
		const { opened, view } = await grid(layoutOf(native('slot-1', 'here', 'main', LOCAL)));
		await view.rerender({ layout: layoutOf(native('slot-1', 'server', 'checkout-api', CHECKOUT)) });
		expect(title(view.container)).toContain('checkout-api');
		expect(opened[0]!.closed).toBe(true);
		opened[0]!.type('between');
		expect(opened[0]!.sent).toEqual([]);
	});

	it.each([
		['another session of the host', native('slot-1', 'here', 'main', OTHER)],
		['a shell in place of the session', { id: 'slot-1', hostId: 'here', kind: 'shell', session: null } as TerminalSlot],
		['a tmux session of the same name', { id: 'slot-1', hostId: 'here', kind: 'attach', session: 'main', backend: 'tmux', tmuxId: '$3' } as TerminalSlot],
	])('opens %s anew', async (_name, next) => {
		const { opened, show } = await grid(layoutOf(native('slot-1', 'here', 'main', LOCAL)));
		await show(layoutOf(next));
		expect(opened).toHaveLength(2);
		expect(opened[0]!.closed).toBe(true);
	});

	it('leaves every pane alone whose terminal did not change', async () => {
		const first = native('slot-1', 'here', 'main', LOCAL), second = native('slot-2', 'server', 'billing', OTHER);
		const { opened, show, view } = await grid(layoutOf(first, second));
		const surface = view.container.querySelector('[data-pdmux-pane="slot-2"] [data-pdmux-surface]');
		// The neighbour changes its terminal; this one gets a label, moves a cell, and is the same.
		await show(layoutOf({ ...second, label: 'Invoices' }, native('slot-1', 'server', 'checkout-api', CHECKOUT)));
		expect(opened.map(reached)).toEqual([['here', LOCAL], ['server', OTHER], ['server', CHECKOUT]]);
		expect(opened[1]!.closed).toBe(false);
		expect(view.container.querySelector('[data-pdmux-pane="slot-2"] [data-pdmux-surface]')).toBe(surface);
	});

	it('keeps the terminal through a rename of the session and of the host', async () => {
		const { opened, show } = await grid(layoutOf(native('slot-1', 'here', 'main', LOCAL)));
		await show(layoutOf(native('slot-1', 'here', 'deploys', LOCAL)));
		await show(layoutOf(native('slot-1', 'here', 'deploys', LOCAL)), { hosts: HOSTS.map((host) => ({ ...host, name: `${host.name} 2` })) });
		expect(opened).toHaveLength(1);
		expect(opened[0]!.closed).toBe(false);
	});

	it('keeps a tmux terminal whose id is learnt later, and renamed after that', async () => {
		const tmux = (session: string, tmuxId?: string): TerminalSlot => ({ id: 'slot-1', hostId: 'here', kind: 'attach', session, backend: 'tmux', ...(tmuxId ? { tmuxId } : {}) });
		const { opened, show } = await grid(layoutOf(tmux('main')));
		await show(layoutOf(tmux('main', '$2')));
		await show(layoutOf(tmux('deploys', '$2')));
		// A layout of before the id was learnt is the same session too.
		await show(layoutOf(tmux('deploys')));
		await show(layoutOf(tmux('deploys', '$2')));
		expect(opened).toHaveLength(1);
		await show(layoutOf(tmux('deploys', '$5')));
		expect(opened).toHaveLength(2);
	});

	it('opens nothing again when the layout takes in the id the host gave its session', async () => {
		let layout = layoutOf(native('slot-1', 'here', 'main'));
		const resolved = vi.fn((slotId: string, sessionId: string) => { layout = adoptNativeSession(layout, slotId, sessionId); });
		const { opened, show } = await grid(layout, { onSessionResolved: resolved });
		opened[0]!.resolve(LOCAL);
		expect(resolved).toHaveBeenCalledWith('slot-1', LOCAL);
		await show(layout);
		// A read that left before the id was saved names the session by its name only.
		await show(layoutOf(native('slot-1', 'here', 'main')));
		expect(opened).toHaveLength(1);
		// Another id under that name is another session.
		await show(layoutOf(native('slot-1', 'here', 'main', OTHER)));
		expect(opened).toHaveLength(2);
	});

	it('opens the session of the layout when the host gave the name to another one', async () => {
		const resolved = vi.fn();
		const { opened, show } = await grid(layoutOf(native('slot-1', 'here', 'main')), { onSessionResolved: resolved });
		// Another screen saved its session under this name while this one was still being opened.
		await show(layoutOf(native('slot-1', 'here', 'main', OTHER)));
		expect(opened).toHaveLength(1);
		opened[0]!.resolve(LOCAL);
		await settle();
		expect(resolved).not.toHaveBeenCalled();
		expect(opened[0]!.closed).toBe(true);
		expect(reached(opened[1]!)).toEqual(['here', OTHER]);
	});

	it('takes the id of a session opened anew in a pane whose saved one is gone', async () => {
		let layout = layoutOf(native('slot-1', 'here', 'main', LOCAL));
		const resolved = vi.fn((slotId: string, sessionId: string) => { layout = adoptNativeSession(layout, slotId, sessionId); });
		const { opened, show } = await grid(layout, { onSessionResolved: resolved });
		opened[0]!.resolve(OTHER);
		expect(resolved).toHaveBeenCalledWith('slot-1', OTHER);
		await show(layout);
		expect(opened).toHaveLength(1);
	});

	it('does not write the id of the old terminal into the new layout', async () => {
		const resolved = vi.fn();
		const { opened, show } = await grid(layoutOf(native('slot-1', 'here', 'main')), { onSessionResolved: resolved });
		// The answer comes as the layout changes, before the pane of the old one is gone.
		const changed = show(layoutOf(native('slot-1', 'server', 'checkout-api', CHECKOUT)));
		opened[0]!.resolve(LOCAL);
		await changed;
		expect(resolved).not.toHaveBeenCalled();
	});

	it('never tells the old terminal of the session that takes its place', async () => {
		const tmux = (tmuxId: string): TerminalSlot => ({ id: 'slot-1', hostId: 'here', kind: 'attach', session: 'main', backend: 'tmux', tmuxId });
		const { opened, show } = await grid(layoutOf(tmux('$2')));
		await show(layoutOf(tmux('$5')));
		expect(opened.map((entry) => [...new Set(entry.told)])).toEqual([['$2'], ['$5']]);
	});

	it('opens every pane anew for another person, also one that both of them have', async () => {
		const shared = layoutOf(native('slot-1', 'server', 'checkout-api', CHECKOUT), native('slot-2', 'here', 'main', LOCAL));
		const { opened, show, view } = await grid(shared, { owner: 'account:anna' });
		const surfaces = [...view.container.querySelectorAll('[data-pdmux-surface]')];
		// The same person, in another workspace or after another read: nothing is opened.
		await show({ ...shared }, { owner: 'account:anna' });
		expect(opened).toHaveLength(2);
		await show(shared, { owner: 'account:ben' });
		expect(opened.map((entry) => [entry.target.slotId, entry.closed, entry.disposed()])).toEqual([
			['slot-1', true, true], ['slot-2', true, true], ['slot-1', false, false], ['slot-2', false, false],
		]);
		for (const surface of surfaces) expect(view.container.contains(surface)).toBe(false);
		opened[0]!.type('late');
		expect(opened.flatMap((entry) => entry.sent)).toEqual([]);
	});

	it('lets go of a hidden terminal too, and opens the new one when its page is shown', async () => {
		const first = native('slot-1', 'here', 'main', LOCAL);
		const page = (at: number, second: TerminalSlot): TerminalLayout => ({ ...defaultLayout(), mode: 'tab', slots: [first, second], page: at });
		const { opened, show } = await grid(page(1, native('slot-2', 'here', 'logs', OTHER)));
		await show(page(0, native('slot-2', 'here', 'logs', OTHER)));
		expect(opened).toHaveLength(2);
		await show(page(0, native('slot-2', 'server', 'checkout-api', CHECKOUT)));
		expect([opened.length, opened[0]!.closed]).toEqual([2, true]);
		await show(page(1, native('slot-2', 'server', 'checkout-api', CHECKOUT)));
		expect(reached(opened[2]!)).toEqual(['server', CHECKOUT]);
	});
});

describe('[TC-PDDESKTOP-099] a server host pane connects after the first sign-in', () => {
	it('dials the row the host has now when the same session is named under another host id', async () => {
		// Signed in, the personal space names a host of an organization by the server's own id, which nothing here can
		// dial. The organization opens: the same pane and session, under the row this computer made for the host.
		const elsewhere: GridHost[] = [HOSTS[0]!, { id: 'server-row', name: 'build box', online: false, elsewhere: true }];
		const { opened, show } = await grid(layoutOf(native('slot-1', 'server-row', 'checkout-api', CHECKOUT)), { hosts: elsewhere });
		await show(layoutOf(native('slot-1', 'server', 'checkout-api', CHECKOUT)), { hosts: HOSTS });
		expect(opened.map(reached)).toEqual([['server-row', CHECKOUT], ['server', CHECKOUT]]);
		expect(opened[0]!.closed).toBe(true);
	});
});
