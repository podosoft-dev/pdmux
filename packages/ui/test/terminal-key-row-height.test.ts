/**
 * The grid tells its app how tall the key row on screen is, and that it is gone (issue #92).
 *
 * An app floats toasts over the bottom edge, where the row is, and only the package knows when the
 * row is drawn. jsdom lays nothing out, so the row's height is a number this test owns; the real
 * height against a real toast is measured in `tests/ui/pdmux-toast-key-row.mobile.spec.ts`.
 */
import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TerminalLayout, type TerminalSlot, defaultLayout } from '@pdmux/core';
import { EchoTerminalAdapter } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalGrid from '../src/components/TerminalGrid.svelte';

let rowHeight = 53;
const observers = new Set<() => void>();

beforeEach(() => {
	rowHeight = 53;
	observers.clear();
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
		return new DOMRect(0, 0, 390, this.hasAttribute('data-pdmux-keys') ? rowHeight : 700);
	});
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(private readonly callback: () => void) {}
			observe(): void {
				observers.add(this.callback);
			}
			unobserve(): void {}
			disconnect(): void {
				observers.delete(this.callback);
			}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const surface = (): TerminalSurface => ({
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
});

const SLOTS: TerminalSlot[] = ['a', 'b'].map((id) => ({ id, hostId: 'h1', kind: 'attach', session: id }));

async function grid() {
	const told: number[] = [];
	const props = (layout: Partial<TerminalLayout>, over: Record<string, unknown> = {}) => ({
		layout: { ...defaultLayout(), mode: 'tab' as const, slots: SLOTS, focusId: 'a', ...layout },
		hosts: [{ id: 'h1', name: 'h1', online: true }],
		adapter: new EchoTerminalAdapter(),
		createSurface: surface,
		keyBar: true,
		onScreen: true,
		sweepMs: 0,
		onKeyRow: (height: number) => told.push(height),
		...over,
	});
	const view = render(TerminalGrid, { props: props({}) });
	await tick();
	const show = async (layout: Partial<TerminalLayout>, over: Record<string, unknown> = {}): Promise<void> => {
		await view.rerender(props(layout, over));
		await tick();
	};
	const rowOn = (): (string | null | undefined)[] =>
		[...view.container.querySelectorAll('[data-pdmux-keys]')].map((row) => row.closest('[data-pdmux-pane]')?.getAttribute('data-pdmux-pane'));
	return { told, show, rowOn, unmount: view.unmount };
}

describe('[TC-PDWEB-494] the grid reports the height of the key row on screen', () => {
	it('reports the drawn height, and again when it changes', async () => {
		const { told } = await grid();
		expect(told.at(-1)).toBe(53);
		rowHeight = 61;
		for (const notify of observers) notify();
		expect(told.at(-1)).toBe(61);
	});

	it('reports 0 when a split, another view or a missing finger takes the row away, and the height when it is back', async () => {
		const { told, show, rowOn } = await grid();
		for (const [name, layout, over] of [
			['split', { mode: 'split4' }, {}],
			['another view', {}, { onScreen: false }],
			['a mouse', {}, { keyBar: false }],
		] as const) {
			await show(layout, over);
			expect(rowOn(), name).toEqual([]);
			expect(told.at(-1), name).toBe(0);
			await show({});
			expect(told.at(-1), `after ${name}`).toBe(53);
		}
	});

	it('reports 0 when the pane is closed and when the grid goes', async () => {
		const closed = await grid();
		await closed.show({ slots: [], focusId: null });
		expect(closed.told.at(-1)).toBe(0);
		const gone = await grid();
		gone.unmount();
		expect(gone.told.at(-1)).toBe(0);
	});

	it('keeps the height when one pane gives its place to another, in both directions', async () => {
		const { told, show, rowOn } = await grid();
		for (const [page, id] of [[1, 'b'], [0, 'a'], [1, 'b']] as const) {
			await show({ page, focusId: id });
			expect(rowOn(), `page ${page}`).toEqual([id]);
			expect(told.at(-1), `page ${page}`).toBe(53);
		}
	});
});
