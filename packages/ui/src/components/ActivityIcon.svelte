<script lang="ts">
	/**
	 * The drawing for an activity tone — one per tone, so a state reads in greyscale too.
	 * Decorative: whatever shows it carries the words (`activityLabel`).
	 */
	import BotIcon from '@lucide/svelte/icons/bot';
	import CircleDashedIcon from '@lucide/svelte/icons/circle-dashed';
	import CogIcon from '@lucide/svelte/icons/cog';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import MessageCircleQuestionMarkIcon from '@lucide/svelte/icons/message-circle-question-mark';
	import PencilLineIcon from '@lucide/svelte/icons/pencil-line';
	import type { ActivityTone } from '@pdmux/core';

	interface Props {
		tone: ActivityTone;
		class?: string;
	}

	let { tone, class: className }: Props = $props();
</script>

{#if tone === 'working'}<LoaderCircleIcon class={className} aria-hidden="true" />
{:else if tone === 'attention'}<MessageCircleQuestionMarkIcon class={className} aria-hidden="true" />
{:else if tone === 'typing'}<PencilLineIcon class={className} aria-hidden="true" />
{:else if tone === 'program'}<CogIcon class={className} aria-hidden="true" />
{:else if tone === 'free'}<CircleDashedIcon class={className} aria-hidden="true" />
{:else}<BotIcon class={className} aria-hidden="true" />{/if}
