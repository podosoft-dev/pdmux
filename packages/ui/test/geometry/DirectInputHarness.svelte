<script lang="ts">
	import { DEFAULT_TERMINAL_PREFERENCES } from '@pdmux/core';
	import TerminalPane from '../../src/components/TerminalPane.svelte';
	import type { TerminalAdapter } from '../../src/adapters/terminal-adapter.js';
	import { createXtermSurface } from '../../src/adapters/terminal-surface.js';
	import { playPhone, type PhoneOptions, type PhoneRow } from '../fixtures/phone-keyboard.js';

	const query = new URLSearchParams(location.search);
	const panes = query.get('panes') === '4' ? 4 : 1;
	document.documentElement.classList.toggle('dark', query.has('dark'));

	const wire: Record<string, string[]> = {};
	const outputs: Record<string, (text: string) => void> = {};
	/** A shell that shows what it is sent: an erase takes the last character off, both its cells. */
	const adapter: TerminalAdapter = {
		open: ({ slotId }) => {
			const listeners = new Set<(data: string) => void>();
			const line: string[] = [];
			const out = (text: string): void => listeners.forEach((listener) => listener(text));
			wire[slotId] = [];
			outputs[slotId] = out;
			return {
				send: (data) => {
					wire[slotId]?.push(data);
					if (data.startsWith('\u001b')) return;
					for (const character of data) {
						if (character === '\r') {
							line.length = 0;
							out('\r\n$ ');
						} else if (character === '\u007f') {
							const cells = /[\u1100-\uffff]/.test(line.pop() ?? '') ? 2 : 1;
							out('\b \b'.repeat(cells));
						} else {
							line.push(character);
							out(character);
						}
					}
				},
				resize: () => undefined,
				onData: (listener) => {
					listeners.add(listener);
					listener('output of an earlier command\r\n$ ');
					return () => listeners.delete(listener);
				},
				onExit: () => () => undefined,
				close: () => undefined,
			};
		},
	};
	const createSurface = async (host: HTMLElement) => {
		const surface = await createXtermSurface(host);
		if (query.get('theme') === 'light') surface.setAppearance?.({ ...DEFAULT_TERMINAL_PREFERENCES, theme: 'light' });
		return surface;
	};
	let focused = $state(panes === 1 ? 0 : -1);
	let lost = $state(false);
	Object.assign(window, {
		direct: {
			wire,
			output: (slotId: string, text: string) => outputs[slotId]?.(text),
			lose: (next: boolean) => (lost = next),
			play: (rows: PhoneRow[], options?: PhoneOptions) => playPhone(document.activeElement as HTMLTextAreaElement, rows, options),
		},
	});
</script>

<div class="pdmux" style="width:100vw;height:100dvh;display:grid;gap:1px;grid-template:repeat({panes / 2 > 1 ? 2 : 1},minmax(0,1fr))/repeat({panes / 2 > 1 ? 2 : 1},minmax(0,1fr))">
	{#each Array.from({ length: panes }, (_, at) => at) as at (at)}
		<TerminalPane
			slot={{ id: `p${at + 1}`, hostId: 'h1', kind: 'attach', session: `work-${at + 1}` }}
			index={at}
			hostName="alpha"
			{adapter}
			{createSurface}
			focused={focused === at}
			connectionLost={lost}
			solo={panes === 1}
			keyBar
			clickAction="focus"
			onFocus={() => (focused = at)}
		/>
	{/each}
</div>
