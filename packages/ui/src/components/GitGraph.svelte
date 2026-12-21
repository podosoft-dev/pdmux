<script lang="ts">
	/**
	 * Read-only commit graph.
	 *
	 * READ-ONLY IS STRUCTURAL, not a setting: there is no checkout, merge, rebase,
	 * reset, fetch or push here — not disabled, absent. The component receives a
	 * snapshot and draws it.
	 *
	 * ⚠ The list is a SCROLL CONTAINER with a visible scrollbar. Overlay scrollbars
	 * hid the fact that a 300-row list had anything below the fold, and an unbounded
	 * list pushed the detail panel off screen entirely.
	 *
	 * ⚠ The lane SVG is an absolute overlay on the row stack, so the two MUST agree on
	 * how tall a row is. That number belongs to CSS (`--pdmux-row`, 40px under
	 * `@media (pointer: coarse)`), so it is MEASURED here and handed to the layout
	 * rather than assumed: when the geometry hard-coded 24 the overlay was `24n` tall
	 * over a `40n` list, and on every touch device the lanes and dots simply stopped
	 * about 60% of the way down.
	 */
	import {
		GEOM,
		type GraphEdge,
		type GraphRow,
		type RefInput,
		type UncommittedSummary,
		edgePath,
		graphSize,
		layoutGraph,
		refChips,
		remoteNames,
	} from '@pdmux/core';
	import { untrack } from 'svelte';
	import { type Translate, translator } from '../i18n.js';
	import { fitPaneTags } from '../pane-tags.js';

	interface CommitInput {
		sha: string;
		parents?: readonly string[];
		refs?: readonly string[];
		author?: string;
		date?: number | null;
		subject?: string;
	}

	interface Props {
		commits?: readonly CommitInput[];
		refs?: readonly RefInput[];
		/** Working-tree summary; when set, a dashed row is pinned above HEAD. */
		uncommitted?: UncommittedSummary | null;
		head?: string | null;
		selectedSha?: string | null;
		/** Formats a commit timestamp; the caller owns locale and timezone. */
		formatDate?: (epochSeconds: number) => string;
		/** Rendered in the working-tree row, e.g. "modified 11 · untracked 2". */
		uncommittedLabel?: string;
		t?: Translate;
		onSelect?: (sha: string) => void;
		/**
		 * Has an answer arrived? `false` means "not asked yet", and the difference is the
		 * whole point: an empty list rendered before the response says "there is nothing
		 * here" about something nobody has looked at. On a wide dock that reads as a
		 * blank column with a verdict in it, on every refresh. Defaults to `true` so a
		 * caller that renders from data it already holds is unaffected.
		 */
		ready?: boolean;
	}

	let {
		commits = [],
		refs = [],
		uncommitted = null,
		head = null,
		selectedSha = null,
		formatDate,
		uncommittedLabel = '',
		t,
		onSelect,
		ready = true,
	}: Props = $props();

	let rowsEl: HTMLDivElement | null = $state(null);
	// Widened deliberately: `GEOM` is `as const`, so an inferred `rowHeight` would be the
	// literal 24 and a measured height could never be assigned to it.
	let rowHeight = $state<number>(GEOM.row);
	/** Plain, NOT `$state`: read inside the effect below, where tracking it would re-run it. */
	let measured: number = GEOM.row;

	// Server render and first paint use the default; the measurement corrects it on mount,
	// before the browser paints. A media query cannot reach the SVG's `d` attributes, so
	// there is no declarative version of this.
	$effect(() => {
		const host = rowsEl;
		if (!host) return;
		const measure = (): void => {
			const first = host.querySelector<HTMLElement>('.pdmux-graph-row');
			const next = first ? first.getBoundingClientRect().height : 0;
			// Sub-pixel jitter (zoom, fractional DPR) must not re-lay-out the whole graph.
			if (next > 0 && Math.abs(next - measured) >= 0.5) {
				measured = next;
				rowHeight = next;
			}
		};
		measure();
		// The host's own height changes whenever a row's does, which is the only thing worth
		// re-measuring for — the row count changing costs one no-op measure. Guarded like
		// `TerminalPane`: jsdom has none, and the single measurement above still stands.
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(measure);
		observer.observe(host);
		return () => observer.disconnect();
	});

	let listEl: HTMLDivElement | null = $state(null);
	let lanesEl: HTMLDivElement | null = $state(null);

	/**
	 * The lane drawing is clipped to the lane budget (`--pdmux-graph-cap`, see `.pdmux-graph-rows`), so the
	 * list can be narrower than the lanes want. `cutBy` is how many lane columns lie beyond the clip; the
	 * clip shows a dotted edge and a "+N" pill when it is above zero.
	 */
	let cutBy = $state(0);
	/** The clip's own width when it cuts: the "+N" pill is drawn only where it fits whole beside the first lane's dot. */
	let cutRoom = $state(0);
	/** The optional columns a wide list shows (`columnTier`). */
	let cols = $state(3);
	/**
	 * How many of each commit's chips fit whole, keyed by sha; absent means "all of them". The rest
	 * fold into one "+N" chip (`fitPaneTags`). Chip widths never change with the list's width, so each
	 * label's width is measured once, while it is drawn, and kept in `chipWidths`.
	 */
	let shownChips = $state<Record<string, number>>({});
	const chipWidths = new Map<string, number>();
	/** The dotted edge (2px) and the gap before the subject (6px) inside a cut clip. */
	const CUT_EDGE = 8;
	/** Mirrors `--pdmux-graph-rest` of the tiers in `styles.css`: the subject's floor, the ref count, and the columns. */
	const TIER_REST = [170, 238, 358, 476] as const;
	const WIDE_SCREEN = '(min-width: 900px), (min-width: 600px) and (min-height: 481px)';
	const CHIP_GAP = 3;
	/** A chip longer than this ends in an ellipsis inside itself, as in a pane's head. */
	const CHIP_MAX = 120;
	/** The least a lone, shortened chip may be: an ellipsis and a letter or two. */
	const CHIP_FLOOR = 40;
	/** "+N" at the chip font, until the real one has been drawn and measured. */
	const MORE_FALLBACK = 30;

	$effect(() => {
		const list = listEl;
		const lanes = lanesEl;
		if (!list) return;
		const read = (): void => {
			if (lanes) {
				const next = hiddenLanes(lanes);
				if (next.hidden !== untrack(() => cutBy)) cutBy = next.hidden;
				if (next.room !== untrack(() => cutRoom)) cutRoom = next.room;
			}
			const tier = columnTier(list.clientWidth);
			if (tier !== untrack(() => cols)) cols = tier;
			const fits: Record<string, number> = {};
			for (const row of list.querySelectorAll<HTMLElement>('.pdmux-graph-row')) {
				const box = row.querySelector<HTMLElement>('.pdmux-graph-chips');
				const chips = box ? [...box.querySelectorAll<HTMLElement>('.pdmux-graph-chip')] : [];
				const sha = row.getAttribute('data-pdmux-sha');
				if (!box || !sha || chips.length === 0) continue;
				for (const chip of chips) {
					const key = `${chip.dataset.kind}\n${chip.title}`;
					// A folded chip is `display: none`; its width was kept the first time it was drawn.
					if (chip.getClientRects().length > 0) chipWidths.set(key, chip.scrollWidth + 2);
				}
				const widths = chips.map((chip) => Math.min(CHIP_MAX, chipWidths.get(`${chip.dataset.kind}\n${chip.title}`) ?? 0));
				// The room is what the row leaves, not what the box happens to be: the box shrinks to its
				// content, so measuring it would fold and unfold the same chips on every pass.
				const style = getComputedStyle(row);
				const gap = Number.parseFloat(style.columnGap) || 0;
				const inner = row.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
				let used = 0;
				let count = 0;
				for (const item of row.children) {
					if (item === box) continue;
					const el = item as HTMLElement;
					if (getComputedStyle(el).display === 'none') continue;
					count += 1;
					used += el.classList.contains('pdmux-graph-subject') ? Number.parseFloat(getComputedStyle(el).minWidth) || 0 : el.getBoundingClientRect().width;
				}
				const leftover = inner - used - gap * count;
				const quarter = inner * 0.25;
				const room = Math.max(0, Math.min(leftover, quarter));
				const more = box.querySelector<HTMLElement>('.pdmux-graph-more');
				const moreWidth = more && more.getClientRects().length > 0 ? more.getBoundingClientRect().width : MORE_FALLBACK;
				if (widths.some((width) => width === 0)) continue;
				const fit = fitPaneTags(widths, room, CHIP_GAP, moreWidth);
				// Not even one whole chip: the first (the checked-out branch, when there is one) is still
				// drawn, shortened by its own ellipsis, if the room beside the count is enough to read
				// a few letters of it. A bare count is the last resort, not the first.
				const beside = room - (chips.length > 1 ? CHIP_GAP + moreWidth : 0);
				fits[sha] = chips.length === 1 || (fit.shown === 0 && beside >= CHIP_FLOOR) ? 1 : fit.shown;
			}
			const keys = Object.keys(fits);
			const current = untrack(() => shownChips);
			const same = keys.length === Object.keys(current).length && keys.every((key) => current[key] === fits[key]);
			if (!same) shownChips = fits;
		};
		// A row height change also rebuilds the graph. Remeasure its chips without
		// replacing the list observer during the rows' resize notification.
		$effect(() => {
			void graph.rows;
			read();
		});
		if (typeof ResizeObserver === 'undefined') return;
		// Folding chips changes layout, so the read runs a frame later: inside the observer's own callback
		// it would end the frame with "ResizeObserver loop completed with undelivered notifications".
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(read);
		});
		observer.observe(list);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
		};
	});

	/**
	 * How many lane columns lie beyond the clip: exactly the lanes whose drawing is not whole inside it, so
	 * the "+N" is a count a person can check against the picture. A lane at index i is drawn from
	 * `GEOM.pad + i * GEOM.lane` and its dot reaches `GEOM.dot` past that. The clip is the first row's left
	 * padding (the lane budget, `--pdmux-graph-cap`); when it cuts, the dotted edge and a small gap before the
	 * subject take 8px of it (`.pdmux-graph-lanes[data-cut]`), and that is part of what is visible.
	 */
	function hiddenLanes(lanes: HTMLElement): { hidden: number; room: number } {
		const row = lanes.parentElement?.querySelector<HTMLElement>('.pdmux-graph-row');
		if (!row) return { hidden: 0, room: 0 };
		const cap = Number.parseFloat(getComputedStyle(row).paddingLeft) || 0;
		const total = Math.max(1, Math.round((size.width - GEOM.pad * 2) / GEOM.lane));
		const wholeIn = (room: number): number => Math.max(0, Math.floor((room - GEOM.pad - GEOM.dot) / GEOM.lane) + 1);
		if (wholeIn(cap) >= total) return { hidden: 0, room: cap };
		return { hidden: Math.max(0, total - wholeIn(cap - CUT_EDGE)), room: cap - CUT_EDGE };
	}

	/**
	 * Which of the optional columns (sha, date, author) a wide list shows, as the number of them: 0 to 3. The
	 * stylesheet drops them by the list's width alone; this also keeps a column from coming back at a width where
	 * its room would take lanes away, so a wider list never draws fewer lanes than a narrower one. A column
	 * returns once the list leaves the lanes everything they ask for (or 35%) beside it. The rests are the
	 * `--pdmux-graph-rest` of each tier in `styles.css`; `[TC-PDUI-338]` sweeps the widths and fails if they drift.
	 */
	function columnTier(listWidth: number): number {
		if (typeof matchMedia === 'undefined' || !matchMedia(WIDE_SCREEN).matches) return 3;
		const byWidth = listWidth >= 600 ? 3 : listWidth >= 400 ? 2 : listWidth >= 300 ? 1 : 0;
		const want = Math.min(size.width, listWidth * 0.35);
		for (let tier = byWidth; tier > 0; tier -= 1) if (listWidth - (TIER_REST[tier] ?? 0) >= want) return tier;
		return 0;
	}
	/** The list's height last time we looked, so a resize can be read as grow or shrink. */
	let lastListHeight = 0;

	/**
	 * Keep the selected row on screen when the detail panel takes its space.
	 *
	 * REPORTED: selecting one of the last visible commits opened the panel underneath and
	 * the panel covered the row that opened it. The list and the detail share one column,
	 * so opening the panel SHRINKS the list — the row does not move, the floor rises past
	 * it.
	 *
	 * Only a shrink triggers this, and only for a row that was on screen BEFORE it. That
	 * is the difference between following the panel and fighting the user: selecting a
	 * commit, scrolling away, then dragging the splitter must not yank the list back to a
	 * selection that is nowhere near the viewport. `block: 'nearest'` then moves the
	 * minimum needed and does nothing at all to a row that is already fully visible.
	 *
	 * ⚠ ONE adjustment per settle, not one per resize. The panel does not arrive in a
	 * single layout pass — measured opening it: 755 -> 609 -> 389 — and correcting on each
	 * step scrolled the list twice, which reads as a lurch rather than as the row moving
	 * up with the panel. The frame is coalesced and the "was it on screen" test is made
	 * against the height BEFORE the first step, so the end position is identical and only
	 * the stutter goes.
	 */
	$effect(() => {
		const list = listEl;
		if (!list) return;
		lastListHeight = list.clientHeight;
		if (typeof ResizeObserver === 'undefined' || typeof requestAnimationFrame === 'undefined') return;

		let frame = 0;
		/** The height before the CURRENT run of shrinks — not before the last step of it. */
		let shrankFrom = 0;
		const reveal = (): void => {
			frame = 0;
			const row = list.querySelector<HTMLElement>('.pdmux-graph-row[aria-current="true"]');
			if (!row) return;
			// Measured against the list's top edge, which a shrink does not move — the
			// panel takes space from the bottom.
			const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
			const bottom = top + row.offsetHeight;
			const wasOnScreen = top >= 0 && bottom <= shrankFrom;
			if (wasOnScreen && bottom > list.clientHeight) row.scrollIntoView({ block: 'nearest' });
		};

		const observer = new ResizeObserver(() => {
			const height = list.clientHeight;
			const shrank = height < lastListHeight - 0.5;
			if (!frame) shrankFrom = lastListHeight;
			lastListHeight = height;
			if (!shrank) return;
			if (frame) cancelAnimationFrame(frame);
			frame = requestAnimationFrame(reveal);
		});
		observer.observe(list);
		return () => {
			if (frame) cancelAnimationFrame(frame);
			observer.disconnect();
		};
	});

	const tr = $derived(translator(t));
	const cutText = $derived(tr('pdmux.graph.lanesCut', '{count} more lanes are hidden. Widen the list to see them.').replace('{count}', String(cutBy)));
	/** The pill needs its own width (about 6px a character and 10 of padding) beyond the first lane's dot (to 16px) and the 2px it keeps from the edge; narrower, the count is the clip's accessible name instead. */
	const cutPill = $derived(cutBy > 0 && cutRoom >= 16 + 2 + 6 * (String(cutBy).length + 1) + 10);
	const graph = $derived(layoutGraph(commits, { uncommitted: Boolean(uncommitted), head, rowHeight }));
	const size = $derived(graphSize(graph, rowHeight));
	const remotes = $derived(remoteNames(refs));
	const commitOf = (sha: string): CommitInput | undefined => commits.find((c) => c.sha === sha);
	const dateOf = (epoch: number | null | undefined): string =>
		epoch == null ? '' : (formatDate ?? ((s: number) => new Date(s * 1000).toISOString().slice(0, 16)))(epoch);
	const pathOf = (edge: GraphEdge, rows: readonly GraphRow[]): string => edgePath(edge, rows, rowHeight);
	/** Everything the row says, for when a narrow dock hides the author, date or sha. */
	const titleOf = (row: GraphRow, commit: CommitInput | undefined): string | undefined =>
		commit
			? [commit.subject ?? '', [commit.author, dateOf(commit.date), row.sha.slice(0, 7)].filter(Boolean).join(' · ')].join('\n')
			: undefined;
</script>

<div class="pdmux pdmux-graph-list" data-pdmux-graph tabindex="-1" bind:this={listEl}>
	{#if graph.rows.length}
		<div class="pdmux-graph-rows" style="--pdmux-graph-w:{size.width}px" data-cols={cols} bind:this={rowsEl}>
			<div
				class="pdmux-graph-lanes"
				data-cut={cutBy > 0 ? 'true' : 'false'}
				role={cutBy > 0 && !cutPill ? 'img' : undefined}
				aria-label={cutBy > 0 && !cutPill ? cutText : undefined}
				title={cutBy > 0 && !cutPill ? cutText : undefined}
				bind:this={lanesEl}
			>
				<svg
					class="pdmux-graph-svg"
					width={size.width}
					height={size.height}
					viewBox="0 0 {size.width} {size.height}"
					aria-hidden="true"
				>
					{#each graph.edges as edge (edge.from + edge.to + edge.toLane)}
						{@const d = pathOf(edge, graph.rows)}
						{#if d}
							<path
								class="pdmux-edge"
								{d}
								stroke={edge.color}
								data-open={edge.open ? 'true' : 'false'}
								data-dashed={edge.dashed ? 'true' : 'false'}
							/>
						{/if}
					{/each}
					{#each graph.rows as row (row.sha)}
						<circle
							class="pdmux-dot"
							cx={row.x}
							cy={row.y}
							r={GEOM.dot}
							fill={row.kind === 'uncommitted' ? 'transparent' : row.color}
							stroke={row.color}
							data-kind={row.kind}
						/>
					{/each}
				</svg>
				{#if cutPill}
					<span class="pdmux-graph-cut" role="img" title={cutText} aria-label={cutText}>+{cutBy}</span>
				{/if}
			</div>

			{#each graph.rows as row (row.sha)}
				{@const commit = row.kind === 'commit' ? commitOf(row.sha) : undefined}
				{@const chips = refChips(commit?.refs, remotes)}
				{@const shown = Math.min(chips.length, shownChips[row.sha] ?? chips.length)}
				<button
					class="pdmux-graph-row"
					class:pdmux-wip={row.kind === 'uncommitted'}
					type="button"
					data-pdmux-sha={row.sha}
					title={titleOf(row, commit)}
					aria-current={selectedSha === row.sha}
					onclick={() => onSelect?.(row.sha)}
				>
					<span class="pdmux-graph-subject">
						{row.kind === 'uncommitted'
							? `${tr('pdmux.graph.uncommitted', 'Uncommitted changes')}${uncommittedLabel ? ` — ${uncommittedLabel}` : ''}`
							: (commit?.subject ?? '')}
					</span>
					<span class="pdmux-graph-chips" data-lone={chips.length === 1 ? 'true' : undefined}>
						{#each chips as chip, i (chip.kind + chip.label)}
							<span class="pdmux-graph-chip" data-kind={chip.kind} data-folded={i >= shown ? 'true' : undefined} title={chip.label}>{chip.label}</span>
						{/each}
						{#if shown < chips.length}
							<span class="pdmux-graph-more" title={chips.slice(shown).map((chip) => chip.label).join('\n')}>+{chips.length - shown}</span>
						{/if}
					</span>
					<span class="pdmux-graph-author">{row.kind === 'uncommitted' ? '' : (commit?.author ?? '')}</span>
					<span class="pdmux-graph-date">{row.kind === 'uncommitted' ? '' : dateOf(commit?.date)}</span>
					<span class="pdmux-graph-sha">{row.kind === 'uncommitted' ? '' : row.sha.slice(0, 7)}</span>
				</button>
			{/each}
		</div>
	{:else if ready}
		<!-- Only once there IS an answer — see `ready`. -->
		<p class="pdmux-meta" data-pdmux-empty="graph">{tr('pdmux.graph.empty', 'No commits')}</p>
	{/if}
</div>
