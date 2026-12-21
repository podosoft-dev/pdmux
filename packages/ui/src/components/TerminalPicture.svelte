<script lang="ts">
	/**
	 * A picture on its way into a terminal: the queue, the line that says how it goes, and what is
	 * pasted at the end. Every source ends in `add()`: the phone's Paste key, a paste on a desktop, a file
	 * dropped on the pane and the file picker.
	 *
	 * The app prepares and stores the picture (`onSend`) and answers the path it has on the session's
	 * host. This pastes that path, and a coding CLI makes an attachment of it. No Enter follows.
	 *
	 * ⚠ THE PICTURE BELONGS TO THE SESSION IT WAS PUT INTO. Seconds pass until it is on the host. By then
	 * the pane may show another session, be cut off, or take no input. Nothing is pasted then; the picture
	 * stays on the host, so the line offers its path.
	 *
	 * ⚠ THE LINE TAKES ITS OWN ROW. It stands between the terminal and the key row and covers neither; the
	 * pane keeps its grid meanwhile (`showing`), so the session is not resized for it.
	 *
	 * ⚠ THE PICTURE IS KEPT ONLY WHILE IT IS NEEDED, and neither it nor its name is in a log or an error.
	 */
	import { picturePathText, type TerminalSlot } from '@pdmux/core';
	import XIcon from '@lucide/svelte/icons/x';
	import { onDestroy } from 'svelte';
	import { writeClipboard } from '../adapters/terminal-surface.js';
	import { type Translate, translator } from '../i18n.js';
	import { sameTerminal } from '../same-terminal.js';
	import type { PictureAnswer, PictureSending } from '../types.js';

	/** Why a pane takes nothing now. */
	type Stop = 'moved' | 'lost' | 'viewOnly';

	let {
		session,
		shown,
		target,
		temporary,
		elsewhere,
		stopped,
		onSend,
		onText,
		showing = $bindable(false),
		t,
	}: {
		/** What the pane is connected to now, compared by identity. Null while it is connected to nothing. */
		session: object | null;
		/** Whether the pane is on the screen. */
		shown: boolean;
		/** The session as the host names it. Null where it has no name: a temporary terminal, and a session that is only being made. */
		target: TerminalSlot | null;
		/** A terminal without a session. */
		temporary: boolean;
		/** The program in front shows another machine, a container or another account. */
		elsewhere: boolean;
		/** Why nothing could be pasted here now; null when it could. */
		stopped: () => Exclude<Stop, 'moved'> | null;
		/** Store the picture on the session's host. */
		onSend: (slot: TerminalSlot, picture: Blob, sending: PictureSending) => Promise<PictureAnswer>;
		/** Paste this into the terminal. False when it could not be sent. */
		onText: (text: string) => boolean;
		/** True while the line shows. */
		showing?: boolean;
		t?: Translate;
	} = $props();

	const tr = $derived(translator(t));

	/** The pictures of one paste, one drop or one choice. They go one after another, each in a paste of its own. */
	interface Batch {
		session: object;
		target: TerminalSlot;
		count: number;
		/** The person was told that the terminal shows another place, and wants it anyway. */
		agreed: boolean;
	}
	interface Item {
		picture: Blob;
		batch: Batch;
		/** From 1. */
		at: number;
	}
	type Line =
		| { state: 'ask' }
		| { state: 'sending'; share: number; at: number; count: number }
		| { state: 'failed'; problem: string; again: boolean }
		/** Nothing was sent. */
		| { state: 'stopped'; why: Stop | 'temporary' | 'opening' }
		/** It is on the host and was not pasted. */
		| { state: 'stored'; why: Stop; text: string; copied: 'yes' | 'refused' | null };

	let line = $state.raw<Line | null>(null);
	$effect(() => {
		showing = line !== null;
	});

	let queue: Item[] = [];
	let current: Item | null = null;
	let going: AbortController | null = null;
	onDestroy(() => {
		going?.abort();
		going = null;
		queue = [];
		current = null;
	});

	const why = (asked: object): Stop | null => (sameTerminal(asked, { session, shown }) ? stopped() : 'moved');

	/** Put these into the terminal, in this order. */
	export function add(pictures: readonly Blob[]): void {
		if (pictures.length === 0) return;
		const busy = line?.state === 'sending' || line?.state === 'ask';
		// What is left standing on the line is about the last picture. This is the next one.
		if (!busy) current = null;
		if (!session) return busy ? undefined : stand({ state: 'stopped', why: 'lost' });
		if (!target) return busy ? undefined : stand({ state: 'stopped', why: temporary ? 'temporary' : 'opening' });
		const batch: Batch = { session, target, count: pictures.length, agreed: false };
		queue.push(...pictures.map((picture, index) => ({ picture, batch, at: index + 1 })));
		if (!busy) next();
	}

	function stand(next: Line): void {
		line = next;
	}

	function next(): void {
		current = queue.shift() ?? null;
		if (current) void begin(current);
		else line = null;
	}

	/** Give up the picture on the line and those that came with it. */
	function drop(item: Item | null): void {
		queue = queue.filter((other) => other.batch !== item?.batch);
		current = null;
	}

	async function begin(item: Item): Promise<void> {
		const { batch, picture, at } = item;
		const before = why(batch.session);
		if (before) {
			drop(item);
			return stand({ state: 'stopped', why: before });
		}
		if (elsewhere && !batch.agreed) return stand({ state: 'ask' });
		const control = new AbortController();
		going = control;
		const report = (share: number): void => {
			if (going === control) stand({ state: 'sending', share: Math.min(1, Math.max(0, share)), at, count: batch.count });
		};
		report(0);
		const answer = await onSend(batch.target, picture, { signal: control.signal, onShare: report }).catch(
			(): PictureAnswer => ({ problem: tr('pdmux.picture.failed', 'The picture could not be added.'), again: true }),
		);
		// Cancelled, or the pane is gone.
		if (going !== control) return;
		going = null;
		if ('problem' in answer) return stand({ state: 'failed', ...answer });
		const text = picturePathText(answer.path);
		if (text === null) return stand({ state: 'failed', problem: tr('pdmux.picture.path', 'The host answered with a path that cannot be pasted.'), again: false });
		const after = why(batch.session) ?? (onText(text) ? null : 'lost');
		if (after) {
			drop(item);
			return stand({ state: 'stored', why: after, text, copied: null });
		}
		next();
	}

	function again(): void {
		if (current) void begin(current);
	}
	function anyway(): void {
		if (!current) return;
		current.batch.agreed = true;
		void begin(current);
	}
	/** Cancel: this picture and those that came with it. */
	function cancel(): void {
		going?.abort();
		going = null;
		drop(current);
		next();
	}

	async function copy(text: string): Promise<void> {
		const copied = (await writeClipboard(text)) ? 'yes' : 'refused';
		if (line?.state === 'stored' && line.text === text) line = { ...line, copied };
	}

	const SENTENCE = {
		stopped: {
			moved: 'The picture was not added: another terminal was opened meanwhile.',
			lost: 'The picture was not added: this terminal is not connected.',
			viewOnly: 'The picture was not added: you can only view this terminal.',
			temporary: 'A temporary terminal takes no pictures. Open a session.',
			opening: 'This session is still being opened. Try again in a moment.',
		},
		stored: {
			moved: 'The picture is on the host, but it was not added: another terminal was opened meanwhile.',
			lost: 'The picture is on the host, but it was not added: this terminal is not connected.',
			viewOnly: 'The picture is on the host, but it was not added: you can only view this terminal now.',
		},
	} as const;
	const sentence = $derived.by((): string => {
		if (!line) return '';
		switch (line.state) {
			case 'ask':
				return tr('pdmux.picture.elsewhere', 'This terminal shows another machine or account, which may not be able to read a picture on this host.');
			case 'sending':
				return line.count === 1
					? tr('pdmux.picture.sending', 'Sending the picture')
					: tr('pdmux.picture.sendingOf', 'Sending picture {at} of {count}').replace('{at}', String(line.at)).replace('{count}', String(line.count));
			case 'failed':
				return line.problem;
			case 'stopped':
				return tr(`pdmux.picture.stopped.${line.why}`, SENTENCE.stopped[line.why]);
			case 'stored':
				return line.copied === 'refused'
					? tr('pdmux.picture.copyRefused', 'The browser did not copy it. The path is {path}').replace('{path}', () => (line?.state === 'stored' ? line.text : ''))
					: tr(`pdmux.picture.stored.${line.why}`, SENTENCE.stored[line.why]);
		}
	});
	const percent = $derived(line?.state === 'sending' ? Math.floor(line.share * 100) : 0);

	/** Keep focus on the terminal. Cancelling pointerdown instead also suppresses a tap's click in WebKit. */
	const hold = (event: MouseEvent): void => event.preventDefault();
</script>

{#snippet button(name: string, label: string, act: () => void)}
	<button type="button" class="pdmux-btn" data-pdmux-picture-act={name} onmousedown={hold} onclick={act}>{label}</button>
{/snippet}

<!-- Always here and without a height until there is something to say: what a screen reader is to read
     out has to appear inside an element it already knows. -->
<div class="pdmux-picture" data-pdmux-picture={line?.state}>
	<p class="pdmux-picture-text" role="status">{sentence}</p>
	{#if line}
		{#if line.state === 'sending'}
			<span class="pdmux-picture-share" role="progressbar" aria-label={sentence} aria-valuemin="0" aria-valuemax="100" aria-valuenow={percent}>{percent}%</span>
		{/if}
		<span class="pdmux-picture-acts">
			{#if line.state === 'sending'}
				{@render button('cancel', tr('pdmux.picture.cancel', 'Cancel'), cancel)}
			{:else if line.state === 'ask'}
				{@render button('anyway', tr('pdmux.picture.anyway', 'Add anyway'), anyway)}
				{@render button('cancel', tr('pdmux.picture.cancel', 'Cancel'), cancel)}
			{:else}
				{#if line.state === 'failed' && line.again}
					{@render button('again', tr('pdmux.picture.again', 'Try again'), again)}
				{:else if line.state === 'stored'}
					{@const text = line.text}
					{@render button('copy', line.copied === 'yes' ? tr('pdmux.picture.copied', 'Copied') : tr('pdmux.picture.copy', 'Copy path'), () => void copy(text))}
				{/if}
				<button type="button" class="pdmux-picture-close" aria-label={tr('pdmux.picture.close', 'Close')} data-pdmux-picture-act="close" onmousedown={hold} onclick={next}><XIcon aria-hidden="true" /></button>
			{/if}
		</span>
	{/if}
</div>
