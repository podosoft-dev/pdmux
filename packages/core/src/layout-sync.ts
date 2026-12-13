/**
 * Keeping one layout the same on every screen that shows it.
 *
 * A saved layout is ONE document that carries two kinds of value:
 *
 * - the ARRANGEMENT: the grid mode, which session sits in which cell (with its name and
 *   tags), the host cards, and what a click on a pane does. This is what a person means by
 *   "my layout", and it should look the same on the web and on the desktop app.
 * - the VIEW STATE of the screen that wrote it: which pane has the focus or the zoom, which
 *   page is showing, whether the host list and the docks are open and how wide.
 *
 * Both travel in the stored payload (its shape predates this split, and old clients read
 * it whole). When another screen saves, a screen that is open adopts the arrangement and
 * keeps its own view state: a laptop folding its host list must not fold the list on the
 * desktop, and a phone's focus must not move the desktop's.
 *
 * Measured before this existed (2026-12-13): an open page read the layout once and never
 * again, and the next view-state change it made (toggling its git dock) saved its stale
 * arrangement over the other screen's newer one.
 */
import { pageCount, type TerminalLayout } from './terminal-grid.js';

/** The keys that make up the arrangement. Everything else in a layout is view state. */
export const LAYOUT_ARRANGEMENT_KEYS = ['mode', 'slots', 'cards', 'clickAction'] as const;

/** Whether two layouts arrange the same panes the same way (view state is ignored). */
export function sameArrangement(a: TerminalLayout, b: TerminalLayout): boolean {
	return LAYOUT_ARRANGEMENT_KEYS.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/**
 * The layout an open screen shows after another screen saved `remote`.
 *
 * The arrangement comes from `remote`; the view state stays `local`'s, except where it
 * points at something the new arrangement no longer has: a focused or zoomed pane that
 * was removed is cleared, and a page past the new last page moves to the last one.
 *
 * Returns `local` itself when the arrangement is already the same, so a caller can tell
 * "nothing to redraw" by identity.
 */
export function mergeRemoteLayout(local: TerminalLayout, remote: TerminalLayout): TerminalLayout {
	if (sameArrangement(local, remote)) return local;
	const ids = new Set(remote.slots.flatMap((slot) => (slot ? [slot.id] : [])));
	const keep = (id: string | null): string | null => (id !== null && ids.has(id) ? id : null);
	const pages = pageCount(remote);
	return {
		...local,
		mode: remote.mode,
		slots: remote.slots,
		cards: remote.cards,
		clickAction: remote.clickAction,
		page: Math.min(local.page, pages - 1),
		focusId: keep(local.focusId),
		zoomId: keep(local.zoomId),
	};
}
