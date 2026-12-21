<script lang="ts">
	/**
	 * The keys a phone keyboard does not have.
	 *
	 * Esc, Shift+Tab, the arrows and Enter are what a shell and a coding agent's questions need
	 * constantly, and no software keyboard offers them together. Without this row a phone can
	 * type words at a terminal and nothing else.
	 *
	 * ⚠ EVERY PRESS IS `pointerdown` + `preventDefault`, NEVER `click`.
	 *
	 * A button that takes focus takes it FROM the terminal's hidden textarea, and both iOS and
	 * Android close the software keyboard the moment the focused element stops being editable —
	 * the row would dismiss the very keyboard it exists to serve. Preventing the default on
	 * pointerdown suppresses the focus change; handling the press there too is required because
	 * a prevented pointerdown may never produce a click on Safari. This applies to the page
	 * button exactly as it does to the keys.
	 *
	 * ⚠ ONE KIND OF KEY ANSWERS LATER: WHEN THE FINGER IS LIFTED ON IT (`HELPER_LIFT_KEYS`, Paste).
	 * A browser hands out the clipboard only after a `pointerup` of a touch, never on its
	 * `pointerdown`. The press is prevented all the same, so the keyboard stays as it was, and
	 * `onKey` is called inside the `pointerup` itself. Lifted anywhere else, cancelled, or with the
	 * row changed under the finger, it is no press at all.
	 *
	 * ⚠ THE ROW SHOWS AS MANY WHOLE PAGES AS FIT, AND TURNS IN PLACE.
	 *
	 * The pages are `@pdmux/core`'s (`HELPER_KEY_SETS`): three of seven. At 320px one page and
	 * the page button share the row (eight cells, about 35px each). A wider pane shows more whole
	 * pages side by side, as many as leave every key 44px wide, because a wider key is not a
	 * better key and an empty margin is a wasted row. When every page fits there is no page
	 * button at all. The page button is the LAST cell, so the keys never move when the row
	 * regroups. It never opens anything: a popover is a thing on top of what you are aiming at.
	 *
	 * ⚠ THE FIRST PAINT IS ONE PAGE. The width is not known until the row is measured, and
	 * guessing wide would draw keys that then shrink under a thumb.
	 *
	 * ⚠ ONLY SOME KEYS REPEAT, DECIDED IN ONE PLACE (`HELPER_REPEAT_KEYS`). A held arrow walks
	 * the cursor as a keyboard's does; a held Enter would answer a question twice. The repeat
	 * stops on every way a press can end — up, cancel, the finger leaving the key, any change of
	 * the keys on the row, unmount, the window losing focus, the page being hidden — because a
	 * timer that outlives its press keeps typing into a terminal nobody is touching.
	 */
	import {
		HELPER_KEY_SETS,
		HELPER_LIFT_KEYS,
		HELPER_REPEAT_DELAY_MS,
		HELPER_REPEAT_INTERVAL_MS,
		HELPER_REPEAT_KEYS,
		type HelperKeyId,
		type HelperKeySet,
	} from '@pdmux/core';
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import ClipboardPasteIcon from '@lucide/svelte/icons/clipboard-paste';
	import CornerDownLeftIcon from '@lucide/svelte/icons/corner-down-left';
	import { type Component, untrack } from 'svelte';
	import { type Translate, translator } from '../i18n.js';

	let {
		sets = HELPER_KEY_SETS,
		ctrl = false,
		t,
		onKey,
		onHeight,
	}: {
		/** The pages the row shows. The first one is what it opens on. */
		sets?: readonly HelperKeySet[];
		/** Whether Ctrl is latched — the caller owns the latch, this only shows it. */
		ctrl?: boolean;
		t?: Translate;
		onKey?: (id: HelperKeyId) => void;
		/** The row's drawn height in px, border included, at every change of it; 0 when the row goes. */
		onHeight?: (height: number) => void;
	} = $props();

	const tr = $derived(translator(t));

	/** The narrowest a key may be drawn, in px: a fingertip. */
	const MIN_KEY = 44;
	/** The row's own gap and padding, in px — the same numbers as `.pdmux-keys`. */
	const GAP = 4;
	const PAD = 4;

	let bar: HTMLElement | undefined = $state();
	/** The row's measured width. 0 until measured, which draws one page. */
	let width = $state(0);
	/** The first page showing. Kept as a PAGE, not a screen, so a resize keeps what was showing. */
	let first = $state(0);

	const total = $derived(Math.max(1, sets.length));

	/**
	 * How many whole pages share the row. As many as leave every cell at least `MIN_KEY` wide,
	 * counting the page button unless every page fits and there is no button.
	 */
	const perScreen = $derived.by(() => {
		if (width <= 0 || sets.length === 0) return 1;
		const cells = Math.floor((width - 2 * PAD + GAP) / (MIN_KEY + GAP));
		const longest = Math.max(1, ...sets.map((set) => set.keys.length));
		if (cells >= longest * total) return total;
		return Math.max(1, Math.min(total, Math.floor((cells - 1) / longest)));
	});
	const screenCount = $derived(Math.ceil(total / perScreen));
	/**
	 * Whether the cells are narrower than a thumb-sized key (the 320px phone, about 35px). Words
	 * such as `home` and `pgdn` do not fit a cell that narrow at the row's usual size, so the row
	 * asks for the smallest type step instead of clipping them. Measured, not assumed: at 13px
	 * `home` is 36.9px wide and the cell's face is 33px.
	 */
	const tight = $derived.by(() => {
		if (width <= 0) return false;
		const cells = screen.reduce((sum, page) => sum + page.keys.length, 0) + (screenCount > 1 ? 1 : 0);
		return cells > 0 && (width - 2 * PAD - GAP * (cells - 1)) / cells < MIN_KEY - 4;
	});
	/** The screen that holds the page the row was last on. */
	const current = $derived(Math.min(screenCount - 1, Math.floor(first / perScreen)));
	const screen = $derived(sets.slice(current * perScreen, current * perScreen + perScreen));
	const nextScreen = $derived(sets.slice(((current + 1) % screenCount) * perScreen).slice(0, perScreen));

	/** Keys whose face is a symbol draw a Lucide icon, never a glyph character: a glyph follows
	 *  the font, so it sat at a different size and weight from every icon around it. */
	const ICON: Partial<Record<HelperKeyId, Component>> = {
		up: ArrowUpIcon,
		down: ArrowDownIcon,
		left: ArrowLeftIcon,
		right: ArrowRightIcon,
		enter: CornerDownLeftIcon,
		paste: ClipboardPasteIcon,
	};

	/** Keys whose face is a word or a character. `⇧tab` is a word on purpose: an icon for it
	 *  has no neighbour that explains it, and the word is what a CLI's own help calls it. */
	const WORD: Partial<Record<HelperKeyId, string>> = {
		esc: 'esc',
		tab: 'tab',
		ctrl: 'ctrl',
		shiftTab: '⇧tab',
		delete: 'del',
		home: 'home',
		end: 'end',
		pageUp: 'pgup',
		pageDown: 'pgdn',
		ctrlC: '^C',
		ctrlD: '^D',
		ctrlL: '^L',
		ctrlR: '^R',
		ctrlZ: '^Z',
		slash: '/',
		pipe: '|',
		tilde: '~',
	};

	/** Spoken labels: an arrow glyph alone tells a screen reader nothing useful. */
	const LABEL: Partial<Record<HelperKeyId, string>> = {
		esc: 'Escape',
		tab: 'Tab',
		ctrl: 'Control',
		up: 'Arrow up',
		down: 'Arrow down',
		left: 'Arrow left',
		right: 'Arrow right',
		enter: 'Enter',
		shiftTab: 'Shift Tab',
		backspace: 'Backspace',
		delete: 'Delete',
		home: 'Home',
		end: 'End',
		pageUp: 'Page up',
		pageDown: 'Page down',
		ctrlC: 'Control C',
		ctrlD: 'Control D',
		ctrlL: 'Control L',
		ctrlR: 'Control R',
		ctrlZ: 'Control Z',
		slash: 'Slash',
		pipe: 'Vertical bar',
		tilde: 'Tilde',
		paste: 'Paste',
	};

	/** Page names, for the page button's spoken label — the keys on the row say which is showing. */
	const SET_LABEL: Record<string, string> = {
		main: 'Main keys',
		control: 'Control keys',
		move: 'Movement and symbols',
	};

	const setName = (id: string): string => tr(`pdmux.keys.set.${id}`, SET_LABEL[id] ?? id);
	const names = (pages: readonly HelperKeySet[]): string => pages.map((page) => setName(page.id)).join(', ');
	const nextName = $derived(names(nextScreen));

	/* --- measuring --------------------------------------------------------- */

	$effect(() => {
		const node = bar;
		if (!node) return;
		// Held for the row's life, so the 0 goes to whoever was told the height.
		const tell = untrack(() => onHeight);
		const measure = (): void => {
			width = node.clientWidth;
			tell?.(node.getBoundingClientRect().height);
		};
		untrack(measure);
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
		observer?.observe(node);
		return () => {
			observer?.disconnect();
			tell?.(0);
		};
	});

	/* --- the held key ------------------------------------------------------ */

	/** The press that is repeating: the key it landed on, and the finger that holds it. */
	let held: { key: HTMLElement; pointer: number; timer: ReturnType<typeof setTimeout> } | undefined;

	function stopRepeat(): void {
		clearTimeout(held?.timer);
		held = undefined;
	}

	function startRepeat(id: HelperKeyId, event: PointerEvent): void {
		stopRepeat();
		if (!HELPER_REPEAT_KEYS.has(id)) return;
		const again = (): void => {
			if (!held) return;
			held.timer = setTimeout(again, HELPER_REPEAT_INTERVAL_MS);
			onKey?.(id);
		};
		held = { key: event.currentTarget as HTMLElement, pointer: event.pointerId, timer: setTimeout(again, HELPER_REPEAT_DELAY_MS) };
	}

	/* --- the key that acts when the finger lifts ---------------------------- */

	/** The press that acts when it is lifted: the key it landed on, and the finger that is on it. */
	let lifting: { id: HelperKeyId; key: HTMLElement; pointer: number } | undefined;

	const within = (key: HTMLElement, event: PointerEvent): boolean => {
		const box = key.getBoundingClientRect();
		return event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
	};

	/** Every key on the row and how it is paged: what a finger aimed at, as one value. */
	const shown = $derived([screenCount, ...screen.map((page) => `${page.id}:${page.keys.join()}`)].join(' '));

	/**
	 * ⚠ EVERY WAY A HELD KEY ENDS IS HERE, AND THE KEY ITSELF IS NOT ASKED. A key that leaves the
	 * row under the finger (a foldable closed while an arrow is held) never hears the finger lift, and
	 * a handler on the button would leave it typing for ever. So the document is listened to, and
	 * this effect runs again, stopping the repeat first, whenever `shown` changes or the row goes.
	 */
	$effect(() => {
		void shown;
		const ending = new AbortController();
		const on = { capture: true, signal: ending.signal };
		const lifted = (event: PointerEvent): void => {
			if (event.pointerId === held?.pointer) stopRepeat();
			if (!lifting || event.pointerId !== lifting.pointer) return;
			const { id, key } = lifting;
			lifting = undefined;
			// A touch is captured by the key it landed on, so the event names that key wherever the
			// finger is: its place is what says where it was lifted.
			if (event.type === 'pointerup' && within(key, event)) onKey?.(id);
		};
		const letGo = (): void => {
			stopRepeat();
			lifting = undefined;
		};
		document.addEventListener('pointerup', lifted, on);
		document.addEventListener('pointercancel', lifted, on);
		document.addEventListener('lostpointercapture', lifted, on);
		// A touch is captured by the key it landed on and leaves it without a `pointerleave`, so
		// where it is now is read from every move, a mouse's as well.
		document.addEventListener(
			'pointermove',
			(event) => {
				if (!held || event.pointerId !== held.pointer) return;
				if (!within(held.key, event)) stopRepeat();
			},
			on,
		);
		document.addEventListener('visibilitychange', () => document.hidden && letGo(), on);
		window.addEventListener('blur', letGo, { signal: ending.signal });
		return () => {
			ending.abort();
			letGo();
		};
	});

	function press(event: PointerEvent, id: HelperKeyId): void {
		event.preventDefault();
		if (HELPER_LIFT_KEYS.has(id)) {
			lifting = { id, key: event.currentTarget as HTMLElement, pointer: event.pointerId };
			return;
		}
		onKey?.(id);
		startRepeat(id, event);
	}

	function turn(event: PointerEvent): void {
		event.preventDefault();
		first = ((current + 1) % screenCount) * perScreen;
	}
</script>

<div
	bind:this={bar}
	class="pdmux pdmux-keys"
	data-pdmux-keys
	data-pdmux-keyset={screen[0]?.id}
	data-pdmux-keysets={screen.map((page) => page.id).join(' ')}
	data-pdmux-screens={screenCount}
	data-pdmux-tight={tight ? '' : undefined}
	data-testid="terminal-keys"
	role="group"
	aria-label={tr('pdmux.keys.label', 'Terminal keys')}
>
	{#each screen as page (page.id)}
		{#each page.keys as key (key)}
			<button
				class="pdmux-key"
				type="button"
				data-pdmux-key={key}
				data-testid={`terminal-key-${key}`}
				aria-label={tr(`pdmux.keys.${key}`, LABEL[key] ?? key)}
				aria-pressed={key === 'ctrl' ? ctrl : undefined}
				tabindex="-1"
				onpointerdown={(event) => press(event, key)}
				oncontextmenu={(event) => event.preventDefault()}
				>{#if ICON[key]}{@const Icon = ICON[key]}<Icon aria-hidden="true" />{:else}{WORD[key] ?? key}{/if}</button
			>
		{/each}
	{/each}

	<!--
		The page turn, LAST. It is not a key, so it carries no `data-pdmux-key` — nothing may
		mistake it for one and send it. One dot per screen, the current one filled; the spoken
		label names the page it will bring, because the dots say only how many there are.
		Absent when every page fits side by side: a control that has nowhere to go is noise.
	-->
	{#if screenCount > 1}
		<button
			class="pdmux-key pdmux-key-cycle"
			type="button"
			data-pdmux-keyset-next
			data-testid="terminal-keys-cycle"
			aria-label={`${tr('pdmux.keys.cycle', 'Next keys')}: ${nextName}`}
			tabindex="-1"
			onpointerdown={turn}
			oncontextmenu={(event) => event.preventDefault()}
		>
			<span class="pdmux-key-dots" aria-hidden="true">
				{#each { length: screenCount } as _, index (index)}
					<i class="pdmux-key-dot" data-on={index === current ? '' : undefined}></i>
				{/each}
			</span>
		</button>
	{/if}
</div>

<!--
	The visible name of the pages that are showing, for a screen reader only. The dots say it
	to a reader with eyes; without this a blind user turns the page and hears nothing change.
-->
<span class="pdmux-sr-only" aria-live="polite" data-testid="terminal-keyset-name">{names(screen)}</span>
