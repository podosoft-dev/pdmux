/**
 * Putting one screen's unsaved layout edit on top of a layout another screen saved meanwhile.
 *
 * A layout save carries the revision it was made on; when the server has a newer one it
 * refuses the save and answers with that layout (`LAYOUT_REVISION_CHANGED`). The screen then
 * calls `rebaseLayout(base, ours, theirs)`: `base` is the layout it last read or saved, `ours`
 * is what it shows now, `theirs` is the newer layout. Before this existed the later save
 * stored its whole layout and a pane the other screen had just added was gone everywhere.
 *
 * The rules, in the order they apply:
 *
 * - A pane is the same pane in two layouts when it has the same id and shows the same session
 *   (host, and the session's id, else its name). Ids come from `nextSlotId`, so two screens that
 *   add a pane from one start both make the same id: showing different sessions they are two
 *   panes and ours gets a new id; showing the same one it is one pane (never shown twice).
 *   A session renamed, made (`new` to `attach`) or reopened as native is still the same pane.
 *   A pane with no identity of its own (a bare shell, a session still being made) is the same
 *   pane only with the same `born` value: two shells opened on two screens at once are two
 *   panes, and one that both got from a saved layout (a save that landed before a reload) is one.
 * - A pane either side closed is closed, also when the other side moved or renamed it.
 *   A pane either side added stays.
 * - A pane both kept is merged field by field: each field (name, tags with their colours, session
 *   name, target) is ours where we changed it, theirs otherwise. Taking our whole pane lost the
 *   other screen's change to another field of it (a tag recoloured on a phone was put back by the
 *   desktop's save of the session rename, 2026-12-15).
 * - Positions: each kept pane goes where the side that moved it put it. When that puts two
 *   panes in one cell (both sides moved), the newer arrangement stays as it is. Then their
 *   added panes go where they put them, then ours where we put them; a taken cell sends the
 *   pane to the first empty cell, so nothing is ever dropped.
 * - The grid mode, the click action and each host card take our value where we changed it.
 * - Everything else is this screen's view state (focus, zoom, page, docks, widths) and stays
 *   ours; a focus or zoom on a pane that is gone is cleared, a page past the end is the last.
 *
 * Pure, and it returns slot objects as they were (no copies), so a pane whose cell and
 * content did not change is not drawn again and its terminal is not touched.
 */
import { GRID_SIZE, nextSlotId, pageCount, paneHasNoIdentity, type GridCell, type TerminalLayout, type TerminalSlot } from './terminal-grid.js';

const list = (layout: TerminalLayout): GridCell[] => (Array.isArray(layout.slots) ? layout.slots : []);

interface Placed {
	slot: TerminalSlot;
	at: number;
}

function placed(layout: TerminalLayout): Map<string, Placed> {
	const out = new Map<string, Placed>();
	list(layout).forEach((slot, at) => {
		if (slot && !out.has(slot.id)) out.set(slot.id, { slot, at });
	});
	return out;
}

/**
 * The same pane: one id showing one session (host, kind, session name). A closed id handed out
 * again is another pane. ⚠ A pane with no identity of its own also needs the same `born`: two
 * sessionless shells under one id were taken for one pane, and one screen's shell was gone.
 */
function samePane(a: TerminalSlot, b: TerminalSlot): boolean {
	if (a.id !== b.id || a.hostId !== b.hostId || (a.kind === 'shell') !== (b.kind === 'shell') || !sameSession(a, b)) return false;
	return !(paneHasNoIdentity(a) || paneHasNoIdentity(b)) || (a.born ?? null) === (b.born ?? null);
}

/**
 * The session a pane shows: by its id where both sides have one, else by name.
 *
 * ⚠ NOT THE NAME ALONE. A rename (`renameSlotSessions`) keeps the session's id and changes its
 * name, and the pane's kind and target change when its session is made or a tmux session comes
 * back native (`adoptNativeSession`). Compared by name and kind, one screen's rename made the
 * pane "closed and opened again" and the other screen's edit of it was gone.
 */
function sameSession(a: TerminalSlot, b: TerminalSlot): boolean {
	if (a.sessionId && b.sessionId) return a.sessionId === b.sessionId;
	if (a.tmuxId && b.tmuxId) return a.tmuxId === b.tmuxId;
	return (a.session ?? null) === (b.session ?? null);
}

const json = (value: unknown): string => JSON.stringify(value ?? null);

/** Ours where we changed it from the base, theirs otherwise. */
function pick<T>(base: T, ours: T, theirs: T): T {
	return json(ours) !== json(base) ? ours : theirs;
}

function pickCards(base: TerminalLayout, ours: TerminalLayout, theirs: TerminalLayout): TerminalLayout['cards'] {
	const b = base.cards ?? {};
	const o = ours.cards ?? {};
	const t = theirs.cards ?? {};
	const out: TerminalLayout['cards'] = {};
	for (const key of new Set([...Object.keys(t), ...Object.keys(o)])) {
		const value = pick(b[key], o[key], t[key]);
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * A pane both sides kept: each field ours where we changed it from the base, theirs otherwise.
 * Returns ours or theirs itself when the result is one of them, so an untouched pane is not drawn again.
 */
function mergePane(base: TerminalSlot, ours: TerminalSlot, theirs: TerminalSlot): TerminalSlot {
	if (json(ours) === json(base)) return theirs;
	if (json(theirs) === json(base)) return ours;
	const out: Record<string, unknown> = {};
	const fields = (slot: TerminalSlot): Record<string, unknown> => slot as unknown as Record<string, unknown>;
	for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours), ...Object.keys(base)])) {
		const value = pick(fields(base)[key], fields(ours)[key], fields(theirs)[key]);
		if (value !== undefined) out[key] = value;
	}
	if (json(out) === json(theirs)) return theirs;
	return json(out) === json(ours) ? ours : (out as unknown as TerminalSlot);
}

/** Whether `side` still has the base pane `id` (the same pane, see `samePane`). */
function keeps(basePanes: Map<string, Placed>, side: Map<string, Placed>, id: string): boolean {
	const from = basePanes.get(id);
	const now = side.get(id);
	return Boolean(from && now && samePane(from.slot, now.slot));
}

export function rebaseLayout(base: TerminalLayout, ours: TerminalLayout, theirs: TerminalLayout): TerminalLayout {
	const b = placed(base);
	const o = placed(ours);
	const t = placed(theirs);
	const kept = [...b.keys()].filter((id) => keeps(b, o, id) && keeps(b, t, id));
	const theirsAdded = [...t.values()].filter(({ slot }) => !keeps(b, t, slot.id));
	const oursAdded = [...o.values()].filter(({ slot }) => !keeps(b, o, slot.id));

	const cellsOut: GridCell[] = [];
	const taken = (at: number): boolean => Boolean(cellsOut[at]);
	const put = (slot: TerminalSlot, at: number): void => {
		while (cellsOut.length < at) cellsOut.push(null);
		cellsOut[at] = slot;
	};
	const firstFree = (): number => {
		const hole = cellsOut.findIndex((cell) => !cell);
		return hole === -1 ? cellsOut.length : hole;
	};

	// Kept panes: where the side that moved them put them; the newer arrangement when that collides.
	const content = (id: string): TerminalSlot => mergePane(b.get(id)!.slot, o.get(id)!.slot, t.get(id)!.slot);
	const wanted = kept.map((id) => {
		const from = b.get(id)!.at;
		const theirsAt = t.get(id)!.at;
		const oursAt = o.get(id)!.at;
		return { id, at: theirsAt !== from ? theirsAt : oursAt };
	});
	const combined = new Set(wanted.map((entry) => entry.at)).size === wanted.length;
	for (const { id, at } of wanted) put(content(id), combined ? at : t.get(id)!.at);

	// Added panes: theirs first (the newer arrangement), then ours; a taken cell sends a pane to the first empty one.
	for (const { slot, at } of theirsAdded) put(slot, taken(at) ? firstFree() : at);
	const ids = (): Set<string> => new Set(cellsOut.flatMap((cell) => (cell ? [cell.id] : [])));
	const renamed = new Map<string, string>();
	for (const { slot, at } of oursAdded) {
		const twin = t.get(slot.id);
		if (twin && !keeps(b, t, slot.id) && samePane(twin.slot, slot)) continue;
		let next = slot;
		if (ids().has(slot.id)) {
			const fresh = nextSlotId([...cellsOut, ...list(ours)]);
			renamed.set(slot.id, fresh);
			next = { ...slot, id: fresh };
		}
		put(next, taken(at) ? firstFree() : at);
	}
	while (cellsOut.length && !cellsOut[cellsOut.length - 1]) cellsOut.pop();

	const present = ids();
	const follow = (id: string | null): string | null => {
		if (id === null) return null;
		const now = renamed.get(id) ?? id;
		return present.has(now) ? now : null;
	};
	const mode = pick(base.mode, ours.mode, theirs.mode);
	const out: TerminalLayout = {
		...ours,
		mode: mode in GRID_SIZE ? mode : theirs.mode,
		slots: cellsOut,
		cards: pickCards(base, ours, theirs),
		clickAction: pick(base.clickAction, ours.clickAction, theirs.clickAction),
		focusId: follow(ours.focusId),
		zoomId: follow(ours.zoomId),
	};
	return { ...out, page: Math.max(0, Math.min(ours.page | 0, pageCount(out) - 1)) };
}
