/**
 * Whether a pane offers "fit to this screen".
 *
 * A terminal has ONE size however many screens show it (2026-12): the screen that last typed
 * into it, or asked for it with this offer, is its size owner, and every other screen shows the
 * session at the owner's size. A screen that is not the owner, and whose own box would give the
 * session another size, is showing it at someone else's size: that is the one case the pane says
 * so and offers to take the size.
 *
 * ⚠ AN UNKNOWN SIZE IS NOT "SOMEBODY ELSE'S". An older agent never reports the size, and a
 * dropped socket forgets it until the host says again; either way nothing is offered. Showing
 * the control there would ask a person to fix something nobody has seen.
 */
import type { TerminalSize } from './adapters/terminal-adapter.js';

export interface PaneSizeOffer {
	/** The session's real size: the owner's. */
	session: { cols: number; rows: number };
	/** What this pane's box fits. */
	own: { cols: number; rows: number };
}

export function sizeOffer(size: TerminalSize | null | undefined, own: { cols: number; rows: number } | null | undefined): PaneSizeOffer | null {
	if (!size || !own || size.owner) return null;
	if (size.cols === own.cols && size.rows === own.rows) return null;
	return { session: { cols: size.cols, rows: size.rows }, own: { cols: own.cols, rows: own.rows } };
}

/** `180×48`: columns by rows, as a terminal says it. */
export function sizeText(size: { cols: number; rows: number }): string {
	return `${size.cols}×${size.rows}`;
}
