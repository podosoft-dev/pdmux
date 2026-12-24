<script module lang="ts">
	// Only these reviewed assets may resolve to public files. No remote icon requests.
	const assets = new Map([
		['linux', 'linux.png'], ['debian', 'debian.svg'], ['bash', 'bash.png'], ['opencode', 'opencode.svg'],
		['zsh', 'zsh.svg'], ['nu', 'nu.png'], ['python', 'python.png'], ['go', 'go.png'],
		['git', 'git.svg'], ['vim', 'vim.svg'], ['nvim', 'nvim.svg'],
	]);
	const marks = new Map([
		['ubuntu', 'Ub'], ['rhel', 'RH'], ['almalinux', 'Al'], ['rocky', 'R'], ['arch', 'Ar'],
		['opensuse', 'Su'], ['centos', 'Ce'], ['fedora', 'F'], ['alpine', 'Ap'], ['linuxmint', 'LM'], ['raspbian', 'Pi'],
	]);
</script>

<script lang="ts">
	import { iconLabel } from '@pdmux/core';
	import { glyphs } from './identity-glyphs.js';

	let { icon, src, class: className = '', label }: {
		icon: string;
		src?: string | null;
		class?: string;
		label?: string;
	} = $props();

	let failedUpload = $state<string | undefined>();
	let failed = $state<string | undefined>();
	const local = $derived(assets.get(icon));
	const custom = $derived(src && src !== failedUpload);
	const image = $derived(custom ? src : (local ? '/identity/' + local : undefined));
	const mark = $derived(marks.get(icon));
	const Glyph = $derived(Object.hasOwn(glyphs, icon) ? glyphs[icon]! : glyphs.terminal!);
</script>

<span class="pdmux-identity {className}" aria-hidden="true" data-identity={icon} title={label ?? (iconLabel(icon) || undefined)}>
	{#if image && image !== failed}
		{#key image}
			<img src={image} alt="" draggable="false" class:original={!custom} onerror={() => { if (custom) failedUpload = src ?? undefined; else failed = image ?? undefined; }} />
		{/key}
	{:else if mark}
		<span class="mark" data-mark={mark}></span>
	{:else}
		<Glyph class="size-full" size="100%" strokeWidth={2} />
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
		background: var(--color-muted, #e2e8f0);
		color: var(--color-foreground, #26364a);
		display: grid;
		place-items: center;
		container-type: inline-size;
	}
	.mark::before { content: attr(data-mark); font: 700 59cqi/1 system-ui, sans-serif; }
	:global(.dark) .original { background: #fff; }
</style>
