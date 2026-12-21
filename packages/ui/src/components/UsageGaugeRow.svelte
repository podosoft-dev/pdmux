<script lang="ts">
	/**
	 * One coding agent: process count and its remaining-budget gauges.
	 *
	 * A window the provider does not report is ABSENT, not an empty gauge — one agent
	 * exposes a weekly limit and no session one, so an empty session gauge on its row
	 * promised data that would never arrive. When nothing at all is reported the row
	 * says so instead of drawing an empty promise.
	 *
	 * ⚠ AN OLD VALUE SAYS SO IN WORDS, not only by being dimmed: dimmed for what, nobody could tell. The words stand on a line of
	 * their own, because beside the gauges they take the room the bars are drawn in.
	 *
	 * ⚠ LIMITS THAT HAVE ALL RESET ARE SAID IN WORDS, NOT DRAWN AS A FULL GAUGE: no limit is open that the
	 * gauge could be of. The words must not read like those for numbers nobody could read.
	 */
	import type { Snippet } from 'svelte';
	import { type AgentRow, GAUGE, providerLabel } from '@pdmux/core';
	import { type Translate, translator } from '../i18n.js';
	import { usageElsewhereText, usageMeasuredText, usageResetText, usageRowAgeText } from '../usage-reset.js';

	interface Props {
		row: AgentRow;
		/** Optional short label per window key, e.g. `{ session: '5h', weekly: '7d' }`. */
		windowLabels?: Record<string, string>;
		t?: Translate;
		/**
		 * Drawn when the program is running and reported no budget, after "no budget reported"
		 * or after what another host measured of its account — the consumer's place to say how to turn reporting on. A snippet, not a
		 * string: the hint is a control (a tooltip, a popover on touch), and controls are
		 * the consumer's design system, which this package does not import.
		 */
		emptyHint?: Snippet<[AgentRow]>;
	}

	let { row, windowLabels = {}, t, emptyHint }: Props = $props();

	const tr = $derived(translator(t));
	const label = (key: string, fallback: string | null): string => windowLabels[key] ?? fallback ?? key;
	/**
	 * The provider as a person reads it, not as the wire spells it.
	 *
	 * `row.provider` is a lowercase id — it keys `data-pdmux-agent`, the fleet setting and
	 * the protocol, and it stays exactly as it is. This is only the name on the card, so a
	 * product called Claude stops appearing as "claude". Routed through `t()` like every
	 * other string here, with the core's table as the fallback, so a consumer can spell a
	 * provider its own way without patching the package.
	 */
	const name = $derived(tr(`pdmux.usage.provider.${row.provider}`, providerLabel(row.provider)));
	const measured = $derived(usageMeasuredText(row.age, t));
	const rowTitle = $derived(measured ? `${name} — ${measured}` : name);
	const ageText = $derived(usageRowAgeText(row.windows, (window) => label(window.key, window.label), t));
	const silent = $derived(!row.windows.length && !row.reset);
	const windowText = (w: AgentRow['windows'][number]): string =>
		[
			`${label(w.key, w.label)} — ${w.usedPct}% ${tr('pdmux.usage.used', 'used')}`,
			`${w.remainingPct}% ${tr('pdmux.usage.left', 'left')}`,
			...(w.elsewhere ? [usageElsewhereText(t)] : []),
		].join(' · ');
</script>

<li
	class="pdmux-row"
	class:pdmux-stale={row.age.stale}
	data-pdmux-agent={row.provider}
	data-pdmux-ts={row.ts ?? ''}
	title={rowTitle}
>
	<span class="pdmux-agent-label">{name}</span>
	<b class="pdmux-agent-count" data-pdmux-count={row.processes}>{row.processes}</b>
	{#if row.windows.length}
		<span class="pdmux-gauges">
		{#each row.windows as w (w.key)}
			<!-- The percentages exist ONLY in this tooltip, which a finger cannot open, so the
			     same text is the accessible name. -->
			<span
				class="pdmux-gauge-wrap"
				class:pdmux-stale={w.age.stale}
				data-pdmux-window={w.key}
				title={windowText(w)}
				aria-label={windowText(w)}
			>
				<span class="pdmux-meta">{label(w.key, w.label)}</span>
				<svg class="pdmux-gauge" viewBox="0 0 {GAUGE.w} {GAUGE.h}" preserveAspectRatio="none" aria-hidden="true">
					<rect class="pdmux-track" x="0" y="0" width={GAUGE.w} height={GAUGE.h}></rect>
					<rect
						class="pdmux-fill"
						class:pdmux-low={w.low}
						x="0"
						y="0"
						width={w.width.toFixed(2)}
						height={GAUGE.h}
						data-pdmux-pct={w.pct}
					></rect>
				</svg>
				<b class="pdmux-metric-value" class:pdmux-low={w.low}>{w.pct}%</b>
			</span>
		{/each}
		{#if ageText}<span class="pdmux-meta pdmux-usage-age" data-pdmux-usage-age>{ageText}</span>{/if}
		</span>
	{:else if row.reset}
		<!-- The words before the number, as a window's label is: a bold 100% right after the process count
		     read as one number with it. -->
		<span class="pdmux-usage-reset" data-pdmux-usage-reset={row.reset.at}>
			<span class="pdmux-meta">{usageResetText(row.reset, t)}</span>
			<b>100% {tr('pdmux.usage.left', 'left')}</b>
			{#if row.elsewhere}<span class="pdmux-sr-only">{usageElsewhereText(t)}</span>{/if}
		</span>
	{:else}
		<span class="pdmux-meta" data-pdmux-empty="usage" title={tr('pdmux.usage.none', 'no budget reported')}
			>{tr('pdmux.usage.none', 'no budget reported')}</span
		>
	{/if}
	{#if emptyHint && row.processes > 0 && (silent || row.unread)}
		<span class="pdmux-usage-hint" data-pdmux-usage-hint>{@render emptyHint(row)}</span>
	{/if}
</li>
