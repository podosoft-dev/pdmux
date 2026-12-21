<script lang="ts">
	/**
	 * The phone's way to paste into a terminal: the read behind the key row's Paste key, the panel
	 * for a browser that does not let a page read, and the line that says when nothing was pasted.
	 *
	 * WHY A PHONE NEEDS ONE. The terminal's input field is hidden, so a long press on the terminal
	 * has nothing to offer "Paste" on, and a phone has no Ctrl+V.
	 *
	 * ⚠ THE TEXT BELONGS TO THE SESSION THE KEY WAS PRESSED IN. Safari and Chrome ask the person
	 * first, so the answer can come back seconds later. By then the pane may show another session, be
	 * off the screen, or be cut off. Nothing is sent then, and this says so.
	 *
	 * ⚠ THE TEXT IS NOT KEPT. It is in no state, no log and no error: a clipboard holds passwords.
	 */
	import { pasteText } from '@pdmux/core';
	import XIcon from '@lucide/svelte/icons/x';
	import { flushSync, onDestroy } from 'svelte';
	import { type ClipboardAnswer, readClipboard } from '../adapters/clipboard-read.js';
	import { type Translate, translator } from '../i18n.js';
	import { sameTerminal } from '../same-terminal.js';

	let {
		session,
		shown,
		keys,
		onText,
		onPicture,
		onChoose,
		t,
	}: {
		/** What the pane is connected to now, compared by identity. Null while it is connected to nothing. */
		session: object | null;
		/** Whether the pane is on the screen. */
		shown: boolean;
		/** Whether the key row shows: the panel belongs to it. */
		keys: boolean;
		/** Paste this into the terminal. False when it could not be sent. */
		onText: (text: string) => boolean;
		/** Put this picture into the terminal. Absent where the app takes none. */
		onPicture?: (picture: Blob) => void;
		/** Choose pictures instead: the way that works where the page may not read the clipboard. */
		onChoose?: () => void;
		t?: Translate;
	} = $props();

	const tr = $derived(translator(t));
	const id = $props.id();

	/** Why nothing was pasted. */
	type Reason = 'empty' | 'lost' | 'moved' | 'dismissed';
	const REASON: Record<Reason, string> = {
		empty: 'The clipboard has no text to paste.',
		lost: 'Nothing was pasted: this terminal is not connected.',
		moved: 'Nothing was pasted: another terminal was opened meanwhile.',
		dismissed: 'Nothing was pasted. Press Paste again to allow it.',
	};
	/** How long the line stays. Long enough to read twice, and it covers one row of the terminal. */
	const NOTE_MS = 5000;

	let note = $state.raw<{ reason: Reason } | null>(null);
	const say = (reason: Reason): void => {
		note = { reason };
	};
	// Only while the pane is on the screen: what is said to nobody is not said.
	$effect(() => {
		if (!note || !shown) return;
		const timer = setTimeout(() => (note = null), NOTE_MS);
		return () => clearTimeout(timer);
	});

	/** The read that is waiting for its answer. One at a time: a second press adds no second paste. */
	let reading: { session: object } | null = null;
	onDestroy(() => (reading = null));

	/** Read the clipboard and paste it. ⚠ Call it inside the `pointerup`: see `readClipboard`. */
	export async function read(): Promise<void> {
		if (!session) return say('lost');
		// One that still waits in a session the pane has left does not block this one.
		if (reading?.session === session) return;
		const mine = { session };
		reading = mine;
		note = null;
		const answer = await readClipboard();
		if (reading !== mine) return;
		reading = null;
		if (!sameTerminal(mine.session, { session, shown })) say('moved');
		else take(answer);
	}

	/** What becomes of what was on the clipboard. The key and the panel both end here. */
	function take(answer: ClipboardAnswer): void {
		if (answer.kind === 'unsupported' || (answer.kind === 'refused' && !answer.asked)) return openPanel();
		closePanel();
		switch (answer.kind) {
			case 'text':
				return deliver(answer.text);
			case 'refused':
				return say('dismissed');
			case 'picture':
				return onPicture ? onPicture(answer.blob) : say('empty');
			case 'nothing':
				return say('empty');
		}
	}

	function deliver(clipboard: string): void {
		const text = pasteText(clipboard);
		if (!text) say('empty');
		else if (!onText(text)) say('lost');
	}

	const takeText = (text: string): void => take(text ? { kind: 'text', text } : { kind: 'nothing' });

	/* --- the panel: a field where the phone's own "Paste" works ------------- */

	let open = $state(false);
	let field = $state<HTMLTextAreaElement>();
	/** Something a keyboard put into the field without a paste, which some keyboards' clipboards do. */
	let typed = $state(false);
	/** What had the focus when the panel opened: the terminal, when its keyboard was up. */
	let before: HTMLElement | null = null;

	function openPanel(): void {
		if (!keys) return;
		if (!open) before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		note = null;
		typed = false;
		flushSync(() => (open = true));
		field?.focus({ preventScroll: true });
	}

	function closePanel(): void {
		if (!open) return;
		open = false;
		// Straight back, so a keyboard that was up stays up. Nothing had it: nothing gets it, or the
		// keyboard would open over a terminal somebody only reads.
		if (before?.isConnected && before !== document.body) before.focus({ preventScroll: true });
		before = null;
	}

	// The panel is for one session and for the row above which it stands.
	$effect(() => {
		void session;
		if (keys) return () => (open = false);
	});

	function pasted(event: ClipboardEvent): void {
		const data = event.clipboardData;
		// Without its data the paste goes into the field, and `input` finds it there.
		if (!data) return;
		event.preventDefault();
		const text = data.getData('text/plain');
		const picture = [...(data.files ?? [])].find((file) => file.type.startsWith('image/'));
		if (!text && picture) take({ kind: 'picture', type: picture.type, blob: picture });
		else takeText(text);
	}

	function edited(event: Event): void {
		const value = field?.value ?? '';
		if ((event as InputEvent).inputType?.startsWith('insertFromPaste')) takeText(value);
		else typed = value !== '';
	}

	function escape(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		closePanel();
	}

	/** Keep focus on the field. Cancelling pointerdown instead also suppresses a tap's click in WebKit. */
	const hold = (event: MouseEvent): void => event.preventDefault();

	function choose(): void {
		closePanel();
		onChoose?.();
	}
</script>

<!-- No height of its own: it stands on the key row's upper edge and lies over the terminal's last
     rows, so that neither the panel nor the line resizes the terminal. -->
<div class="pdmux-paste">
	{#if open}
		<div class="pdmux-paste-panel" role="dialog" tabindex="-1" aria-labelledby={`${id}-title`} aria-describedby={`${id}-how`} data-pdmux-paste-panel onkeydown={escape}>
			<div class="pdmux-paste-head">
				<label class="pdmux-paste-title" id={`${id}-title`} for={`${id}-field`}>{tr('pdmux.paste.title', 'Paste here')}</label>
				<button type="button" class="pdmux-paste-close" aria-label={tr('pdmux.paste.close', 'Close')} data-pdmux-paste-close onmousedown={hold} onclick={closePanel}><XIcon aria-hidden="true" /></button>
			</div>
			<p class="pdmux-paste-how" id={`${id}-how`}>{tr('pdmux.paste.how', 'This browser does not let pdmux read the clipboard. Press and hold the box and choose Paste.')}</p>
			<div class="pdmux-paste-row">
				<textarea
					bind:this={field}
					id={`${id}-field`}
					class="pdmux-paste-field"
					rows="1"
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					data-pdmux-paste-field
					onpaste={pasted}
					oninput={edited}
				></textarea>
				{#if typed}
					<button type="button" class="pdmux-btn pdmux-paste-insert" data-pdmux-paste-insert onmousedown={hold} onclick={() => takeText(field?.value ?? '')}>{tr('pdmux.paste.insert', 'Insert')}</button>
				{:else if onChoose}
					<button type="button" class="pdmux-btn pdmux-paste-insert" data-pdmux-paste-picture onmousedown={hold} onclick={choose}>{tr('pdmux.picture.add', 'Add picture')}</button>
				{/if}
			</div>
		</div>
	{/if}
	<div role="status" aria-live="polite">
		{#if note}
			{#key note}
				<p class="pdmux-paste-note" data-pdmux-paste-note={note.reason}>{tr(`pdmux.paste.${note.reason}`, REASON[note.reason])}</p>
			{/key}
		{/if}
	</div>
</div>
