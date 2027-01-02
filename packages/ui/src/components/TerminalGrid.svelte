<script lang="ts">
	/**
	 * The grid of positional cells.
	 *
	 * A pane element is created ONCE per slot and then kept mounted while it scrolls
	 * off the current page — moving it would reconnect its terminal. Paging and zoom
	 * only flip visibility and CSS order, and the grid's auto-placement lays the
	 * visible ones out in cell order.
	 *
	 * The exception, and the reason it exists: a mounted terminal holds a live session
	 * client, and an idle-stop policy counts any attached client as activity — a
	 * forgotten tab would keep hosts awake forever. Hidden panes are therefore
	 * released after a TTL, a cell that no longer exists is released at once, and a
	 * count cap evicts the oldest hidden ones.
	 */
	import { untrack, type Snippet } from 'svelte';
	import {
		GRID_COLUMNS,
		type CellRect,
		type ClickAction,
		type GridHost,
		type TerminalLayout,
		type TerminalSlot,
		adoptNativeSession,
		normalizeTerminalPresentation,
		resolveSessionSlot,
		samePaneTarget,
		dropTargetIndex,
		emptyCellKind,
		isSlotReachable,
		slotAgentUpdate,
		slotSession,
		sessionIconKey,
		slotRun,
		orphanPaneIds,
		soloIndex,
		stalePaneIds,
		visibleIndexes,
		visibleSlots,
		type HistoryLine,
	} from '@pdmux/core';
	import { type Translate, translator } from '../i18n.js';
	import type { PictureAnswer, PictureSending, TerminalPaneActionContext } from '../types.js';
	import type { TerminalAdapter } from '../adapters/terminal-adapter.js';
	import type { TerminalSurfaceFactory } from '../adapters/terminal-surface.js';
	import type { FileLinkAnswer, FileLinkTarget } from '../adapters/terminal-file-links.js';
	import { HostNames } from '../host-names.js';
	import EmptyCell from './EmptyCell.svelte';
	import TerminalPane from './TerminalPane.svelte';

	interface Props {
		layout: TerminalLayout;
		hosts?: readonly GridHost[];
		adapter: TerminalAdapter;
		createSurface?: TerminalSurfaceFactory;
		/** How long a hidden pane may keep its session client. */
		idleTtlMs?: number;
		maxPanes?: number;
		/** How often the eviction rules are applied. 0 disables the timer (tests). */
		sweepMs?: number;
		/**
		 * False while the whole grid is off screen — a narrow screen showing another tab.
		 *
		 * ⚠ It is passed straight to the panes and NEVER mixed into `visibleIds`. That set
		 * drives the hidden-pane bookkeeping below, and `stalePaneIds` releases a pane that
		 * has been hidden for ten minutes: an in-app tab switch would then detach every
		 * session while the user reads the commit graph, and a plain `shell` pane would take
		 * its work with it. Switching tabs is not the user walking away.
		 */
		onScreen?: boolean;
		/** Show each live pane's soft-keyboard helper row (a phone). */
		keyBar?: boolean;
		/** The drawn height of the key row on screen, in px; 0 when it goes. At most one pane draws one (`solo`). */
		onKeyRow?: (height: number) => void;
		/** A software keyboard is open: panes keep their rows. See `TerminalPane`'s `keyboard`. */
		keyboard?: boolean;
		t?: Translate;
		onAssign?: (index: number, anchor: HTMLElement) => void;
		onClose?: (index: number) => void;
		onRemove?: (index: number) => void;
		onZoom?: (slotId: string) => void;
		onFocus?: (slotId: string) => void;
		onDetach?: (slot: TerminalSlot) => void;
		/** Override body clicks only; header clicks still toggle zoom. Leaves saved preferences intact. */
		paneClickAction?: ClickAction;
		/** App-owned pane header controls, forwarded without changing package defaults. */
		paneActions?: Snippet<[TerminalPaneActionContext]>;
		/** App-owned temporary-shell explanation, forwarded to the pane's warning. */
		paneWarning?: Snippet;
		/** App-owned content for an unreachable pane; see `TerminalPane`'s `veil`. */
		paneVeil?: Snippet<[TerminalPaneActionContext]>;
		/** App-owned card over a pane's body; see `TerminalPane`'s `notice`. */
		paneNotice?: Snippet<[TerminalPaneActionContext]>;
		onSwap?: (from: number, to: number) => void;
		onExit?: (slotId: string, code: number | null) => void;
		onSessionResolved?: (slotId: string, sessionId: string) => void;
		onTerminateSession?: (slot: TerminalSlot) => void;
		/** Passed straight to every pane — see `TerminalPane` for why the app owns these. */
		onScrollback?: (slot: TerminalSlot, action: "enter" | "exit") => void;
		/** Draw the gesture readout over every pane. See `TerminalPane`; off by default. */
		diagnostics?: boolean;
		/** What the transport is doing — every pane says so while it is not `open`. */
		transport?: 'idle' | 'connecting' | 'open' | 'reconnecting' | 'ended' | 'closed';
		/**
		 * The transport for ONE host, when the adapter can tell hosts apart. A pane shows its
		 * own host's state; `transport` remains the answer for adapters that cannot.
		 */
		transportFor?: (hostId: string) => 'idle' | 'connecting' | 'open' | 'reconnecting' | 'ended' | 'closed';
		/** Every pane is cut off from the server; see `TerminalPane`'s `connectionLost`. */
		connectionLost?: boolean;
		/**
		 * Draw the grid as one slab in the terminal's own colours: cells flush, 1px rules between
		 * them, 28px heads. `background` and `foreground` are the terminal theme's (the xterm
		 * theme the user chose); every head, rule and muted word is mixed from those two, so the
		 * head and the terminal under it are one surface. `dark` puts the `dark` class on the
		 * subtree, so the app's controls in a head (shadcn) read their dark values on a dark
		 * terminal whatever the page's theme.
		 */
		slab?: false | { background: string; foreground: string; dark: boolean };
		/**
		 * Whose terminals these are. Another value is another person: every pane is made anew, also one whose host
		 * and session both of them have, so nothing one of them read or started to type is there for the other.
		 */
		owner?: string;
		/** The same per host, when the app can tell hosts apart; it wins over `connectionLost`. */
		connectionLostFor?: (hostId: string) => boolean;
		/** Panes the person reaches at view level only (`TerminalPane.readOnly`): no input, no key row. */
		readOnlyFor?: (slot: TerminalSlot) => boolean;
		/** Passed straight to the pane — `null` means the ask failed. See `TerminalPane`. */
		onReadHistory?: (
			slot: TerminalSlot,
		) => Promise<{ lines: HistoryLine[]; scrollback: boolean; screenOnly?: boolean } | null>;
		/** Passed straight to every pane: printed file paths as links. See `TerminalPane`. */
		resolveFiles?: (slot: TerminalSlot, paths: string[]) => Promise<(FileLinkAnswer | null)[]>;
		onOpenFile?: (slot: TerminalSlot, target: FileLinkTarget) => void;
		/** Passed straight to every pane: store a picture on the session's host. See `TerminalPane`. */
		onPicture?: (slot: TerminalSlot, picture: Blob, sending: PictureSending) => Promise<PictureAnswer>;
	}

	let {
		layout,
		hosts = [],
		adapter,
		createSurface,
		idleTtlMs = 10 * 60_000,
		maxPanes = 12,
		sweepMs = 30_000,
		onScreen = true,
		keyBar = false,
		onKeyRow,
		keyboard = false,
		t,
		onAssign,
		onClose,
		onRemove,
		onZoom,
		onFocus,
		onDetach,
		paneClickAction,
		paneActions,
		paneWarning,
		paneVeil,
		paneNotice,
		onSwap,
		onExit,
		onSessionResolved,
		onTerminateSession,
		onScrollback,
		onReadHistory,
		resolveFiles,
		onOpenFile,
		onPicture,
		diagnostics = false,
		transport = 'open',
		transportFor,
		connectionLost = false,
		connectionLostFor,
		readOnlyFor,
		slab = false,
		owner,
	}: Props = $props();

	const tr = $derived(translator(t));
	const cells = $derived(visibleSlots(layout));
	const indexes = $derived(visibleIndexes(layout));
	const columns = $derived(layout.zoomId ? 1 : (GRID_COLUMNS[layout.mode] ?? 2));
	/**
	 * Exactly one cell on screen: a phone (whose shell projects `soloLayout`, i.e. `tab`
	 * mode), a `tab` split, or a zoom. The panes need to know, because a touch pane that is
	 * the ONLY pane on screen must show its key row without waiting for a tap — nothing is
	 * focused on a phone until a finger lands. See `TerminalPane`'s `touchBar`.
	 */
	const solo = $derived(cells.length === 1);
	/**
	 * The one cell a single-column screen keeps. `null` means "everything shows" — a
	 * window of one (a phone's projected layout, a zoom) needs no marking, and marking
	 * it wrongly would hide the only pane on screen. The anchor must be IN the current
	 * window: focus can sit on another page, and an anchor nobody renders would blank
	 * the whole grid below the breakpoint.
	 */
	const stackAnchor = $derived.by(() => {
		if (cells.length <= 1) return null;
		const anchor = soloIndex(layout);
		return indexes.includes(anchor) ? anchor : (indexes[0] ?? 0);
	});
	const visibleIds = $derived(new Set(cells.filter(Boolean).map((slot) => (slot as TerminalSlot).id)));

	/**
	 * The live pane elements, in mount order.
	 *
	 * ⚠ A PANE IS OF ONE TERMINAL, NOT OF A SLOT ID. Kept by the id alone, a pane went on showing, and
	 * typing into, the terminal of the layout before: signed in, the title said a server's host and the
	 * keys went to this computer's shell, because both layouts start with the same id. A slot that names
	 * another terminal (`samePaneTarget`) gets another pane, under a key of its own: the old one is torn
	 * down with all it held (its socket, latched keys, a paste, pictures, size) and nothing is typed on.
	 *
	 * ⚠ SEEDED FROM THE FIRST WINDOW, NOT EMPTY. The `$effect` below is what maintains
	 * this list, and an effect runs AFTER the first render (and never during SSR). So an
	 * empty initial value means the very first paint draws a grid containing only the
	 * EMPTY cells — the filled ones render nothing at all, and CSS Grid collapses to as
	 * many tracks as there are children. A saved 3x3 with six terminals therefore paints
	 * as three full-height empty columns for ~400ms and then snaps into place: reported
	 * as "the layout is wrong after a refresh, and switching tabs fixes it" (a tab switch
	 * simply gave the effect time to run). On a phone the same gap shows the whole split
	 * before it collapses to one pane.
	 *
	 * Seeding costs nothing — the effect immediately agrees with this value — and it is
	 * the difference between a first paint that is right and one that is thrown away.
	 */
	// `untrack`: capturing the FIRST window is the whole point — this is a seed, not a
	// subscription. The effect below owns every update after it.
	interface MountedPane {
		key: number;
		/** What its terminal was opened for. Frozen: an id learnt since does not open it again. */
		slot: TerminalSlot;
		/** The same terminal as it is named now, with the id its host gave it. */
		known: TerminalSlot;
		/** The host has named its session, so an id in `known` is not only the layout's word. */
		told: boolean;
	}
	let nextPaneKey = 0;
	const paneFor = (slot: TerminalSlot): MountedPane => ({ key: nextPaneKey++, slot, known: slot, told: false });
	let mounted = $state.raw<MountedPane[]>(
		untrack(() => cells.filter((slot): slot is TerminalSlot => Boolean(slot)).map(paneFor)),
	);
	/** slot id -> epoch ms it went off screen (absent while visible). */
	let hiddenAt = $state<Record<string, number>>({});
	/** The `owner` the mounted panes were made for. */
	let madeFor = untrack(() => owner);

	/** A pane's terminal as the layout names it `now`; an id it already has is not lost to a layout without one. */
	function learn(known: TerminalSlot, now: TerminalSlot): TerminalSlot {
		const id = now.backend === 'native' ? { sessionId: now.sessionId ?? known.sessionId } : { tmuxId: now.tmuxId ?? known.tmuxId };
		return resolveSessionSlot({ ...now, ...id }, hosts);
	}

	// `pre`: a pane whose terminal is another one now goes before it is drawn, or its adapter is told of that other one.
	$effect.pre(() => {
		const ids = visibleIds;
		const current = untrack(() => mounted);
		const samePerson = madeFor === owner;
		madeFor = owner;
		const orphans = new Set(orphanPaneIds(current.map(({ slot }) => slot.id), layout.slots));
		// A cell that no longer exists can never come back: release it now rather than
		// after the TTL, so its session client detaches when the user expects it to. One
		// that names another terminal now is another pane, made when it is on screen.
		const kept = current.flatMap((pane) => {
			const now = layout.slots.find((slot) => slot?.id === pane.slot.id);
			if (!now || orphans.has(now.id)) return [];
			if (samePerson && samePaneTarget(pane.known, now)) {
				pane.known = learn(pane.known, now);
				return [pane];
			}
			return ids.has(now.id) ? [paneFor(now)] : [];
		});
		for (const slot of cells) {
			if (slot && !kept.some((pane) => pane.slot.id === slot.id)) kept.push(paneFor(slot));
		}
		if (kept.length !== current.length || kept.some((pane, i) => pane !== current[i])) mounted = kept;

		const stamps = untrack(() => hiddenAt);
		const updated: Record<string, number> = {};
		for (const { slot } of kept) {
			if (ids.has(slot.id)) continue;
			updated[slot.id] = stamps[slot.id] ?? Date.now();
		}
		const sameSize = Object.keys(updated).length === Object.keys(stamps).length;
		if (!sameSize || Object.keys(updated).some((id) => stamps[id] !== updated[id])) hiddenAt = updated;
	});

	function sweep(): void {
		const stale = new Set(
			stalePaneIds(
				mounted.map(({ slot }) => ({ id: slot.id, hiddenSince: hiddenAt[slot.id] ?? null })),
				Date.now(),
				{ ttlMs: idleTtlMs, max: maxPanes },
			),
		);
		if (!stale.size) return;
		mounted = mounted.filter(({ slot }) => !stale.has(slot.id));
	}

	/** The host named the pane's session: noted first, so the layout that takes the id in opens nothing. */
	function sessionResolved(pane: MountedPane, sessionId: string): void {
		const now = layout.slots.find((slot) => slot?.id === pane.slot.id);
		if (!now) return;
		// Opened by its name, and the layout has since named another session by that name: that one is shown.
		const other = !pane.told && !pane.slot.sessionId && now.sessionId && now.sessionId !== sessionId;
		pane.told = true;
		if (other) {
			mounted = mounted.map((entry) => (entry === pane ? paneFor(now) : entry));
			return;
		}
		pane.known = adoptNativeSession({ ...layout, slots: [pane.known] }, pane.slot.id, sessionId).slots[0] ?? pane.known;
		onSessionResolved?.(pane.slot.id, sessionId);
	}

	$effect(() => {
		if (!sweepMs) return;
		const timer = setInterval(sweep, sweepMs);
		return () => clearInterval(timer);
	});

	let root = $state<HTMLDivElement | null>(null);
	let dragFrom = $state<number | null>(null);
	let dropIndex = $state<number | null>(null);
	let rects: CellRect[] = [];

	/**
	 * Cell rects are measured ONCE per drag: the pointer is captured on the header, so
	 * everything after `pointerdown` is resolved from these rectangles rather than
	 * from the element under the pointer (an embedded terminal would swallow that).
	 */
	function measure(): CellRect[] {
		if (!root) return [];
		return [...root.querySelectorAll<HTMLElement>('[data-pdmux-cell]')]
			.filter((node) => !node.hasAttribute('hidden'))
			.map((node) => ({ index: Number(node.dataset.pdmuxCell), rect: node.getBoundingClientRect() }));
	}

	// The last name a host had while listed: a pane whose host left the list (its share ended) keeps naming it.
	const knownHostNames = new HostNames();
	const hostName = $derived(knownHostNames.read(hosts));
	// Mounted targets keep their original creation intent; personal display metadata
	// follows the current layout without recreating the PTY or its surface.
	const presentedSlot = (slot: TerminalSlot): TerminalSlot => {
		const { label: _label, tags: _tags, ...target } = slot;
		return { ...target, ...normalizeTerminalPresentation(layout.slots.find(current => current?.id === slot.id)) };
	};
	/** Window position of a mounted slot, or -1 while it is off screen. */
	const windowPosition = (slotId: string): number => cells.findIndex((cell) => cell?.id === slotId);
	const cellIndexOf = (slotId: string): number => {
		const position = windowPosition(slotId);
		return position >= 0 ? (indexes[position] ?? position) : layout.slots.findIndex((slot) => slot?.id === slotId);
	};
</script>

<div
	class="pdmux pdmux-grid"
	class:dark={slab && slab.dark}
	bind:this={root}
	style="--pdmux-cols:{columns}{slab ? `;--pdmux-slab-bg:${slab.background};--pdmux-slab-fg:${slab.foreground}` : ''}"
	data-pdmux-grid
	data-pdmux-slab={slab ? '' : undefined}
	data-pdmux-slab-light={slab && !slab.dark ? '' : undefined}
	data-pdmux-mode={layout.mode}
	aria-label={tr('pdmux.grid.label', 'terminals')}
>
	{#each mounted as pane (pane.key)}
		{@const slot = pane.slot}
		{@const sessionHost = hosts.find((host) => host.id === slot.hostId)}
		{@const session = slotSession(slot, hosts)}
		<TerminalPane
			slot={presentedSlot(slot)}
      sessionName={resolveSessionSlot(layout.slots.find(current => current?.id === slot.id) ?? slot, hosts).session}
      sessionTmuxId={resolveSessionSlot(layout.slots.find(current => current?.id === slot.id) ?? slot, hosts).tmuxId}
			index={cellIndexOf(slot.id)}
			hostName={hostName(slot.hostId)}
			{adapter}
			{createSurface}
			{t}
			reachable={isSlotReachable(slot, hosts)}
			elsewhere={sessionHost?.elsewhere ?? false}
			unshared={sessionHost?.unshared ?? false}
			agentUpdate={slotAgentUpdate(slot, hosts)}
			activity={session?.activity ?? null}
			sessionIcon={sessionIconKey(session, sessionHost?.online ?? false)}
			hostIdentity={sessionHost?.identity}
			reportedAt={sessionHost?.reportedAt ?? null}
			run={slotRun(slot, hosts)}
			zoomed={layout.zoomId === slot.id}
			focused={layout.focusId === slot.id}
			visible={visibleIds.has(slot.id)}
			stackAnchor={stackAnchor === null || cellIndexOf(slot.id) === stackAnchor}
			{onScreen}
			{keyBar}
			{onKeyRow}
			{keyboard}
			slab={Boolean(slab)}
			{solo}
			order={Math.max(0, windowPosition(slot.id))}
			dragging={dragFrom === cellIndexOf(slot.id)}
			dropTarget={dropIndex === cellIndexOf(slot.id) && dropIndex !== dragFrom}
			clickAction={paneClickAction ?? layout.clickAction}
			actions={paneActions}
			warning={paneWarning}
			veil={paneVeil}
			notice={paneNotice}
			{onAssign}
			{onZoom}
			{onFocus}
			{onClose}
			{onDetach}
			{onExit}
			onSessionResolved={(_slotId, sessionId) => sessionResolved(pane, sessionId)}
			{onTerminateSession}
			{onScrollback}
			{onReadHistory}
			{resolveFiles}
			{onOpenFile}
			{onPicture}
			{diagnostics}
			transport={transportFor ? transportFor(slot.hostId) : transport}
			connectionLost={connectionLostFor ? connectionLostFor(slot.hostId) : connectionLost}
			readOnly={readOnlyFor?.(slot) ?? false}
			onDragStart={(index) => {
				dragFrom = index;
				rects = measure();
			}}
			onDragMove={(_index, point) => (dropIndex = dropTargetIndex(rects, point))}
			onDragEnd={(index, point) => {
				const target = dropTargetIndex(rects, point);
				if (target != null && target !== index) onSwap?.(index, target);
				dragFrom = null;
				dropIndex = null;
			}}
		/>
	{/each}

	{#each cells as cell, position (indexes[position])}
		{#if !cell}
			{@const index = indexes[position] ?? position}
			<EmptyCell
				{index}
				order={position}
				kind={emptyCellKind(layout, index) === 'hole' ? 'hole' : 'padding'}
				stackAnchor={stackAnchor === null || index === stackAnchor}
				dropTarget={dropIndex === index && dropIndex !== dragFrom}
				slab={Boolean(slab)}
				{t}
				{onAssign}
				{onRemove}
			/>
		{/if}
	{/each}
</div>
