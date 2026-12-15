/**
 * The screen saves a layout row took, kept by the server in the row's payload (`saves`).
 *
 * A page that closed before its save answered keeps the edit, and the next load must tell a save
 * that landed from one that did not. Counting revisions could not: a rename and a change of the
 * default layout move the revision too, so a save that never arrived, followed by a rename and a
 * default change, read as "landed, then one more write", and the edit was dropped (2026-12-15).
 *
 * The server adds the page and the revision a save was made on when a compared save lands, in the
 * same statement; a rename or a default change leaves the list as it is, and a payload a client
 * sends never sets it. `from` is null while the list holds every compared save since it began;
 * past `LAYOUT_SAVES_MAX` the oldest go, and `from` says from which revision on it is complete.
 * ⚠ A row with no list has taken no compared save since the server began keeping one.
 */
export const LAYOUT_SAVES_KEY = 'saves';
export const LAYOUT_SAVES_MAX = 16;

export interface LayoutSave {
	/** The page that saved (`x-pdmux-writer`). */
	page: string;
	/** The revision the save was made on. */
	on: number;
}

export interface LayoutSaves {
	from: number | null;
	list: LayoutSave[];
}

/** The list in a stored payload, or null when there is none (or it is not one). */
export function readLayoutSaves(payload: unknown): LayoutSaves | null {
	if (!payload || typeof payload !== 'object') return null;
	const raw = (payload as Record<string, unknown>)[LAYOUT_SAVES_KEY];
	if (!raw || typeof raw !== 'object') return null;
	const { from, list } = raw as { from?: unknown; list?: unknown };
	if (!(from === null || Number.isSafeInteger(from)) || !Array.isArray(list)) return null;
	const out: LayoutSave[] = [];
	for (const entry of list) {
		const { page, on } = (entry ?? {}) as { page?: unknown; on?: unknown };
		if (typeof page !== 'string' || typeof on !== 'number' || !Number.isSafeInteger(on)) return null;
		out.push({ page, on });
	}
	return { from: from as number | null, list: out };
}

/** The list after the save `page` made on revision `on` landed. */
export function withLayoutSave(saves: LayoutSaves | null, page: string, on: number): LayoutSaves {
	const list = [...(saves?.list ?? []), { page, on }];
	let from = saves?.from ?? null;
	while (list.length > LAYOUT_SAVES_MAX) from = (list.shift() as LayoutSave).on + 1;
	return { from, list };
}

/**
 * Whether the save `page` made on `revision` landed: true or false when the list reaches back to
 * that revision, null when it does not (the oldest entries were dropped).
 */
export function layoutSaveLanded(saves: LayoutSaves | null, page: string, revision: number): boolean | null {
	if (saves?.from != null && revision < saves.from) return null;
	return saves?.list.some((entry) => entry.page === page && entry.on === revision) ?? false;
}
