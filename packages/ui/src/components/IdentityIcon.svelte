<script module lang="ts">
	// Only these reviewed assets may resolve to public files. No remote icon requests.
	const assets = new Map<string, { light: string; dark?: string }>([
		['linux', { light: 'linux.png' }], ['debian', { light: 'debian.svg' }], ['rocky', { light: 'rocky.svg' }],
		['linuxmint', { light: 'linuxmint.ico' }], ['bash', { light: 'bash.png' }], ['zsh', { light: 'zsh.svg' }],
		['nu', { light: 'nu.png' }], ['opencode', { light: 'opencode.svg', dark: 'opencode-dark.svg' }],
		['python', { light: 'python.png' }], ['go', { light: 'go.png' }], ['git', { light: 'git.svg' }],
		['vim', { light: 'vim.svg' }], ['nvim', { light: 'nvim.svg' }], ['tmux', { light: 'tmux.png' }],
	]);
	// Shipped pictures with no dark file from their owner of which less than a third reaches 3:1 on some dark
	// surface (page, terminal, pane head, focused head): they stand on a light patch there. The files stay as received.
	const backed = new Set(['debian', 'git', 'nu', 'nvim', 'tmux', 'zsh']);
</script>

<script lang="ts">
	import { iconLabel } from '@pdmux/core';
	import { identityPictures } from '../identity-pictures.js';
	import { glyphs } from './identity-glyphs.js';
	import { MARK_TEXT, MARKS } from './identity-marks.js';

	let { icon, src, class: className = '', label }: {
		icon: string;
		src?: string | null;
		class?: string;
		label?: string;
	} = $props();

	const pictures = identityPictures();
	let failed = $state<readonly string[]>([]);

	/** The host's own upload, then the administrator's picture for this theme, then the shipped file. */
	function pick(theme: 'light' | 'dark'): string | undefined {
		const custom = pictures().get(icon);
		const shipped = assets.get(icon);
		const file = shipped?.[theme] ?? shipped?.light;
		return [src, custom?.[theme] ?? custom?.light, file && '/identity/' + file]
			.find((url): url is string => !!url && !failed.includes(url));
	}

	/** Only the shipped file gets the patch, never an upload. */
	const patched = $derived(backed.has(icon) ? '/identity/' + assets.get(icon)?.light : null);
	const light = $derived(pick('light'));
	const dark = $derived(pick('dark'));
	const mark = $derived(MARKS.get(icon));
	const Glyph = $derived(Object.hasOwn(glyphs, icon) ? glyphs[icon]! : glyphs.terminal!);
</script>

{#snippet face(image: string | undefined)}
	{#if image}
		{#key image}
			<img src={image} alt="" draggable="false" class:backed={image === patched} onerror={() => { failed = [...failed, image]; }} />
		{/key}
	{:else if mark}
		<span class="mark" data-mark={mark.text} style:background-color={mark.color} style:color={MARK_TEXT}></span>
	{:else}
		<Glyph class="size-full" size="100%" strokeWidth={2} />
	{/if}
{/snippet}

<span class="pdmux-identity {className}" aria-hidden="true" data-identity={icon} title={label ?? (iconLabel(icon) || undefined)}>
	{#if light === dark}
		{@render face(light)}
	{:else}
		<span class="themed on-light">{@render face(light)}</span>
		<span class="themed on-dark">{@render face(dark)}</span>
	{/if}
</span>

<style>
	@layer base {
		.pdmux-identity {
			display: inline-flex;
			width: 16px;
			height: 16px;
			flex: none;
			vertical-align: middle;
			align-items: center;
			justify-content: center;
		}
	}
	img, .mark {
		width: 100%;
		height: 100%;
		object-fit: contain;
		border-radius: 3px;
	}
	.mark {
		display: grid;
		place-items: center;
		container-type: inline-size;
	}
	.mark::before { content: attr(data-mark); font: 700 59cqi/1 system-ui, sans-serif; }
	.themed { display: contents; }
	.themed.on-dark, :global(.dark) .themed.on-light { display: none; }
	:global(.dark) .themed.on-dark { display: contents; }
	/* A light terminal theme on a dark page: what stands on it takes the light picture. */
	:global(.dark [data-pdmux-slab-light]) .themed.on-light { display: contents; }
	:global(.dark [data-pdmux-slab-light]) .themed.on-dark { display: none; }
	/* The same surfaces as above: dark pages and dark terminal slabs, not a light slab. */
	:global(.dark) img.backed { box-sizing: border-box; padding: 1px; background: #f4f4f5; }
	:global(.dark [data-pdmux-slab-light]) img.backed { padding: 0; background: transparent; }
</style>
