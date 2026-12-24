<script lang="ts">
	/**
	 * One host: what is running on it, what it is using, and where to open it.
	 *
	 * ⚠ ONE LEFT EDGE (2026-12-10). Every line of the row — the name, the terminal numbers, the
	 * activity, the update and power badges, the labels of the expanded widgets — starts where
	 * the name starts. Before this a single host had four left edges (grip, name, update row,
	 * widget labels, and the numbers at a fifth on a phone) and read as parts stacked on each
	 * other rather than one thing. What sits left of that edge sits in two fixed columns: the
	 * reachability dot in the slot the column's nav icons use, and the reorder grip in the
	 * sidebar's own inset, both outside the text so neither moves it.
	 *
	 * The header is `[dot][name] … [⚙][chevron]`. A "busy"/"idle" chip used to sit here and
	 * was dropped: it merely restated the agent count in colour, and could not tell an agent
	 * waiting at a prompt from one doing work. A stopped/unknown mark stays — without it a
	 * card whose every value is a dash looks broken instead of switched off — and it keeps the
	 * rule the chip was dropped for: three states, and never colour alone. `unknown`
	 * (disabled — nobody is asking) stays separable from `offline` (asked, no answer), and the
	 * state name travels in `title` + `aria-label`.
	 *
	 * That mark has been three things. An 8px COLOURED DISC beside the ⚙, reported as a pinhead
	 * saying nothing but its hue. Then a chain link at the ⚙'s 16px, joined / parted / dashed —
	 * right about the shape, wrong about the place: beside the ⚙ it read as a "link" BUTTON.
	 * It is now a status dot before the name, where a list's status is looked for, and the
	 * SHAPE is still the channel: filled (reachable), a ring (no answer), a dashed ring (not
	 * asked). Colour is the accent on top.
	 */
	import IdentityIcon from './IdentityIcon.svelte';
	import ActivityIcon from './ActivityIcon.svelte';
	import {
		type ActivityCounts,
		type AgentRow,
		type CardPrefs,
		HOT_PCT,
		type HostSeries,
		SWAP_HOT_PCT,
		type ServiceOption,
		cardPrefs,
	} from '@pdmux/core';
	import { type Translate, translator } from '../i18n.js';
	import type { HostResources, HostSummary } from '../types.js';
	import ResourceRow from './ResourceRow.svelte';
	import ServiceLauncher from './ServiceLauncher.svelte';
	import UsageGaugeRow from './UsageGaugeRow.svelte';

	interface Props {
		host: HostSummary;
		agents?: readonly AgentRow[];
		resources?: HostResources;
		history?: HostSeries | null;
		services?: readonly ServiceOption[];
		prefs?: CardPrefs;
		/** Folded to its header. The widgets keep their own settings while hidden. */
		collapsed?: boolean;
		now?: number;
		windowSec?: number;
		windowLabels?: Record<string, string>;
		t?: Translate;
		onOpenService?: (url: string, hostId: string) => void;
		onOpenSettings?: (hostId: string, anchor: HTMLElement) => void;
		/** Absent = no fold control is drawn, and the card is always open. */
		onToggleCollapse?: (hostId: string) => void;
		/** Absent = no control is drawn, even when `host.update` says one is offered. */
		onUpdateAgent?: (hostId: string, anchor: HTMLElement) => void;
		/**
		 * Terminal cells (0-based, the same number the pane header shows as `#N`) that are
		 * open on this host. Drawn beside the name, folded or not.
		 */
		panes?: readonly number[];
		/** Absent = the pane numbers are text, not buttons. */
		onOpenPane?: (index: number) => void;
		/**
		 * How many of the host's sessions an AI CLI is working in, how many wait for a person
		 * and how many are empty shells (`countActivity`). Absent, or all zero, draws nothing:
		 * a host whose agent reports no activity is not a host with none.
		 */
		activity?: ActivityCounts | null;
		/**
		 * The reorder grip. Absent = no grip. The column owns the gesture (it knows where the
		 * other cards are); the card only reports a press and arrow keys.
		 */
		onGripPointerDown?: (hostId: string, event: PointerEvent) => void;
		onGripKey?: (hostId: string, delta: -1 | 1) => void;
		/** This card is being carried by the reorder gesture. */
		dragging?: boolean;
		/** The carried card will land on this side of this card. */
		drop?: 'before' | 'after' | null;
	}

	let {
		host,
		agents = [],
		resources = {},
		history = null,
		services = [],
		prefs,
		collapsed = false,
		now,
		windowSec = 3600,
		windowLabels = {},
		t,
		onOpenService,
		onOpenSettings,
		onToggleCollapse,
		onUpdateAgent,
		panes = [],
		onOpenPane,
		activity = null,
		onGripPointerDown,
		onGripKey,
		dragging = false,
		drop = null,
	}: Props = $props();

	const tr = $derived(translator(t));
	const widgets = $derived(prefs ?? cardPrefs(undefined, host.id));
	const offline = $derived(host.state !== undefined && host.state !== 'online');
	const reach = $derived(host.state ?? 'online');
	/** Always a name, for every state — the dot is never the only thing that says it. */
	const reachLabel = $derived(
		reach === 'offline'
			? tr('pdmux.host.stopped', 'stopped')
			: reach === 'unknown'
				? tr('pdmux.host.unknown', 'unknown')
				: tr('pdmux.host.online', 'online'),
	);
	/**
	 * ⚠ A CARD IS ONLY FOLDED IF SOMETHING CAN UNFOLD IT. `collapsed` arrives from a
	 * persisted preference and `onToggleCollapse` from the consumer, and they can
	 * disagree — a saved fold outlives the app that stopped passing the callback. Then
	 * the honest answer is OPEN: a header with no chevron and no body is a card the
	 * user cannot get back, and nothing on screen would say why.
	 */
	const folded = $derived(collapsed && onToggleCollapse !== undefined);
	const reorderLabel = $derived(tr('pdmux.card.reorder', 'move card ({name})').replaceAll('{name}', host.name));
	const paneLabel = (index: number): string =>
		tr('pdmux.card.paneJump', 'go to terminal #{n}').replaceAll('{n}', String(index + 1));
	const foldLabel = $derived(
		folded ? tr('pdmux.card.expand', 'expand card') : tr('pdmux.card.collapse', 'collapse card'),
	);
	// SWAP sits under MEM, not at the end: it is the same question one level down,
	// and a person reading "MEM 94%" wants the next line to say whether the machine
	// is already paging. DISK answers "will it run out of room", which is a
	// different question and belongs after both halves of the first one.
	const rows = $derived([
		{ key: 'cpu' as const, label: 'CPU', pct: resources.cpuPct, hint: '', hot: HOT_PCT },
		{ key: 'mem' as const, label: 'MEM', pct: resources.memPct, hint: resources.memHint ?? '', hot: HOT_PCT },
		{
			key: 'swap' as const,
			label: 'SWAP',
			pct: resources.swapPct,
			hint: resources.swapHint ?? '',
			hot: SWAP_HOT_PCT,
		},
		{ key: 'disk' as const, label: 'DISK', pct: resources.diskPct, hint: resources.diskHint ?? '', hot: HOT_PCT },
	]);

	/**
	 * The row's left bar (`.pdmux-card[data-pdmux-accent]`): `down` when the host does not
	 * answer, `attention` when a session on it waits for a person. Nothing otherwise — a bar on
	 * every row would mark none of them. The words on the row still say which it is.
	 */
	const accent = $derived(
		reach === 'offline' ? 'down' : (activity?.attention ?? 0) > 0 ? 'attention' : undefined,
	);

	const activityParts = $derived(
		activity
			? ([
					['attention', activity.attention, tr('pdmux.card.activity.attention', '{n} need you')],
					['working', activity.working, tr('pdmux.card.activity.working', '{n} working')],
					['free', activity.free, tr('pdmux.card.activity.free', '{n} empty')],
				] as const)
					.filter(([, count]) => count > 0)
					.map(([tone, count, words]) => ({ tone, text: words.replaceAll('{n}', String(count)) }))
			: [],
	);
	/** The update badge exists: a job in flight always, an offer only for someone who can act on it. */
	const updateShown = $derived(Boolean(host.update) && (host.update?.kind === 'busy' || onUpdateAgent !== undefined));
	const hasMeta = $derived(panes.length > 0 || activityParts.length > 0 || Boolean(host.power) || updateShown);
	const hasBody = $derived(!folded && (widgets.agents || widgets.resources || widgets.links));
</script>


<article
	class="pdmux pdmux-card"
	data-pdmux-host={host.id}
	data-pdmux-state={host.state ?? 'online'}
	data-pdmux-collapsed={folded ? 'true' : 'false'}
	data-pdmux-accent={accent}
	data-pdmux-dragging={dragging ? 'true' : undefined}
	data-pdmux-drop={drop ?? undefined}
>
	<header class="pdmux-card-head" data-pdmux-foldable={onToggleCollapse ? 'true' : undefined}>
		<!--
			The reorder grip — the handle of the whole row, so it comes first and sits at the left
			edge, where a list's handles are looked for. It is positioned in the sidebar's own inset,
			outside the text column, so it costs the name nothing and nothing lines up against it.
			Quiet until the row is pointed at or holds focus on a fine pointer; always there on touch,
			which has no hover to wait for. Six dots, drawn (lucide `grip-vertical`, ISC). Arrow keys
			move the row one place while it has focus.
		-->
		{#if onGripPointerDown || onGripKey}
			<button
				class="pdmux-card-grip"
				type="button"
				aria-label={reorderLabel}
				title={reorderLabel}
				data-pdmux-grip
				onpointerdown={(event) => onGripPointerDown?.(host.id, event)}
				onkeydown={(event) => {
					if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
					event.preventDefault();
					onGripKey?.(host.id, event.key === 'ArrowUp' ? -1 : 1);
				}}
			>
				<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
					<circle cx="9" cy="5" r="1.6" /><circle cx="9" cy="12" r="1.6" /><circle cx="9" cy="19" r="1.6" />
					<circle cx="15" cy="5" r="1.6" /><circle cx="15" cy="12" r="1.6" /><circle cx="15" cy="19" r="1.6" />
				</svg>
			</button>
		{/if}
		<!--
			Reachability: ONE FAMILY, THREE SILHOUETTES — a filled dot (connected), a ring (asked, no
			answer), a dashed ring (nobody is asking). The labels say the same in words.

			⚠ THE SHAPE IS THE CHANNEL, the colour is the accent. Whoever cannot separate green from
			red still sees a dot or a hole, and `unknown` stays its own texture rather than a dimmer
			`offline`. The dash comes from the stylesheet, so the drawing is the same ring as
			`offline`'s: a host nobody asks is drawn as not-known, not as a third kind of broken.

			⚠ A READOUT, NOT A CONTROL: no hover, no focus, no pointer. In the slot the column's nav
			icons use, so the dot sits under them and the name under their labels.
		-->
		<span class="pdmux-state-dot" data-pdmux-reach={reach} role="img" title={reachLabel} aria-label={reachLabel}>
			<svg viewBox="0 0 10 10" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
				<circle cx="5" cy="5" r="3.5" fill={reach === 'online' ? 'currentColor' : 'none'} />
			</svg>
		</span>
		{#if host.identity}<IdentityIcon {...host.identity} />{/if}
		<span data-pdmux-name title={host.name}>{host.name}</span>
		<!--
			The gear is drawn, not typed: `⚙` is an emoji-presentation codepoint, a flat glyph here
			and a colour sticker on a phone. An inline path is one shape everywhere and costs no
			dependency (this package has exactly one peer). On a fine pointer it waits for the row's
			hover or focus and then sits over the end of the name, which steps back to make room; it
			takes no width at rest. On touch it is always there and takes its place in the row.
		-->
		<button
			class="pdmux-cog"
			type="button"
			aria-label={tr('pdmux.card.settings', 'card settings')}
			onclick={(event) => onOpenSettings?.(host.id, event.currentTarget as HTMLElement)}
		>
			<svg
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2"
				stroke-linecap="round"
				stroke-linejoin="round"
				aria-hidden="true"
			>
				<path
					d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
				/>
				<circle cx="12" cy="12" r="3" />
			</svg>
		</button>
		<!--
			The disclosure control CLOSES the header (2026-12-10). It used to open it, tree-style, and
			that put three glyphs before every name and pushed the text column — and with it every
			widget, which needs the width for its gauges — 50px in. Trailing is also how shadcn's own
			collapsible sidebar items carry it (`ChevronRight` at `ml-auto`, turned 90° open), and
			with the ⚙ waiting for hover the trailing cluster at rest is this one control.

			⚠ One path, rotated by the stylesheet: a second chevron for the open state would be two
			shapes to keep in agreement. Path data is lucide's `chevron-right` (ISC).
		-->
		{#if onToggleCollapse}
			<button
				class="pdmux-card-fold"
				type="button"
				aria-expanded={!folded}
				aria-label={foldLabel}
				title={foldLabel}
				data-pdmux-fold
				onclick={() => onToggleCollapse(host.id)}
			>
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
				>
					<path d="m9 18 6-6-6-6" />
				</svg>
			</button>
		{/if}
	</header>
	<!--
		The row's second line, and the only one a folded row keeps: where the host is open, what
		its sessions are doing, and the machine's and the agent's state. One wrapping flex line, so
		whatever wraps starts again at the name's edge. Muted, small, quiet — the name is the row.
	-->
	{#if hasMeta}
		<div class="pdmux-card-meta" data-pdmux-card-meta>
			<!--
				Which terminals show this host, as the pane headers number them (`#3`). Not in the
				header: there they cost the name most of a 300px row (`dev-p…` with `#3 #4`,
				2026-10-26), and the name is what identifies the host.

				⚠ ONE TERMINAL MARK, THEN BARE NUMBERS. Written `#1 #2 #3 #4 #5` the five took 99px,
				and with the activity beside them a folded row went to three lines (2026-12-10). The
				`#` is said once, by the icon; each button's name and tooltip still say `#3`.
				Path data is lucide's `terminal` (ISC).
			-->
			{#if panes.length}
				<div class="pdmux-card-panes" data-pdmux-panes title={panes.map((index) => `#${index + 1}`).join(' ')}>
					<svg
						class="pdmux-card-panes-mark"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						aria-hidden="true"><path d="m4 17 6-6-6-6" /><path d="M12 19h8" /></svg
					>
					{#each panes as index (index)}
						{#if onOpenPane}
							<button
								type="button"
								class="pdmux-card-pane"
								data-pdmux-pane-jump={index}
								aria-label={paneLabel(index)}
								title={paneLabel(index)}
								onclick={() => onOpenPane(index)}>{index + 1}</button
							>
						{:else}
							<span class="pdmux-card-pane" data-pdmux-pane-jump={index} title={`#${index + 1}`}>{index + 1}</span>
						{/if}
					{/each}
				</div>
			{/if}
			<!--
				What the host's sessions are doing, in the order a person acts on it: who is waiting for
				them, who is working, where a new task could go. Words with every icon, never colour alone.
			-->
			{#if activityParts.length}
				<div class="pdmux-card-activity" data-pdmux-card-activity title={activityParts.map((part) => part.text).join(' · ')}>
					{#each activityParts as part (part.tone)}
						<span class="pdmux-card-activity-part" data-pdmux-activity={part.tone}>
							<ActivityIcon tone={part.tone} />
							{part.text}
						</span>
					{/each}
				</div>
			{/if}
			<!--
				The machine's power and the agent's update, as BADGES on this line — they used to be
				full-width sentence rows of their own and made a folded host three or four lines tall.

				⚠ CONDITIONAL, WHICH IS HALF THE DESIGN. Drawn only when there is something to say, so
				a fleet with nothing to report pays no pixels — the deleted busy/idle chip must not
				come back by this door.

				⚠ THE WORD CARRIES THE STATE, NOT THE COLOUR. The badge shows `short` (one word) when
				the app gives one and the whole `label` otherwise; `label` is always the accessible name
				and the tooltip, so the version or the phase is one hover or one screen-reader read
				away, and the row still works in greyscale.

				⚠ THEY SURVIVE A FOLD. Folding is decluttering, not muting: the widgets it hides answer a
				question you can ask again whenever you like, while this is the only place a sleeping
				machine or a stale agent ever says so — and the rarely-watched host is exactly the one
				whose agent goes stale unnoticed.

				Power is never a control here: waking happens in the pane, where the terminals that need
				it are. A running update is not a disabled button either — there is no control at all,
				which is a stronger promise than one the DOM can be talked out of.
			-->
			{#if host.power}
				<span
					class="pdmux-card-power"
					data-pdmux-widget="power"
					data-pdmux-power={host.power.kind}
					role="img"
					aria-label={host.power.label}
					title={host.power.label}
				>
					{#if host.power.kind === 'busy'}
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg>
					{:else if host.power.kind === 'asleep'}
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>
					{:else if host.power.kind === 'error'}
						<svg viewBox="0 0 24 24" aria-hidden="true"
							><path d="M10.3 4.3 2.6 18a1.5 1.5 0 0 0 1.3 2.2h16.2a1.5 1.5 0 0 0 1.3-2.2L13.7 4.3a1.5 1.5 0 0 0-2.6 0Z" /><path
								d="M12 9v4"
							/><path d="M12 17h.01" /></svg
						>
					{:else}
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v10" /><path d="M18.4 6.6a9 9 0 1 1-12.77.04" /></svg>
					{/if}
					<span>{host.power.short ?? host.power.label}</span>
				</span>
			{/if}
			{#if host.update && updateShown}
				{#if host.update.kind === 'busy'}
					<span
						class="pdmux-card-update"
						data-pdmux-widget="update"
						data-pdmux-update="busy"
						role="img"
						aria-label={host.update.label}
						title={host.update.label}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg>
						<span>{host.update.short ?? host.update.label}</span>
					</span>
				{:else if onUpdateAgent}
					<button
						class="pdmux-card-update"
						data-pdmux-widget="update"
						data-pdmux-update={host.update.kind}
						type="button"
						aria-label={host.update.label}
						title={host.update.label}
						onclick={(event) => onUpdateAgent(host.id, event.currentTarget as HTMLElement)}
					>
						{#if host.update.kind === 'urgent'}
							<svg viewBox="0 0 24 24" aria-hidden="true"
								><path d="M10.3 4.3 2.6 18a1.5 1.5 0 0 0 1.3 2.2h16.2a1.5 1.5 0 0 0 1.3-2.2L13.7 4.3a1.5 1.5 0 0 0-2.6 0Z" /><path
									d="M12 9v4"
								/><path d="M12 17h.01" /></svg
							>
						{:else}
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></svg>
						{/if}
						<span>{host.update.short ?? host.update.label}</span>
					</button>
				{/if}
			{/if}
		</div>
	{/if}

	<!--
		The expanded widgets, in ONE inset block: a muted surface inside the row, its text on the
		name's edge. Without it the gauges and sparklines ran straight into the next host's name
		with nothing to say where one host ended (2026-12-10).
	-->
	{#if hasBody}
		<div class="pdmux-card-body" data-pdmux-card-body>
			{#if widgets.agents}
				<ul class="pdmux-widget" data-pdmux-widget="agents">
					{#each agents as row (row.provider)}
						<UsageGaugeRow {row} {windowLabels} {t} />
					{/each}
				</ul>
			{/if}

			{#if widgets.resources}
				<ul class="pdmux-widget" data-pdmux-widget="resources">
					{#each rows as row (row.key)}
						<ResourceRow
							label={row.label}
							pct={row.pct}
							samples={history?.[row.key] ?? []}
							{now}
							{windowSec}
							hint={row.hint}
							hotPct={row.hot}
							{t}
						/>
					{/each}
				</ul>
			{/if}

			{#if widgets.links}
				<div data-pdmux-widget="links">
					<ServiceLauncher options={services} disabled={offline} {t} onOpen={(url) => onOpenService?.(url, host.id)} />
				</div>
			{/if}
		</div>
	{/if}
</article>
