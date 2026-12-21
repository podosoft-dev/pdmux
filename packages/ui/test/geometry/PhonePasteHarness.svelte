<script lang="ts">
	import english from '../../../../apps/web/src/lib/i18n/catalogs/app/en.json';
	import korean from '../../../../apps/web/src/lib/i18n/catalogs/app/ko.json';
	import TerminalPane from '../../src/components/TerminalPane.svelte';
	import type { TerminalAdapter } from '../../src/adapters/terminal-adapter.js';
	import { playPhone, type PhoneRow } from '../fixtures/phone-keyboard.js';

	const query = new URLSearchParams(location.search);
	document.documentElement.classList.toggle('dark', query.has('dark'));
	const words: unknown = query.get('lang') === 'ko' ? korean : english;
	/** The app's own words, so that what a spec measures is what a person reads. */
	const t = (key: string, fallback: string): string => {
		const found = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], words);
		return typeof found === 'string' ? found : fallback;
	};

	const wire: string[] = [];
	let output: (text: string) => void = () => undefined;
	const adapter: TerminalAdapter = {
		open: ({ session }) => ({
			send: (data) => void wire.push(`${session}:${data}`),
			resize: () => undefined,
			onData: (listener) => {
				output = listener;
				// A coding CLI's input box, in a program that asked for bracketed paste.
				listener(`\u001b[?2004h${Array.from({ length: 24 }, (_, at) => `line ${at + 1} of earlier output`).join('\r\n')}\r\n\r\n> `);
				return () => undefined;
			},
			onExit: () => () => undefined,
			close: () => undefined,
		}),
	};
	let session = $state('one');
	let lost = $state(false);
	Object.assign(window, {
		paste: {
			wire,
			output: (text: string) => output(text),
			lose: (next: boolean) => (lost = next),
			show: (next: string) => (session = next),
			play: (rows: PhoneRow[]) => playPhone(document.activeElement as HTMLTextAreaElement, rows, { native: true }),
		},
	});
</script>

<div class="pdmux" style="width:100vw;height:100dvh;display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr)">
	<TerminalPane
		slot={{ id: 'p1', hostId: 'h1', kind: 'attach', session }}
		index={0}
		hostName="alpha"
		{adapter}
		{t}
		focused
		solo
		connectionLost={lost}
		keyBar
		clickAction="focus"
	/>
</div>
