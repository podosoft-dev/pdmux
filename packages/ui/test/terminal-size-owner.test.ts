/**
 * One size per terminal session (2026-12-14). The same session can be open on a desktop and a
 * phone at once, and a terminal has one size: the screen that last typed or pressed "fit to this
 * screen" owns it.
 *
 * So a pane states its box only when the box changes, and never "claims" the session on its own:
 * focusing a pane, its window coming back, a reattach and coming back into view used to resend the
 * box, which moved the size every time a screen was looked at. A phone's keyboard opening and
 * closing is not a new box either: the pane keeps its rows while it is open.
 *
 * The fake connection records what would reach the host the way the app's relay sends it: the box
 * the pane opened with, then a resize only when the box changed, every take, and a `claim` should
 * anything still call one.
 */
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TerminalSlot } from '@pdmux/core';
import type { TerminalConnection, TerminalOpenTarget, TerminalSize } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalPane from '../src/components/TerminalPane.svelte';

const SESSION = 'c1a10000-0000-4000-8000-000000000001';
const NATIVE: TerminalSlot = { id: 's1', hostId: 'h1', kind: 'attach', backend: 'native', session: 'w2', sessionId: SESSION, intent: 'attach' };

/** jsdom has no layout and no ResizeObserver: the test says when the box changed. */
const observers: Array<() => void> = [];
const boxChanged = (): void => { for (const run of observers) run(); };
beforeEach(() => {
	observers.length = 0;
	vi.stubGlobal('ResizeObserver', class {
		constructor(private readonly callback: () => void) {}
		observe(): void { observers.push(this.callback); }
		disconnect(): void { const at = observers.indexOf(this.callback); if (at >= 0) observers.splice(at, 1); }
		unobserve(): void {}
	});
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.innerHTML = '';
});

/** A surface whose box holds `box.rows` rows; `fitHeld` keeps the rows it is given. */
function surface(box: { cols: number; rows: number }, held: number[]): () => TerminalSurface {
	return () => ({
		write: () => undefined,
		fit: () => ({ ...box }),
		fitHeld: (rows: number) => { held.push(rows); return { cols: box.cols, rows }; },
		focus: () => undefined,
		scrollPages: () => undefined,
		canScroll: () => false,
		readHistory: () => ({ lines: [], scrollback: false }),
		onScrollbackRequest: () => () => undefined,
		onGesture: () => () => undefined,
		onData: () => () => undefined,
		dispose: () => undefined,
	});
}

function host(size: TerminalSize | null = null) {
	const sent: string[] = [];
	let box: { cols: number; rows: number } | null = null;
	const session = new Set<(id: string) => void>();
	let opened = 0;
	return {
		sent,
		opened: () => opened,
		attached: () => { for (const listener of session) listener(SESSION); },
		adapter: {
			open: (target: TerminalOpenTarget): TerminalConnection & { claim: () => void } => {
				opened += 1;
				box = { cols: target.cols, rows: target.rows };
				sent.push(`open ${target.cols}x${target.rows}`);
				return {
					send: () => undefined,
					resize: (cols: number, rows: number) => {
						if (box && box.cols === cols && box.rows === rows) return;
						box = { cols, rows };
						sent.push(`resize ${cols}x${rows}`);
					},
					take: () => { sent.push('take'); },
					claim: () => { sent.push('claim'); },
					onSize: (listener: (value: TerminalSize | null) => void) => { listener(size); return () => undefined; },
					onData: () => () => undefined,
					onExit: () => () => undefined,
					onSession: (listener: (id: string) => void) => { session.add(listener); listener(SESSION); return () => session.delete(listener); },
					close: () => undefined,
				};
			},
		},
	};
}

it('[TC-PDUI-288] focus, the window coming back, a reattach and coming back into view send nothing', async () => {
	vi.spyOn(document, 'hasFocus').mockReturnValue(true);
	const native = host({ cols: 80, rows: 24, owner: true });
	const box = { cols: 80, rows: 24 };
	const { container, rerender } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: native.adapter, createSurface: surface(box, []), visible: true } });
	await vi.waitFor(() => expect(native.opened()).toBe(1));
	await vi.waitFor(() => expect(native.sent).toEqual(['open 80x24']));

	const input = document.createElement('textarea');
	container.querySelector('[data-pdmux-surface]')!.appendChild(input);
	input.focus();
	window.dispatchEvent(new Event('focus'));
	native.attached();
	await rerender({ visible: false });
	await rerender({ visible: true });
	boxChanged();
	expect(native.sent, 'looking at a pane is not a person taking its size').toEqual(['open 80x24']);

	// A real change of the box states itself, plainly.
	box.rows = 30;
	boxChanged();
	expect(native.sent).toEqual(['open 80x24', 'resize 80x30']);
});

it('[TC-PDUI-288] the control is drawn only for another screen\'s different size, and its press takes the size', async () => {
	for (const size of [null, { cols: 80, rows: 24, owner: true }, { cols: 80, rows: 24, owner: false }]) {
		const quiet = host(size);
		const { container } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: quiet.adapter, createSurface: surface({ cols: 80, rows: 24 }, []) } });
		await vi.waitFor(() => expect(quiet.opened()).toBe(1));
		await vi.waitFor(() => expect(quiet.sent).toContain('open 80x24'));
		expect(container.querySelector('[data-pdmux-size-take]'), `size ${JSON.stringify(size)}: no control`).toBeNull();
		cleanup();
	}

	const other = host({ cols: 180, rows: 48, owner: false });
	const { container } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: other.adapter, createSurface: surface({ cols: 80, rows: 24 }, []) } });
	const control = await vi.waitFor(() => {
		const found = container.querySelector<HTMLButtonElement>('[data-pdmux-size-take]');
		expect(found).not.toBeNull();
		return found!;
	});
	expect(control.getAttribute('aria-label')).toContain('180×48');
	expect(control.getAttribute('aria-label')).toContain('80×24');
	expect(other.sent).not.toContain('take');
	await fireEvent.click(control);
	expect(other.sent.filter((frame) => frame === 'take')).toEqual(['take']);
});

it('[TC-PDUI-291] a keyboard opening keeps the rows and sends no resize; a rotation and the browser\'s chrome refit', async () => {
	const native = host({ cols: 80, rows: 40, owner: true });
	const box = { cols: 80, rows: 40 };
	const held: number[] = [];
	const { container, rerender } = render(TerminalPane, { props: { slot: NATIVE, index: 0, hostName: 'alpha', adapter: native.adapter, createSurface: surface(box, held), keyboard: false } });
	await vi.waitFor(() => expect(native.sent).toEqual(['open 80x40']));
	let width = 390;
	Object.defineProperty(container.querySelector('[data-pdmux-surface]')!, 'clientWidth', { configurable: true, get: () => width });
	boxChanged();

	// The keyboard opens: the shell (and the pane's box) shrink to the half above it.
	await rerender({ keyboard: true });
	box.rows = 18;
	boxChanged();
	expect([...new Set(held)], 'held at the rows the box had with the keyboard closed').toEqual([40]);
	expect(native.sent, 'the keyboard opening sends no resize').toEqual(['open 80x40']);

	// It closes: the box is whole again, and nothing was resized either way.
	await rerender({ keyboard: false });
	box.rows = 40;
	boxChanged();
	expect(native.sent, 'the keyboard closing sends no resize').toEqual(['open 80x40']);

	// The browser's own chrome changes the height without a keyboard: that is a new box.
	box.rows = 36;
	boxChanged();
	expect(native.sent).toEqual(['open 80x40', 'resize 80x36']);

	// A rotation while the keyboard is open: a new width, so the held rows were another box's.
	await rerender({ keyboard: true });
	width = 700;
	box.cols = 160;
	box.rows = 14;
	boxChanged();
	expect(native.sent.at(-1), 'a rotated box fits as before').toBe('resize 160x14');
});
