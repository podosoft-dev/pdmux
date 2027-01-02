/**
 * Prop shapes shared by more than one component.
 *
 * They live in a `.ts` file rather than inside a component because Svelte's runes
 * mode does not allow `export` from an instance script, and because a consumer
 * writing its own wrapper needs to name these types.
 */
import type { GridSession, TerminalSlot } from '@pdmux/core';
import type { PaneSizeOffer } from './pane-size.js';

/**
 * App-owned controls rendered in a terminal pane header.
 *
 * The package owns the terminal state and exposes operations; the consuming app can
 * render those operations with its own design system without reaching into the pane.
 */
export interface TerminalPaneActionContext {
	viewport?: { x: number; y: number; cols: number; rows: number; canvasCols: number; canvasRows: number; follow: boolean } | null;
	pan?: (x: number, y: number) => void;
	followCursor?: () => void;
	terminate?: () => void;
	slot: TerminalSlot;
	index: number;
	zoomed: boolean;
	scrollMode: boolean;
	canScrollback: boolean;
	/** The pane's computer is shared in no workspace: there is nothing to open, read or end. */
	unshared?: boolean;
	retarget: (anchor: HTMLElement) => void;
	toggleScrollback: () => void;
	showOutput: () => void;
	toggleZoom: () => void;
	detach: () => void;
	close: () => void;
	/**
	 * Set while this pane shows its session at another screen's size (`pane-size.ts`): the
	 * session's size and what this pane's box fits. Null when it owns the size, the sizes match,
	 * or nobody has said (an older agent, a dropped socket). A phone draws the control from it.
	 */
	sizeOffer?: PaneSizeOffer | null;
	/** "Fit to this screen": make this pane the session's size owner. */
	/**
	 * Whether the pane's own head draws the control. A head too short for the name beside it leaves it
	 * out, and the pane's menu offers it instead; a phone has no pane head and draws its own.
	 */
	sizeInHead?: boolean;
	/**
	 * The head is too short for the app button marked `data-pdmux-yields` (the output button) beside the
	 * name at its floor, the chip and "+N": the app leaves it out and offers it in the pane's menu.
	 */
	yielded?: boolean;
	/** Nor does the one marked `data-pdmux-yields-last` (zoom) beside the name: the pane's menu offers it. */
	yieldedLast?: boolean;
	takeSize?: () => void;
	/**
	 * Choose pictures and put them into the session. Absent where none can go in: a pane to view, a temporary
	 * terminal, an app without `onPicture`. ⚠ Call it in the event handler itself, or the browser opens nothing.
	 */
	addPicture?: () => void;
}

/** How a picture's way to the host is watched and stopped. */
export interface PictureSending {
	signal: AbortSignal;
	/** From 0 to 1. */
	onShare: (share: number) => void;
}

/** Where a stored picture is on the session's host, or a sentence that says why it is not there. */
export type PictureAnswer = { path: string } | { problem: string; again: boolean };

/** Reachability as a card shows it. `unknown` is deliberately distinct from offline. */
export type HostState = 'online' | 'offline' | 'unknown';

/**
 * What a card says about its agent, if anything.
 *
 * ⚠ A SHAPE AND A NAME, NEVER A VERSION STRING OR A PHASE ENUM. The package has no
 * interpolation (`Translate` takes a key and a fallback, nothing else) and no
 * business knowing what semver is; the app composes the sentence, the card draws it.
 * That is the same seam `CardSettingsPopover.status` already uses.
 */
export type HostUpdateKind = 'offer' | 'urgent' | 'busy';

export interface HostUpdateMark {
	kind: HostUpdateKind;
	/** The whole line, already translated and interpolated. Never colour alone. */
	label: string;
	/**
	 * The badge's word (`Update`, `Incompatible`, `Updating`), when the row has room for a word
	 * and not a sentence. `label` stays the accessible name and the tooltip, so the version and
	 * the phase are still one hover or one screen-reader read away. Absent = the badge says `label`.
	 */
	short?: string;
}

export interface HostSummary {
	identity?: import('@pdmux/core').HostIdentity;
	id: string;
	name: string;
	state?: HostState;
	/** Absent means the card draws nothing — it is not a row that renders empty. */
	update?: HostUpdateMark | null;
	/** What the host's machine is doing, when a VM provider manages it and it is not simply running. */
	power?: HostPowerMark | null;
}

/**
 * The machine behind a host, as a card says it: asleep, off, changing, failed, gone.
 *
 * Like `HostUpdateMark`, a shape and a finished sentence — the package knows nothing about
 * providers or power changes, and draws no control: the pane and the host page own those.
 */
export type HostPowerKind = 'asleep' | 'off' | 'busy' | 'error' | 'missing';

export interface HostPowerMark {
	kind: HostPowerKind;
	/** The whole line, already translated. Never colour alone. */
	label: string;
	/** The badge's word (`Asleep`, `Starting`), `label` staying the accessible name — as `HostUpdateMark.short`. */
	short?: string;
}

export interface HostResources {
	cpuPct?: number | null;
	memPct?: number | null;
	diskPct?: number | null;
	swapPct?: number | null;
	/** Absolute detail for a tooltip, e.g. "12Gi/30Gi" — a percentage cannot say it. */
	memHint?: string;
	diskHint?: string;
	/**
	 * ⚠ THE ONLY THING THAT SEPARATES "NO SWAP" FROM "SWAP IS EMPTY". Both report
	 * 0%, and they are different facts about the machine: "0B/0B" has nowhere to
	 * swap to, "0B/8Gi" has somewhere and has not needed it.
	 */
	swapHint?: string;
}

/** A key/value line in the card settings popover (address, ssh command, …). */
export interface HostDetail {
	key: string;
	label: string;
	value: string;
}

/** A host as the terminal target picker needs it. */
export interface PickerHost {
	identity?: import('@pdmux/core').HostIdentity;
	nativeSessions?: boolean;
	/** When the host made its last report, in epoch seconds by its own clock (`hostNow`). */
	reportedAt?: number | null;
	/**
	 * One short word the app puts on the host's chip, with the sentence for its tooltip: the team a shared
	 * host comes through and its level. The picker draws it; the words are the app's.
	 */
	badge?: { label: string; title: string };
	/**
	 * Only the listed sessions can be opened: a host shared at view, or a host reached through one shared
	 * session. The picker then offers neither a new session nor a plain shell.
	 */
	attachOnly?: boolean;
	id: string;
	name: string;
	online: boolean;
	sessions?: readonly GridSession[];
	/**
	 * Whether this host has a terminal multiplexer at all.
	 *
	 * Optional and **defaulting to true** on purpose: every other producer of this
	 * shape predates the field, and a host that simply has not reported yet must
	 * not have its session targets taken away on a guess. Only a host that has
	 * positively said it has none gets `false`.
	 */
	multiplexer?: boolean;
}

/**
 * What the picker hands back. `attach` and `new` are the same wire target — the
 * distinction is the user's intent, which the layout keeps so the label can say it.
 */
export interface PickerTarget {
 tmuxId?: string;
	backend?: 'native' | 'tmux';
	sessionId?: string;
	hostId: string;
	kind: 'attach' | 'new' | 'shell';
	session?: string | null;
}

/**
 * Where a repository's HEAD is, as the refs panel states it.
 *
 * `upstream`/`ahead`/`behind`/`gone` describe the tracking branch of HEAD, which the
 * caller resolves — the panel does not guess which ref HEAD follows.
 */
export interface RepoHead {
	branch?: string | null;
	sha?: string | null;
	detached?: boolean;
	upstream?: string | null;
	ahead?: number | null;
	behind?: number | null;
	/** The upstream this branch tracked no longer exists on the remote. */
	gone?: boolean;
	/** Absolute path on the host; the panel shows it as the repository's identity. */
	path?: string | null;
}

/**
 * One entry of a host directory, as the explorer draws it.
 *
 * Declared here rather than imported from the contract for the reason the rest
 * of this file exists: this package takes data as props and must not depend on
 * the agent protocol to be installable.
 */
export interface FsEntryView {
	name: string;
	dir: boolean;
	/** Marked because such a link may refuse to open — see `FileExplorer`. */
	symlink: boolean;
	size: number;
	/**
	 * Unix seconds, or `0` when the host did not say.
	 *
	 * ⚠ `0` IS NOT 1970. A failed stat and an agent older than the field both land
	 * here, and a column that formatted it as a date would state a fact nobody
	 * measured. `mode` works the same way.
	 */
	modified: number;
	/** Permission bits as an octal number (`0o644`), or `0` when unreported. */
	mode: number;
}

/** How a click on a listing row asked for the selection to change. */
export type SelectMode = 'single' | 'toggle' | 'range';

/**
 * How a click on a row's CHECKBOX asked for the selection to change.
 *
 * ⚠ THERE IS NO `single`. A checkbox adds to or takes from the selection; replacing the
 * selection is what a click on the name does, and a box that did it too would make the
 * two controls of one row indistinguishable.
 */
export type CheckMode = Exclude<SelectMode, 'single'>;

/**
 * One file read from a host's disk — the shape `BlobView` already renders.
 *
 * The app declares the same shape for its API layer; this copy exists so the
 * package's own props are typed without importing from an app, which
 * `[TC-PDUI-030]` forbids.
 */
export interface FsFileView {
	path: string;
	lines: string[];
	binary: boolean;
	truncated: boolean;
	bytes: number;
	error: string | null;
}

export interface FsDirView {
	path: string;
	/**
	 * The absolute home this listing is relative to, for display only. Empty when
	 * the agent is too old to say — the path bar then writes `~`.
	 */
	home?: string;
	entries: readonly FsEntryView[];
	/** Entries the host left out, so the panel can say how many. */
	dropped: number;
	truncated: boolean;
	/** A refusal is shown as it is — a permission error is the OS answering. */
	error: string | null;
}
