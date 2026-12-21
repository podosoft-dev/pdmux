/**
 * Card surface: what each widget renders, and what it calls back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentRows, cardPrefs, historySeries, serviceOptions } from '@pdmux/core';
import CardSettingsPopover from '../src/components/CardSettingsPopover.svelte';
import HostCard from '../src/components/HostCard.svelte';
import HostSidebar from '../src/components/HostSidebar.svelte';
import MetricSparkline from '../src/components/MetricSparkline.svelte';
import ResourceRow from '../src/components/ResourceRow.svelte';
import ServiceLauncher from '../src/components/ServiceLauncher.svelte';
import UsageGaugeRow from '../src/components/UsageGaugeRow.svelte';

afterEach(cleanup);

const NOW = 1_800_000_000_000;

const AGENTS = agentRows(
	[
		{
			provider: 'claude',
			processes: 3,
			ts: NOW / 1000 - 60,
			windows: [
				{ key: 'session', label: '5h', usedPct: 18, remainingPct: 82 },
				{ key: 'weekly', label: '7d', usedPct: 45, remainingPct: 55 },
			],
		},
		{ provider: 'codex', processes: 1, ts: NOW / 1000, windows: [{ key: 'weekly', remainingPct: 15 }] },
	],
	['claude', 'codex'],
	NOW,
);

/**
 * Is the reachability dot FILLED, or a ring?
 *
 * The three states are one dot in three conditions — filled (reachable), a ring (asked, no
 * answer), a ring the stylesheet dashes (nobody is asking). Reading the fill here rather than
 * the colour is deliberate: the colour was the ONLY channel when this was a disc, and a test
 * that reads the hue would pass just as happily if all three states drew the identical shape —
 * which is the failure being guarded against. The dash is CSS, so the browser spec checks it.
 */
function filledDot(dot: Element | null | undefined): boolean {
	return [...(dot?.querySelectorAll('circle') ?? [])].some((circle) => circle.getAttribute('fill') === 'currentColor');
}

const SERVICES = serviceOptions([
	{ id: 'api', label: 'api', url: 'https://api.test', status: 'down' },
	{ id: 'web', label: 'web', url: 'https://web.test', status: 'up' },
]);

describe('[TC-PDUI-001] a host card renders only the widgets its preferences allow', () => {
	it('hides service links by default and calls back for settings', () => {
		const onOpenSettings = vi.fn();
		const { container } = render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'online' },
				agents: AGENTS,
				resources: { cpuPct: 91, memPct: 47, diskPct: 80, memHint: '7.0Gi/15Gi' },
				services: SERVICES,
				now: NOW / 1000,
				onOpenSettings,
			},
		});
		expect(container.querySelector('[data-pdmux-name]')?.textContent).toBe('alpha');
		for (const widget of ['agents', 'resources']) {
			expect(container.querySelector(`[data-pdmux-widget="${widget}"]`)).not.toBeNull();
		}
		expect(container.querySelector('[data-pdmux-widget="links"]')).toBeNull();
		// The busy/idle chip is still gone: it only restated the agent count in colour.
		expect(container.querySelector('.pdmux-badge')).toBeNull();
		// Reachability is drawn for a running host too — a card with no mark at all cannot be
		// told from one whose mark failed to render.
		const dot = container.querySelector('.pdmux-state-dot');
		expect(dot?.getAttribute('data-pdmux-reach')).toBe('online');
		// A FILLED dot. The fill is the whole difference from `offline`'s ring, so an
		// assertion on the state attribute alone would not have seen the two states render
		// the same picture.
		expect(filledDot(dot)).toBe(true);
		fireEvent.click(container.querySelector('.pdmux-cog') as HTMLElement);
		expect(onOpenSettings).toHaveBeenCalledWith('h1', expect.anything());
	});


	it('[TC-PDUI-177] hides a widget the preferences switch off, and marks a stopped host', () => {
		const prefs = { ...cardPrefs({}, 'h1'), resources: false, links: true };
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha', state: 'offline' }, agents: AGENTS, prefs, services: SERVICES },
		});
		expect(container.querySelector('[data-pdmux-widget="resources"]')).toBeNull();
		expect(container.querySelector('[data-pdmux-widget="agents"]')).not.toBeNull();
		const dot = container.querySelector('.pdmux-state-dot');
		expect(dot?.getAttribute('data-pdmux-reach')).toBe('offline');
		// ⚠ NEVER COLOUR ALONE. The state name has to survive for a reader who cannot
		// separate the hues — that is the whole reason the word chip was kept when the
		// busy/idle one was dropped.
		expect(dot?.getAttribute('aria-label')).toBe('stopped');
		expect(dot?.getAttribute('title')).toBe('stopped');
		// ⚠ AND NOT THE SAME PICTURE AS `online`. The colour swap is the accent; the dot is a
		// RING, which is what stays legible in greyscale and at a glance.
		expect(filledDot(dot)).toBe(false);
		// Offline means every URL on the host is dead, so the launcher is disabled.
		expect((container.querySelector('.pdmux-launcher select') as HTMLSelectElement).disabled).toBe(true);
	});

	it('[TC-PDUI-213] folds a card to its header, keeps what it must, and can be unfolded', () => {
		const onToggleCollapse = vi.fn();
		const host = { id: 'h1', name: 'alpha' };
		const update = { kind: 'urgent' as const, label: 'update agent' };
		const props = {
			host: { ...host, update },
			agents: AGENTS,
			services: SERVICES,
			onToggleCollapse,
			onUpdateAgent: vi.fn(),
		};

		const open = render(HostCard, { props });
		const fold = open.container.querySelector('[data-pdmux-fold]') as HTMLElement;
		// Open cards say so too — a chevron with no state is a chevron nobody trusts.
		expect(fold.getAttribute('aria-expanded')).toBe('true');
		expect(fold.getAttribute('aria-label')).toBe('collapse card');
		expect(open.container.querySelector('[data-pdmux-collapsed]')?.getAttribute('data-pdmux-collapsed')).toBe(
			'false',
		);
		fireEvent.click(fold);
		expect(onToggleCollapse).toHaveBeenCalledWith('h1');
		cleanup();

		const { container } = render(HostCard, { props: { ...props, collapsed: true } });
		expect(container.querySelector('[data-pdmux-host]')?.getAttribute('data-pdmux-collapsed')).toBe('true');
		for (const widget of ['agents', 'resources', 'links']) {
			expect(container.querySelector(`[data-pdmux-widget="${widget}"]`)).toBeNull();
		}
		// ⚠ THE HEADER IS STILL A HEADER. Folding must not cost the identity or the way
		// back out — a card that hides its own chevron is a card that never reopens.
		expect(container.querySelector('[data-pdmux-name]')?.textContent).toBe('alpha');
		expect(container.querySelector('.pdmux-state-dot')).not.toBeNull();
		expect(container.querySelector('.pdmux-cog')).not.toBeNull();
		const folded = container.querySelector('[data-pdmux-fold]') as HTMLElement;
		expect(folded.getAttribute('aria-expanded')).toBe('false');
		expect(folded.getAttribute('aria-label')).toBe('expand card');
		// ⚠ AND THE UPDATE ROW SURVIVES. Decluttering must not mute the only notice that
		// asks for an action — a rarely-watched host is the one whose agent goes stale.
		expect(container.querySelector('[data-pdmux-widget="update"]')).not.toBeNull();
	});

	it('[TC-PDUI-213] never folds a card that has no way back', () => {
		// A saved fold outlives a consumer that stopped passing the callback. Drawing the
		// header alone then would strand the card with nothing on screen to explain it.
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha' }, agents: AGENTS, services: SERVICES, collapsed: true },
		});
		expect(container.querySelector('[data-pdmux-fold]')).toBeNull();
		expect(container.querySelector('[data-pdmux-host]')?.getAttribute('data-pdmux-collapsed')).toBe('false');
		expect(container.querySelector('[data-pdmux-widget="agents"]')).not.toBeNull();
	});


/**
 * The mark that says an agent is behind — the one place a person looking at the
 * sidebar all day learns a release happened.
 *
 * ⚠ THESE USED TO SIT UNDER `[TC-PDUI-001]`, WHICH IS ABOUT PREFERENCES. The row is
 * not preference-driven, so the declaration that was counting them said nothing about
 * what they measure — the drift the matrix exists to catch, hiding inside a tag that
 * made the gate pass.
 */
describe('[TC-PDUI-202] a host card says when its agent has somewhere to go', () => {
	/**
	 * ⚠ THE ABSENCE IS THE ASSERTION. A row that always rendered would be the deleted
	 * busy/idle chip returning by the front door — the whole reason that chip went is
	 * that it spent card height restating something already on screen. A fleet with
	 * nothing to update must pay nothing.
	 */
	it('says nothing about the agent when there is nothing to say', () => {
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha', state: 'online' }, agents: AGENTS, services: SERVICES },
		});
		expect(container.querySelector('[data-pdmux-update]')).toBeNull();
		// And it is still not the class that test above forbids.
		expect(container.querySelector('.pdmux-badge')).toBeNull();
	});

	it('offers an update as a word, not as a colour, and hands back the anchor', () => {
		const onUpdateAgent = vi.fn();
		const { container } = render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'online', update: { kind: 'offer', label: 'Update available — 0.1.7' } },
				agents: AGENTS,
				services: SERVICES,
				onUpdateAgent,
			},
		});

		const control = container.querySelector('button.pdmux-card-update');
		expect(control).not.toBeNull();
		// The state travels in the accessible name as well as the visible text, so the
		// card still works in greyscale and to a screen reader — the rule the
		// reachability mark survived by and the chip did not.
		expect(control?.getAttribute('aria-label')).toBe('Update available — 0.1.7');
		expect(control?.getAttribute('title')).toBe('Update available — 0.1.7');
		expect(control?.textContent).toContain('0.1.7');
		// Without a `short` word the badge says the whole line; that is the fallback, not the look.

		fireEvent.click(control as HTMLElement);
		expect(onUpdateAgent).toHaveBeenCalledWith('h1', expect.anything());
	});

	/**
	 * The `onAddHost` law: a control that leads to a 403 is worse than no control. A
	 * member who cannot update anything is shown nothing to press.
	 */
	it('draws no control when the caller cannot act', () => {
		const { container } = render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'online', update: { kind: 'offer', label: 'Update available — 0.1.7' } },
				agents: AGENTS,
				services: SERVICES,
			},
		});
		expect(container.querySelector('[data-pdmux-update]')).toBeNull();
	});

	/**
	 * ⚠ NOT A DISABLED BUTTON. "Disabled" is a promise the DOM can be talked out of —
	 * by a stray `removeAttribute`, by a library, by a future refactor. A readout that
	 * is not a button cannot be pressed twice because there is nothing to press.
	 */
	it('reports a job in flight without offering a second one', () => {
		const onUpdateAgent = vi.fn();
		const { container } = render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'online', update: { kind: 'busy', label: 'Updating — restarting' } },
				agents: AGENTS,
				services: SERVICES,
				onUpdateAgent,
			},
		});

		const mark = container.querySelector('[data-pdmux-update="busy"]');
		expect(mark).not.toBeNull();
		expect(container.querySelector('button.pdmux-card-update')).toBeNull();
		expect(mark?.getAttribute('role')).toBe('img');
		// No percentage: `updateProgressPct` only counts while downloading and pins to
		// 100 for the rest, so a number here would sit frozen where nobody watches it.
		expect(mark?.textContent).not.toMatch(/%/);
	});

	/**
	 * ⚠ THREE SHAPES, NOT ONE SHAPE IN THREE COLOURS. This is the assertion that fails
	 * when somebody "simplifies" the icons — the same guard `filledDot` gives the
	 * reachability mark, and the reason that mark survived while the chip did not.
	 * `urgent` is not a red `offer`: outdated is advisory, incompatible means the host
	 * already cannot talk to this server.
	 */
	it('draws a different silhouette for each kind', () => {
		const paths = (kind: 'offer' | 'urgent' | 'busy'): string => {
			const { container } = render(HostCard, {
				props: {
					host: { id: 'h1', name: 'alpha', state: 'online', update: { kind, label: `mark ${kind}` } },
					agents: AGENTS,
					services: SERVICES,
					onUpdateAgent: vi.fn(),
				},
			});
			return [...(container.querySelector('[data-pdmux-update]')?.querySelectorAll('path') ?? [])]
				.map((path) => path.getAttribute('d'))
				.join('|');
		};

		const drawings = new Set([paths('offer'), paths('urgent'), paths('busy')]);
		expect(drawings.size).toBe(3);
	});
});

/**
 * ⚠ THE SHAPE IS THE CHANNEL, NOT THE COLOUR — and `unknown` is the case that proves
 * it. A disabled host is one nobody is asking; collapsing it into `offline` reports a
 * switched-off machine as a broken one, and a reader who cannot separate the hues gets
 * nothing at all from a colour swap.
 *
 * Declared against `[TC-PDUI-176]`/`[TC-PDUI-177]` in the matrix all along. They sat
 * under `[TC-PDUI-001]`, which is about preferences, so the tag that answered for them
 * described something else — and the matrix's own claim that this file covers them was
 * not true of any tag in it.
 */
describe('[TC-PDVM-027] a host card says what its machine is doing, and only when there is something to say', () => {
	it('draws nothing for a host without a machine or with a running one', () => {
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha', state: 'online', power: null }, agents: AGENTS, services: SERVICES },
		});
		expect(container.querySelector('[data-pdmux-power]')).toBeNull();
	});

	it('says asleep as a word with its accessible name, draws no control, and survives a fold', () => {
		const { container } = render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'offline', power: { kind: 'asleep', label: 'Asleep' } },
				agents: AGENTS,
				services: SERVICES,
				collapsed: true,
			},
		});
		const row = container.querySelector('[data-pdmux-power="asleep"]');
		expect(row).not.toBeNull();
		expect(row?.getAttribute('aria-label')).toBe('Asleep');
		expect(row?.textContent).toContain('Asleep');
		// Waking happens in the pane; the card only says it.
		expect(row?.querySelector('button')).toBeNull();
		expect(row?.tagName).not.toBe('BUTTON');
	});
});

describe('[TC-PDUI-177] a card says reachability with a picture, not only a colour', () => {
	it('keeps disabled distinct from unreachable', () => {
		// `unknown` is a disabled host — nobody is asking it anything. Collapsing it into
		// `offline` would report a switched-off machine as a broken one.
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha', state: 'unknown' }, agents: AGENTS, services: SERVICES },
		});
		const dot = container.querySelector('.pdmux-state-dot');
		expect(dot?.getAttribute('data-pdmux-reach')).toBe('unknown');
		expect(dot?.getAttribute('aria-label')).toBe('unknown');
		// Not the filled dot of a host that answers: nobody is asking this one. The stylesheet
		// dashes its ring, which is what keeps it apart from `offline`'s solid ring — and the
		// browser spec, not this one, is where the dashing itself is checked (jsdom loads no CSS).
		expect(filledDot(dot)).toBe(false);
	});

});

describe('[TC-PDUI-176] a long host name stays on one line and stays readable', () => {
	it('keeps a long host name on one line and reachable in full', () => {
		// The header had no rule for the name at all: a multi-word label wrapped and grew
		// the card, and one long unbroken token overflowed it (a flex item defaults to
		// `min-width: auto`, so the span would not shrink).
		const name = 'ip-10-0-12-233.ap-northeast-2.compute.internal';
		const { container } = render(HostCard, { props: { host: { id: 'h1', name, state: 'online' } } });
		const label = container.querySelector('[data-pdmux-name]') as HTMLElement;
		// Truncation hides the text, so the full value must stay somewhere reachable.
		expect(label.getAttribute('title')).toBe(name);
		expect(label.textContent).toBe(name);
	});
});
});

describe('[TC-PDUI-002] a gauge row draws remaining budget and omits unreported windows', () => {
	it('renders one gauge per reported window and flags the low one', () => {
		const { container } = render(UsageGaugeRow, { props: { row: AGENTS[0]!, windowLabels: { session: '5h' } } });
		const windows = [...container.querySelectorAll('[data-pdmux-window]')].map((n) =>
			n.getAttribute('data-pdmux-window'),
		);
		expect(windows).toEqual(['session', 'weekly']);
		expect(container.querySelector('.pdmux-agent-count')?.textContent).toBe('3');
		expect(container.querySelector('[data-pdmux-window="session"] .pdmux-fill')?.getAttribute('width')).toBe('82.00');

		const codex = render(UsageGaugeRow, { props: { row: AGENTS[1]! } });
		// The provider reports one window only — an empty second gauge would promise
		// data that will never arrive.
		expect(codex.container.querySelectorAll('[data-pdmux-window]')).toHaveLength(1);
		expect(codex.container.querySelector('.pdmux-fill')?.classList.contains('pdmux-low')).toBe(true);
	});

	it('says so when nothing was reported, and dims a stale snapshot', () => {
		const none = agentRows([], ['claude'], NOW)[0]!;
		const { container } = render(UsageGaugeRow, { props: { row: none } });
		expect(container.querySelector('[data-pdmux-empty="usage"]')?.textContent).toContain('no budget');
		expect(container.querySelector('.pdmux-gauge')).toBeNull();

		const stale = agentRows(
			[{ provider: 'claude', processes: 1, ts: NOW / 1000 - 3 * 3600, windows: [{ key: 'weekly', remainingPct: 40 }] }],
			['claude'],
			NOW,
		)[0]!;
		const dim = render(UsageGaugeRow, { props: { row: stale } });
		expect(dim.container.querySelector('.pdmux-row')?.classList.contains('pdmux-stale')).toBe(true);
	});
});

describe('[TC-PDWEB-551] an account whose limits have all reset is said to be full, and since when', () => {
	const drawn = (usage: object, props: object = {}) =>
		render(UsageGaugeRow, { props: { row: agentRows([{ provider: 'codex', processes: 0, windows: [], ts: NOW / 1000 - 90 * 3600, ...usage }], ['codex'], NOW)[0]!, ...props } }).container;
	const words = (container: HTMLElement) => container.querySelector('[data-pdmux-usage-reset]')?.textContent?.replace(/\s+/g, ' ').trim();
	const ago = (seconds: number) => words(drawn({ resetAt: NOW / 1000 - seconds }));

	it('[TC-PDWEB-551] in words, with no gauge, no colour to act on and no hint to turn reporting on', () => {
		const hint = createRawSnippet(() => ({ render: () => '<i>hint</i>' }));
		const row = drawn({ processes: 1, resetAt: NOW / 1000 - 50 * 3600 }, { emptyHint: hint });
		expect(words(row)).toBe('all limits reset 2d ago 100% left');
		for (const not of ['.pdmux-gauge', '.pdmux-low', '[data-pdmux-empty]', '[data-pdmux-usage-hint]']) expect(row.querySelector(not)).toBeNull();
	});

	it('[TC-PDWEB-551] says when in minutes, hours or days', () => {
		expect([10, 300, 3600, 47 * 3600, 48 * 3600, 29 * 86_400].map(ago)).toEqual([
			'all limits reset just now 100% left',
			...['5m', '1h', '47h', '2d', '29d'].map((age) => `all limits reset ${age} ago 100% left`),
		]);
	});

	it('[TC-PDWEB-551] speaks the language of the app around it', () => {
		const theirs: Record<string, string> = { 'pdmux.usage.left': 'LEFT', 'pdmux.usage.resetAgo': 'SINCE {age} ALL RESET', 'pdmux.usage.days': '{n} DAYS' };
		expect(words(drawn({ resetAt: NOW / 1000 - 50 * 3600 }, { t: (key: string, fallback: string) => theirs[key] ?? fallback }))).toBe('SINCE 2 DAYS ALL RESET 100% LEFT');
	});

	it('[TC-PDWEB-551] and says what it said before where nobody read the limits or the reset is still to come', () => {
		for (const usage of [{}, { resetAt: NOW / 1000 + 60 }]) {
			const row = drawn(usage);
			expect(words(row)).toBeUndefined();
			expect(row.querySelector('[data-pdmux-empty="usage"]')?.textContent).toBe('no budget reported');
		}
	});
});

describe('[TC-PDWEB-565] a usage row says in words when an old value was measured', () => {
	const HOUR = 3600;
	const window = (key: string, over: object = {}) => ({ key, usedPct: 60, remainingPct: 40, ...over });
	const rowOf = (ago: number | null, windows: object[] = [window('session'), window('weekly')], over: object = {}) =>
		agentRows([{ provider: 'claude', processes: 1, ts: ago === null ? null : NOW / 1000 - ago, windows, ...over }], ['claude'], NOW)[0]!;
	const draw = (row: object, props: object = {}) => render(UsageGaugeRow, { props: { row: row as never, windowLabels: { session: '5h', weekly: '7d' }, ...props } }).container;
	const said = (container: HTMLElement) => container.querySelector('[data-pdmux-usage-age]')?.textContent ?? null;
	const words: Record<string, string> = { 'pdmux.usage.measuredAgo': 'vor {age} gemessen', 'pdmux.usage.measuredNow': 'eben gemessen', 'pdmux.usage.days': '{n} Tagen', 'pdmux.pane.activity.hours': '{n} Std.', 'pdmux.pane.activity.minutes': '{n} Min.' };
	const other = { t: (key: string, fallback: string) => words[key] ?? fallback };

	it('[TC-PDWEB-565] from one hour on, in hours, and in days from 48 hours', () => {
		const ages = [0, 27 * 60, HOUR - 1, HOUR, 3 * HOUR, 47 * HOUR, 48 * HOUR, 74 * HOUR];
		expect(ages.map((ago) => said(draw(rowOf(ago))))).toEqual([null, null, null, 'measured 1h ago', 'measured 3h ago', 'measured 47h ago', 'measured 2d ago', 'measured 3d ago']);
		expect([3 * HOUR, 74 * HOUR].map((ago) => said(draw(rowOf(ago), other)))).toEqual(['vor 3 Std. gemessen', 'vor 3 Tagen gemessen']);
		expect(said(draw(rowOf(null)))).toBeNull();
	});

	it('[TC-PDWEB-565] and dims it from two hours on', () => {
		const dimmed = (ago: number) => draw(rowOf(ago)).querySelectorAll('.pdmux-gauge-wrap.pdmux-stale').length;
		expect([HOUR, 2 * HOUR, 2 * HOUR + 1, 74 * HOUR].map(dimmed)).toEqual([0, 0, 2, 2]);
	});

	it('[TC-PDWEB-565] its title has the same words, with minutes, and no unit of another language', () => {
		const title = (ago: number | null, props: object = {}) => draw(rowOf(ago), props).querySelector('li')?.title;
		expect([5 * 60, 74 * HOUR, 0, null].map((ago) => title(ago))).toEqual(['Claude — measured 5m ago', 'Claude — measured 3d ago', 'Claude — measured just now', 'Claude']);
		expect([5 * 60, 74 * HOUR].map((ago) => title(ago, other))).toEqual(['Claude — vor 5 Min. gemessen', 'Claude — vor 3 Tagen gemessen']);
	});

	it('[TC-PDWEB-565] names the limit that is old where the others are not, and dims that one only', () => {
		const at = (ago: number) => ({ ts: NOW / 1000 - ago });
		const mixed = draw(rowOf(0, [window('session', at(60)), window('weekly', at(3 * HOUR))]));
		expect(said(mixed)).toBe('7d: measured 3h ago');
		expect([...mixed.querySelectorAll('.pdmux-gauge-wrap')].map((one) => one.classList.contains('pdmux-stale'))).toEqual([false, true]);
		expect(mixed.querySelector('li')?.classList.contains('pdmux-stale')).toBe(false);
		expect(said(draw(rowOf(0, [window('session', at(HOUR)), window('weekly', at(50 * HOUR))])))).toBe('5h: measured 1h ago · 7d: measured 2d ago');
	});

	it('[TC-PDWEB-565] says aloud that another host measured it, and names none', () => {
		const label = (container: HTMLElement, key: string) => container.querySelector(`[data-pdmux-window="${key}"]`)?.getAttribute('aria-label');
		const row = draw(rowOf(0, [window('session'), window('weekly', { elsewhere: true })]));
		expect([label(row, 'session'), label(row, 'weekly')]).toEqual(['5h — 60% used · 40% left', '7d — 60% used · 40% left · measured on another host with this account']);
		const reset = (over: object) => draw(rowOf(3 * HOUR, [], { resetAt: NOW / 1000 - HOUR, ...over })).querySelector('[data-pdmux-usage-reset]')?.textContent;
		expect(reset({ elsewhere: true })).toContain('measured on another host with this account');
		expect(reset({})).not.toContain('another host');
	});

	it('[TC-PDWEB-565] keeps the hint to turn reporting on where this host read nothing itself', () => {
		const hint = createRawSnippet(() => ({ render: () => '<i>hint</i>' }));
		const hinted = (over: object) => draw(rowOf(0, [window('weekly')], over), { emptyHint: hint }).querySelector('[data-pdmux-usage-hint]') !== null;
		expect([hinted({ unread: true }), hinted({ unread: true, processes: 0 }), hinted({})]).toEqual([true, false, false]);
	});
});

describe('[TC-PDAUTO-028] a running program that reported no budget gets the consumer\'s hint', () => {
	const hint = createRawSnippet((row: () => { provider: string }) => ({
		render: () => `<button type="button" data-testid="usage-hint">${row().provider}</button>`,
	}));
	const rowOf = (processes: number, windows: { key: string; remainingPct: number }[]) =>
		agentRows([{ provider: 'claude', processes, ts: NOW / 1000, windows }], ['claude'], NOW)[0]!;

	it('draws it after the sentence only while the program runs without a budget', () => {
		const running = render(UsageGaugeRow, { props: { row: rowOf(2, []), emptyHint: hint } });
		const empty = running.container.querySelector('[data-pdmux-empty="usage"]');
		const drawn = running.container.querySelector('[data-pdmux-usage-hint] [data-testid="usage-hint"]');
		expect(drawn?.textContent).toBe('claude');
		expect(empty?.nextElementSibling?.hasAttribute('data-pdmux-usage-hint')).toBe(true);

		// Not installed or not running: nothing to turn on here. Reporting: nothing to explain.
		expect(render(UsageGaugeRow, { props: { row: rowOf(0, []), emptyHint: hint } }).container.querySelector('[data-pdmux-usage-hint]')).toBeNull();
		expect(render(UsageGaugeRow, { props: { row: rowOf(2, [{ key: 'weekly', remainingPct: 60 }]), emptyHint: hint } }).container.querySelector('[data-pdmux-usage-hint]')).toBeNull();
		expect(render(UsageGaugeRow, { props: { row: rowOf(2, []) } }).container.querySelector('[data-pdmux-usage-hint]')).toBeNull();
	});
});

describe('[TC-PDUI-003] a resource row is a dash when unmeasured and red at the threshold', () => {
	it('renders the value and only draws a sparkline when there is history', () => {
		const now = 1_800_000_000;
		const samples = historySeries({ t: [now - 60, now - 30, now], hosts: [{ id: 'h1', cpu: [10, 85, 90] }] }, 'h1').cpu;
		const hot = render(ResourceRow, { props: { label: 'CPU', pct: 91, samples, now } });
		expect(hot.container.querySelector('.pdmux-metric-value')?.textContent).toBe('91%');
		expect(hot.container.querySelector('.pdmux-metric-value')?.classList.contains('pdmux-hot')).toBe(true);
		expect(hot.container.querySelector('svg.pdmux-spark')).not.toBeNull();

		const unknown = render(ResourceRow, { props: { label: 'CPU', pct: null } });
		expect(unknown.container.querySelector('.pdmux-metric-value')?.textContent).toBe('—');
		expect(unknown.container.querySelector('.pdmux-metric-value')?.classList.contains('pdmux-hot')).toBe(false);
		// No history yet: draw no box at all rather than an empty one, which reads as
		// broken.
		expect(unknown.container.querySelector('svg.pdmux-spark')).toBeNull();
	});

	it('adds the red band only when a value actually reaches it', () => {
		const now = 1_800_000_000;
		const cool = render(MetricSparkline, {
			props: { samples: [{ t: now - 30, v: 20 }, { t: now, v: 30 }], now },
		});
		expect(cool.container.querySelectorAll('.pdmux-line.pdmux-hot')).toHaveLength(0);
		const hot = render(MetricSparkline, {
			props: { samples: [{ t: now - 30, v: 20 }, { t: now, v: 95 }], now },
		});
		expect(hot.container.querySelectorAll('.pdmux-line.pdmux-hot').length).toBeGreaterThan(0);
		// A gap must never be joined by a straight line: two runs, two paths.
		const gapped = render(MetricSparkline, {
			props: { samples: [{ t: now - 60, v: 20 }, { t: now - 30, v: null }, { t: now, v: 30 }], now },
		});
		expect(gapped.container.querySelectorAll('path.pdmux-line')).toHaveLength(2);
	});
});

describe('[TC-PDUI-212] the card carries swap beside memory, and 0% is a reading', () => {
	const cardWith = (resources: Record<string, unknown>) =>
		render(HostCard, {
			props: {
				host: { id: 'h1', name: 'alpha', state: 'online' },
				agents: AGENTS,
				resources,
				services: SERVICES,
				now: NOW / 1000,
			},
		});

	it('draws four rows, with swap under memory', () => {
		const { container } = cardWith({ cpuPct: 91, memPct: 47, diskPct: 66, swapPct: 62 });
		const rows = [...container.querySelectorAll('[data-pdmux-widget="resources"] .pdmux-row')];
		// The order is the point: swap is memory pressure, so it answers the question
		// the line above it just raised. Disk is a different question and comes after.
		expect(rows.map((r) => r.getAttribute('data-pdmux-metric'))).toEqual(['CPU', 'MEM', 'SWAP', 'DISK']);
	});

	it('turns swap red at its own threshold, well below the other three', () => {
		const { container } = cardWith({ cpuPct: 62, memPct: 62, diskPct: 62, swapPct: 62 });
		const hot = [...container.querySelectorAll('[data-pdmux-widget="resources"] .pdmux-row')]
			.filter((r) => r.querySelector('.pdmux-metric-value')?.classList.contains('pdmux-hot'))
			.map((r) => r.getAttribute('data-pdmux-metric'));
		// 62% is comfortable for cpu/mem/disk and is the state that had a person
		// reporting "the terminal is slow" while the dashboard showed nothing wrong.
		expect(hot).toEqual(['SWAP']);
	});

	it('reads a swapless host as 0%, not as a dash, and says so in the hint', () => {
		const { container } = cardWith({ swapPct: 0, swapHint: '0B/0B' });
		const row = container.querySelector('[data-pdmux-metric="SWAP"]');
		const value = row?.querySelector('.pdmux-metric-value');
		// The host answered: there is nowhere to swap to, so nothing is swapped. A dash
		// would claim nobody looked — which is what an agent too old to send the field
		// legitimately produces, and the two must not render the same.
		expect(value?.textContent).toBe('0%');
		expect(value?.classList.contains('pdmux-hot')).toBe(false);
		// "0B/0B" against "0B/8Gi" is the only thing separating "no swap" from
		// "swap exists and is empty" — both of which show 0%.
		expect(row?.getAttribute('title')).toBe('0B/0B');
	});

	it('still draws a dash when nobody could measure swap', () => {
		const { container } = cardWith({ cpuPct: 91 });
		const value = container.querySelector('[data-pdmux-metric="SWAP"] .pdmux-metric-value');
		expect(value?.textContent).toBe('—');
		expect(value?.classList.contains('pdmux-hot')).toBe(false);
	});
});

describe('[TC-PDUI-004] the launcher opens the selected service', () => {
	it('preselects the first live service and reports the URL through a callback', async () => {
		const onOpen = vi.fn();
		const { container } = render(ServiceLauncher, { props: { options: SERVICES, onOpen } });
		const select = container.querySelector('select') as HTMLSelectElement;
		expect(select.value).toBe('https://web.test'); // the first one that is up
		fireEvent.click(container.querySelector('button') as HTMLElement);
		expect(onOpen).toHaveBeenCalledWith('https://web.test');

		// Enter opens too: after choosing with the keyboard the select has focus, and
		// demanding a Tab to the button is a trap.
		await fireEvent.change(select, { target: { value: 'https://api.test' } });
		await fireEvent.keyDown(select, { key: 'Enter' });
		expect(onOpen).toHaveBeenLastCalledWith('https://api.test');
	});

	it('opens nothing while the host is unreachable', () => {
		const onOpen = vi.fn();
		const { container } = render(ServiceLauncher, { props: { options: SERVICES, disabled: true, onOpen } });
		fireEvent.click(container.querySelector('button') as HTMLElement);
		expect(onOpen).not.toHaveBeenCalled();
	});
});

describe('[TC-PDUI-005] the settings popover toggles one card', () => {
	it('reports each toggle, and says only what the card cannot', () => {
		const onToggle = vi.fn();
		const { container } = render(CardSettingsPopover, {
			props: {
				hostName: 'alpha',
				prefs: { agents: true, resources: false, links: true },
				status: 'online · 2026-08-02 11:04',
				onToggle,
			},
		});
		expect(container.querySelector('.pdmux-popover-title')?.textContent).toBe('alpha');
		expect(container.querySelector('[data-pdmux-status]')?.textContent).toContain('online');

		const resources = container.querySelector('[data-pdmux-toggle="resources"]') as HTMLInputElement;
		expect(resources.checked).toBe(false);
		fireEvent.change(resources);
		expect(onToggle).toHaveBeenCalledWith('resources');

		// Clamped into the viewport, so opening near an edge still shows the whole box.
		const style = (container.querySelector('.pdmux-popover') as HTMLElement).style;
		expect(Number.parseInt(style.left, 10)).toBeGreaterThanOrEqual(8);
	});

	it('[TC-PDUI-005] carries no reference rows, because the host page already does', () => {
		/**
		 * ⚠ THE ABSENCE IS THE ASSERTION. The panel grew to fifteen rows — address,
		 * agent version, os/arch, last seen and a copyable `ssh` line, then six action
		 * buttons — and all but the three switches were a second copy of the host's own
		 * page, two of them down to the same testid. A 260px panel beside a card is an
		 * entry point, not a container; this keeps it one.
		 */
		const { container } = render(CardSettingsPopover, {
			props: { hostName: 'alpha', prefs: { agents: true, resources: true, links: true } },
		});
		expect(container.querySelector('[data-pdmux-details]')).toBeNull();
		// And with no status given, the line is absent rather than empty — an empty
		// element still costs a row of height under the name.
		expect(container.querySelector('[data-pdmux-status]')).toBeNull();
		// The switches are still all there; this is a removal, not a reduction of them.
		expect(container.querySelectorAll('[data-pdmux-toggle]')).toHaveLength(3);
	});
});

describe('[TC-PDUI-006] the sidebar lists cards and says when there are none', () => {
	it('renders one card per entry', () => {
		const { container } = render(HostSidebar, {
			props: {
				cards: [
					{ host: { id: 'h1', name: 'alpha' }, agents: AGENTS, services: SERVICES },
					{ host: { id: 'h2', name: 'beta' } },
				],
			},
		});
		expect(container.querySelectorAll('[data-pdmux-host]')).toHaveLength(2);
		expect(screen.getByText('beta')).toBeTruthy();
		expect(container.querySelector('[data-pdmux-empty="hosts"]')).toBeNull();
	});

	it('shows an empty state instead of a blank column', () => {
		const { container } = render(HostSidebar, { props: { cards: [] } });
		expect(container.querySelector('[data-pdmux-empty="hosts"]')?.textContent).toContain('No hosts');
	});
});

describe('[TC-PDUI-007] the sidebar offers a footer slot the app fills', () => {
	it('renders the snippet last, inside the pinned slot', () => {
		// The package supplies the slot and its geometry; an account block (or anything
		// else app-shaped) stays out of here on purpose.
		const { container } = render(HostSidebar, {
			props: { cards: [{ host: { id: 'h1', name: 'alpha' } }], footer: createRawSnippet(() => ({ render: () => '<b data-app-footer>me</b>' })) },
		});
		const slot = container.querySelector('[data-pdmux-sidebar-foot]');
		expect(slot?.querySelector('[data-app-footer]')?.textContent).toBe('me');
		// Last child: it is the bottom of the column, after every card.
		expect(container.querySelector('.pdmux-sidebar')?.lastElementChild).toBe(slot);
	});

	it('adds nothing when the app supplies no footer', () => {
		const { container } = render(HostSidebar, { props: { cards: [] } });
		expect(container.querySelector('[data-pdmux-sidebar-foot]')).toBeNull();
	});
});

describe('[TC-PDUI-194] the sidebar ends with a way to add a host', () => {
	it('sits after the last card', () => {
		const { container } = render(HostSidebar, {
			props: {
				cards: [{ host: { id: 'h1', name: 'alpha' } }, { host: { id: 'h2', name: 'beta' } }],
				onAddHost: () => {},
			},
		});
		const tiles = [...container.querySelectorAll('[data-pdmux-host], [data-pdmux-add-host]')];
		expect(tiles).toHaveLength(3);
		expect(tiles[2]?.hasAttribute('data-pdmux-add-host')).toBe(true);
	});

	/**
	 * The case the tile exists for. An empty fleet renders the "no hosts yet" line, and
	 * on its own that is a dead end — the only way out was a 28px glyph in the header.
	 * If this ever regresses to living inside the `{#each}`, this is the assertion that
	 * notices; the one above would keep passing.
	 */
	it('is there when there are no cards at all, beside the empty line', () => {
		const { container } = render(HostSidebar, { props: { cards: [], onAddHost: () => {} } });
		expect(container.querySelector('[data-pdmux-empty="hosts"]')).toBeTruthy();
		expect(container.querySelector('[data-pdmux-add-host]')).toBeTruthy();
	});

	it('calls back when pressed, and takes its label from the translator', () => {
		let called = 0;
		const { container } = render(HostSidebar, {
			props: { cards: [], onAddHost: () => (called += 1), t: (_key: string, fallback: string) => `[${fallback}]` },
		});
		const tile = container.querySelector('[data-pdmux-add-host]') as HTMLButtonElement;
		expect(tile.textContent).toContain('[Add host]');
		tile.click();
		expect(called).toBe(1);
	});

	// No callback means no permission to change the fleet, and a control that answers
	// 403 is worse than no control.
	it('is absent when the app passes no handler', () => {
		const { container } = render(HostSidebar, { props: { cards: [{ host: { id: 'h1', name: 'alpha' } }] } });
		expect(container.querySelector('[data-pdmux-add-host]')).toBeNull();
	});
});

describe('[TC-PDUI-031] every user-facing string can be replaced by the consumer', () => {
	it('routes text through the optional translator', () => {
		const t = (key: string, fallback: string): string => `[${key}]${fallback}`;
		const { container } = render(HostSidebar, { props: { cards: [], t } });
		expect(container.querySelector('[data-pdmux-empty="hosts"]')?.textContent).toContain('[pdmux.sidebar.empty]');
		const launcher = render(ServiceLauncher, { props: { options: SERVICES, t } });
		expect(launcher.container.querySelector('button')?.textContent).toContain('[pdmux.services.open]');
	});
});

describe('[TC-PDUI-195] the sidebar pads its right side by the scrollbar it measured', () => {
	/** The width the platform's scrollbar reserves is `offsetWidth - clientWidth` less the borders. */
	function measured(offset: number, client: number): string {
		const offsetWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(offset);
		const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(client);
		try {
			const { container } = render(HostSidebar, { props: { cards: [] } });
			const aside = container.querySelector('[data-pdmux-sidebar]') as HTMLElement;
			return aside.style.getPropertyValue('--pdmux-sidebar-gutter');
		} finally {
			offsetWidth.mockRestore();
			clientWidth.mockRestore();
		}
	}

	it('hands the stylesheet the scrollbar this platform reserves', () => {
		// Chromium on Linux reserved 10px for `thin`, Mac Chrome 11px; a constant was right on one.
		expect(measured(300, 290)).toBe('10px');
		expect(measured(300, 289)).toBe('11px');
		// An overlay scrollbar reserves nothing, and the padding takes the whole inset.
		expect(measured(300, 300)).toBe('0px');
	});

	// The inset is one number (`--pdmux-sidebar-pad`, 12px since the 2026-12-10 redesign) and
	// every side, the footer's included, is written in terms of it.
	it('spends exactly what the scrollbar leaves of the inset, in the padding and in the footer', () => {
		const css = readFileSync(join(import.meta.dirname, '../src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
		const rule = (selector: string): string => css.match(new RegExp(`\\n${selector.replace('.', '\\.')}\\s*\\{[^}]*\\}`))?.[0] ?? '';
		const inset = rule('.pdmux-sidebar').match(/--pdmux-sidebar-pad:\s*(\d+)px/)?.[1];
		// Wider than any gutter measured (10px Linux Chromium, 11px Mac Chrome), or `max(0px, …)`
		// clamps and the right side reads wider than the left.
		expect(Number(inset)).toBeGreaterThan(11);
		expect(rule('.pdmux-sidebar')).toContain('--pdmux-sidebar-pad-right: max(0px, calc(var(--pdmux-sidebar-pad) - var(--pdmux-sidebar-gutter, 11px)))');
		expect(rule('.pdmux-sidebar')).toContain(
			'padding: var(--pdmux-sidebar-pad) var(--pdmux-sidebar-pad-right) var(--pdmux-sidebar-pad) var(--pdmux-sidebar-pad)',
		);
		expect(rule('.pdmux-sidebar-foot').replace(/\s+/g, ' ')).toContain(
			'margin: auto calc(-1 * var(--pdmux-sidebar-pad-right)) calc(-1 * var(--pdmux-sidebar-pad)) calc(-1 * var(--pdmux-sidebar-pad))',
		);
		expect(rule('.pdmux-sidebar-foot')).toContain('padding: 8px var(--pdmux-sidebar-pad-right) 8px var(--pdmux-sidebar-pad)');
		// No second, constant answer anywhere else in the file.
		expect(css).not.toMatch(/\.pdmux-sidebar\s*\{[^}]*padding-right:/);
	});
});

describe('[TC-PDUI-250] the column can be reordered by its grips', () => {
	const three = [
		{ host: { id: 'a', name: 'alpha' } },
		{ host: { id: 'b', name: 'beta' } },
		{ host: { id: 'c', name: 'gamma' } },
	];

	it('draws no grip when nothing can save an order', () => {
		const { container } = render(HostSidebar, { props: { cards: three } });
		expect(container.querySelector('[data-pdmux-grip]')).toBeNull();
	});

	it('moves a card one place per arrow key and says where it went', async () => {
		const onMove = vi.fn();
		const { container } = render(HostSidebar, { props: { cards: three, onMove } });
		const grips = container.querySelectorAll<HTMLElement>('[data-pdmux-grip]');
		expect(grips).toHaveLength(3);
		await fireEvent.keyDown(grips[1]!, { key: 'ArrowUp' });
		expect(onMove).toHaveBeenLastCalledWith(1, 0);
		expect(container.querySelector('[data-pdmux-reorder-status]')?.textContent).toBe('Moved to position 1');
		await fireEvent.keyDown(grips[1]!, { key: 'ArrowDown' });
		expect(onMove).toHaveBeenLastCalledWith(1, 2);
		// Past either end is not a move.
		await fireEvent.keyDown(grips[0]!, { key: 'ArrowUp' });
		await fireEvent.keyDown(grips[2]!, { key: 'ArrowDown' });
		expect(onMove).toHaveBeenCalledTimes(2);
	});

	it('does not move anything while the server is unreachable', async () => {
		const onMove = vi.fn();
		const { container } = render(HostSidebar, { props: { cards: three, onMove, connection: 'offline' } });
		await fireEvent.keyDown(container.querySelectorAll<HTMLElement>('[data-pdmux-grip]')[1]!, { key: 'ArrowUp' });
		expect(onMove).not.toHaveBeenCalled();
	});

	it('names the card on its grip, in the consumer\'s language', () => {
		const t = (key: string, fallback: string): string => (key === 'pdmux.card.reorder' ? 'T:reorder ({name})' : fallback);
		const { container } = render(HostSidebar, { props: { cards: three, onMove: vi.fn(), t } });
		expect(container.querySelector('[data-pdmux-grip]')?.getAttribute('aria-label')).toBe('T:reorder (alpha)');
	});
});

describe('[TC-PDUI-251] a card shows which terminals are open on its host, folded or not', () => {
	it('numbers them as the pane headers do and goes to one when pressed', async () => {
		const onOpenPane = vi.fn();
		const { container } = render(HostCard, {
			props: { host: { id: 'h1', name: 'alpha' }, panes: [2, 3], collapsed: true, onToggleCollapse: vi.fn(), onOpenPane },
		});
		const jumps = container.querySelectorAll<HTMLButtonElement>('button[data-pdmux-pane-jump]');
		// One terminal mark for the group, then the bare numbers (2026-12-10); the `#3` the pane
		// header shows is in each button's name and tooltip.
		expect([...jumps].map((button) => button.textContent)).toEqual(['3', '4']);
		expect(jumps[0]?.getAttribute('aria-label')).toBe('go to terminal #3');
		expect(jumps[0]?.getAttribute('title')).toBe('go to terminal #3');
		expect(container.querySelector('[data-pdmux-panes] svg.pdmux-card-panes-mark')).not.toBeNull();
		await fireEvent.click(jumps[1]!);
		expect(onOpenPane).toHaveBeenCalledWith(3);
	});

	it('draws nothing for a host with no terminal, and plain numbers without a way to go there', () => {
		const empty = render(HostCard, { props: { host: { id: 'h1', name: 'alpha' } } });
		expect(empty.container.querySelector('[data-pdmux-panes]')).toBeNull();
		cleanup();
		const plain = render(HostCard, { props: { host: { id: 'h1', name: 'alpha' }, panes: [0] } });
		expect(plain.container.querySelector('button[data-pdmux-pane-jump]')).toBeNull();
		const number = plain.container.querySelector('[data-pdmux-pane-jump]');
		expect(number?.textContent).toBe('1');
		expect(number?.getAttribute('title')).toBe('#1');
	});
});

describe('[TC-PDUI-257] the update and power badges say one word and are named by the sentence', () => {
	it('shows the word, names the badge with the whole line, and keeps both on a folded row', () => {
		const { container } = render(HostCard, {
			props: {
				host: {
					id: 'h1',
					name: 'alpha',
					state: 'offline',
					update: { kind: 'urgent', label: 'Incompatible — update to 0.1.42', short: 'Incompatible' },
					power: { kind: 'asleep', label: 'VM · Asleep', short: 'Asleep' },
				},
				collapsed: true,
				onToggleCollapse: vi.fn(),
				onUpdateAgent: vi.fn(),
			},
		});
		// Folded: the widgets are gone, the badges are not.
		expect(container.querySelector('[data-pdmux-card-body]')).toBeNull();
		const update = container.querySelector('button[data-pdmux-update="urgent"]');
		expect(update?.textContent?.trim()).toBe('Incompatible');
		expect(update?.getAttribute('aria-label')).toBe('Incompatible — update to 0.1.42');
		expect(update?.getAttribute('title')).toBe('Incompatible — update to 0.1.42');
		const power = container.querySelector('[data-pdmux-power="asleep"]');
		expect(power?.textContent?.trim()).toBe('Asleep');
		expect(power?.getAttribute('aria-label')).toBe('VM · Asleep');
		expect(power?.getAttribute('role')).toBe('img');
		// Both on the row's meta line, not rows of their own.
		expect(update?.parentElement?.hasAttribute('data-pdmux-card-meta')).toBe(true);
		expect(power?.parentElement?.hasAttribute('data-pdmux-card-meta')).toBe(true);
	});

	it('draws a meta line only when there is something on it', () => {
		const { container } = render(HostCard, { props: { host: { id: 'h1', name: 'alpha' } } });
		expect(container.querySelector('[data-pdmux-card-meta]')).toBeNull();
	});
});
