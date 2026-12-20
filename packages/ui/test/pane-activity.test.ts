/**
 * A pane's title says what its session is doing.
 *
 * The agent judges; the package draws. These lock the drawing: a word for every tone (never
 * colour alone), the AI CLI's name, model, effort and time in the state, the waiting pane's
 * attention marker, and nothing at all when the agent said nothing.
 */
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { tick } from 'svelte';
import type { GridHost, TerminalLayout } from '@pdmux/core';
import type { TerminalAdapter, TerminalConnection } from '../src/adapters/terminal-adapter.js';
import type { TerminalSurface } from '../src/adapters/terminal-surface.js';
import korean from '../../../apps/web/src/lib/i18n/catalogs/app/ko.json';
import TerminalGrid from '../src/components/TerminalGrid.svelte';
import TerminalPane from '../src/components/TerminalPane.svelte';
import HostCard from '../src/components/HostCard.svelte';
import HostSidebar from '../src/components/HostSidebar.svelte';
import TerminalTargetPicker from '../src/components/TerminalTargetPicker.svelte';

afterEach(cleanup);

const surface: TerminalSurface = {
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

const adapter: TerminalAdapter = {
	open: (): TerminalConnection => ({
		send: () => undefined,
		resize: () => undefined,
		onData: () => () => undefined,
		onExit: () => () => undefined,
		close: () => undefined,
	}),
};

const words = korean.pdmux.pane.activity;
/** The four state words (2026-12): one per phase, the same in the pane head and every list. */
const phase = korean.pdmux.pane.phase;
const t = (key: string, fallback: string): string => {
	const [, group, leaf] = /^pdmux\.pane\.(activity|phase)\.(.+)$/.exec(key) ?? [];
	const table = (group === 'phase' ? phase : words) as Record<string, string>;
	return (leaf && table[leaf]) || fallback;
};
const SESSION = { id: 's1', hostId: 'h1', kind: 'attach' as const, session: 'main' };
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

async function mounted(props: Record<string, unknown>) {
	const view = render(TerminalPane, {
		props: { slot: SESSION, index: 0, hostName: 'alpha', adapter, createSurface: () => surface, t, ...props },
	});
	await tick();
	return view;
}

const chip = (container: HTMLElement): HTMLElement | null => container.querySelector('.pdmux-pane-activity');

describe('[TC-PDAUTO-011] a pane title says what its session is doing', () => {
	it('names the AI CLI, its model, effort and minutes in the state, and words every tone', async () => {
		const view = await mounted({ activity: { state: 'busy', source: 'hook', profile: 'claude', since: nowSeconds() - 190, model: 'Opus 5.5', effort: 'xhigh' } });
		const working = chip(view.container);
		expect(working?.dataset.pdmuxActivity).toBe('working');
		expect(working?.textContent).toContain(phase.working);
		expect(working?.textContent).toContain('Claude · Opus 5.5 · xhigh · ' + words.minutes.replace('{n}', '3'));
		expect(working?.getAttribute('aria-label')).toBe(`${phase.working} · Claude · Opus 5.5 · xhigh · ${words.minutes.replace('{n}', '3')}`);
		expect(working?.querySelector('svg')).not.toBeNull();
		await view.rerender({ activity: { state: 'program', program: 'vim' } });
		expect(chip(view.container)?.textContent).toContain(phase.idle);
		expect(chip(view.container)?.textContent).toContain('vim');
		await view.rerender({ activity: { state: 'shell' } });
		expect(chip(view.container)?.dataset.pdmuxActivity).toBe('free');
		expect(chip(view.container)?.textContent?.trim()).toBe(phase.idle);
	});

	it('marks a waiting pane for attention, and says when the state was read off the screen', async () => {
		const view = await mounted({ activity: { state: 'waiting', source: 'screen', profile: 'codex' } });
		const pane = view.container.querySelector('[data-pdmux-pane]') as HTMLElement;
		expect(pane.dataset.pdmuxAttention).toBe('true');
		expect(chip(view.container)?.textContent).toContain(phase.needs);
		expect(chip(view.container)?.getAttribute('title')).toContain(words.fromScreen);
		await view.rerender({ activity: { state: 'idle', source: 'hook', profile: 'codex' } });
		expect(pane.dataset.pdmuxAttention).toBeUndefined();
		expect(chip(view.container)?.getAttribute('title')).not.toContain(words.fromScreen);
	});

	it('shows nothing when the agent did not say, or named nothing it could show', async () => {
		const view = await mounted({});
		expect(chip(view.container)).toBeNull();
		await view.rerender({ activity: { state: 'unknown' } });
		expect(chip(view.container)).toBeNull();
	});

	it.each([['3 minutes behind', 180], ['3 minutes ahead', -180]])('[TC-PDAUTO-556] tells how long by the clock of the host, %s', async (_name, behind) => {
		const reportedAt = nowSeconds() - behind;
		const sessions = [{ backend: 'tmux' as const, tmuxId: '$1', name: 'work', activity: { state: 'waiting', profile: 'claude', since: reportedAt - 480 } }];
		const hosts = [{ id: 'h1', name: 'alpha', online: true, reportedAt, sessions }];
		const eight = words.minutes.replace('{n}', '8');
		const layout = { mode: 'tab', page: 0, slots: [{ id: 'a', hostId: 'h1', kind: 'attach', session: 'work', tmuxId: '$1' }] } as TerminalLayout;
		const grid = render(TerminalGrid, { props: { layout, hosts, adapter, createSurface: () => surface, t } });
		await tick();
		expect(chip(grid.container)?.getAttribute('aria-label')).toContain(eight);
		const picker = render(TerminalTargetPicker, { props: { hosts, t } });
		await tick();
		expect(picker.container.querySelector('.pdmux-pick-activity')?.getAttribute('title')).toContain(eight);
	});

	it('takes the activity of the session each grid pane shows', async () => {
		const layout: TerminalLayout = { mode: 'split2', page: 0, slots: [
			{ id: 'a', hostId: 'h1', kind: 'attach', session: 'work', tmuxId: '$1' },
			{ id: 'b', hostId: 'h1', kind: 'attach', session: 'spare', tmuxId: '$2' },
		] } as TerminalLayout;
		const hosts: GridHost[] = [{ id: 'h1', name: 'alpha', online: true, sessions: [
			{ backend: 'tmux', tmuxId: '$1', name: 'work', activity: { state: 'waiting', profile: 'claude' } },
			{ backend: 'tmux', tmuxId: '$2', name: 'spare', activity: { state: 'shell' } },
		] }];
		const view = render(TerminalGrid, { props: { layout, hosts, adapter, createSurface: () => surface, t } });
		await tick();
		const tones = [...view.container.querySelectorAll('[data-pdmux-pane]')].map((pane) => (pane.querySelector('.pdmux-pane-activity') as HTMLElement | null)?.dataset.pdmuxActivity);
		expect(tones).toEqual(['attention', 'free']);
	});
});

describe('[TC-PDAUTO-021] a host card says what its sessions are doing', () => {
	const cardWords = korean.pdmux.card.activity;
	const cardT = (key: string, fallback: string): string => {
		const leaf = key.startsWith('pdmux.card.activity.') ? (cardWords as Record<string, string>)[key.slice('pdmux.card.activity.'.length)] : undefined;
		return leaf ?? fallback;
	};

	it('counts who waits, who works and what is free, in that order, folded or not', async () => {
		const view = render(HostCard, { props: { host: { id: 'h1', name: 'alpha' }, activity: { attention: 1, working: 2, free: 3 }, collapsed: true, onToggleCollapse: () => undefined, t: cardT } });
		await tick();
		const parts = [...view.container.querySelectorAll('[data-pdmux-card-activity] [data-pdmux-activity]')] as HTMLElement[];
		expect(parts.map((part) => part.dataset.pdmuxActivity)).toEqual(['attention', 'working', 'free']);
		expect(parts.map((part) => part.textContent?.trim())).toEqual([
			cardWords.attention.replace('{n}', '1'),
			cardWords.working.replace('{n}', '2'),
			cardWords.free.replace('{n}', '3'),
		]);
		for (const part of parts) expect(part.querySelector('svg')).not.toBeNull();
	});

	it('leaves out what is zero, and draws nothing for no report or all zero', async () => {
		const view = render(HostCard, { props: { host: { id: 'h1', name: 'alpha' }, activity: { attention: 0, working: 1, free: 0 }, t: cardT } });
		await tick();
		expect([...view.container.querySelectorAll('[data-pdmux-card-activity] [data-pdmux-activity]')].map((part) => (part as HTMLElement).dataset.pdmuxActivity)).toEqual(['working']);
		await view.rerender({ activity: { attention: 0, working: 0, free: 0 } });
		expect(view.container.querySelector('[data-pdmux-card-activity]')).toBeNull();
		await view.rerender({ activity: null });
		expect(view.container.querySelector('[data-pdmux-card-activity]')).toBeNull();
	});

	it('takes each card its counts through the sidebar', async () => {
		const view = render(HostSidebar, { props: { cards: [
			{ host: { id: 'h1', name: 'alpha' }, activity: { attention: 1, working: 0, free: 0 } },
			{ host: { id: 'h2', name: 'beta' } },
		], t: cardT } });
		await tick();
		expect(view.container.querySelectorAll('[data-pdmux-card-activity]')).toHaveLength(1);
		expect(view.container.querySelector('[data-pdmux-card-activity]')?.textContent).toContain(cardWords.attention.replace('{n}', '1'));
	});
});

describe('[TC-PDAUTO-012] the target picker says what each session is doing and finds the free ones', () => {
	const pickerWords = korean.pdmux.picker;
	const pickerT = (key: string, fallback: string): string => {
		if (key.startsWith('pdmux.picker.')) return (pickerWords as Record<string, string>)[key.slice('pdmux.picker.'.length)] ?? fallback;
		return t(key, fallback);
	};
	const HOST = { id: 'h1', name: 'alpha', online: true, sessions: [
		{ name: 'work', backend: 'tmux' as const, activity: { state: 'busy' as const, profile: 'claude' } },
		{ name: 'spare', backend: 'tmux' as const, activity: { state: 'shell' as const } },
		{ name: 'editor', backend: 'tmux' as const, activity: { state: 'program' as const, program: 'vim' } },
	] };

	it('words each session as the pane title does, and filters to the empty shells', async () => {
		const view = render(TerminalTargetPicker, { props: { hosts: [HOST], t: pickerT } });
		await tick();
		const rows = (): HTMLElement[] => [...view.container.querySelectorAll('[data-pdmux-session]')] as HTMLElement[];
		expect(rows().map((row) => row.dataset.pdmuxSession)).toEqual(['work', 'spare', 'editor']);
		expect(rows().map((row) => (row.querySelector('[data-pdmux-activity]') as HTMLElement | null)?.textContent?.trim())).toEqual([
			`${phase.working} · Claude`,
			phase.idle,
			`${phase.idle} · vim`,
		]);
		const toggle = view.container.querySelector('[data-pdmux-filter="free"]') as HTMLButtonElement;
		expect(toggle.textContent?.trim()).toBe(pickerWords.freeOnly);
		expect(toggle.getAttribute('aria-pressed')).toBe('false');
		await fireEvent.click(toggle);
		expect(toggle.getAttribute('aria-pressed')).toBe('true');
		expect(rows().map((row) => row.dataset.pdmuxSession)).toEqual(['spare']);
	});

	it('says every session is busy rather than that there are none, and offers no filter without a report', async () => {
		const busy = { ...HOST, sessions: HOST.sessions.filter((session) => session.name !== 'spare') };
		const view = render(TerminalTargetPicker, { props: { hosts: [busy], t: pickerT } });
		await tick();
		await fireEvent.click(view.container.querySelector('[data-pdmux-filter="free"]') as HTMLButtonElement);
		const empty = view.container.querySelector('[data-pdmux-empty]') as HTMLElement;
		expect(empty.dataset.pdmuxEmpty).toBe('free');
		expect(empty.textContent?.trim()).toBe(pickerWords.noFree);
		cleanup();
		const silent = render(TerminalTargetPicker, { props: { hosts: [{ ...HOST, sessions: HOST.sessions.map(({ activity: _activity, ...rest }) => rest) }], t: pickerT } });
		await tick();
		expect(silent.container.querySelector('[data-pdmux-filter="free"]')).toBeNull();
		expect(silent.container.querySelectorAll('[data-pdmux-session]')).toHaveLength(3);
		expect(silent.container.querySelector('[data-pdmux-activity]')).toBeNull();
	});
});
