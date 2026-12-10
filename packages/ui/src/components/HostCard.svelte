<script lang="ts">
	/**
	 * One host: what is running on it, what it is using, and where to open it.
	 *
	 * The header carries the name and the settings trigger only. A "busy"/"idle" chip
	 * used to sit here and was dropped: it merely restated the agent count in colour,
	 * and could not tell an agent waiting at a prompt from one doing work. A
	 * stopped/unknown chip stays — without it a card whose every value is a dash looks
	 * broken instead of switched off.
	 *
	 * That chip is now a GLYPH beside the ⚙ rather than a word, because the word was the
	 * widest thing in a narrow column. The requirement it inherits is unchanged: three
	 * states, and never colour alone. `unknown` (disabled — nobody is asking) has to stay
	 * separable from `offline` (asked, no answer), and the state name travels in `title` +
	 * `aria-label` so the card still reads as switched-off rather than broken to anyone
	 * who cannot separate the hues.
	 *
	 * It was an 8px COLOURED DISC first, and that was reported as looking wrong beside the
	 * ⚙: two controls-sized shapes in a row and then a pinhead, saying nothing but its hue.
	 * A disc leans its whole meaning on colour — the label underneath it was the only other
	 * channel, and a label you have to hover for is not a channel you can glance at. A
	 * SHAPE reads at a glance and survives greyscale, so each state is now its own drawing
	 * at the ⚙'s own 16px.
	 */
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
	/**
	 * Where the name starts in the header, so the terminal-number row lines up under it: the
	 * grip ends 6px in (20px box, -8/-6 margins), the chevron 30px later (36px box, -6 margin),
	 * each followed by the header's 8px gap. Measured in the harness, not guessed (TC-PDUI-252).
	 */
	const nameIndent = $derived(
		(onGripPointerDown || onGripKey ? 14 : 0) + (onToggleCollapse ? 38 : 0),
	);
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
</script>

<article
	class="pdmux pdmux-card"
	data-pdmux-host={host.id}
	data-pdmux-state={host.state ?? 'online'}
	data-pdmux-collapsed={folded ? 'true' : 'false'}
	data-pdmux-accent={accent}
	data-pdmux-dragging={dragging ? 'true' : undefined}
	data-pdmux-drop={drop ?? undefined}
	style:--pdmux-card-name-indent={`${nameIndent}px`}
>
	<header class="pdmux-card-head">
		<!--
			The reorder grip, before everything else in the header: it is the handle of the
			whole card, and the left edge is where a list's handles are looked for. Six dots,
			drawn (lucide `grip-vertical`, ISC), narrower than the other controls because it is
			a handle rather than a button you aim at — the 36px hit box is kept vertically.
			Arrow keys move the card one place while it has focus.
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
			The disclosure control, and it goes FIRST — before the thing it discloses,
			which is where every tree and accordion has taught people to look for it. The
			right-hand cluster (reach mark, ⚙) is already two controls wide in a 300px
			column, and a third there would be the busy/idle chip's mistake again: spending
			the header's scarce width on something that has a better home.

			⚠ One path, rotated by the stylesheet. Drawing a second chevron for the open
			state would be two shapes to keep in agreement, and the rotation is also what
			makes the state legible while it changes.

			Path data is lucide's `chevron-right` (ISC, © Lucide Icons and Contributors),
			copied for the same reason the ⚙ and the link marks are.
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
		<span data-pdmux-name title={host.name}>{host.name}</span>
		<!--
			Reachability, drawn. ONE FAMILY, THREE SILHOUETTES: a chain link that is joined,
			parted, or dashed — which is exactly what the three labels already said in words
			(connected / disconnected / unknown), so the picture and the word agree.

			⚠ THE SHAPE IS THE CHANNEL, the colour is the accent. Whoever cannot separate green
			from red still sees a bar in the middle or a gap where it should be, and `unknown`
			stays its own thing rather than a dimmer `offline` — the point the busy/idle chip
			was dropped for and this one was kept for. Its dash comes from the stylesheet, so
			the path itself stays identical to the joined one: nothing is being reported as
			broken, we are simply not asking.

			Path data is lucide's `link-2` / `unlink-2` (ISC, © Lucide Icons and Contributors).
			Copied rather than imported for the same reason the ⚙ is: this package ships with
			exactly one peer dependency and an icon library is not worth breaking that for.
		-->
		<span
			class="pdmux-state-dot"
			data-pdmux-reach={reach}
			role="img"
			title={reachLabel}
			aria-label={reachLabel}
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
				{#if reach === 'offline'}
					<path d="M15 7h2a5 5 0 0 1 0 10h-2m-6 0H7A5 5 0 0 1 7 7h2" />
				{:else}
					<path d="M9 17H7A5 5 0 0 1 7 7h2" />
					<path d="M15 7h2a5 5 0 1 1 0 10h-2" />
					<path d="M8 12h8" />
				{/if}
			</svg>
		</span>
		<!--
			The gear is drawn, not typed. `⚙` is an emoji-presentation codepoint: the platform
			picks the font, so the same button was a flat glyph here and a colour sticker on a
			phone, at whatever size that font felt like. An inline path is one shape everywhere,
			inherits `currentColor` for the hover and focus states, and costs no dependency —
			this package has exactly one peer (svelte) and an icon library would not be worth
			breaking that for. Geometry (36px, 44px on a coarse pointer) is in the stylesheet.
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
	</header>
	<!--
		Which terminals show this host, as the pane headers number them (`#3`). A row of its own
		under the name, not beside it: in the header they cost the name most of a 300px card
		(`dev-p…` with `#3 #4`, 2026-10-26), and the name is what identifies the card. Only hosts
		with a terminal get the row; it stays when the card is folded, since "where is this host
		open" is exactly what a folded column is for.
	-->
	{#if panes.length}
		<div class="pdmux-card-panes" data-pdmux-panes title={panes.map((index) => `#${index + 1}`).join(' ')}>
			{#each panes as index (index)}
				{#if onOpenPane}
					<button
						type="button"
						class="pdmux-card-pane"
						data-pdmux-pane-jump={index}
						aria-label={paneLabel(index)}
						title={paneLabel(index)}
						onclick={() => onOpenPane(index)}>#{index + 1}</button
					>
				{:else}
					<span class="pdmux-card-pane" data-pdmux-pane-jump={index}>#{index + 1}</span>
				{/if}
			{/each}
		</div>
	{/if}

	<!--
		What the host's sessions are doing, in the order a person acts on it: who is waiting for
		them, who is working, where a new task could go. Kept when folded — "does anything need
		me" is what a folded column is for. Words with every icon, never colour alone.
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

	{#if widgets.agents && !folded}
		<ul class="pdmux-widget" data-pdmux-widget="agents">
			{#each agents as row (row.provider)}
				<UsageGaugeRow {row} {windowLabels} {t} />
			{/each}
		</ul>
	{/if}

	{#if widgets.resources && !folded}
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

	{#if widgets.links && !folded}
		<div data-pdmux-widget="links">
			<ServiceLauncher options={services} disabled={offline} {t} onOpen={(url) => onOpenService?.(url, host.id)} />
		</div>
	{/if}

	<!--
		⚠ A BODY ROW, NOT A HEADER GLYPH. The header is the scarce resource — the name
		truncates there and the busy/idle chip was deleted for spending it — but the
		body already carries three conditional rows, so a fourth costs the header
		nothing.

		⚠ AND IT IS CONDITIONAL, WHICH IS HALF THE DESIGN. A row that always rendered
		would be the deleted chip returning by the front door; a fleet with nothing to
		update pays no pixels at all.

		⚠ THE WORD CARRIES THE STATE, NOT THE COLOUR. `label` is the whole sentence and
		it is also the accessible name, so the card still works in greyscale and to a
		screen reader — the rule the reachability mark survived by and the chip did not.

		⚠ AND IT SURVIVES A FOLD — the one thing here that does. Folding is decluttering,
		not muting: the widgets it hides answer "how is this host doing right now", which
		is a question you can ask again whenever you like, while this row is the only
		place an agent that needs updating ever says so. A rarely-watched host is exactly
		the one whose agent goes stale unnoticed, so hiding this behind a chevron would
		make the fold quietly harmful. It is conditional already, so an up-to-date fleet
		still folds to bare headers.
	-->
	<!--
		The machine's power, under the same rules as the update row below: a body row, only when
		there is something to say, the word carrying the state, and it survives a fold — a card
		folded to its header must still say the machine is asleep. Not a control: waking happens in
		the pane, where the terminals that need it are.
	-->
	{#if host.power}
		<div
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
			<span>{host.power.label}</span>
		</div>
	{/if}
	{#if host.update}
		{#if host.update.kind === 'busy'}
			<!--
				⚠ NOT A DISABLED BUTTON. A second POST is impossible because there is no
				control here at all, which is a stronger promise than one the DOM can be
				talked out of.
			-->
			<div
				class="pdmux-card-update"
				data-pdmux-widget="update"
				data-pdmux-update="busy"
				role="img"
				aria-label={host.update.label}
				title={host.update.label}
			>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg>
				<span>{host.update.label}</span>
			</div>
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
					<svg viewBox="0 0 24 24" aria-hidden="true"
						><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M4 21h16" /></svg
					>
				{/if}
				<span>{host.update.label}</span>
			</button>
		{/if}
	{/if}
</article>
