/** A mouse report that is no text has its own way from the terminal to the transport, past the same refusal as typing. */
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { TerminalAdapter, TerminalMouse } from '../src/adapters/terminal-adapter.js';
import { parseMouseReport, type TerminalSurface } from '../src/adapters/terminal-surface.js';
import TerminalPane from '../src/components/TerminalPane.svelte';

afterEach(cleanup);

const click: TerminalMouse = { button: 0, x: 223, y: 5 };

async function mounted(readOnly: boolean, takes: boolean) {
	const listeners = new Set<(report: TerminalMouse) => void>();
	const sent: string[] = [];
	const reports: TerminalMouse[] = [];
	const surface: TerminalSurface = {
		write: () => undefined,
		fit: () => ({ cols: 230, rows: 40 }),
		focus: () => undefined,
		scrollPages: () => undefined,
		canScroll: () => false,
		readHistory: () => ({ lines: [], scrollback: false }),
		onScrollbackRequest: () => () => undefined,
		onGesture: () => () => undefined,
		onData: () => () => undefined,
		onMouse: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => undefined,
	};
	const adapter: TerminalAdapter = {
		open: () => ({
			send: (data) => void sent.push(data),
			...(takes ? { mouse: (report: TerminalMouse) => void reports.push(report) } : {}),
			resize: () => undefined,
			onData: () => () => undefined,
			onExit: () => () => undefined,
			close: () => undefined,
		}),
	};
	const view = render(TerminalPane, {
		props: {
			slot: { id: 's1', hostId: 'h1', kind: 'attach' as const, session: 'main' }, index: 0, hostName: 'alpha', adapter,
			createSurface: () => surface, focused: true, solo: true, readOnly, t: (_key: string, fallback: string): string => fallback,
		},
	});
	for (let attempt = 0; attempt < 100 && listeners.size === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 2));
	expect(listeners.size).toBe(1);
	return { view, listeners, sent, reports, click: () => { for (const listener of listeners) listener(click); } };
}

describe('[TC-PDTERM-280] a pane hands on a mouse report that is no text', () => {
	it('[TC-PDTERM-280] goes to the transport as a report, and the pane lets go of the terminal when it closes', async () => {
		const at = await mounted(false, true);
		at.click();
		expect([at.reports, at.sent]).toEqual([[click], []]);
		at.view.unmount();
		expect(at.listeners.size).toBe(0);
	});

	it('[TC-PDTERM-280] is refused where typing is refused', async () => {
		const at = await mounted(true, true);
		at.click();
		expect([at.reports, at.sent]).toEqual([[], []]);
	});

	it('[TC-PDTERM-282] is dropped by a transport that has no frame for it, not sent as text', async () => {
		const at = await mounted(false, false);
		at.click();
		expect([at.reports, at.sent]).toEqual([[], []]);
	});
});

describe('[TC-PDTERM-280] reading a report in the older encoding', () => {
	it.each([
		['the first cell', '\u001b[M !!', { button: 0, x: 1, y: 1 }],
		['the last cell', '\u001b[M \u00ff\u00ff', { button: 0, x: 223, y: 223 }],
		['the wheel', '\u001b[M`\u0080%', { button: 64, x: 96, y: 5 }],
	])('[TC-PDTERM-280] %s', (_name, data, report) => {
		expect(parseMouseReport(data)).toEqual(report);
	});

	it.each(['', '\u001b[M !', '\u001b[M !!!', '\u001b[<0;1;1M', '\u001b[M  !', '\u001b[M \u0100!', '\u001b[M\u001f!!'])('[TC-PDTERM-280] nothing else is one: %j', (data) => {
		expect(parseMouseReport(data)).toBeNull();
	});
});
