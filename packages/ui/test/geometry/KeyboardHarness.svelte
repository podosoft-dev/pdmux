<script lang="ts">
	import { defaultLayout, type GridHost, type TerminalLayout } from '@pdmux/core';
	import TerminalGrid from '../../src/components/TerminalGrid.svelte';
	import TerminalPane from '../../src/components/TerminalPane.svelte';
	import { EchoTerminalAdapter } from '../../src/adapters/terminal-adapter.js';
	import { sizingAdapter, type SentFrame } from './size-adapter.js';

	const query = new URLSearchParams(location.search);
	/**
	 * `?detached`: the app's detached `/terminal` window instead of a phone's shell pane. One cell of a
	 * grid in tab mode, no slab and no key row, as that route draws it.
	 */
	const detached = query.has('detached');
	const sent: SentFrame[] = [];
	// A screenful and a prompt, so the cursor sits on the last row, where a shell's prompt is.
	const adapter = sizingAdapter(
		new EchoTerminalAdapter({ banner: () => Array.from({ length: 60 }, (_, i) => `output line ${i + 1}`).join('\r\n') + '\r\n$ ' }),
		'owner',
		sent,
	);
	let open = $state(false);
	let box = $state({ width: Number(query.get('w') ?? 390), height: Number(query.get('h') ?? 640) });
	Object.assign(window, {
		keyboard: {
			sent,
			set: (next: boolean, height: number, width?: number) => {
				open = next;
				box = { width: width ?? box.width, height };
			},
		},
	});
	const hosts: GridHost[] = [{ id: 'h1', name: 'alpha', online: true, sessions: [{ name: 'main', attached: 1, windows: 1 }] }];
	const layout: TerminalLayout = {
		...defaultLayout(),
		mode: 'tab',
		sidebarOpen: false,
		dockOpen: false,
		focusId: 'k1',
		slots: [{ id: 'k1', hostId: 'h1', kind: 'attach', session: 'main' }],
	};
</script>

<div class="pdmux" data-harness="keyboard" style="width:{box.width}px;height:{box.height}px;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr)">
	{#if detached}
		<!-- Border-box, as the app's base styles make every box: the panel's padding is inside its height. -->
		<div class="pdmux pdmux-panel" style="height:100%;min-height:0;box-sizing:border-box">
			<TerminalGrid {layout} {hosts} {adapter} sweepMs={0} keyboard={open} />
		</div>
	{:else}
		<TerminalPane slot={{ id: 'k1', hostId: 'h1', kind: 'attach', session: 'main' }} index={0} hostName="alpha" {adapter} focused solo keyBar keyboard={open} />
	{/if}
</div>
