<script lang="ts">
	/**
	 * One terminal cell: header, live surface, and the click guard over it.
	 *
	 * TWO RULES KEEP TERMINALS ALIVE:
	 *  1. a pane is created ONCE per slot and never re-parented — moving the surface in
	 *     the DOM tears down its connection and loses the scrollback. Mode, page and
	 *     zoom only toggle visibility and CSS order.
	 *  2. becoming visible again re-fits the surface, so a pane that was hidden comes
	 *     back with the right geometry instead of a wrapped mess.
	 *
	 * The header is also the drag handle, and both gestures go through the same
	 * classifier: a quick still press applies the configured pane click action,
	 * anything longer or wider is a drag.
	 */
	import { untrack, type Snippet } from 'svelte';
	import {
		type ClickAction,
		type HelperKeyId,
		type PointerSample,
		type TerminalSlot,
		ctrlChord,
		guardIntent,
		pressHelperKey,
		slotLabel,
		slotIdentityLabel,
		terminalTagForeground,
		toProtocolTarget,
		missingSessionTarget,
		type HistoryLine,
		type SessionActivity,
		type SessionRun,
		describeActivity,
		hostNow,
		joinIsolated,
		runsAiProgram,
		sessionRun,
		showsElsewhere,
	} from '@pdmux/core';
	import ReplaceIcon from '@lucide/svelte/icons/replace';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
	import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
	import MaximizeIcon from '@lucide/svelte/icons/maximize-2';
	import MinimizeIcon from '@lucide/svelte/icons/minimize-2';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import XIcon from '@lucide/svelte/icons/x';
	import IdentityIcon from './IdentityIcon.svelte';
	import type { HostIdentity } from '@pdmux/core';
	import WorkflowIcon from '@lucide/svelte/icons/workflow';
	import FocusIcon from '@lucide/svelte/icons/focus';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import FullscreenIcon from '@lucide/svelte/icons/fullscreen';
	import ImagePlusIcon from '@lucide/svelte/icons/image-plus';
	import ActivityIcon from './ActivityIcon.svelte';
	import { fitPaneHead, type PaneHeadFit, type PaneHeadMeasure } from '../pane-tags.js';
	import { activityMeta as metaOf, activityWord as wordOf } from '../activity.js';
	import { type Translate, translator } from '../i18n.js';
	import type { PictureAnswer, PictureSending, TerminalPaneActionContext } from '../types.js';
	import { writeClipboard } from '../adapters/terminal-surface.js';
	import TerminalKeyBar from './TerminalKeyBar.svelte';
	import TerminalPaste from './TerminalPaste.svelte';
	import TerminalPicture from './TerminalPicture.svelte';
	import TerminalHistory from './TerminalHistory.svelte';
	import type { TerminalAdapter, TerminalConnection, TerminalSize } from '../adapters/terminal-adapter.js';
	import { sizeOffer, sizeText } from '../pane-size.js';
	import type { TerminalInputState } from '../adapters/terminal-field-input.js';
	import type { FileLinkAnswer, FileLinkTarget } from '../adapters/terminal-file-links.js';
	import {
		type GestureInfo,
		type TerminalSurface,
		type TerminalSurfaceFactory,
		createXtermSurface,
	} from '../adapters/terminal-surface.js';

	/** One chip of the head: a workflow run's (its chip and tags) or a person's own tag. */
	interface HeadChip {
		key: string;
		name: string;
		/** What the chip's tooltip says: its text, or for the run's own chip the run and whether it is a dry run. */
		title: string;
		run: boolean;
		color?: string;
		textColor?: string;
	}

	interface Props {
		slot: TerminalSlot;
		/** Live name, separate from the mounted connection target. */
		sessionName?: string | null;
		sessionTmuxId?: string;
		index: number;
		hostName: string;
		sessionIcon?: string;
		hostIdentity?: HostIdentity;
		adapter: TerminalAdapter;
		/** Injectable so the wiring is testable without a canvas. */
		createSurface?: TerminalSurfaceFactory;
		reachable?: boolean;
		/** The host is in another workspace: the pane is not reachable from here, and says that instead. */
		elsewhere?: boolean;
		/** The computer is shared in no workspace: the pane says so and opens nothing. */
		unshared?: boolean;
		zoomed?: boolean;
		focused?: boolean;
		visible?: boolean;
		/**
		 * False while the whole grid is off screen — a narrow screen showing another tab.
		 * The pane stays MOUNTED (a `shell` target dies with its pane and an attached
		 * session loses its scrollback); this only stops it drawing, so it re-fits when it
		 * comes back.
		 */
	/**
	 * Is this the cell a single-column screen shows? Drives `data-pdmux-stack`, which
	 * the stylesheet reads below the stack breakpoint to show exactly one cell — so a
	 * narrow first paint looks like the hydrated screen even when the server guessed
	 * the device wrong (a resized window, a responsive-mode tab: no UA hint can know).
	 * `true` by default so a consumer that never stacks renders everything.
	 */
	stackAnchor?: boolean;
		onScreen?: boolean;
		/** Show the soft-keyboard helper row under the terminal. */
		keyBar?: boolean;
		/**
		 * The helper row's drawn height in px while this pane draws it (`touchBar`), 0 when it goes.
		 * For an app that floats something over the screen's bottom edge, such as a toast.
		 */
		onKeyRow?: (height: number) => void;
		/**
		 * A software keyboard covers part of the screen (the app's `visualViewport` sensor). While
		 * it is open the pane keeps the rows its box had with the keyboard closed and shows the part
		 * of the grid around the cursor (`TerminalSurface.fitHeld`), so opening and closing the
		 * keyboard never resizes the session. A change of width (a rotation) refits as before.
		 */
		keyboard?: boolean;
		/**
		 * The pane is a cell of the desktop slab (TerminalGrid `slab`): its head reads
		 * `[number] [kind] session · host`, the session's name first, and drops the
		 * "input target" mark — the focused head's lighter tone says it.
		 */
		slab?: boolean;
		/**
		 * True when the grid is showing exactly ONE cell — a phone's stacked shell, `tab`
		 * mode, a zoom. Then this pane IS the pane the user is looking at, which is what
		 * lets the touch bars appear without waiting for a tap (see `touchBar`).
		 */
		solo?: boolean;
		/** CSS order, so mounted panes stay in cell order without re-parenting. */
		order?: number;
		dragging?: boolean;
		dropTarget?: boolean;
		clickAction?: ClickAction;
		/** App-owned header controls. Absent keeps the package's compatible fallback actions. */
		actions?: Snippet<[TerminalPaneActionContext]>;
		/**
		 * App-owned card over the top of the pane's body (a message that came for its session). It is never
		 * in the layout: the terminal keeps its size, rows and scroll, and what is under it keeps its pointer
		 * events outside the card. A pane under 200px wide or 120px high draws none.
		 */
		notice?: Snippet<[TerminalPaneActionContext]>;
		/** App-owned explanation for a temporary shell; absent keeps a native title. */
		warning?: Snippet;
		/**
		 * App-owned content for a pane whose host is unreachable — "this machine is asleep" with
		 * a button to wake it. Absent keeps the plain message. The package knows nothing about
		 * machines; it only gives the app the pane's box to say why it is dark.
		 */
		veil?: Snippet<[TerminalPaneActionContext]>;
		t?: Translate;
		onAssign?: (index: number, anchor: HTMLElement) => void;
		onZoom?: (slotId: string) => void;
		onFocus?: (slotId: string) => void;
		onClose?: (index: number) => void;
		onDetach?: (slot: TerminalSlot) => void;
		onDragStart?: (index: number) => void;
		onDragMove?: (index: number, point: { x: number; y: number }) => void;
		onDragEnd?: (index: number, point: { x: number; y: number }) => void;
		onExit?: (slotId: string, code: number | null) => void;
		onSessionResolved?: (slotId: string, sessionId: string) => void;
		onTerminateSession?: (slot: TerminalSlot) => void;
		/**
		 * Put this pane's multiplexer into its own scroll mode, or take it back out.
		 *
		 * ⚠ THE PACKAGE CANNOT DO THIS ITSELF. Reaching a multiplexer's history means a
		 * command on the host, and `[TC-PDUI-030]` keeps fetches out of here — so the pane
		 * asks and the app answers, the same split the card's settings panel uses. Absent =
		 * no scroll control is drawn, which is right for a consumer with no such path.
		 */
		onScrollback?: (slot: TerminalSlot, action: "enter" | "exit") => void;
		/**
		 * Open this host's file explorer.
		 *
		 * ⚠ ABSENT = NO CONTROL, which here also carries a fact: the app passes it
		 * only when the host's agent announced it can browse. A button that could
		 * only ever answer "this agent is too old" is the scroll buttons' original
		 * bug, and this is the same rule.
		 */
		/**
		 * The pane's real history, when the consumer can fetch it. Returning null (or not
		 * passing this at all) falls back to the local buffer — see `openHistory`.
		 */
		/**
		 * Fetch what the multiplexer holds. `null` means the ask FAILED — the sheet says so
		 * rather than presenting the visible screen as if it were the whole history.
		 * `screenOnly` is the host's answer to "is a full-screen program holding this pane",
		 * which is the difference between a short history and no history at all.
		 */
		onReadHistory?: (
			slot: TerminalSlot,
		) => Promise<{ lines: HistoryLine[]; scrollback: boolean; screenOnly?: boolean } | null>;
		/**
		 * Draw the gesture readout over this pane.
		 *
		 * ⚠ FOR A DEVICE WITH NO CONSOLE. "Scrolling works sometimes" can only be answered where
		 * it happens, and on a phone that is the screen itself: the line reports which buffer the
		 * terminal is in, whether the program is holding the mouse, and where the last gesture
		 * actually went. Off unless the app turns it on — the app owns that decision because it
		 * owns the URL the flag comes from.
		 */
		diagnostics?: boolean;
		/**
		 * Ask the host which printed paths are files this pane's session can open
		 * (`terminal-file-links.ts`). The slot carries the session the pane is attached to.
		 *
		 * ⚠ BOTH OR NEITHER. Without `onOpenFile` as well, no link provider is registered and
		 * the terminal behaves exactly as before — the package cannot open a file itself
		 * (`[TC-PDUI-030]` keeps fetches and dialogs out of it).
		 */
		resolveFiles?: (slot: TerminalSlot, paths: string[]) => Promise<(FileLinkAnswer | null)[]>;
		/** A confirmed file link was clicked or tapped. The app shows the file. */
		onOpenFile?: (slot: TerminalSlot, target: FileLinkTarget) => void;
		/**
		 * Store a picture on the host of this pane's session and answer its path there, which the pane pastes
		 * (`TerminalPicture`). The slot carries the session the pane is attached to.
		 *
		 * ⚠ ABSENT = THE PANE TAKES NO PICTURES: no drop, no picker, and a paste goes on as it came. The same
		 * holds for a pane to view, by the rule that decides typing (`viewOnly`).
		 */
		onPicture?: (slot: TerminalSlot, picture: Blob, sending: PictureSending) => Promise<PictureAnswer>;
		/**
		 * What the transport is doing: `open` while frames can reach the host, anything else
		 * while they cannot.
		 *
		 * ⚠ A PANE THAT CANNOT SEND MUST SAY SO, and on a multiplexer pane nothing else does.
		 * The relay writes `[pdmux] reconnecting…` into the buffer, but a session pane is on the
		 * alternate screen and the multiplexer repaints over it the moment it reattaches — so the
		 * one place the fact could be seen was gone by the time anybody looked. Measured on a
		 * phone: iOS suspends the tab (`WebSocket is closed due to suspension`, then a reconnect),
		 * and gestures made in that window are dropped — "it does not work at first and then it
		 * does", which is what the third round of this bug turned out to be.
		 */
		transport?: 'idle' | 'connecting' | 'open' | 'reconnecting' | 'ended' | 'closed';
		/**
		 * The app says this pane is cut off from the server — the server itself is unreachable, or
		 * this host's socket has been away for longer than a blip. The app decides because only it
		 * can tell those apart from a two-second reconnect.
		 *
		 * ⚠ A CUT-OFF PANE MUST NOT LOOK ALIVE. During a three-minute proxy outage every pane kept
		 * its last frame and swallowed keystrokes in silence. It is dimmed behind one centred line,
		 * and a key pressed meanwhile is refused visibly (the line pulses) instead of vanishing.
		 */
		connectionLost?: boolean;
		/**
		 * The person reaches this pane at view level (a team shares the host or the session with them to
		 * watch): nothing typed or pressed is sent and the soft-keyboard row is not shown. The server refuses
		 * such input as well; this keeps the pane from offering it.
		 */
		readOnly?: boolean;
		/**
		 * The host's agent is replacing itself (`GridHost.agentUpdate`). The pane is covered by a
		 * notice that says so until the agent reports back, because the terminal is about to drop
		 * and come back — without it the user sees a dead pane and a reconnect with no reason.
		 * Losing the server outranks it: with the server away, nobody knows how the update went.
		 */
		agentUpdate?: { phase: string; targetVersion: string | null } | null;
		/**
		 * What the host's agent says this pane's session is doing (`slotActivity`). The title
		 * shows it so a person can tell from across the grid which terminal an AI CLI is
		 * working in and which one is waiting for them. `null` shows nothing: an agent that
		 * did not say is not an agent that said "idle".
		 */
		activity?: SessionActivity | null;
		/** When the host reported `activity`, in epoch seconds by its own clock: what the elapsed time is told from (`hostNow`). */
		reportedAt?: number | null;
		/**
		 * The workflow run that holds this pane's session (`slotRun`), or none. Its chip (the run's
		 * subject, else its workflow's name) and the tags it set are drawn before the person's own tags,
		 * apart from them by an icon, and fold by the same rule. They are labels: nothing happens on click.
		 */
		run?: SessionRun | null;
	}

	let {
		slot,
		sessionName,
		sessionTmuxId,
		index,
		hostName,
		sessionIcon,
		hostIdentity,
		adapter,
		createSurface = createXtermSurface,
		reachable = true,
		elsewhere = false,
		unshared = false,
		zoomed = false,
		focused = false,
		visible = true,
		stackAnchor = true,
		onScreen = true,
		keyBar = false,
		onKeyRow,
		keyboard = false,
		slab = false,
		solo = false,
		order = 0,
		dragging = false,
		dropTarget = false,
		clickAction = 'zoom',
		actions,
		notice,
		warning,
		veil,
		t,
		onAssign,
		onZoom,
		onFocus,
		onClose,
		onDetach,
		onDragStart,
		onDragMove,
		onDragEnd,
		onExit,
		onSessionResolved,
		onTerminateSession,
		onScrollback,
		onReadHistory,
		resolveFiles,
		onOpenFile,
		onPicture,
		diagnostics = false,
		transport = 'open',
		connectionLost = false,
		readOnly = false,
		agentUpdate = null,
		activity = null,
		reportedAt = null,
		run: runProp = null,
	}: Props = $props();

	const tr = $derived(translator(t));
	const namedSlot = $derived({ ...slot, ...(sessionName ? { session: sessionName } : {}), ...(sessionTmuxId ? { tmuxId: sessionTmuxId } : {}) });
	const label = $derived(slotLabel(namedSlot, hostName, tr('pdmux.pane.shell', 'shell')));
	const identityLabel = $derived(slotIdentityLabel(namedSlot, hostName, tr('pdmux.pane.shell', 'shell')));
	// A personal label/tag edit changes the slot object, never its PTY target.
	const connectionKey = $derived(JSON.stringify({ slotId: slot.id, hostId: slot.hostId, ...toProtocolTarget(slot) }));
	const targetName = $derived(
		slot.kind === 'shell' ? tr('pdmux.pane.shell', 'shell') : (namedSlot.session ?? ''),
	);
	// A bare shell dies with its connection, so the label warns before you rely on it.
	const ephemeral = $derived(slot.kind === 'shell');
	/**
	 * The head is one line, so parts give way in a fixed order (`fitPaneHead`): the muted session
	 * name, then the display name down to a share, then the tags (whole chips, the rest in "+N"), then
	 * the name to its floor; the state chip steps down in whole forms. The decision is made from
	 * measured widths, never a character count: `headFit` is the answer for the width the head has
	 * now, and null where nothing can be measured (a test renderer without layout).
	 */
	/** The run as drawn: its text cleaned of what reorders or hides text, even from a row an older server stored. */
	const run = $derived(runProp ? sessionRun({ run: runProp }) : null);
	const runTitle = $derived(run ? tr(run.dryRun ? 'pdmux.pane.runDry' : 'pdmux.pane.run', run.dryRun ? 'Workflow run: {label} (dry run)' : 'Workflow run: {label}').replace('{label}', run.label) : '');
	/** What the head's name and the "+N" say when the chip is folded away: the session is held by a run, first. */
	const runHeldText = $derived(run ? tr(run.dryRun ? 'pdmux.pane.runHeldDry' : 'pdmux.pane.runHeld', run.dryRun ? 'Held by a workflow run (dry run): {label}' : 'Held by a workflow run: {label}').replace('{label}', run.label) : '');
	const paneTags = $derived(slot.tags ?? []);
	/**
	 * Every chip of the head in the order they fold: the run's chip, the run's tags, then the person's
	 * own tags. ONE LIST, so `fitPaneHead` sees them all and "+N" counts them all.
	 */
	const headChips = $derived<HeadChip[]>([
		...(run ? [{ key: `run:${run.runId}`, name: run.label, title: runTitle, run: true as const }, ...run.tags.map((name, at) => ({ key: `run:${run.runId}:${at}:${name}`, name, title: name, run: true as const }))] : []),
		...paneTags.map((tag) => ({ key: `tag:${tag.name}${tag.color}`, name: tag.name, title: tag.name, run: false as const, color: tag.color, textColor: tag.textColor })),
	]);
	let headingBox = $state<HTMLElement | null>(null);
	let headFit = $state<PaneHeadFit | null>(null);
	/** The label's marks the fit gave up (`icon`, `number`), for the stylesheet. */
	let sparedMarks = $state<string | undefined>(undefined);
	/** The yielding button's width with its gap, as last drawn: it is not in the DOM while yielded. */
	let yieldWidth = 0;
	let yieldLastWidth = 0;
	/** The focus mark's width with its gap, as last drawn whole. */
	let markWidth = 0;
	let noticeWidth = $state(0);
	let noticeHeight = $state(0);
	const TAG_GAP = 4;
	const visibleTags = $derived(headFit ? headChips.slice(0, headFit.shown) : headChips);
	const hiddenTagCount = $derived(headChips.length - visibleTags.length);
	const showOriginal = $derived(headFit ? headFit.original : true);
	/** The whole list, for the head's accessible name and tooltip: nothing folded is lost to a reader. */
	const tagsText = $derived(
		joinIsolated(
			[
				run ? runHeldText : '',
				run && run.tags.length ? tr('pdmux.pane.runTags', 'Run tags: {tags}').replace('{tags}', joinIsolated(run.tags, ', ')) : '',
				paneTags.length ? tr('pdmux.pane.tags', 'Tags: {tags}').replace('{tags}', joinIsolated(paneTags.map((tag) => tag.name), ', ')) : '',
			].filter(Boolean),
			' · ',
		),
	);
	$effect(() => {
		const heading = headingBox;
		if (!heading) return;
		const read = (): void => {
			const measure = heading.querySelector<HTMLElement>('[data-pdmux-measure]');
			if (!measure) return;
			// A head that is not drawn (a phone draws the page's header instead) has no widths to fit:
			// nothing is folded there, so its tags and name stay whole for whoever reads the DOM.
			if (heading.clientWidth === 0) {
				if (headFit) headFit = null;
				return;
			}
			const width = (selector: string, root: ParentNode = measure): number => root.querySelector<HTMLElement>(selector)?.getBoundingClientRect().width ?? 0;
			const label = heading.querySelector<HTMLElement>('.pdmux-pane-label');
			if (!label) return;
			const css = (node: Element, property: 'columnGap'): number => Number.parseFloat(getComputedStyle(node)[property]) || 0;
			// The spared marks are drawn for the measurement (no paint in between), so they are measured, not remembered.
			// ⚠ `fixed` is read before they are hidden again: read after, it changes with the fit, and the fit never settles.
			const spared = label.getAttribute('data-pdmux-spared');
			label.removeAttribute('data-pdmux-spared');
			const fixedItems = [...label.children].filter((node) => !node.matches('.pdmux-pane-name, .pdmux-pane-original, .pdmux-pane-host') && node.getClientRects().length > 0);
			// What the label can live without, in the order it goes: the kind icon, then the number
			// (both are in the head's title and the list's row).
			const spareItems = (
				[
					['icon', '.pdmux-pane-title-icon'],
					['number', '.pdmux-pane-number'],
				] as const
			).flatMap(([mark, selector]) => {
				const node = label.querySelector<Element>(`:scope > ${selector}`);
				return node && node.getClientRects().length > 0 ? [{ mark, width: node.getBoundingClientRect().width }] : [];
			});
			const fixed = fixedItems.reduce((sum, node) => sum + node.getBoundingClientRect().width, 0);
			if (spared !== null) label.setAttribute('data-pdmux-spared', spared);
			const host = label.querySelector<HTMLElement>('.pdmux-pane-host');
			const hostShown = host !== null && getComputedStyle(host).display !== 'none';
			const chips = [...measure.querySelectorAll<HTMLElement>('[data-probe="chip"]')].map((chip) => chip.getBoundingClientRect().width);
			const chipEl = heading.querySelector<HTMLElement>('.pdmux-pane-activity');
			let activity: PaneHeadMeasure['activity'] = null;
			if (chipEl) {
				// Each form drawn for a moment: the forms are measured, not guessed. No paint in between.
				const saved = chipEl.getAttribute('data-pdmux-activity-form');
				const forms = { full: 0, word: 0, icon: 0 };
				for (const form of ['full', 'word', 'icon'] as const) {
					chipEl.setAttribute('data-pdmux-activity-form', form);
					forms[form] = chipEl.getBoundingClientRect().width;
				}
				if (saved === null) chipEl.removeAttribute('data-pdmux-activity-form');
				else chipEl.setAttribute('data-pdmux-activity-form', saved);
				activity = forms;
			}
			// The size control's two forms, measured the same way: its words and icon, its icon alone.
			const controlEl = heading.querySelector<HTMLElement>('.pdmux-pane-size');
			let control: PaneHeadMeasure['control'] = null;
			if (controlEl) {
				const saved = controlEl.getAttribute('data-pdmux-size-form');
				const forms = { full: 0, icon: 0 };
				for (const form of ['full', 'icon'] as const) {
					controlEl.setAttribute('data-pdmux-size-form', form);
					forms[form] = controlEl.getBoundingClientRect().width;
				}
				if (saved === null) controlEl.removeAttribute('data-pdmux-size-form');
				else controlEl.setAttribute('data-pdmux-size-form', saved);
				control = forms;
			}
			const pill = heading.querySelector<HTMLElement>('.pdmux-pane-state');
			const gap = css(heading, 'columnGap');
			const yielding = heading.parentElement?.querySelector<HTMLElement>('[data-pdmux-yields]');
			if (yielding && yielding.getClientRects().length > 0) yieldWidth = yielding.getBoundingClientRect().width + (yielding.parentElement ? css(yielding.parentElement, 'columnGap') : 0);
			const last = heading.parentElement?.querySelector<HTMLElement>('[data-pdmux-yields-last]');
			if (last && last.getClientRects().length > 0) yieldLastWidth = last.getBoundingClientRect().width + (last.parentElement ? css(last.parentElement, 'columnGap') : 0);
			const hidden = (headFit?.yielded ? yieldWidth : 0) + (headFit?.yieldedLast ? yieldLastWidth : 0);
			const focusMark = pill?.getAttribute('data-pdmux-pane-state') === 'focused';
			if (!pill) markWidth = 0;
			else if (headFit?.unmarked !== true) markWidth = pill.getBoundingClientRect().width + gap;
			const next = fitPaneHead({
				room: heading.clientWidth - (pill ? markWidth : 0) - hidden,
				yields: yieldWidth,
				yieldsLast: yieldLastWidth,
				mark: focusMark ? markWidth : 0,
				gap,
				labelGap: css(label, 'columnGap'),
				fixed,
				fixedCount: fixedItems.length,
				name: width('[data-probe="name"]'),
				original: slot.label ? width('[data-probe="original"]') : 0,
				host: hostShown ? width('[data-probe="host"]') : 0,
				chips,
				more: width('[data-probe="more"]'),
				moreTight: width('[data-probe="more-tight"]'),
				tagGap: TAG_GAP,
				activity,
				control,
				spare: slab ? spareItems.map((item) => item.width) : [],
				lead: run !== null && run !== undefined,
			});
			const marks = spareItems.slice(0, next.spared).map((item) => item.mark).join(' ') || undefined;
			if (marks !== sparedMarks) sparedMarks = marks;
			const same = headFit && headFit.spared === next.spared && headFit.form === next.form && headFit.control === next.control && headFit.original === next.original && headFit.shown === next.shown && headFit.more === next.more && headFit.tight === next.tight && headFit.yielded === next.yielded && headFit.yieldedLast === next.yieldedLast && headFit.unmarked === next.unmarked && Math.abs(headFit.nameMax - next.nameMax) < 0.5 && Math.abs(headFit.hostMax - next.hostMax) < 0.5 && Math.abs(headFit.tagsWidth - next.tagsWidth) < 0.5;
			if (!same) headFit = next;
		};
		// A surface resize can change the size offer in the same delivery. Refit the
		// content without disconnecting and observing the same heading again.
		$effect(() => {
			void [headChips, run, slot.label, targetName, hostName, hostIdentity?.icon, zoomed, focused, ephemeral, slab, activityWord, activityMeta, sizeControl !== null, fitLabel];
			// The measurement reads its own results (headFit and sparedMarks).
			untrack(read);
		});
		// A test renderer without layout has no observer; it has no widths to react to either.
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(read);
		observer.observe(heading);
		const measure = heading.querySelector('[data-pdmux-measure]');
		if (measure) observer.observe(measure);
		return () => observer.disconnect();
	});
	/**
	 * The active pane: the one whose keystrokes go somewhere.
	 *
	 * Zoom counts because it already behaves that way — both states drop the click guard,
	 * so both take typing directly. It is one derived value so the guard and the focus
	 * ring can never disagree about which pane is live.
	 */
	const active = $derived(focused || zoomed);
	const guarded = $derived(!active);

	let surfaceHost = $state<HTMLDivElement | null>(null);
	let surface: TerminalSurface | null = null;
	/** Bumped when a surface is created, so the file-link effect below follows it. */
	let surfaceTick = $state(0);
	let connection = $state.raw<TerminalConnection | null>(null);
	/** Counts the times the host reopened this session as a new shell. */
	let restores = $state(0);
	/** The terminal a paste or a picture is for (`sameTerminal`): another one after a retarget, and after a restart of the host. */
	const terminal = $derived(connection ? { connection, restores } : null);
	$effect(() => { if (sessionTmuxId) connection?.resolveTmuxSession?.(sessionTmuxId, sessionName ?? undefined); });
	let resolvedSessionId = $state<string | null>(null);
	/**
	 * The host reopened this pane as a new shell because it restarted. Shown until the
	 * person dismisses it or the pane reconnects to something else.
	 */
	let restoredNotice = $state(false);
	/**
	 * The host has no session behind this native pane and could not reopen it
	 * (`SESSION_NOT_FOUND`). The pane offers a new session under the same name.
	 *
	 * ⚠ ONLY ON A CLICK. The programs that ran there are gone; a shell that appeared under
	 * the old name by itself would read as the old session carrying on.
	 */
	let missingSession = $state(false);
	const missingTarget = $derived(missingSessionTarget(namedSlot));
	/**
	 * The person asked for a new session under this name, and — once the host answered — its
	 * UUID. Plain variables, read when the connection effect runs: the mounted slot keeps
	 * its original target (the grid never re-targets a mounted pane), so this pane has to
	 * remember what it reopened as. Cleared when the slot itself is re-targeted.
	 */
	let reopenByName = false;
	let reopenedId: string | null = null;
	let openedKey = '';
	// A mounted grid entry can still carry the original `new` target. Controls
	// must use the UUID returned by this connection without reopening its PTY.
	const resolvedSlot = $derived<TerminalSlot>(resolvedSessionId && slot.backend === 'native'
		? { ...namedSlot, kind: 'attach', intent: 'attach', sessionId: resolvedSessionId }
		: namedSlot);
	/**
	 * The slot a file question is about: the session this connection is actually attached to,
	 * which for a pane opened by name is only known once the host has said.
	 */
	const linkSlot = $derived<TerminalSlot>(!resolvedSessionId || resolvedSlot.sessionId || resolvedSlot.tmuxId
		? resolvedSlot
		: slot.backend === 'native'
			? { ...resolvedSlot, sessionId: resolvedSessionId }
			: { ...resolvedSlot, tmuxId: resolvedSessionId });
	$effect(() => {
		void surfaceTick;
		const enabled = resolveFiles !== undefined && onOpenFile !== undefined;
		untrack(() => surface?.setFileLinks?.(enabled
			? {
				resolveFiles: (paths) => resolveFiles?.(linkSlot, paths) ?? Promise.resolve(paths.map(() => null)),
				onOpenFile: (target) => onOpenFile?.(linkSlot, target),
			}
			: null));
	});
	let nativeViewport = $state<{ x: number; y: number; cols: number; rows: number; canvasCols: number; canvasRows: number; follow: boolean; alternate?: boolean; history?: number } | null>(null);

	/**
	 * One size per session (2026-12-14). `sessionSize` is what the host says the session's size is
	 * and whether this pane owns it (null until it says: an older agent never does); `ownSize` is
	 * what this pane's box fits. When another screen owns a size this box would change, the head
	 * offers "fit to this screen" (`pane-size.ts`).
	 *
	 * ⚠ NOTHING HERE TAKES THE SIZE BY ITSELF. Focus, a window coming to the front, a reattach and
	 * coming back into view used to resend the size so the host would hand a native screen to this
	 * pane; with one size owner that moved the size every time a screen was merely looked at. Only
	 * typing (the host's rule) and the control below take it.
	 */
	let sessionSize = $state<TerminalSize | null>(null);
	let ownSize = $state<{ cols: number; rows: number } | null>(null);
	const offer = $derived(sizeOffer(sessionSize, ownSize));
	const offerText = $derived(offer
		? tr('pdmux.pane.size.other', "Shown at another screen's size, {size}. This screen fits {own}.").replace('{size}', sizeText(offer.session)).replace('{own}', sizeText(offer.own))
		: '');
	const fitLabel = $derived(tr('pdmux.pane.size.fit', 'Fit to this screen'));

	function takeSize(): void {
		connection?.take?.();
	}

	/**
	 * The rows this pane's box had with the keyboard closed, and that box's width. While a software
	 * keyboard is open the pane keeps these rows (`fitNow`), so the session is not resized each
	 * time a person starts or stops typing on a phone. A plain variable: it is read by the fit, not
	 * drawn.
	 */
	let closedFit: { rows: number; width: number } | null = null;

	/**
	 * Fit the surface to its box, holding the rows while the keyboard is open.
	 *
	 * ⚠ "OPEN" IS THE APP'S `keyboard` PROP, read when the box changes. The box shrinks BECAUSE the
	 * app sized the shell to the visual viewport in the same update that set the prop, so by the
	 * time the observer reports the smaller box the prop already says why. A width change while it
	 * is open is a rotation: the held rows were another box's, so the pane fits as before and holds
	 * nothing until the keyboard closes.
	 *
	 * The line of a picture on its way takes a row of the pane for some seconds. It is held the same way, so
	 * that it neither covers the terminal nor resizes the session twice.
	 */
	function fitNow(target: TerminalSurface): { cols: number; rows: number } {
		const width = surfaceHost?.clientWidth ?? 0;
		const held = keyboard || picturing;
		if (held && closedFit && target.fitHeld && Math.abs(width - closedFit.width) < 1) return target.fitHeld(closedFit.rows);
		const next = target.fit();
		// A hidden tab has no box. Keep the last visible grid for its return.
		if (width > 0) closedFit = held ? null : { rows: next.rows, width };
		return next;
	}

	/**
	 * A pane whose terminal ended comes back when its HOST comes back.
	 *
	 * ⚠ AN EXIT IS NOT ALWAYS THE USER'S. When a machine powers off, reboots or restarts its
	 * agent, the terminals on it end with it — the relay reports a real `exit` — and the pane is
	 * released for good. The host returning a minute later used to leave that pane dark until
	 * somebody reloaded the page, while every other pane on screen reattached by itself. So an
	 * ended pane remembers whether its host has been unreachable since, and opens again (a
	 * session target reattaches, a shell gets a new one) the moment the host is reachable. An
	 * exit while the host stays reachable is the program's own ending and is left alone.
	 */
	let ended = $state(false);
	let lostSinceEnd = $state(false);
	let reopenTicket = $state(0);

	/**
	 * Read-only as this pane was opened, or since: the server never widens an open pane. A team share that
	 * goes up to operate leaves the pane read-only until it is opened again, so input the server would drop
	 * is not offered; the read-only line then offers the reopen. A share that goes down (`onAccess`, or the
	 * app's `readOnly` first) holds at once.
	 */
	let heldReadOnly = $state(false);
	/** The server closed this pane because the team share that let it open ended (`onAccess`); not `accessEnded`, the whole terminal's end. */
	let shareEnded = $state(false);
	const viewOnly = $derived(readOnly || heldReadOnly);
	/** ⚠ WHAT OPENS THE PANE READS THIS, NOT THE PROP: a prop is read anew at every host report, and each time the terminal was closed and opened again. */
	const dialable = $derived(!unshared);
	const unreachableText = $derived(unshared
		? tr('pdmux.pane.unshared', 'This terminal is on a computer that is not shared here.')
		: elsewhere
		? tr('pdmux.pane.elsewhere', 'This host is in another workspace.')
		: tr('pdmux.pane.unreachable', 'This host is not reachable'));
	/**
	 * "Fit to this screen" only where it can do something: the host takes no size from a view pane (a viewer
	 * never owns the size), so the control there would be a button that does nothing.
	 */
	const sizeControl = $derived(viewOnly ? null : offer);
	// Not on a terminal the server ended (`transport` `ended`): a reopen there opens nothing.
	const reopenToType = $derived(heldReadOnly && !readOnly && !ended && !shareEnded && transport !== 'ended');
	$effect(() => {
		if (readOnly) heldReadOnly = true;
	});

	/** The read-only line's button: open this pane again, now at the level its share has. */
	function reopenPane(): void {
		ended = false;
		lostSinceEnd = false;
		reopenTicket += 1;
	}

	/** The button on a missing session: open a new one under the saved name, in this pane. */
	function reopenMissing(): void {
		if (!missingTarget) return;
		missingSession = false;
		reopenByName = true;
		reopenedId = null;
		ended = false;
		lostSinceEnd = false;
		reopenTicket += 1;
	}

	$effect(() => {
		if (!ended) return;
		if (!reachable) {
			lostSinceEnd = true;
			return;
		}
		if (!lostSinceEnd) return;
		lostSinceEnd = false;
		ended = false;
		reopenTicket += 1;
	});

	$effect(() => {
		const host = surfaceHost;
		// Read the target synchronously so a retarget re-runs this effect.
		void connectionKey;
		const saved = untrack(() => ({ slotId: slot.id, hostId: slot.hostId, ...toProtocolTarget(slot) }));
		// …and the reopen ticket, so an ended pane whose host came back opens again.
		void reopenTicket;
		// Nothing to dial: the id names no host until the computer is shared, and then the slot names its host.
		if (!host || !dialable) return;
		if (connectionKey !== openedKey) {
			openedKey = connectionKey;
			reopenByName = false;
			reopenedId = null;
		}
		// After a click: the new session's UUID once known, its name until then.
		const fresh = untrack(() => reopenedId
			? toProtocolTarget({ ...slot, sessionId: reopenedId })
			: reopenByName ? missingTarget : null);
		const target = fresh ? { slotId: saved.slotId, hostId: saved.hostId, ...fresh } : saved;
		resolvedSessionId = null;
		restoredNotice = false;
		missingSession = false;
		// How the last session of this pane ended says nothing about the one that opens here.
		ended = false;
		lostSinceEnd = false;
		shareEnded = false;
		heldReadOnly = untrack(() => readOnly);
		let disposed = false;
		const cleanups: Array<() => void> = [];

		void (async () => {
			let created: TerminalSurface;
			try {
				created = await untrack(() => createSurface(host));
			} catch {
				// A surface that cannot render (no canvas, no WebGL) must not take the
				// whole grid down with it — the rest of the panes keep working.
				return;
			}
			if (disposed) {
				created.dispose();
				return;
			}
			surface = created;
			surfaceTick += 1;
			if (target.backend === 'native') created.setRemoteScrollback?.({ alternate: false, history: 0 });
			const geometry = fitNow(created);
			ownSize = geometry;
			// A view pane says so: what the adapter writes into it (a gone session's notice) must not offer what a
			// viewer cannot do. Only the wording depends on it; the server decides the pane's level.
			const opened = await adapter.open({ ...target, cols: geometry.cols, rows: geometry.rows, ...(untrack(() => readOnly) ? { readOnly: true } : {}) });
			if (disposed) {
				opened.close();
				return;
			}
			connection = opened;
			if (opened.onSize) cleanups.push(opened.onSize((size) => { sessionSize = size; }));
			if (opened.onSession) cleanups.push(opened.onSession(id => {
				resolvedSessionId = id;
				if (reopenByName) reopenedId = id;
				onSessionResolved?.(slot.id, id);
			}));
			if (opened.onRestored) cleanups.push(opened.onRestored(() => { restoredNotice = true; restores += 1; }));
			if (opened.onMissing) cleanups.push(opened.onMissing(() => { if (target.backend === 'native') missingSession = true; }));
			if (opened.onAccess) cleanups.push(opened.onAccess((access) => { if (access === 'ended') shareEnded = true; else heldReadOnly = true; }));
			if (opened.onViewport) cleanups.push(opened.onViewport(value => { nativeViewport = value; created.setRemoteScrollback?.({ alternate: value.alternate ?? false, history: value.history ?? 0 }); }));
			cleanups.push(opened.onData((data) => created.write(data)));
			cleanups.push(
				opened.onExit((code) => {
					ended = true;
					lostSinceEnd = !reachable;
					onExit?.(slot.id, code);
				}),
			);
			// Shift+wheel on a buffer with no local history. The surface decides that it
			// has nothing to scroll; what to do about it is this pane's business.
			cleanups.push(created.onScrollbackRequest((direction, lines) => { if (slot.backend === 'native') { opened.scrollHistory?.(-(lines ?? direction * Math.max(1, nativeViewport?.rows ?? geometry.rows))); return true; } return askScrollback(); }));
			// Subscribed only when asked for: a watcher that ran always would be a listener per
			// pane doing nothing but allocating.
			if (diagnostics) {
				cleanups.push(
					created.onGesture((info) => {
						gesture = info;
						gestureCount += 1;
					}),
				);
			}
			// The Ctrl latch is spent HERE, on the surface -> connection bridge, because a
			// soft keyboard's characters do not arrive as `keydown` on iOS — they only reach
			// this callback. A latch that waited for a key event would never fire on a phone.
			cleanups.push(created.onData((data, source) => { if (refuseInput()) return; opened.send(spendCtrl(data), source); }));
			if (created.onMouse) cleanups.push(created.onMouse((report) => { if (!refuseInput()) opened.mouse?.(report); }));
			// A real change of the box (the container, the font) states this pane's new size. It sizes
			// the session only when this pane owns it.
			const refit = (): void => {
				const next = fitNow(created);
				// The first observation can repeat the opening size. Publishing a new object then
				// refits the heading inside the same ResizeObserver delivery.
				if (ownSize?.cols !== next.cols || ownSize.rows !== next.rows) ownSize = next;
				opened.resize(next.cols, next.rows);
			};
			// A new font changes how many rows any box holds: the rows kept for the keyboard are void.
			if (created.onAppearanceChange) cleanups.push(created.onAppearanceChange(() => { closedFit = null; refit(); }));
			if (typeof ResizeObserver !== 'undefined') {
				const observer = new ResizeObserver(refit);
				observer.observe(host);
				cleanups.push(() => observer.disconnect());
			}
		})();

		return () => {
			disposed = true;
			// While this session's listener and socket are still here: the character being typed is its own.
			surface?.releaseInput?.();
			for (const cleanup of cleanups) cleanup();
			connection?.close();
			surface?.dispose();
			connection = null;
			surface = null;
			nativeViewport = null;
			sessionSize = null;
		};
	});

	// Coming back into view changes the box, so re-fit and tell the far end. `onScreen` is
	// the narrow-screen case (another tab was showing) and `visible` the pager's — both
	// leave the pane MOUNTED and only change its box, which is why a re-fit is all that is
	// needed. ⚠ `onScreen` must never reach the grid's hidden-pane bookkeeping: that drives
	// a ten-minute reaper, and an in-app tab switch is not the user walking away.
	// Only the moment it comes back: a prop that changes while the pane stays in view (the keyboard,
	// a theme) is not a new box, and a refit then would state a box the layout has not drawn yet.
	let wasShown = false;
	$effect(() => {
		const shown = visible && onScreen;
		const cameBack = shown && !wasShown;
		wasShown = shown;
		if (!cameBack) return;
		const target = untrack(() => surface);
		if (!target) return;
		const next = untrack(() => fitNow(target));
		ownSize = next;
		connection?.resize(next.cols, next.rows);
	});

	// --- soft keyboard helpers -------------------------------------------------
	/**
	 * Whether this pane carries the helper key row.
	 *
	 * `keyBar` is the DEVICE gate — the app passes `(pointer: coarse)` — so a desktop pane
	 * never grows it however visible it is. `visible && onScreen` is the same pair the
	 * re-fit effect above uses, i.e. "this pane's box is the one on the glass": a pane that
	 * scrolled off the page stays mounted.
	 *
	 * ⚠ ONE TERMINAL ON SCREEN, OR NO ROW (`solo`: one cell, or a zoomed pane). A split drew it on
	 * the focused pane until 2026-12, and an unfolded foldable phone showed why that is wrong: the
	 * pane tapped in the single view kept it after the switch to four, over a pane a quarter the
	 * size. Typing needs no row: a tap on any pane of a split opens the keyboard there.
	 *
	 * ⚠ IT MUST NOT REQUIRE FOCUS. On a phone nothing is focused until a finger lands, and `solo`
	 * makes that safe: the pane on screen IS the pane being used, and the row sends on THIS pane's
	 * `connection` rather than to whatever holds the keyboard.
	 *
	 * REJECTED — focusing the on-screen pane instead of relaxing this test. It fights both
	 * mechanisms a phone depends on. (1) `focused` comes from the layout's `focusId`, which is
	 * PERSISTED AND SHARED with the user's other devices — the shell deliberately keeps a
	 * phone's cell cursor local for exactly this reason — so a phone that merely opened a pane
	 * would move the focus ring on their desktop. (2) `active` drops the click guard, and the
	 * guard's `pointerup` is the one place `surface.focus()` runs inside a user gesture, which
	 * is the only kind of focus a mobile browser answers by raising the software keyboard.
	 * Auto-focus would trade that keyboard away, and take the drag-versus-tap classification
	 * (i.e. text selection) with it.
	 */
	const touchBar = $derived(keyBar && !viewOnly && visible && onScreen && solo);

	/**
	 * Refuse a keystroke while the pane is cut off, and say so.
	 *
	 * The relay would drop it anyway; what changes is that the refusal is seen. Each refused key
	 * restarts the overlay's pulse, so typing into a dead pane reads as "not now" rather than as
	 * a terminal that is ignoring you.
	 */
	let refusals = $state(0);
	/**
	 * The transport is `ended`: the server ended this person's access and nothing is being retried.
	 * Covered like a lost server, whatever the host is said to be (it may have left the person's list
	 * with their access), and it says what to do instead of promising to reconnect.
	 */
	const accessEnded = $derived(transport === 'ended' && !connectionLost);
	const cutOff = $derived(connectionLost || accessEnded);
	$effect(() => { if (!cutOff) refusals = 0; });
	const updating = $derived(agentUpdate !== null && !cutOff);

	// The clock the activity's elapsed time is read against where the host's own is not known. It ticks only while there is an
	// activity to time, and slowly: the title says minutes, never seconds.
	let activityNow = $state(Date.now());
	$effect(() => {
		if (!activity) return;
		activityNow = Date.now();
		const timer = setInterval(() => (activityNow = Date.now()), 15_000);
		return () => clearInterval(timer);
	});
	const activityView = $derived(describeActivity(activity, hostNow(reportedAt, activityNow)));
	const activityWord = $derived(activityView ? wordOf(activityView, t) : '');
	// Model and effort only while an AI CLI is there; the elapsed time for every state worth timing.
	const activityMeta = $derived(activityView ? metaOf(activityView, t) : '');
	const activityTitle = $derived.by(() => {
		if (!activityView) return '';
		const full = [activityWord, activityMeta].filter(Boolean).join(' · ');
		// A verdict read off the screen is a guess about somebody else's UI; say so where it is read.
		return activity?.source === 'screen' && activityView.ai
			? `${full}\n${tr('pdmux.pane.activity.fromScreen', 'Read from the screen. Install the CLI hooks for an exact state.')}`
			: full;
	});
	const updatingTitle = $derived(
		agentUpdate?.targetVersion
			? tr('pdmux.pane.agentUpdating', 'Updating the pdmux agent to {version}…').replace('{version}', agentUpdate.targetVersion)
			: tr('pdmux.pane.agentUpdatingAny', 'Updating the pdmux agent…'),
	);
	// A plain shell ends when the agent restarts; a session keeps its programs and reattaches.
	const updatingHint = $derived(
		slot.kind === 'shell'
			? tr('pdmux.pane.agentUpdatingShell', 'This shell closes when the agent restarts. Open it again after the update.')
			: tr('pdmux.pane.agentUpdatingSession', 'The terminal reconnects by itself when the update finishes. Programs in this session keep running.'),
	);
	function refuseInput(): boolean {
		if (viewOnly) return true;
		if (!cutOff) return false;
		refusals += 1;
		return true;
	}

	/**
	 * ⚠ `connectionLost` ENDS BEFORE THE SOCKET IS BACK when the server answers again and the host's
	 * terminals have not attached yet. What is sent then is dropped, so a character kept through the
	 * loss waits for the transport as well (`returning`). Typing does not: the transport is a whole
	 * host's, and another pane that never attaches must not stop this one.
	 */
	const inputState = $derived.by((): TerminalInputState => {
		if (ended || missingSession) return 'ended';
		if (cutOff) return 'lost';
		return transport === 'open' ? 'open' : 'returning';
	});
	$effect(() => {
		void surfaceTick;
		const state = inputState;
		untrack(() => surface?.setInputState?.(state));
	});

	/**
	 * Everything this pane sends besides what is typed at the terminal goes through here, so the
	 * character a phone's keyboard is still building always goes out first (`releaseInput`).
	 */
	function sendInput(data: string): void {
		if (!data || refuseInput()) return;
		surface?.releaseInput?.();
		connection?.send(data);
	}

	/** Ctrl, latched by the helper row: a finger cannot hold one key while pressing another. */
	let ctrlLatch = $state(false);

	function spendCtrl(data: string): string {
		if (!ctrlLatch) return data;
		ctrlLatch = false;
		return ctrlChord(data) ?? data;
	}

	let paster = $state<ReturnType<typeof TerminalPaste>>();

	/**
	 * The clipboard's text, to this pane's terminal as one paste. False when it went nowhere.
	 *
	 * ⚠ IT IS ASKED WHETHER IT CAN LEAVE BEFORE ANYTHING IS SENT, the held character included. A key
	 * sent to a connection that is away is one lost key; a lost paste is a page of text that nothing
	 * on screen says is gone.
	 */
	function pasteInput(text: string): boolean {
		if (refuseInput() || cannotPaste()) return false;
		surface?.paste?.(text);
		return true;
	}

	/** Why nothing can be pasted now, or null. */
	function cannotPaste(): 'lost' | 'viewOnly' | null {
		if (viewOnly) return 'viewOnly';
		return cutOff || inputState === 'ended' || !surface?.paste || !connection || connection.canSend?.() === false ? 'lost' : null;
	}

	/* --- pictures ------------------------------------------------------------ */

	let picture = $state<ReturnType<typeof TerminalPicture>>();
	/** The line of a picture on its way shows. */
	let picturing = $state(false);
	let picker = $state<HTMLInputElement>();
	/** Whether pictures go into this pane at all. Every source asks this one. */
	const takesPictures = $derived(onPicture !== undefined && !viewOnly);
	/** The session as its host names it: a temporary terminal has no name a picture could be sent to. */
	const pictureSlot = $derived(slot.kind !== 'shell' && (linkSlot.sessionId || linkSlot.tmuxId) ? linkSlot : null);
	const addPictures = (files: readonly Blob[]): void => picture?.add(files);

	$effect(() => {
		void surfaceTick;
		const take = takesPictures ? addPictures : null;
		// An AI CLI on a host has no clipboard to read for the key, and reads a pasted path. A shell's and an
		// editor's Ctrl+V is theirs.
		const chord = !viewOnly && runsAiProgram(activity);
		untrack(() => {
			surface?.setPastedFiles?.(take);
			surface?.setPasteChord?.(chord);
		});
	});

	function picked(): void {
		const files = [...(picker?.files ?? [])];
		// Or the same picture could not be chosen twice in a row.
		if (picker) picker.value = '';
		addPictures(files);
		// What a person does next is type. Not on a phone, where it would open the keyboard.
		if (files.length && !keyBar) surface?.focus();
	}

	/** Files from outside the page are over the pane, and one of them may be a picture. */
	let hovering = $state(false);
	const bringsFiles = (event: DragEvent): boolean => takesPictures && event.dataTransfer?.types.includes('Files') === true;

	function filesOver(event: DragEvent): void {
		if (!bringsFiles(event)) return;
		// Taking the drop is also what keeps the browser from opening the file in place of the page.
		event.preventDefault();
		event.dataTransfer!.dropEffect = 'copy';
		// Some browsers do not say what is being dragged until it is dropped.
		const files = [...event.dataTransfer!.items].filter((item) => item.kind === 'file');
		hovering = files.length === 0 || files.some((item) => item.type === '' || item.type.startsWith('image/'));
	}
	function filesLeft(event: DragEvent): void {
		const to = event.relatedTarget;
		if (!(to instanceof Node && (event.currentTarget as HTMLElement).contains(to))) hovering = false;
	}
	function filesDropped(event: DragEvent): void {
		hovering = false;
		if (!bringsFiles(event)) return;
		event.preventDefault();
		// As a click on the pane does: what is typed next goes where the picture went.
		surface?.focus();
		onFocus?.(slot.id);
		addPictures([...event.dataTransfer!.files]);
	}

	function helperKey(id: HelperKeyId): void {
		const press = pressHelperKey({ ctrl: ctrlLatch }, id);
		ctrlLatch = press.state.ctrl;
		if (id === 'paste') {
			// ⚠ NOTHING MAY BE AWAITED ON THE WAY: the browser reads the clipboard for this very event.
			if (!refuseInput()) void paster?.read();
			return;
		}
		// ⚠ NO `focus()` AFTER IT. A press takes no focus (`pointerdown` is prevented), so there is
		// none to give back, and on Android focusing a field that already has the focus opens a
		// keyboard the person had closed.
		sendInput(press.data);
	}

	/**
	 * Scroll mode: the multiplexer's own history, asked for on the user's behalf.
	 *
	 * ⚠ THIS FLAG IS A HINT, NOT A MIRROR OF THE HOST. tmux is asked with `copy-mode -e`,
	 * which LEAVES on its own the moment the user scrolls back to the bottom — the usual
	 * way out, and one nothing here can observe. So the flag only drives a line of advice
	 * and a pressed-looking button; nothing depends on it being true, and pressing the
	 * control again sends `exit`, which is harmless on a pane that already left.
	 */
	/** The last gesture's decision, for the readout. Kept only while `diagnostics` is on. */
	let gesture = $state<GestureInfo | null>(null);
	let gestureCount = $state(0);
	let scrollMode = $state(false);

	/**
	 * ⚠ ONE GESTURE IS MANY EVENTS. A single flick of a wheel fires a dozen of them, and
	 * each would otherwise be a POST that runs a command on someone's machine. Entering
	 * the mode is idempotent, so the throttle costs nothing but the requests.
	 */
	const SCROLLBACK_ASK_MS = 700;
	let lastAsk = 0;

	/**
	 * Ask the multiplexer for its history, and ANSWER WHETHER THIS TOOK THE GESTURE.
	 *
	 * ⚠ THE RETURN VALUE IS WHY A DRAG STOPPED TYPING ARROWS AT A CODING AGENT. On a pane
	 * attached to a multiplexer whose program is NOT capturing the mouse, xterm's fallback turns
	 * a wheel into cursor keys — and the multiplexer forwards keys to whatever is running, so
	 * `ESC[A` arrives at the agent as ↑, which moves through its prompt history instead of
	 * scrolling anything. Measured across one fleet: one pane had mouse reporting on (the wheel
	 * reached the program and the gesture worked) and another had it off (the same gesture did
	 * nothing useful and could disturb a draft prompt). That is the "sometimes it works" report.
	 *
	 * So `true` means "the history is being handled here, do not hand the program a key". Once
	 * copy-mode is entered the answer becomes `false`, because from there the ordinary cursor keys
	 * are exactly what scrolls it — they belong to copy-mode, not to the program.
	 */
	function askScrollback(): boolean {
		// copy-mode is an operate action the server refuses at view level; the browser's own scroll still reads the output.
		if (!onScrollback || viewOnly) return false;
		const now = Date.now();
		if (scrollMode && now - lastAsk < SCROLLBACK_ASK_MS) return false;
		lastAsk = now;
		const entering = !scrollMode;
		scrollMode = true;
		onScrollback(slot, 'enter');
		return entering;
	}

	function toggleScrollMode(): void {
		if (slot.backend === 'native') {
			if (nativeViewport?.follow === false) connection?.viewport?.(0, 0, true);
			else connection?.scrollHistory?.(Math.max(1, nativeViewport?.rows ?? 24));
			surface?.focus();
			return;
		}
		if (!onScrollback || viewOnly) return;
		lastAsk = Date.now();
		scrollMode = !scrollMode;
		onScrollback(slot, scrollMode ? 'enter' : 'exit');
		// The keyboard must not close, exactly as for the scroll buttons.
		surface?.focus();
	}

	/**
	 * The pane's output, as text, or null when the sheet is closed.
	 *
	 * ⚠ IT IS NOT ALWAYS A HISTORY, AND THE SHEET HAS TO SAY SO. A pane attached to a
	 * multiplexer runs it in xterm's ALTERNATE buffer, and xterm keeps no scrollback for
	 * that buffer at all — the history lives inside tmux, not here. So a session pane can
	 * only ever show its visible screen. Calling that "the full history" would be a lie the
	 * user cannot check, which is why `scrollback` travels with the lines.
	 *
	 * ⚠ UNLESS SOMEONE CAN GO AND GET IT. `onReadHistory` is the consumer offering to ask
	 * the multiplexer directly, which turns the notice above from a permanent limitation
	 * into a fallback. The local buffer is still the answer when that fetch is absent or
	 * fails, because a sheet that opens empty is worse than one that admits its scope.
	 */
	let history = $state<{ lines: HistoryLine[]; scrollback: boolean; screenOnly?: boolean } | null>(null);
	let historyPending = $state(false);
	/**
	 * ⚠ A FAILED FETCH USED TO LOOK EXACTLY LIKE AN EMPTY PANE. The `catch` below kept the local
	 * screen and said nothing, so "the host refused", "still asking" and "this pane printed
	 * nothing" were one picture — and the reader's only way to tell them apart was to go to
	 * another machine. Both states are now carried to the sheet, which has a line for each.
	 */
	let historyFailed = $state(false);

	async function openHistory(): Promise<void> {
		const local = surface?.readHistory() ?? { lines: [], scrollback: false };
		// Paint what is already here first: the fetch is a round trip to another machine,
		// and an empty sheet that fills in later reads as a broken one.
		history = local;
		historyFailed = false;
		if (!onReadHistory || local.scrollback) return;
		historyPending = true;
		try {
			const remote = await onReadHistory(resolvedSlot);
			// `history` going null means the user closed the sheet while we were away.
			if (history === null) return;
			if (remote === null) historyFailed = true;
			else if (remote.lines.length > 0) history = remote;
			// A fetch that came back with nothing is not a failure: the pane really is that
			// short, and `screenOnly` (if the consumer knows it) explains why.
			else history = { ...local, screenOnly: remote.screenOnly };
		} catch {
			// Keep the visible screen, and say that this is why it is all there is.
			historyFailed = true;
		} finally {
			historyPending = false;
		}
	}

	let down: PointerSample | null = null;

	/**
	 * ⚠ THE DRAG STATE BEGINS ON THE FIRST DRAGGING MOVE, NOT ON pointerdown.
	 *
	 * Announcing it on pointerdown meant a plain click entered it and never left: the
	 * release took the `click` branch (zoom) and only the `else` branch ended the drag,
	 * so `.pdmux-dragging`'s dim stayed over the terminal until something else re-rendered
	 * the pane. Users read that grey veil as a broken terminal — reported as exactly that.
	 * Every exit path below therefore ends what it started, including a cancelled gesture.
	 */
	function headerDown(event: PointerEvent): void {
		if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
		down = { x: event.clientX, y: event.clientY, t: event.timeStamp };
		const handle = event.currentTarget as HTMLElement;
		try {
			handle.setPointerCapture(event.pointerId);
		} catch {
			// Capture unsupported: the drag still works over plain areas.
		}
		let started = false;
		const move = (ev: PointerEvent): void => {
			if (!down) return;
			if (guardIntent(down, { x: ev.clientX, y: ev.clientY, t: ev.timeStamp }) !== 'drag') return;
			if (!started) {
				started = true;
				onDragStart?.(index);
			}
			onDragMove?.(index, { x: ev.clientX, y: ev.clientY });
		};
		const end = (ev: PointerEvent): void => {
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', end);
			handle.removeEventListener('pointercancel', end);
			const start = down;
			down = null;
			if (!start) return;
			const point = { x: ev.clientX, y: ev.clientY, t: ev.timeStamp };
			const drop = { x: ev.clientX, y: ev.clientY };
			// A gesture that was never classified as a drag cannot end one; one that was
			// must end it whichever way it finishes (drop, plain release, or cancel).
			if (!started) {
				if (ev.type === 'pointerup' && guardIntent(start, point) === 'click') {
					// The body may focus without zooming; the header always toggles zoom.
					onZoom?.(slot.id);
				}
				return;
			}
			onDragEnd?.(index, drop);
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', end);
		handle.addEventListener('pointercancel', end);
	}

	let pressStart: PointerSample | null = null;

	/**
	 * Classify a press on the pane WITHOUT taking it away from the terminal.
	 *
	 * ⚠ THIS USED TO BE A TRANSPARENT BUTTON LAID OVER THE SURFACE, AND IT ATE EVERY
	 * SELECTION. `inset: 0`, no `pointer-events`, later in DOM order — so it won the hit
	 * test and xterm never received the press at all. Not cancelled: occluded. The old
	 * handler classified the gesture afterwards and, for a drag, merely focused the pane;
	 * its comment said "let the user drag again". The drag the user had just made was
	 * thrown away. `focusId` is a single slot for the whole layout and `null` on a fresh
	 * one, so that was EVERY pane. Reported as "drag does not copy".
	 *
	 * Listening on the pane body costs the terminal nothing: xterm registers no pointer
	 * listeners whatsoever, so these bubble up from `.xterm-screen` untouched while xterm
	 * keeps the compatibility mouse events it actually selects with.
	 *
	 * ⚠ NEVER `preventDefault()` HERE, and never capture the pointer. Cancelling suppresses
	 * the mouse events xterm needs; capturing RETARGETS them to this box mid-selection. The
	 * fix would undo itself either way.
	 */
	function paneDown(event: PointerEvent): void {
		// ⚠ ONLY WHILE GUARDED. An active pane's clicks belong to the program inside it —
		// positioning a cursor in vim, hitting a tmux status line. Classifying those would
		// mean every click in the pane you are working in toggles zoom, because
		// `clickAction` defaults to it.
		if (!guarded) return;
		pressStart = { x: event.clientX, y: event.clientY, t: event.timeStamp };
		// ⚠ RESOLVED ON THE WINDOW, not here. The release that matters most is the one that
		// happens OUTSIDE the pane — dragging past the edge is the ordinary way to select to
		// the end of a line — and the old handler never saw it: the press stayed on record
		// and the next click, measured against that stale timestamp, always came out a drag,
		// so click-to-zoom quietly stopped working. Pointer capture would fix the delivery
		// and break the selection, so the listeners go on the window instead.
		const settle = (up: PointerEvent): void => {
			window.removeEventListener('pointerup', settle);
			window.removeEventListener('pointercancel', cancel);
			paneUp(up);
		};
		const cancel = (): void => {
			window.removeEventListener('pointerup', settle);
			window.removeEventListener('pointercancel', cancel);
			pressStart = null;
		};
		window.addEventListener('pointerup', settle);
		window.addEventListener('pointercancel', cancel);
	}

	function paneUp(event: PointerEvent): void {
		const start = pressStart;
		pressStart = null;
		if (!start || !guarded) return;
		const intent = guardIntent(start, { x: event.clientX, y: event.clientY, t: event.timeStamp });
		// ⚠ UNCONDITIONALLY, FOR EVERY INTENT. `TerminalSurface.focus()` shipped once with
		// nothing calling it: focus fell to `<body>`, which reads as "I tapped the pane and
		// typing does nothing" and, on a phone, means the software keyboard never opens. A
		// browser only opens it for a programmatic focus inside a user gesture, so this
		// synchronous call is the one that counts.
		//
		// ⚠ AND IT MUST NOT BE LIMITED TO A CLICK. The drag threshold is 6px, which a finger
		// crosses on what its owner meant as a tap — and a touch drag produces no
		// compatibility mouse events, so xterm's own focus-on-mousedown never runs either.
		// Gating this on `click` silently reinstated the missing-keyboard bug.
		//
		// Focusing does not disturb a selection: xterm reports focus as `ESC [I` with
		// `wasUserInput` false, and only user input clears the selection.
		surface?.focus();
		if (intent === 'click' && clickAction === 'zoom') onZoom?.(slot.id);
		else onFocus?.(slot.id);
	}

	const actionContext = $derived<TerminalPaneActionContext>({
		viewport: nativeViewport,
		pan: (dx, dy) => { if (nativeViewport) connection?.viewport?.(Math.max(0, nativeViewport.x+dx), Math.max(0, nativeViewport.y+dy)); },
		followCursor: () => connection?.viewport?.(0, 0, true),
		...(!unshared && (resolvedSlot.sessionId || resolvedSlot.tmuxId) && onTerminateSession ? { terminate: () => onTerminateSession?.(resolvedSlot) } : {}),
		sizeOffer: sizeControl,
		sizeInHead: sizeControl !== null && (headFit === null || headFit.control !== null),
		yielded: headFit?.yielded === true,
		yieldedLast: headFit?.yieldedLast === true,
		takeSize,
		slot: resolvedSlot,
		index,
		zoomed,
		scrollMode: slot.backend === 'native' ? nativeViewport?.follow === false : scrollMode,
		canScrollback: !unshared && (slot.backend === 'native' || (onScrollback !== undefined && !viewOnly)),
		unshared,
		retarget: (anchor: HTMLElement) => onAssign?.(index, anchor),
		toggleScrollback: toggleScrollMode,
		showOutput: () => void openHistory(),
		toggleZoom: () => onZoom?.(slot.id),
		detach: () => onDetach?.(resolvedSlot),
		close: () => onClose?.(index),
		...(takesPictures && pictureSlot && !unshared ? { addPicture: () => picker?.click() } : {}),
	});
</script>

<!--
	The pane's name: the display name when the person set one (the session's own name then follows
	in the muted colour), else the session's name. One element each, so the line is the same shape
	with and without a display name.
-->
{#snippet paneName()}
	{#if slot.label}
		<span class="pdmux-pane-alias pdmux-pane-name" style:--pdmux-name-length={slot.label.length} style:max-width={headFit ? `${headFit.nameMax + 1}px` : undefined} title={slot.label}>{slot.label}</span>{#if showOriginal}<span class="pdmux-pane-target pdmux-pane-original" data-pdmux-original>{targetName}</span>{/if}
	{:else}
		<span class="pdmux-pane-target pdmux-pane-name" style:--pdmux-name-length={targetName.length} style:max-width={headFit ? `${headFit.nameMax + 1}px` : undefined}>{targetName}</span>
	{/if}
{/snippet}

<!-- It listens for files from outside the page, anywhere on the pane; it is no control. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="pdmux pdmux-pane"
	class:pdmux-unreachable={!reachable && !cutOff && !updating && !shareEnded}
	class:pdmux-veiled={!reachable && !cutOff && !updating && !shareEnded && Boolean(veil)}
	class:pdmux-updating={updating}
	class:pdmux-cut-off={cutOff}
	class:pdmux-dragging={dragging}
	class:pdmux-focused={active}
	class:pdmux-drop={dropTarget}
	data-pdmux-pane={slot.id}
	data-pdmux-read-only={viewOnly ? 'true' : undefined}
	data-pdmux-cell={index}
	data-pdmux-stack={stackAnchor ? 'anchor' : 'rest'}
	data-pdmux-focused={active ? 'true' : 'false'}
	data-pdmux-zoomed={zoomed ? 'true' : 'false'}
	data-pdmux-attention={activityView?.tone === 'attention' ? 'true' : undefined}
	hidden={!visible}
	style="order:{order}"
	ondragenter={filesOver}
	ondragover={filesOver}
	ondragleave={filesLeft}
	ondrop={filesDropped}
>
	<div
		class="pdmux-pane-head"
		role="toolbar"
		tabindex="-1"
		aria-label={[label, slot.label ? identityLabel : '', tagsText].filter(Boolean).join(' · ')}
		title={(reachable
			? tr('pdmux.pane.headerHintZoom', 'Click to zoom or restore · drag to move')
			: unreachableText) + [slot.label ? `\n${identityLabel}` : '', tagsText ? `\n${tagsText}` : ''].join('')}
		onpointerdown={headerDown}
	>
		<span class="pdmux-pane-heading" data-pdmux-unmarked={headFit?.unmarked ? 'true' : undefined} bind:this={headingBox}>
			<span class="pdmux-pane-caption">
			<span class="pdmux-pane-label" title={identityLabel} data-pdmux-spared={sparedMarks}>
				{#if slab}
					<!-- The same number the list's row shows, so that number has something to point at. -->
					<span class="pdmux-pane-number" data-pdmux-pane-number>{index + 1}</span>
					<IdentityIcon class="pdmux-pane-title-icon" icon={sessionIcon ?? (activityView?.ai ? 'ai' : 'terminal')} />
					{@render paneName()}<span class="pdmux-pane-host" style:max-width={headFit ? `${headFit.hostMax + 1}px` : undefined}>{#if hostIdentity}<IdentityIcon {...hostIdentity} class="pdmux-pane-host-icon" />{/if}{hostName}</span>
				{:else}
				<IdentityIcon class="pdmux-pane-title-icon" icon={sessionIcon ?? (activityView?.ai ? 'ai' : 'terminal')} />
				<span class="pdmux-pane-index">#{index + 1}</span>
				<span class="pdmux-pane-host" style:max-width={headFit ? `${headFit.hostMax + 1}px` : undefined}>{#if hostIdentity}<IdentityIcon {...hostIdentity} class="pdmux-pane-host-icon" />{/if}{hostName}</span><span class="pdmux-pane-separator" aria-hidden="true"
					>·</span
				>{@render paneName()}
				{/if}
				{#if ephemeral}
				{#if warning}{@render warning()}{:else}<span
					class="pdmux-pane-ephemeral"
					role="img"
					title={tr('pdmux.pane.ephemeralDescription', 'This is a temporary terminal. Programs end when the connection closes. Open a new session to keep work running.')}
					aria-label={tr('pdmux.pane.ephemeral', 'Temporary terminal')}
					><TriangleAlertIcon aria-hidden="true" /></span
				>{/if}{/if}
			</span>
			{#if headChips.length}
				<span class="pdmux-pane-tags" data-pdmux-tags data-pdmux-tags-ready={headFit ? 'true' : undefined} style:width={headFit ? `${headFit.tagsWidth}px` : undefined}>
					<span class="pdmux-pane-tags-row" data-pdmux-tags-row>
						{#each visibleTags as tag (tag.key)}
							{#if tag.run}
								<span class="pdmux-pane-tag pdmux-pane-tag-run" data-pdmux-run-chip title={tag.title}><WorkflowIcon aria-hidden="true" /><span class="pdmux-pane-tag-text">{tag.name}</span></span>
							{:else}
								<span class="pdmux-pane-tag" title={tag.title} style:background-color={tag.color} style:color={terminalTagForeground(tag.color ?? "", tag.textColor)}>{tag.name}</span>
							{/if}
						{/each}
						{#if hiddenTagCount > 0 && headFit?.more}
							<span class="pdmux-pane-tag pdmux-pane-tag-more" class:pdmux-pane-tag-tight={headFit?.tight} data-pdmux-tags-more role="img" aria-label={tagsText} title={tagsText}>+{hiddenTagCount}</span>
						{/if}
					</span>
				</span>
			{/if}
			</span>
			{#if activityView}
				<span
					class="pdmux-pane-activity"
					data-pdmux-activity-form={headFit?.form ?? 'full'}
					data-pdmux-activity={activityView.tone}
					data-pdmux-activity-source={activity?.source}
					role="img"
					aria-label={[activityWord, activityMeta].filter(Boolean).join(' · ')}
					title={activityTitle}
				>
					<ActivityIcon tone={activityView.tone} />
					<span class="pdmux-pane-activity-text" aria-hidden="true">
						<span class="pdmux-pane-activity-word">{activityWord}</span>
						{#if activityMeta}<span class="pdmux-pane-activity-meta">{activityMeta}</span>{/if}
					</span>
				</span>
			{/if}
			{#if zoomed}
				<span
					class="pdmux-pane-state"
					data-pdmux-pane-state="zoomed"
					aria-label={tr('pdmux.pane.zoomed', 'Zoomed')}
				>
					<MinimizeIcon aria-hidden="true" />
					<span class="pdmux-pane-state-label">{tr('pdmux.pane.zoomed', 'Zoomed')}</span>
				</span>
			{:else if focused && !slab}
				<span
					class="pdmux-pane-state"
					data-pdmux-pane-state="focused"
					aria-label={tr('pdmux.pane.inputTarget', 'Input target')}
				>
					<FocusIcon aria-hidden="true" />
					<span class="pdmux-pane-state-label">{tr('pdmux.pane.inputTarget', 'Input target')}</span>
				</span>
			{/if}
			{#if sizeControl}
				<!--
					Another screen sets this session's size, and this box would give it another one. Not a
					warning (nothing is wrong) and not the screen's main action: a quiet button at the end of
					the line, its words or its icon (`fitPaneHead`), the sizes in its name and tooltip.
				-->
				<button
					type="button"
					class="pdmux-pane-size"
					data-pdmux-size-take
					data-pdmux-size-form={headFit ? (headFit.control ?? 'none') : 'full'}
					aria-label={`${fitLabel}. ${offerText}`}
					title={`${offerText}\n${fitLabel}`}
					onclick={takeSize}
				>
					<FullscreenIcon aria-hidden="true" />
					<span class="pdmux-pane-size-text" aria-hidden="true">{fitLabel}</span>
				</button>
			{/if}
			<!-- Every part at its natural width, off screen: `fitPaneHead` decides from these. -->
			<span class="pdmux-pane-measure" data-pdmux-measure aria-hidden="true">
				<span data-probe="name">{slot.label || targetName}</span>
				<span data-probe="original">{targetName}</span>
				<span data-probe="host">{#if hostIdentity}<IdentityIcon {...hostIdentity} class="pdmux-pane-host-icon" />{/if}{hostName}</span>
				{#each headChips as tag (tag.key)}
					{#if tag.run}<span class="pdmux-pane-tag-probe pdmux-pane-tag-run" data-probe="chip"><WorkflowIcon aria-hidden="true" /><span class="pdmux-pane-tag-text">{tag.name}</span></span>{:else}<span class="pdmux-pane-tag-probe" data-probe="chip">{tag.name}</span>{/if}
				{/each}
				<span class="pdmux-pane-tag-probe pdmux-pane-tag-more" data-probe="more">+{headChips.length}</span>
				<span class="pdmux-pane-tag-probe pdmux-pane-tag-more pdmux-pane-tag-tight" data-probe="more-tight">+{headChips.length}</span>
			</span>
		</span>
		{#if actions}
			{@render actions(actionContext)}
		{:else}
			<span class="pdmux-pane-acts">
			<button
				class="pdmux-ico"
				type="button"
				title={tr('pdmux.pane.retarget', 'Change target')}
				aria-label={tr('pdmux.pane.retarget', 'Change target')}
				data-pdmux-retarget
				onclick={(event) => actionContext.retarget(event.currentTarget as HTMLElement)}
				><ReplaceIcon aria-hidden="true" /></button
			>
			<!--
				Scroll mode: hand the wheel back to the multiplexer.

				⚠ NOT `⇞`/`⇟`. Those are the phone key row's page-scroll buttons, and a
				control that wears a familiar face while doing something else is worse than
				one nobody recognises. This turns a mode ON; it does not move by a page.

				⚠ AND IT IS NOT DRAWN WITHOUT SOMEWHERE TO SEND IT — a button that reports
				"scroll mode" and changes nothing is the scroll buttons' old bug again.
			-->
			{#if onScrollback && !viewOnly && !unshared}
				<button
					class="pdmux-ico"
					type="button"
					title={tr('pdmux.pane.scrollback', 'Scroll back through this session')}
					aria-label={tr('pdmux.pane.scrollback', 'Scroll back through this session')}
					aria-pressed={scrollMode}
					data-pdmux-scrollback
					onclick={actionContext.toggleScrollback}
					><ChevronsUpDownIcon aria-hidden="true" /></button
				>
			{/if}
			<!--
				History. Reading the buffer is the only way to see output that has scrolled past
				a small pane, and on a phone there is no wheel to reach it with at all.
				⚠ It is NOT always a history — see `openHistory`.
			-->
			{#if !unshared}
			<button
				class="pdmux-ico"
				type="button"
				title={tr('pdmux.pane.history', 'Show output')}
				aria-label={tr('pdmux.pane.history', 'Show output')}
				data-pdmux-history
				onclick={actionContext.showOutput}
				><ScrollTextIcon aria-hidden="true" /></button
			>
			{/if}
			<button
				class="pdmux-ico"
				type="button"
				title={tr('pdmux.pane.zoom', 'Toggle zoom')}
				aria-label={tr('pdmux.pane.zoom', 'Toggle zoom')}
				data-pdmux-zoom
				onclick={actionContext.toggleZoom}
				>{#if zoomed}<MinimizeIcon aria-hidden="true" />{:else}<MaximizeIcon aria-hidden="true" />{/if}</button
			>
			{#if !unshared}
			<button
				class="pdmux-ico"
				type="button"
				title={tr('pdmux.pane.detach', 'Open in a new window')}
				aria-label={tr('pdmux.pane.detach', 'Open in a new window')}
				data-pdmux-detach
				onclick={actionContext.detach}
				><ExternalLinkIcon aria-hidden="true" /></button
			>
			{/if}
			<button
				class="pdmux-ico"
				type="button"
				title={tr('pdmux.pane.close', 'Close (this cell stays empty)')}
				aria-label={tr('pdmux.pane.close', 'Close (this cell stays empty)')}
				data-pdmux-close
				onclick={actionContext.close}
				><XIcon aria-hidden="true" /></button
			>
			</span>
		{/if}
	</div>
	<!--
		⚠ SAY WHAT JUST CHANGED, BECAUSE THE PANE LOOKS IDENTICAL. In the multiplexer's
		scroll mode the keys stop reaching the program — they drive the scroll instead —
		and nothing on screen would otherwise explain why typing does nothing. One line,
		naming the two ways out (the wheel, which leaves by itself at the bottom, and
		Escape), and it takes the place of no pane content: it is above the terminal, not
		over it.
	-->
	{#if scrollMode}
		<p class="pdmux-pane-hint" data-pdmux-scroll-hint>
			{tr('pdmux.pane.scrollbackHint', 'Scrolling this session — wheel to move, Esc to leave')}
		</p>
	{/if}
	<!--
		⚠ A REOPENED SESSION MUST NOT LOOK LIKE THE OLD ONE. After a host restart the pane
		comes back under the same name with a fresh shell: same title, empty screen, and
		nothing that was running. Without this line the person reads "my agent stopped"
		instead of "the machine restarted". Above the terminal like the scroll hint, so it
		covers no rows, and it stays until dismissed.
	-->
	{#if missingSession}
		<!-- Above the terminal like the restart notice. The button is the only way this pane
		     opens again: see `missingSession`. -->
		<p class="pdmux-pane-restored pdmux-pane-missing" data-pdmux-missing role="status">
			<span>{tr('pdmux.pane.missingSession', "Session '{name}' no longer exists on this host. Programs that were running in it are gone.").replace('{name}', targetName)}</span>
			<!-- Not on a view pane: a viewer cannot start a session, and the server would refuse the open. -->
			{#if missingTarget && !viewOnly}
				<button type="button" class="pdmux-btn pdmux-pane-missing-reopen" data-pdmux-missing-reopen onclick={reopenMissing}>{tr('pdmux.pane.missingReopen', 'Open a new session with the same name')}</button>
			{/if}
		</p>
	{/if}
	<!-- The share that let this pane open ended: not "the session is gone", and nothing to reopen. Above
	     the terminal like the restart notice, and in place of the unreachable veil when the host left the grid. -->
	{#if shareEnded}
		<p class="pdmux-pane-restored" data-pdmux-access-ended role="status">
			<span>{tr('pdmux.pane.shareEnded', 'Your access to this session ended. The session itself keeps running.')}</span>
		</p>
	{:else if viewOnly}
		<!-- The visible read-only mark. After a share went up to operate, the one way to type is to open the
		     pane again: see `heldReadOnly`. -->
		<p class="pdmux-pane-restored pdmux-pane-read-only" data-pdmux-read-only-mark role="status">
			<span>{reopenToType ? tr('pdmux.pane.readOnlyReopen', 'Read only until reopened. You can type here now: reopen this terminal.') : tr('pdmux.pane.readOnly', 'Read only. This terminal is shared with you to view.')}</span>
			{#if reopenToType}
				<button type="button" class="pdmux-btn pdmux-pane-missing-reopen" data-pdmux-read-only-reopen onclick={reopenPane}>{tr('pdmux.pane.readOnlyReopenButton', 'Reopen')}</button>
			{/if}
		</p>
	{/if}
	{#if restoredNotice}
		<p class="pdmux-pane-restored" data-pdmux-restored role="status">
			<span>{tr('pdmux.pane.restoredReboot', "The host restarted, so session '{name}' was reopened. Programs that were running before were not restored.").replace('{name}', targetName)}</span>
			<button type="button" class="pdmux-pane-restored-dismiss" aria-label={tr('pdmux.pane.restoredDismiss', 'Dismiss')} data-pdmux-restored-dismiss onclick={() => (restoredNotice = false)}><XIcon aria-hidden="true" /></button>
		</p>
	{/if}
	<!-- The pane body classifies the press; see `paneDown`. It listens rather than covers,
	     so a drag reaches the terminal and can be selected.

	     svelte-ignore: this box is NOT a control and must not become one. It observes a
	     gesture that belongs to the terminal inside it — giving it a role would announce a
	     button that does not exist and put a second tab stop in front of the pane. The
	     accessible affordance is the `.pdmux-guard` button below, which keeps its own name
	     and its own keyboard activation. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="pdmux-pane-body"
		data-message={unreachableText}
		onpointerdown={paneDown}
	>
		{#if guarded}
			<!--
				KEYBOARD ONLY, and that is its whole remaining job. The stylesheet gives it
				`pointer-events: none`, so it no longer hit-tests and no longer occludes the
				terminal — but it is still the only way to reach "focus this pane" with a
				Tab and an Enter, and a keyboard activation fires `click` regardless of
				`pointer-events`. Deleting it would have been an accessibility regression
				traded for a bug fix that did not need it.
			-->
			<button
				class="pdmux-guard"
				type="button"
				aria-label={tr('pdmux.pane.focus', 'Focus this pane')}
				data-pdmux-guard
				onclick={() => {
					surface?.focus();
					onFocus?.(slot.id);
				}}
			></button>
		{/if}
		<div class="pdmux-pane-surface" bind:this={surfaceHost} data-pdmux-surface></div>
		{#if notice}
			<!-- A box over the body that takes no pointer: only the card in it does. -->
			<div class="pdmux-pane-notice" bind:clientWidth={noticeWidth} bind:clientHeight={noticeHeight}>
				{#if noticeWidth >= 200 && noticeHeight >= 120}{@render notice(actionContext)}{/if}
			</div>
		{/if}
		{#if !reachable && veil && !cutOff && !updating && !shareEnded}
			<div class="pdmux-pane-veil" data-pdmux-veil>{@render veil(actionContext)}</div>
		{/if}
		{#if cutOff}
			<!--
				Over everything else in the box, and it TAKES the pointer: a click or a drag on a pane
				that cannot send is the same silent loss as a keystroke. Whether the host is reachable
				is not shown underneath — with the server away, nobody knows.
			-->
			<div class="pdmux-pane-lost" data-pdmux-lost role="status" aria-live="polite">
				{#key refusals}
					<p class="pdmux-pane-lost-text" data-pdmux-refused={refusals > 0 ? 'true' : 'false'}>
						{accessEnded
							? tr('pdmux.pane.accessEnded', 'You can no longer use this terminal. Sign in again or ask an administrator for access, then reload the page.')
							: tr('pdmux.pane.connectionLost', 'Lost connection to the server · reconnecting…')}
					</p>
				{/key}
			</div>
		{/if}
		{#if updating && agentUpdate}
			<!--
				Over the terminal, under a lost server. It takes the pointer like the lost overlay: the
				terminal is about to drop, and a click on it would go nowhere.
			-->
			<div class="pdmux-pane-updating" data-pdmux-agent-update={agentUpdate.phase} role="status" aria-live="polite">
				<div class="pdmux-pane-updating-card">
					<span class="pdmux-pane-updating-spinner" aria-hidden="true"></span>
					<p class="pdmux-pane-updating-title">{updatingTitle}</p>
					<p class="pdmux-pane-updating-text">{updatingHint}</p>
				</div>
			</div>
		{/if}
		<!-- Not on an unreachable pane: the host is gone and the pane already says so; a second line
		     saying the socket is retrying adds nothing but alarm (a machine put to sleep on purpose). -->
		<!-- Nor on a pane whose session is gone: nothing is reconnecting, and the line would
		     sit under the notice that says so for as long as the pane stays open. -->
		<!-- Nor on a pane whose share ended: the socket going away is that end, not a retry. -->
		<!-- Nor on a pane that ended (a final answer: the session is gone, or the program exited). The relay
		     released it, so the host's transport reads `idle` and nothing of this pane is reconnecting; the
		     pane opens again only when its host comes back (`lostSinceEnd`). The wait for a host's report
		     (`TERMINAL_VIEW_RECONNECT`) is not an end: the relay keeps that pane and no exit reaches it. -->
		{#if transport !== 'open' && reachable && !cutOff && !missingSession && !ended && !updating && !shareEnded}
			<!--
				⚠ NOT AN ERROR, AND NOT THE UNREACHABLE OVERLAY. The host is fine; this browser's
				socket is away, which lasts a moment and is worth exactly one line — a full-pane
				treatment for a two-second reconnect would be worse than the silence it replaces.
				It disappears on its own, and while it is up a gesture is going nowhere.
			-->
			<p class="pdmux-transport-note" data-pdmux-transport={transport} aria-live="polite">
				{tr('pdmux.pane.reconnecting', 'Reconnecting…')}
			</p>
		{/if}
		{#if hovering && takesPictures && !cutOff}
			<div class="pdmux-pane-picture-drop" data-pdmux-picture-drop aria-hidden="true">
				<p><ImagePlusIcon aria-hidden="true" />{tr('pdmux.picture.drop', 'Drop here to add the picture')}</p>
			</div>
		{/if}
		{#if diagnostics}
			<!--
				⚠ THE READOUT REPORTS THE DECISION, NOT THE OUTCOME. Whether the program then
				scrolled is the one thing this process cannot see — which is exactly why the line
				exists: it separates "the gesture did nothing" from "the gesture went somewhere and
				the program ignored it", from a device with no console.

				`buf` is which buffer the terminal is in, `mouse` is whether the program asked for
				the pointer (`none` means it did not), and the route is where the drag went:
				`wheel` (the program or xterm gets it), `scrollback` (the multiplexer was asked for
				its history instead) or `yielded`. `#` counts gestures so a repeat is visible.
			-->
			<p class="pdmux-gesture-note" data-pdmux-gesture aria-hidden="true">
				{#if gesture}
					#{gestureCount} · buf={gesture.buffer} · mouse={gesture.mouse} · {gesture.route}{gesture.notches
						? `×${gesture.notches}`
						: ''}{gesture.queued ? ` +${gesture.queued}` : ''}{gesture.answerMs
						? ` · draw ${gesture.answerMs}ms`
						: ''}{gesture.fling ? ' · fling' : ''} · sock={transport}
				{:else}
					#0 · no gesture yet · sock={transport}
				{/if}
			</p>
		{/if}
	</div>
	<!-- For as long as the device has the row, not only while the row shows: an answer can come back
	     after the pane was left, and must find something that says no to it. -->
	{#if keyBar}
		<TerminalPaste
			bind:this={paster}
			session={terminal}
			shown={visible && onScreen}
			keys={touchBar}
			onText={pasteInput}
			onPicture={takesPictures ? (blob) => addPictures([blob]) : undefined}
			onChoose={takesPictures && pictureSlot ? () => picker?.click() : undefined}
			{t}
		/>
	{/if}
	{#if onPicture}
		<!-- ⚠ THE TYPES ARE NAMED, NOT `image/*`: an iPhone turns a HEIC photo into a JPEG only for a field that
		     says which types it takes (WebKit 267277). -->
		<input bind:this={picker} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden tabindex="-1" data-pdmux-picture-file onchange={picked} />
		<TerminalPicture
			bind:this={picture}
			bind:showing={picturing}
			session={terminal}
			shown={visible && onScreen}
			target={pictureSlot}
			temporary={slot.kind === 'shell'}
			elsewhere={showsElsewhere(activity)}
			stopped={cannotPaste}
			onSend={onPicture}
			onText={pasteInput}
			{t}
		/>
	{/if}
	<!-- Under the terminal, above the keyboard: the keys a phone does not have. Only while this is
	     the one terminal on screen, focused or not — see `touchBar`. -->
	{#if touchBar}
		<!-- ⚠ NO POPOVER. The page button on this row turns it to the next keys IN PLACE; the
		     panel that used to open here was a thing on top of the terminal it types into,
		     which is exactly what was reported. See `TerminalKeyBar`. -->
		<TerminalKeyBar ctrl={ctrlLatch} {t} onKey={helperKey} onHeight={onKeyRow} />
	{/if}

	{#if history}
		<TerminalHistory
			lines={history.lines}
			scrollback={history.scrollback}
			screenOnly={history.screenOnly ?? false}
			pending={historyPending}
			failed={historyFailed}
			title={label}
			{t}
			onClose={() => (history = null)}
			onCopy={(text) => void writeClipboard(text)}
		/>
	{/if}
</div>
