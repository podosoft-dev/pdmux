<script lang="ts">
	/**
	 * A full shell built from the package's own components, for the browser geometry
	 * spec. It exists because jsdom has no layout: the checks that matter here (is the
	 * list a scroll container, is the detail inside the viewport) can only be answered
	 * by a real engine.
	 */
	import english from '../../../../apps/web/src/lib/i18n/catalogs/app/en.json';
	import korean from '../../../../apps/web/src/lib/i18n/catalogs/app/ko.json';
	import {
		type GridHost,
		type TerminalLayout,
		agentRows,
		buildDefaultSlots,
		cardPrefs,
		defaultLayout,
		focusSlot,
		historySeries,
		serviceOptions,
		setSidebarWidth,
		toggleZoom,
		uncommittedSummary,
	} from '@pdmux/core';
	import {
		defaultFsColumns,
		FS_COLUMN_MIN,
		nextFsSort,
		sortFsEntries,
		type FsColumnKey,
		type FsColumns,
		type FsSort,
		setFsColumnWidth,
	} from '@pdmux/core';
	import { EchoTerminalAdapter, type TerminalAdapter, type TerminalOpenTarget } from '../../src/adapters/terminal-adapter.js';
	import type { TerminalPaneActionContext } from '../../src/types.js';
	import CommitDetail from '../../src/components/CommitDetail.svelte';
	import FileExplorer from '../../src/components/FileExplorer.svelte';
	import GitGraph from '../../src/components/GitGraph.svelte';
	import GitRefPanel from '../../src/components/GitRefPanel.svelte';
	import HostSidebar from '../../src/components/HostSidebar.svelte';
	import SplitHandle from '../../src/components/SplitHandle.svelte';
	import TerminalGrid from '../../src/components/TerminalGrid.svelte';
	import { setIdentityPictures, type IdentityPictures } from '../../src/identity-pictures.js';
	import { sizingAdapter, type SentFrame, type SizeMode } from './size-adapter.js';
	import TerminalTargetPicker from '../../src/components/TerminalTargetPicker.svelte';
	import { terminalPalette } from '../../src/adapters/terminal-surface.js';

	const NOW = Date.now();
	/**
	 * `?activity` gives the live sessions what an agent reports for an AI CLI at work: the
	 * longest chip there is (a waiting CLI with model, effort and minutes) on one host and a
	 * working one on the other. `?activity=ko` words them as the app's Korean catalogue does.
	 */
	const activityQuery = new URLSearchParams(globalThis.location?.search ?? '').get('activity');
	const since = Math.floor(NOW / 1000) - 190;
	const activityOf = (activity: NonNullable<GridHost['sessions']>[number]['activity']) => (activityQuery !== null ? { activity } : {});
	const hosts: GridHost[] = [
		{ id: 'h1', name: 'alpha', online: true, sessions: [{ name: 'main', attached: 1, windows: 2, ...activityOf({ state: 'waiting', source: 'hook', profile: 'claude', model: 'Opus 5.5', effort: 'xhigh', since }) }] },
		// A real EC2 private-DNS name: long, and ONE unbreakable token. This is the shape that
		// overflowed the card header when the title had no truncation rule — a wrapping
		// multi-word label only grew the card, this one pushed the ⚙ off the edge.
		{
			id: 'h2',
			name: 'ip-10-0-12-233.ap-northeast-2.compute.internal',
			online: true,
			sessions: [{ name: 'main', attached: 0, windows: 1, ...activityOf({ state: 'busy', source: 'screen', profile: 'codex', model: 'GPT-6.2-Sol', effort: 'xhigh', since }) }],
		},
	];

	const query = new URLSearchParams(globalThis.location?.search ?? '');
	const split = query.get('split');
	/**
	 * `?lost=1` draws the screen cut off from its server (TC-PDUI-243); `?lost=ko` does it with
	 * the Korean wording the app passes — read from the app's catalogue, not copied here.
	 */
	const lost = query.get('lost');
	const lostWords: Record<string, string> = {
		'pdmux.pane.connectionLost': korean.pdmux.pane.connectionLost,
		'pdmux.sidebar.connectionLost': korean.pdmux.sidebar.connectionLost,
	};
	/** `?ended` is a screen whose person may no longer use its terminals; `?ended=ko` in the app's Korean. */
	const ended = query.get('ended');
	const endedWords: Record<string, string> = { 'pdmux.pane.accessEnded': korean.pdmux.pane.accessEnded };
	/**
	 * `?missing` makes every pane a native session the host no longer has (SESSION_NOT_FOUND),
	 * with the reopen button and a socket that is not `open` — the reconnecting line must stay
	 * away. `?missing=ko` uses the app's Korean wording. A click reopens as a normal pane.
	 */
	const missing = query.get('missing');
	const missingWords: Record<string, string> = {
		'pdmux.pane.missingSession': korean.pdmux.pane.missingSession,
		'pdmux.pane.missingReopen': korean.pdmux.pane.missingReopen,
	};
	const activityWords: Record<string, Record<string, string>> = {
		'pdmux.pane.activity.': korean.pdmux.pane.activity,
		'pdmux.pane.phase.': korean.pdmux.pane.phase,
		'pdmux.card.activity.': korean.pdmux.card.activity,
		'pdmux.picker.': korean.pdmux.picker,
	};
	const activityT = (key: string, fallback: string): string => {
		const prefix = Object.keys(activityWords).find((candidate) => key.startsWith(candidate));
		return prefix ? activityWords[prefix]?.[key.slice(prefix.length)] ?? fallback : fallback;
	};
	const lostT = lost === 'ko' ? (key: string, fallback: string): string => lostWords[key] ?? fallback
		: ended === 'ko' ? (key: string, fallback: string): string => endedWords[key] ?? fallback
		: missing === 'ko' ? (key: string, fallback: string): string => missingWords[key] ?? fallback
		: activityQuery === 'ko' ? activityT : undefined;
	// --- ?screen=panehead ---------------------------------------------------------------------
	const paneHeadWidth = Number(query.get('w') ?? 420);
	const paneHeadTheme = (['pdmux', 'dracula', 'light'] as const).find((name) => name === query.get('theme')) ?? 'pdmux';
	const paneHeadPalette = terminalPalette(paneHeadTheme);
	const paneHeadSlab = query.get('slab') === '0' ? false : { background: paneHeadPalette.background ?? '#2b2b2b', foreground: paneHeadPalette.foreground ?? '#d2d2d2', dark: paneHeadTheme !== 'light' };
	const paneHeadTagCount = Number(query.get('tags') ?? 6);
	const paneHeadNameLength = Number(query.get('name') ?? 64);
	const paneHeadTags = [
		{ name: 'production-eu-west-1', color: '#e11d48' },
		{ name: 'on-call', color: '#f59e0b' },
		{ name: 'customer-facing-checkout', color: '#16a34a' },
		{ name: 'blue-green', color: '#2563eb' },
		{ name: 'canary-5-percent', color: '#7c3aed' },
		{ name: 'needs-review-before-friday', color: '#0f172a' },
	].slice(0, paneHeadTagCount);
	// `run=1`: a workflow run holds p1's session. `runlabel=<chars>` makes its subject that long (the longest a
	// subject gets), `runtags=<0-4>` the tags it set, `intervened=1` a person who typed into the session since.
	const paneRunLabelLength = Number(query.get('runlabel') ?? 0);
	const paneRun = query.get('run') === '1'
		? {
				runId: 'r1',
				label: paneRunLabelLength > 0 ? 'acme/storefront-checkout#4812 '.repeat(8).slice(0, paneRunLabelLength) : 'acme/app#7',
				subject: true,
				tags: ['plan', 'pass 2 of 3', 'PR 4812', 'needs review'].slice(0, Number(query.get('runtags') ?? 0)),
			}
		: undefined;
	// `identity=1`: the host runs Rocky Linux, so the head has a system picture beside the program's.
	// `pictures=<JSON map>`: the pictures a server administrator set, handed down as the app's shell does.
	const paneHeadIdentity = query.get('identity') === '1';
	const paneHeadPictures: IdentityPictures = new Map(Object.entries(JSON.parse(query.get('pictures') ?? '{}') as Record<string, { light?: string; dark?: string }>));
	setIdentityPictures(() => paneHeadPictures);
	const paneHeadHosts: GridHost[] = [
		{ id: 'h1', name: 'alpha', online: true, ...(paneHeadIdentity ? { identity: { icon: query.get('distribution') ?? 'rocky' } } : {}), sessions: [
			// One session per tone a head can carry beside its name, so the head's text is measured in each.
			{ name: 'deploy-api-gateway', attached: 1, windows: 1, activity: { state: 'busy', source: 'hook', profile: 'claude', model: 'Opus 5.5', effort: 'xhigh', since }, ...(paneRun ? { automation: { lease: { ...(query.get('intervened') === '1' ? { intervenedAt: '2026-12-14T10:00:00.000Z' } : {}), run: paneRun } } } : {}) },
			{ name: 'main', attached: 1, windows: 1, activity: { state: 'waiting', source: 'hook', profile: 'claude', model: 'Opus 5.5', effort: 'xhigh', since } },
			{ name: 'build', attached: 1, windows: 1, activity: { state: 'idle', source: 'hook', profile: 'codex', model: 'GPT-6.2-Sol', effort: 'high', since } },
			{ name: 'spare', attached: 1, windows: 1, activity: { state: 'draft', source: 'hook', profile: 'opencode', since } },
		] },
	];
	const paneHeadSlot = (id: string, session: string, extra: Partial<TerminalLayout['slots'][number] & object> = {}) => ({ id, hostId: 'h1', kind: 'attach' as const, session, backend: 'tmux' as const, ...extra });
	let paneHeadLayout = $state<TerminalLayout>({
		...defaultLayout(),
		mode: 'split4',
		focusId: query.get('focus') ?? 'p1',
		slots: [
			paneHeadSlot('p1', 'deploy-api-gateway', { label: 'Checkout API release train for the european storefront and its payment webhooks'.repeat(2).slice(0, paneHeadNameLength), ...(paneHeadTags.length ? { tags: paneHeadTags } : {}) }),
			paneHeadSlot('p2', 'main'),
			paneHeadSlot('p3', 'build'),
			paneHeadSlot('p4', 'spare', { label: 'Spare', tags: [{ name: 'idle', color: '#64748b' }, { name: 'lab', color: '#0ea5e9' }] }),
		],
	});
	const mode = split === 'split2' || split === 'split4' || split === 'split9' ? split : 'split4';
	const defaultSlots = buildDefaultSlots(hosts, { pad: 2 });
	let layout = $state<TerminalLayout>({
		...defaultLayout(),
		mode,
		slots: missing !== null
			? defaultSlots.map((slot, index) => slot && slot.kind !== 'shell' ? { ...slot, kind: 'attach' as const, backend: 'native' as const, session: `w${index + 1}`, sessionId: `d5ac0000-0000-4000-8000-00000000000${index % 10}`, intent: 'attach' as const } : slot)
			: defaultSlots,
	});
	/**
	 * ⚠ THE SHEET'S NOTES ONLY EXIST ON AN ALTERNATE-BUFFER PANE, so `?history=` puts the
	 * terminal there the way the real thing does: `ESC[?1049h` is the switch a multiplexer sends
	 * on attach, and it is what makes xterm report `scrollback: false` and the pane go and ask
	 * the host. Without it `openHistory` never makes the round trip at all (measured: the sheet
	 * showed 51px of local echo and no note), so the states below would be unreachable.
	 *
	 * Left out of the default page on purpose — every other check here measures the ordinary
	 * pane, and switching buffers for all of them would change what they are measuring.
	 */
	const altScreen = new URLSearchParams(globalThis.location?.search ?? '').has('history');
	const echoAdapter = new EchoTerminalAdapter(
		altScreen
			? {
					// A screenful, so the sheet has a body worth measuring in every state — a one-line
					// pane would make a crushed scroller and a short pane look exactly the same.
					banner: () =>
						'\u001b[?1049h\u001b[H' +
						Array.from({ length: 40 }, (_, i) => `full-screen program row ${i}`).join('\r\n') +
						'\r\n',
				}
			: {},
	);
	/**
	 * `?restored` makes every pane report that the host reopened it after a restart, so
	 * the notice can be measured in the narrowest cell of a 3x3 split.
	 */
	const restored = query.has('restored');
	/**
	 * `?size=other|owner|same|unknown`: what the host says about each session's size
	 * (`size-adapter.ts`). Every `resize` and `take` the panes send is on `window.__pdmuxSent`.
	 */
	const sizeQuery = query.get('size') as SizeMode | null;
	const sent: SentFrame[] = [];
	(globalThis as unknown as { __pdmuxSent: SentFrame[] }).__pdmuxSent = sent;
	const plainAdapter: TerminalAdapter = missing !== null
		? {
				open: (target: TerminalOpenTarget) => ({
					...echoAdapter.open(target),
					onMissing: (listener: () => void) => {
						// The saved UUID is gone; a reopen by name (no UUID) succeeds.
						if (target.sessionId) listener();
						return () => undefined;
					},
				}),
			}
		: restored
		? {
				open: (target: TerminalOpenTarget) => ({
					...echoAdapter.open(target),
					onRestored: (listener: (value: { reason: 'reboot' }) => void) => {
						listener({ reason: 'reboot' });
						return () => undefined;
					},
				}),
			}
		: echoAdapter;
	const adapter: TerminalAdapter = sizeQuery !== null ? sizingAdapter(plainAdapter, sizeQuery, sent) : plainAdapter;

	const seconds = Math.floor(NOW / 1000);
	const history = historySeries(
		{
			t: Array.from({ length: 40 }, (_, i) => seconds - (39 - i) * 30),
			hosts: [
				{
					id: 'h1',
					cpu: Array.from({ length: 40 }, (_, i) => (i * 7) % 100),
					// Swap carries history too, so the fourth row draws a real sparkline and
					// the label-column probe measures a row in its full shape rather than one
					// whose right-hand side happens to be empty.
					swap: Array.from({ length: 40 }, (_, i) => (i * 3) % 100),
				},
			],
		},
		'h1',
	);

	// Folding is measured by DOING it, not by rendering a fixture that is already
	// folded: the regression the geometry guards is the header changing shape as the
	// chevron turns, and only a real toggle puts both states on the same card.
	let folded = $state<Record<string, boolean>>({});
	/** The column's order (TC-PDUI-252): a real drag reorders it, and the spec reads it back. */
	let order = $state<string[]>(hosts.map((host) => host.id));
	let openedPane = $state<number | null>(null);

	const cards = $derived(
		order.map((id) => hosts.find((host) => host.id === id)!).map((host) => ({
		host: {
			id: host.id,
			// `?names=fleet`: the length of a real dev host name, for the name-clipping check.
			name: host.id === 'h1' && query.get('names') === 'fleet' ? 'dev-pdindex' : host.name,
			state: lost ? ('unknown' as const) : ('online' as const),
			// ⚠ ON THE LONG-NAME CARD DELIBERATELY. That name is one unbreakable token and
			// is the shape that pushed the ⚙ off the edge before the header had a
			// truncation rule; putting the update row on the same card is what makes the
			// existing overflow probes cover the new widget for free.
			update:
				host.id === 'h2'
					? { kind: 'offer' as const, label: 'Update available — 0.1.7' }
					: null,
		},
		agents: agentRows(
			[{ provider: 'claude', processes: 2, ts: seconds, windows: [{ key: 'session', remainingPct: 82 }] }],
			['claude', 'codex'],
			NOW,
		),
		// SWAP is the widest of the four labels (a capital W against DISK's I), so it
		// is what the label-column probe is really measuring.
		//
		// The two cards carry the two swap states on purpose: one host under real
		// pressure (past SWAP_HOT_PCT, so the row is red) and one with swap turned off,
		// which reports a measured 0/0 rather than a dash. The swapless one is the
		// shape most of a real fleet has and the one easiest to regress into a dash.
		resources:
			host.id === 'h2'
				? { cpuPct: 34, memPct: 52, diskPct: 66, swapPct: 0, swapHint: '0B/0B' }
				: { cpuPct: 91, memPct: 47, diskPct: 66, swapPct: 62, swapHint: '5.0Gi/8.0Gi' },
		history,
		services: serviceOptions([{ id: 'web', label: 'web', url: 'https://web.test', status: 'up' as const }]),
		prefs: cardPrefs({}, host.id),
		collapsed: folded[host.id] === true,
		// Terminal numbers on both cards; three on the long name so they compete with it for the header.
		panes: host.id === 'h2' ? [1, 3, 4] : query.get('names') === 'fleet' ? [2, 3, 6] : [0],
		// `?activity`: every part on the long-name card, so the row is measured at its widest.
		activity: activityQuery === null ? null : host.id === 'h2' ? { attention: 12, working: 3, free: 27 } : { attention: 1, working: 0, free: 0 },
		})),
	);

	/**
	 * What the output sheet's remote fetch answers, chosen by the URL.
	 *
	 * ⚠ THE SHEET'S NOTE IS A ROW ABOVE ITS SCROLLER, so each state is a different LAYOUT and
	 * only a browser can say whether the body still fits and still scrolls. That is the class of
	 * bug this harness exists for: a row added above a flex scroller is exactly how the commit
	 * detail once ended up 7,300px below the viewport. `?history=` selects one:
	 *
	 *   full   — a real history came back (no note)
	 *   screen — a full-screen program owns the pane (the multiplexer kept nothing)
	 *   failed — the host could not be asked
	 *   never  — the fetch never settles, so the sheet stays in its pending state
	 */
	const historyState = new URLSearchParams(globalThis.location?.search ?? '').get('history') ?? 'full';
	const historyAnswer = async (): Promise<{ lines: string[]; scrollback: boolean; screenOnly?: boolean } | null> => {
		if (historyState === 'never') return new Promise(() => {});
		if (historyState === 'failed') return null;
		if (historyState === 'screen') return { lines: [], scrollback: false, screenOnly: true };
		return { lines: Array.from({ length: 400 }, (_, i) => `line ${i} of a history long enough to need scrolling`), scrollback: true };
	};

	// Enough rows that the list must scroll — the whole point of the check.
	const commits = Array.from({ length: 80 }, (_, i) => ({
		sha: `${String(i).padStart(4, '0')}`.padEnd(40, 'a'),
		parents: i === 79 ? [] : [`${String(i + 1).padStart(4, '0')}`.padEnd(40, 'a')],
		subject: `commit number ${i} with a subject long enough to need ellipsis in a narrow dock`,
		author: 'tester',
		date: seconds - i * 3600,
		refs: i === 0 ? ['HEAD -> main'] : [],
	}));

	let selected = $state<string | null>(null);
	const selectedCommit = $derived(commits.find((c) => c.sha === selected) ?? null);
	const detail = $derived(
		selectedCommit
			? {
					body: 'body line\n'.repeat(20),
					// ⚠ THE PATCH HAS TO BE LONGER THAN THE CAP ON ITS OWN. It used to be three
					// lines, and `[TC-PDUI-042]` still passed — because the panel stacked the
					// message, the file list and the diff together, so what overflowed was the
					// STACK, not the patch. Once the faces were split the guard failed at
					// exactly the cap, which is the assertion doing its job.
					files: [
						{
							path: 'src/a.ts',
							status: 'M' as const,
							add: 3,
							del: 1,
							lines: ['@@ -1 +1 @@', ...Array.from({ length: 60 }, (_, i) => `+line ${i}`)],
						},
					],
				}
			: null,
	);

	/**
	 * ⚠ THE FACES ARE SEPARATE SCREENS, CHOSEN BY THE QUERY STRING. Mounting the
	 * `File tree` face beside the main harness broke two specs that had nothing to do
	 * with it — the page grew past the viewport, and `[data-pdmux-detail]` matched
	 * twice. A harness that changes what the other specs measure is not a harness.
	 */
	const screen = typeof location === 'undefined' ? '' : new URLSearchParams(location.search).get('screen');

	/**
	 * `?screen=rows&lang=ko|en`: the host column alone, one row per state a host can be in —
	 * reachable, down, unknown, waiting for a person, the machine asleep / changing / failed, an
	 * update offered / incompatible / running, a long name with many terminals. `&fold=1` folds
	 * every row. The words are the app's catalogue, read rather than copied, so a row is measured
	 * at the width it really has; the update and power sentences are composed the way the shell
	 * composes them (`updateMark` / `powerMark`).
	 */
	const rowsLang = query.get('lang') === 'en' ? 'en' : 'ko';
	const rowsCatalog = (rowsLang === 'en' ? english : korean) as unknown as Record<string, unknown>;
	const rowsWord = (key: string): string | undefined => {
		let node: unknown = rowsCatalog;
		for (const part of key.split('.')) node = node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined;
		return typeof node === 'string' ? node : undefined;
	};
	const rowsT = (key: string, fallback: string): string => rowsWord(key) ?? fallback;
	const rowsFmt = (key: string, values: Record<string, string>): string =>
		Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), rowsWord(key) ?? key);
	const rowsFolded = query.get('fold') === '1';
	let rowsFold = $state<Record<string, boolean>>({});
	const rowsAgents = agentRows(
		[
			{
				provider: 'claude',
				processes: 2,
				ts: seconds,
				windows: [
					{ key: 'session', label: '5h', remainingPct: 82 },
					{ key: 'weekly', label: '7d', remainingPct: 40 },
				],
			},
		],
		['claude', 'codex'],
		NOW,
	);
	const rowsFixtures: {
		id: string;
		name: string;
		state?: 'online' | 'offline' | 'unknown';
		panes?: number[];
		activity?: { attention: number; working: number; free: number } | null;
		update?: { kind: 'offer' | 'urgent' | 'busy'; label: string; short?: string } | null;
		power?: { kind: 'asleep' | 'off' | 'busy' | 'error' | 'missing'; label: string; short?: string } | null;
	}[] = [
		{ id: 'r-online', name: 'dev-pdindex', panes: [0, 2], activity: { attention: 0, working: 2, free: 1 } },
		{ id: 'r-attention', name: 'api-01', panes: [1, 3, 4], activity: { attention: 1, working: 0, free: 1 } },
		{ id: 'r-offline', name: 'build-01', state: 'offline' },
		{ id: 'r-unknown', name: 'staging-db', state: 'unknown' },
		{
			id: 'r-asleep',
			name: 'gpu-box',
			state: 'offline',
			power: { kind: 'asleep', label: `${rowsWord('vm.badge')} · ${rowsWord('vm.state.hibernated')}`, short: rowsWord('vm.state.hibernated') },
		},
		{
			id: 'r-waking',
			name: 'gpu-box-2',
			state: 'offline',
			power: {
				kind: 'busy',
				label: rowsFmt('vm.progress', { operation: rowsWord('vm.operation.start') ?? '', name: 'Admin', seconds: '12' }),
				short: rowsWord('vm.operation.start'),
			},
		},
		{
			id: 'r-power-error',
			name: 'gpu-box-3',
			state: 'offline',
			power: {
				kind: 'error',
				label: `${rowsWord('vm.cardError')} · ${rowsWord('vm.error.VM_PROVIDER_UNAVAILABLE')}`,
				short: rowsWord('vm.cardError'),
			},
		},
		{
			id: 'r-update',
			name: 'worker-02',
			panes: [0],
			update: { kind: 'offer', label: rowsFmt('dash.agent.cardUpdate', { version: '0.1.42' }), short: rowsWord('dash.agent.cardBadge.offer') },
		},
		{
			id: 'r-urgent',
			name: 'ci-runner',
			update: {
				kind: 'urgent',
				label: rowsFmt('dash.agent.cardUpdateIncompatible', { version: '0.1.42' }),
				short: rowsWord('dash.agent.cardBadge.urgent'),
			},
		},
		{
			id: 'r-updating',
			name: 'db-replica',
			activity: { attention: 0, working: 1, free: 0 },
			update: {
				kind: 'busy',
				label: rowsFmt('dash.agent.cardUpdating', { phase: rowsWord('dash.agent.phase.swapping') ?? '' }),
				short: rowsWord('dash.agent.cardBadge.busy'),
			},
		},
		{
			id: 'r-long',
			name: 'ip-10-0-12-233.ap-northeast-2.compute.internal',
			panes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
			activity: { attention: 12, working: 3, free: 27 },
		},
	];
	let rowsOrder = $state<string[]>(rowsFixtures.map((row) => row.id));
	const rowsCards = $derived(
		rowsOrder
			.map((id) => rowsFixtures.find((row) => row.id === id)!)
			.map((row) => ({
				host: { id: row.id, name: row.name, state: row.state ?? ('online' as const), update: row.update ?? null, power: row.power ?? null },
				agents: rowsAgents,
				resources: { cpuPct: 91, memPct: 47, diskPct: 66, swapPct: 62, swapHint: '5.0Gi/8.0Gi' },
				history,
				services: serviceOptions([{ id: 'web', label: 'web', url: 'https://web.test', status: 'up' as const }]),
				prefs: cardPrefs({ [row.id]: { links: true } }, row.id),
				collapsed: rowsFold[row.id] ?? rowsFolded,
				panes: row.panes ?? [],
				activity: row.activity ?? null,
			})),
	);

	/**
	 * The file explorer face.
	 *
	 * ⚠ IT IS MEASURED AT A CHOSEN WIDTH, BECAUSE THAT IS THE WHOLE RISK. The dock this
	 * panel lives in runs from `DOCK_WIDTH_MIN` (260px) to 900px, and `ui-changes.md`
	 * records what happens when a horizontal row is not measured at its narrow end: a
	 * sibling panel took the commit list from 420px to 0px and every spec stayed green.
	 * `?width=` is how the spec asks for both ends.
	 */
	/** `?state=idle|empty|loading|unavailable`: the sentences that stand in for the listing. */
	const filesState =
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('state')) ?? '';
	const filesWidth = Number(
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('width')) ?? 420,
	);
	/**
	 * ⚠ THE SCHEME IS A PROP IN THE REAL APP, SO IT IS A QUERY PARAM HERE. The package
	 * cannot read the theme (`FileIcon` explains why), which means a dark page whose
	 * harness forgot to say so shows the LIGHT icons — and a screenshot of it would be
	 * evidence of nothing.
	 */
	const filesScheme =
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('scheme')) === 'dark'
			? 'dark'
			: 'light';
	/**
	 * `?select=1` draws the checkbox column. It costs the name column a box and a gap, so
	 * the spec measures both shapes at the same widths.
	 */
	const filesSelectable =
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('select')) === '1';
	let filesSelected = $state<string[]>(['module-1.ts', 'module-2.ts']);
	let filesSort = $state<FsSort>({ key: 'name', dir: 'asc' });
	/**
	 * `?narrow=1` starts every column at its minimum, the width below which a column is not
	 * drawn at all — where a header label is most likely to be cut (TC-PDWEB-066).
	 * `?lang=ko` labels the header with the app's Korean catalogue, read, not copied.
	 */
	const filesNarrow = query.get('narrow') === '1';
	const filesT =
		query.get('lang') === 'ko'
			? (key: string, fallback: string): string =>
					key.startsWith('pdmux.files.')
						? ((korean.pdmux.files as Record<string, unknown>)[key.slice('pdmux.files.'.length)] as string | undefined) ?? fallback
						: fallback
			: undefined;
	let filesColumns = $state<FsColumns>(filesNarrow ? { ...FS_COLUMN_MIN } : defaultFsColumns());
	let columnBase: number | null = null;
	function dragColumn(key: FsColumnKey, delta: number, commit: boolean, panelWidth: number): void {
		// The same base latch the app keeps, for the same reason: the delta is measured
		// from where the gesture started, so it is added to the width it started from.
		columnBase ??= filesColumns[key];
		filesColumns = setFsColumnWidth(filesColumns, key, columnBase + delta, panelWidth);
		if (commit) columnBase = null;
	}

	/**
	 * ⚠ MORE ROWS THAN FIT, AND ONE NAME LONGER THAN ANY COLUMN WILL EVER BE. Whether a
	 * listing scrolls cannot be asserted on content that fits, and whether the name
	 * column truncates instead of pushing the numbers off the panel cannot be asserted
	 * on names that are short.
	 */
	const filesSource = {
		path: 'Project',
		home: '/home/pdmux',
		dropped: 0,
		truncated: false,
		error: null,
		entries: [
			{ name: 'node_modules', dir: true, symlink: false, size: 4096, modified: 1_784_000_000, mode: 0o755 },
			{
				name: 'a-single-unbroken-token-far-wider-than-this-column-will-ever-be.spec.ts',
				dir: false,
				symlink: false,
				size: 128_000,
				modified: 1_784_000_500,
				mode: 0o644,
			},
			...Array.from({ length: 40 }, (_, i) => ({
				name: `module-${i}.ts`,
				dir: false,
				symlink: false,
				size: 1024 * (i + 1),
				modified: 1_784_000_000 + i,
				mode: i % 3 === 0 ? 0o755 : 0o644,
			})),
			// ⚠ THE ICONS UPSTREAM SHIPS A LIGHT TWIN FOR. `file_type_yaml` is `#ffe885`
			// alone — luminance 0.90, invisible on a light card — and `config`, `toml`,
			// `json`, `rust` and `font` are the same argument to a lesser degree. A harness
			// full of TypeScript files would never show whether that swap works.
			{ name: 'ci.yaml', dir: false, symlink: false, size: 2048, modified: 1_784_000_100, mode: 0o644 },
			{ name: 'Cargo.toml', dir: false, symlink: false, size: 512, modified: 1_784_000_200, mode: 0o644 },
			{ name: 'main.rs', dir: false, symlink: false, size: 8192, modified: 1_784_000_300, mode: 0o644 },
			{ name: 'package.json', dir: false, symlink: false, size: 1536, modified: 1_784_000_400, mode: 0o644 },
			{ name: 'Dockerfile', dir: false, symlink: false, size: 640, modified: 1_784_000_600, mode: 0o644 },
			{ name: 'notes.md', dir: false, symlink: false, size: 4096, modified: 1_784_000_700, mode: 0o644 },
			{ name: 'photo.png', dir: false, symlink: false, size: 2_400_000, modified: 1_784_000_800, mode: 0o644 },
			{ name: 'quiet.bin', dir: false, symlink: false, size: 0, modified: 0, mode: 0 },
		],
	};

	/**
	 * ⚠ THE HARNESS SORTS, BECAUSE THE REAL CONSUMER DOES. `FileExplorer` draws the order
	 * it is given — the store that owns the listing also owns the selection, whose range
	 * is computed on array index. A harness that skipped this step showed a header
	 * reporting `Size ▼` above rows still in name order, which is exactly the bug a
	 * component-side sort would produce in the product.
	 */
	const filesDir = $derived({ ...filesSource, entries: sortFsEntries(filesSource.entries, filesSort) });

	/**
	 * The commit list alone, at the width the spec asks for, with the latest commit carrying
	 * `?refs=` (comma-separated, as `git log --decorate` writes them). A branch name is as
	 * long as a person makes it, and a chip that kept its whole text took the subject down
	 * to 39px on a 390px phone — so the spec has to choose the names, not the harness.
	 */
	const graphRefs = (
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('refs')) ?? 'HEAD -> main'
	)
		.split(',')
		.map((ref) => ref.trim())
		.filter(Boolean);
	/**
	 * `?lanes=N` makes N branch tips that join at one base commit, so the graph draws N lane columns on every row;
	 * `?refCount=N` puts N refs on the latest commit; `?subject=long` gives every subject 200 characters. A busy
	 * repository has all three at once (39 local branches, `[TC-PDUI-235]`), and a harness with one lane and three
	 * refs could never show what that does to a 270px list.
	 */
	const param = (name: string): string | null => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get(name));
	const laneCount = Math.max(1, Number(param('lanes') ?? 1));
	const manyRefs = Number(param('refCount') ?? 0);
	/** `?merge=1` makes the second commit a merge: its second parent is an older commit, so a lane is drawn beside the first. */
	const mergeAt = param('merge') === '1' ? laneCount + 1 : -1;
	const longWords = 'a subject that goes on and on the way a pasted stack trace or a squashed pull request title can '.repeat(3).slice(0, 200);
	const shaOf = (i: number): string => `${String(i).padStart(4, '0')}`.padEnd(40, 'a');
	const graphBase = commits.map((commit, i) => {
		const tip = laneCount > 1 && i < laneCount;
		return {
			...commit,
			...(tip ? { parents: [shaOf(laneCount)] } : {}),
			...(i === mergeAt ? { parents: [shaOf(i + 1), shaOf(i + 3)] } : {}),
			subject: param('subject') === 'long' ? `${i}: ${longWords}` : commit.subject,
		};
	});
	const refsOfTip = manyRefs > 0 ? ['HEAD -> main', ...Array.from({ length: manyRefs - 1 }, (_, n) => `feature/branch-number-${n + 1}`)] : graphRefs;
	const graphCommits = graphBase.map((commit, i) => (i === 0 ? { ...commit, refs: refsOfTip } : commit));
	const graphRefPanel = [
		{ name: 'main', kind: 'local' as const, sha: graphCommits[0]?.sha },
		{ name: 'origin/main', kind: 'remote' as const, sha: graphCommits[0]?.sha },
	];
	/** `?refsPanel=0` closes the refs column, as the dock's toggle does. */
	const dockRefsOpen =
		(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('refsPanel')) !== '0';
</script>

{#if screen === 'files'}
	<!-- A dock column's flex chain, at the width the spec asked for. `.pdmux-files` is
	     `flex: 1; min-height: 0`, so it needs a parent with a definite height or the
	     listing has no scroll container and the whole measurement is meaningless. -->
	<div
		class="pdmux"
		data-harness="files"
		style="width:{filesWidth}px;height:420px;display:flex;flex-direction:column"
	>
		<FileExplorer
			dir={filesState === 'empty' ? { ...filesSource, entries: [] } : filesState ? null : filesDir}
			idle={filesState === 'idle'}
			unavailable={filesState === 'unavailable'}
			loading={filesState === 'loading'}
			path="Project"
			sort={filesSort}
			columns={filesColumns}
			scheme={filesScheme}
			t={filesT}
			formatDate={(seconds) => new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')}
			onSort={(key) => (filesSort = nextFsSort(filesSort, key))}
			onColumnResize={dragColumn}
			selectable={filesSelectable}
			selected={filesSelectable ? filesSelected : []}
			checkDisabledReason={(entry) => (entry.name === 'node_modules' ? 'Not here' : null)}
			onCheck={(name) =>
				(filesSelected = filesSelected.includes(name)
					? filesSelected.filter((other) => other !== name)
					: [...filesSelected, name])}
			onCheckAll={(names) => (filesSelected = names)}
		/>
	</div>
{:else if screen === 'graph'}
	<div class="pdmux pdmux-graph" data-harness="graph" style="width:{filesWidth}px;height:420px">
		<GitGraph
			commits={graphCommits}
			refs={[
				{ name: 'main', kind: 'local', sha: graphCommits[0]?.sha },
				{ name: 'origin/main', kind: 'remote', sha: graphCommits[0]?.sha },
			]}
			head={graphCommits[0]?.sha}
			selectedSha={selected}
			onSelect={(sha) => (selected = sha)}
		/>
	</div>
{:else if screen === 'dock'}
	<!-- The commit dock as the app lays it out: the refs column beside the list inside
	     `.pdmux-graph-body`, at the dock width the spec asks for. The app's default is a
	     420px dock, which leaves the list about 270px once the refs column is open. -->
	<div class="pdmux pdmux-graph" data-harness="dock" style="width:{filesWidth}px;height:600px">
		<div class="pdmux pdmux-graph-body">
			{#if dockRefsOpen}
				<div class="pdmux pdmux-refs-column">
					<GitRefPanel head={{ branch: 'main', sha: graphCommits[0]?.sha, upstream: 'origin/main', ahead: 0, behind: 0, path: '/home/pdmux/project' }} refs={graphRefPanel} />
				</div>
			{/if}
			<GitGraph
				commits={graphCommits}
				refs={graphRefPanel}
				head={graphCommits[0]?.sha}
				selectedSha={selected}
				onSelect={(sha) => (selected = sha)}
			/>
		</div>
	</div>
{:else if screen === 'rows'}
	<!-- The column alone: the app's default 300px sidebar, or the whole width of a phone, which is
	     what the hosts tab gives it there. -->
	<div class="pdmux" data-harness="rows" style:width={(globalThis.innerWidth ?? 1280) <= 480 ? '100vw' : '300px'} style="height:100vh;display:flex;flex-direction:column">
		<HostSidebar
			cards={rowsCards}
			connection="online"
			t={rowsT}
			now={seconds}
			onAddHost={() => {}}
			onUpdateAgent={() => {}}
			onToggleCollapse={(hostId) => (rowsFold = { ...rowsFold, [hostId]: !(rowsFold[hostId] ?? rowsFolded) })}
			onMove={(from, to) => {
				const next = [...rowsOrder];
				const [moved] = next.splice(from, 1);
				if (moved) next.splice(to, 0, moved);
				rowsOrder = next;
			}}
			onOpenPane={() => {}}
		/>
	</div>
{:else if screen === 'panehead'}
	<!--
		`?screen=panehead&w=<pane width>&theme=pdmux|dracula|light&tags=<0-6>&name=<chars>&slab=0&focus=<pane id>&run=1&runlabel=<chars>&runtags=<0-4>&intervened=1&reconnecting=1&lost=1&ended=ko`: the
		terminal grid as the desktop draws it (a slab, 2x2) with the longest head there is. Pane one is
		focused and carries a display name of `name` characters and `tags` long tags; pane two is a
		session waiting for a person; pane three is plain; pane four has a short name and two tags.
		Every pane is `w` wide, so the head is measured at the width the spec asks for.
	-->
	<div class="pdmux" data-harness="panehead" style="width:{paneHeadWidth * 2 + 1}px;height:360px;display:flex;flex-direction:column">
		<TerminalGrid
			layout={paneHeadLayout}
			hosts={paneHeadHosts}
			{adapter}
			sweepMs={0}
			slab={paneHeadSlab}
			transport={ended !== null ? 'ended' : query.get('reconnecting') === '1' ? 'reconnecting' : 'open'}
			connectionLost={query.get('lost') === '1'}
			t={ended !== null ? lostT : undefined}
			onFocus={(slotId) => (paneHeadLayout = focusSlot(paneHeadLayout, slotId))}
			onZoom={(slotId) => (paneHeadLayout = toggleZoom(paneHeadLayout, slotId))}
			paneActions={sizeQuery !== null ? appPill : undefined}
		/>
	</div>
	<!--
		With `size=`, the pill the app draws instead of the package's six buttons: output, zoom (a slab
		only; a detached window has no grid to zoom in) and the menu. The menu says when it holds "Fit to
		this screen" (`sizeInHead` false), and the sizes the app names it with.
	-->
	{#snippet appPill(actions: TerminalPaneActionContext)}
		<span class="pdmux-pane-acts">
			<button class="pdmux-ico" type="button" aria-label="Show output" onclick={actions.showOutput}>o</button>
			{#if paneHeadSlab}<button class="pdmux-ico" type="button" aria-label="Zoom" onclick={actions.toggleZoom}>z</button>{/if}
			<button
				class="pdmux-ico"
				type="button"
				aria-label="More"
				data-harness-menu
				data-harness-size-in-menu={actions.sizeInHead === false ? `${actions.sizeOffer?.session.cols}×${actions.sizeOffer?.session.rows}` : undefined}
				>m</button
			>
		</span>
	{/snippet}
{:else if screen === 'tree'}
<!--
	The `File tree` face, mounted on its own so its geometry can be measured.

	⚠ THE LINE IS DELIBERATELY LONGER THAN ANY COLUMN THIS EVER GETS. Whether a file
	viewer scrolls sideways cannot be asserted on content that fits.
-->
	<div class="pdmux pdmux-graph" data-harness="tree" style="width:900px;height:320px">
	<CommitDetail
		commit={{ sha: 'abc1234567890', subject: 'a commit', author: 'tester', date: 1_784_000_000 }}
		detail={{ body: '', files: [] }}
		view="tree"
		treeEntries={[{ path: 'src/a.ts', size: 12 }]}
		treePath="src/a.ts"
		blob={{
			path: 'src/a.ts',
			lines: [
				'const wide = ' + "'x'".repeat(120) + ';',
				'const narrow = 1;',
			],
			// ⚠ TRUNCATED ON PURPOSE. The note it draws used to be auto-placed into the
			// line-number column and set that column's width — see the spec below.
			truncated: true,
		}}
	/>
</div>
{:else}
	<div
		class="pdmux pdmux-shell"
		data-harness-layout={JSON.stringify(layout)}
		data-sidebar={layout.sidebarOpen ? 'open' : 'hidden'}
		data-list-float={layout.sidebarOpen ? 'open' : 'closed'}
		data-dock="open"
		style="--pdmux-left:{layout.sidebarWidth}px;--pdmux-right:{layout.dockWidth}px"
	>
		<!-- `onAddHost` is supplied so the column carries its trailing tile here too: it is the
		     last thing in the scroll content, and the geometry checks measure that content. -->
		<HostSidebar
			{cards}
			connection={lost ? 'reconnecting' : 'online'}
			t={lostT}
			now={seconds}
			onAddHost={() => {}}
			onUpdateAgent={() => {}}
			onToggleCollapse={(hostId) => (folded = { ...folded, [hostId]: !folded[hostId] })}
			onMove={(from, to) => {
				const next = [...order];
				const [moved] = next.splice(from, 1);
				if (moved) next.splice(to, 0, moved);
				order = next;
			}}
			onOpenPane={(index) => (openedPane = index)}
		/>
		<output hidden data-harness-order={order.join(',')} data-harness-pane={openedPane ?? ''}></output>
		<SplitHandle onCommit={(delta) => (layout = setSidebarWidth(layout, layout.sidebarWidth + delta))} />
		<!-- Roles by name, as the app's shell marks them: an unmarked child is auto-placed, and
		     since the rail track (0px here) came first that put the terminals in it. -->
		<div class="pdmux pdmux-panel" data-pdmux-region="terminal">
			<TerminalGrid
				{layout}
				{hosts}
				{adapter}
				sweepMs={0}
				paneClickAction={query.has('body-focus') ? 'focus' : undefined}
				onFocus={(slotId) => (layout = focusSlot(layout, slotId))}
				onReadHistory={historyAnswer}
				onZoom={(slotId) => (layout = toggleZoom(layout, slotId))}
				connectionLost={Boolean(lost)}
				transport={ended !== null ? 'ended' : missing !== null ? 'idle' : undefined}
				t={lostT}
			/>
		</div>
		<SplitHandle invert />
		<div class="pdmux pdmux-graph" data-pdmux-region="dock">
			<GitGraph
				{commits}
				refs={[{ name: 'main', kind: 'local', sha: commits[0]?.sha }]}
				head={commits[0]?.sha}
				uncommitted={uncommittedSummary({ unstaged: 3 })}
				uncommittedLabel="modified 3"
				selectedSha={selected}
				onSelect={(sha) => (selected = sha)}
			/>
			<!-- ⚠ `view="changes"` AND A CHOSEN FILE, ON PURPOSE. The tab chrome lives in
			     `apps/web` now (this package cannot import shadcn — [TC-PDUI-030]), so both
			     the face and the open file are props, and neither default puts a patch on
			     screen. `[TC-PDUI-042]` exists to prove a patch longer than the cap SCROLLS
			     inside the panel, and it caught this itself: without them its own guard
			     failed with "the harness patch must exceed the cap, or this proves
			     nothing". -->
			<CommitDetail commit={selectedCommit} {detail} view="changes" selectedPath="src/a.ts" />
		</div>
	</div>
{/if}

<!--
	`?picker&activity=ko`: the target picker over the grid, on a host whose sessions say the longest
	things a row can carry (a waiting AI CLI with model, effort and minutes) beside short ones.
-->
{#if query.has('picker')}
	<TerminalTargetPicker
		hosts={[{ id: 'h1', name: 'alpha', online: true, sessions: [
			{ name: 'work', backend: 'tmux', attached: 1, windows: 1, activity: { state: 'waiting', source: 'hook', profile: 'opencode', model: 'local/qwen3-27b', effort: 'high', since } },
			{ name: 'build-and-test-runner', backend: 'tmux', attached: 0, windows: 3, activity: { state: 'busy', source: 'hook', profile: 'claude', model: 'Opus 5.5', effort: 'xhigh', since } },
			{ name: 'spare', backend: 'tmux', attached: 0, windows: 1, activity: { state: 'shell' } },
			{ name: 'quiet', backend: 'tmux', attached: 0, windows: 1 },
		] }]}
		anchor={{ x: 320, y: 60 }}
		t={lostT}
	/>
{/if}
