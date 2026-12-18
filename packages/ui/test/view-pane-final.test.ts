/**
 * A view pane (a team shares the host or the session with me to watch) after its session is gone, and the
 * controls a view pane must not offer.
 *
 * - The gone-session line offers no "Open a new session with the same name": a viewer cannot create one.
 * - A final answer (the session is gone, or the pane exited) leaves no "Reconnecting…" line: nothing of this
 *   pane is being reconnected. The wait for the host's report (`TERMINAL_VIEW_RECONNECT`) is not final; the
 *   relay keeps that pane and no exit reaches it, so its line stays.
 * - "Fit to this screen" is not offered: the server takes no size from a viewer.
 */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import type { TerminalSlot } from '@pdmux/core';
import type { TerminalAccess, TerminalConnection, TerminalOpenTarget, TerminalSize } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalPane from '../src/components/TerminalPane.svelte';

afterEach(cleanup);

const SESSION = 'f1a10000-0000-4000-8000-000000000001';
const NATIVE: TerminalSlot = { id: 's1', hostId: 'h1', kind: 'attach', backend: 'native', session: 'w2', sessionId: SESSION, intent: 'attach' };
const TMUX: TerminalSlot = { id: 's2', hostId: 'h1', kind: 'attach', session: 'pdx-gap', tmuxId: '$4' };

function surface(): () => TerminalSurface {
	const value: TerminalSurface = {
		write: () => undefined,
		fit: () => ({ cols: 80, rows: 24 }),
		focus: () => undefined,
		scrollPages: () => undefined,
		canScroll: () => false,
		readHistory: () => ({ lines: [], scrollback: false }),
		onScrollbackRequest: () => () => undefined,
		onGesture: () => () => undefined,
		onData: () => () => undefined,
		dispose: () => undefined,
	};
	return () => value;
}

/** A host the test speaks for: each open's listeners, answered by number. */
function host() {
	const targets: TerminalOpenTarget[] = [];
	const opened: Array<{ missing: Set<() => void>; exit: Set<(code: number | null) => void>; size: Set<(size: TerminalSize | null) => void>; access: Set<(access: TerminalAccess) => void> }> = [];
	const each = <T>(set: Set<(value: T) => void>, value: T): void => { for (const listener of set) listener(value); };
	return {
		targets,
		adapter: {
			open: (target: TerminalOpenTarget): TerminalConnection => {
				targets.push(target);
				const entry = { missing: new Set<() => void>(), exit: new Set<(code: number | null) => void>(), size: new Set<(size: TerminalSize | null) => void>(), access: new Set<(access: TerminalAccess) => void>() };
				opened.push(entry);
				return {
					send: () => undefined,
					resize: () => undefined,
					take: () => undefined,
					onData: () => () => undefined,
					onExit: (listener) => { entry.exit.add(listener); return () => entry.exit.delete(listener); },
					onMissing: (listener) => { entry.missing.add(listener); return () => entry.missing.delete(listener); },
					onSize: (listener) => { entry.size.add(listener); return () => entry.size.delete(listener); },
					onAccess: (listener) => { entry.access.add(listener); return () => entry.access.delete(listener); },
					close: () => undefined,
				};
			},
		},
		/** The relay's gone-session answer: the missing mark, then the pane is released. */
		missing: (n: number): void => { for (const listener of opened[n]!.missing) listener(); each(opened[n]!.exit, null); },
		exit: (n: number, code: number | null): void => each(opened[n]!.exit, code),
		size: (n: number, size: TerminalSize): void => each(opened[n]!.size, size),
		access: (n: number, access: TerminalAccess): void => each(opened[n]!.access, access),
	};
}

const note = (container: HTMLElement): Element | null => container.querySelector('[data-pdmux-transport]');
const fit = (container: HTMLElement): Element | null => container.querySelector('[data-pdmux-size-take]');
/** Another screen sets the session's size, and this pane's box (80×24) would give it another. */
const OTHERS: TerminalSize = { cols: 120, rows: 40, owner: false };

it('[TC-PDTEAM-196] a view pane\'s gone-session line names the session and offers no new one; an owner\'s offers it', async () => {
	for (const readOnly of [true, false]) {
		const at = host();
		const { container } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: at.adapter, createSurface: surface(), readOnly } });
		await vi.waitFor(() => expect(at.targets).toHaveLength(1));
		at.missing(0);
		await tick();
		const line = container.querySelector('[data-pdmux-missing]');
		expect(line?.textContent).toContain("Session 'w2' no longer exists on this host.");
		expect(line?.querySelector('[data-pdmux-missing-reopen]') !== null).toBe(!readOnly);
		cleanup();
	}
});

it('[TC-PDTEAM-196] the pane tells its adapter it is a view pane, so what the relay writes into it fits; an owner\'s target is as before', async () => {
	const view = host();
	render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: view.adapter, createSurface: surface(), readOnly: true } });
	await vi.waitFor(() => expect(view.targets).toHaveLength(1));
	expect(view.targets[0]).toMatchObject({ readOnly: true });
	cleanup();
	const own = host();
	render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: own.adapter, createSurface: surface() } });
	await vi.waitFor(() => expect(own.targets).toHaveLength(1));
	expect(own.targets[0]).not.toHaveProperty('readOnly');
});

it('[TC-PDTEAM-197] after a final answer no "Reconnecting…" line stays, whatever the host\'s socket is doing', async () => {
	for (const [slot, end] of [
		// A tmux view pane the agent refused: the relay's gone-session answer, then the pane is released.
		[TMUX, (at: ReturnType<typeof host>) => at.missing(0)],
		// The session was killed under an open pane: tmux prints "[exited]" and the pane exits.
		[TMUX, (at: ReturnType<typeof host>) => at.exit(0, 0)],
		[NATIVE, (at: ReturnType<typeof host>) => at.exit(0, null)],
	] as const) {
		for (const transport of ['idle', 'closed', 'reconnecting'] as const) {
			const at = host();
			const { container } = render(TerminalPane, { props: { slot, index: 0, hostName: 'alpha', adapter: at.adapter, createSurface: surface(), readOnly: true, transport } });
			await vi.waitFor(() => expect(at.targets).toHaveLength(1));
			// Control: the same pane while it is live says it is reconnecting.
			expect(note(container), `${slot.id} ${transport} before`).not.toBeNull();
			end(at);
			await tick();
			expect(note(container), `${slot.id} ${transport} after`).toBeNull();
			cleanup();
		}
	}
});

it('[TC-PDTEAM-197] the wait for a report is not final: the relay keeps the pane, so its line stays until it attaches', async () => {
	const at = host();
	const { container, rerender } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: at.adapter, createSurface: surface(), readOnly: true, transport: 'reconnecting' } });
	await vi.waitFor(() => expect(at.targets).toHaveLength(1));
	await tick();
	expect(note(container)).not.toBeNull();
	await rerender({ transport: 'open' });
	expect(note(container)).toBeNull();
});

it('[TC-PDTEAM-198] a read-only pane never offers "Fit to this screen": not when it opens, not after it opens again, not once lowered to view', async () => {
	// Control: a pane that may type is offered the size.
	const own = host();
	const mine = render(TerminalPane, { props: { slot: TMUX, index: 0, hostName: 'alpha', adapter: own.adapter, createSurface: surface() } });
	await vi.waitFor(() => expect(own.targets).toHaveLength(1));
	own.size(0, OTHERS);
	await tick();
	expect(fit(mine.container)).not.toBeNull();
	// Lowered to view while open (the server's access frame): the control goes.
	own.access(0, 'read-only');
	await tick();
	expect(fit(mine.container)).toBeNull();
	cleanup();

	const view = host();
	const { container, rerender } = render(TerminalPane, { props: { slot: TMUX, index: 0, hostName: 'alpha', adapter: view.adapter, createSurface: surface(), readOnly: true } });
	await vi.waitFor(() => expect(view.targets).toHaveLength(1));
	view.size(0, OTHERS);
	await tick();
	expect(fit(container)).toBeNull();
	// The host went away and came back: the pane opens again and the host says the size again.
	view.exit(0, null);
	await rerender({ reachable: false });
	await rerender({ reachable: true });
	await vi.waitFor(() => expect(view.targets).toHaveLength(2));
	view.size(1, OTHERS);
	await tick();
	expect(fit(container)).toBeNull();
});
