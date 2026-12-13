/**
 * How many of a pane's tag chips fit in the room the head leaves them.
 *
 * The head is one line, so tags are the part that gives way: whole chips while they fit, and the
 * rest folded into one "+N" chip. A chip is never cut in half. The widths are measured from the
 * rendered chips, never guessed from a character count, so the answer holds at every pane width.
 */
export interface PaneTagFit {
	/** How many chips, from the first, are drawn whole. */
	shown: number;
	/** Whether the "+N" chip is drawn (some are hidden and the chip itself fits). */
	more: boolean;
}

/**
 * @param widths the natural width of every chip, in order
 * @param room the width the tags may use
 * @param gap the space between two chips
 * @param moreWidth the width of the "+N" chip
 */
export function fitPaneTags(widths: readonly number[], room: number, gap: number, moreWidth: number): PaneTagFit {
	const count = widths.length;
	if (count === 0) return { shown: 0, more: false };
	const span = (take: number): number => widths.slice(0, take).reduce((sum, width) => sum + width, 0) + gap * Math.max(0, take - 1);
	if (span(count) <= room) return { shown: count, more: false };
	for (let take = count - 1; take >= 0; take -= 1) {
		const used = take === 0 ? moreWidth : span(take) + gap + moreWidth;
		if (used <= room) return { shown: take, more: true };
	}
	// Not even "+N" fits: draw nothing rather than half a chip. The full list stays in the
	// head's accessible name and tooltip.
	return { shown: 0, more: false };
}

/** The name's floor: it is the one thing the line must not lose below this. */
export const PANE_NAME_FLOOR = 64;
/** The host keeps a small floor and its ellipsis. */
export const PANE_HOST_FLOOR = 48;
/** The share of the head the display name keeps before the tags start to fold. */
export const PANE_NAME_SHARE = 0.45;

/** The three forms of the state chip, widest first. Never a cut word. */
export type ActivityForm = 'full' | 'word' | 'icon';

export interface PaneHeadMeasure {
	/** Width the caption and the state chip share (the heading, less the zoom or focus mark). */
	room: number;
	/** Space between the caption and the chip, and between the label and the tags. */
	gap: number;
	/** Space between the items of the label. */
	labelGap: number;
	/** The label's fixed items (number, icon, ephemeral mark): their widths and how many. */
	fixed: number;
	fixedCount: number;
	/** Natural widths; 0 when the part is not there (no display name, host hidden). */
	name: number;
	original: number;
	host: number;
	chips: readonly number[];
	more: number;
	tagGap: number;
	/** The chip's width in each form, or null when the pane shows no state. */
	activity: Readonly<Record<ActivityForm, number>> | null;
}

export interface PaneHeadFit {
	form: ActivityForm | null;
	/** Whether the muted session name beside a display name is drawn. */
	original: boolean;
	/** The widest the name and the host may be; they end in an ellipsis past it. */
	nameMax: number;
	hostMax: number;
	shown: number;
	more: boolean;
	/** Width of the tags' box: the shown chips and "+N", or 0. */
	tagsWidth: number;
}

/**
 * The whole line, decided from measured widths. When the line is short the parts give way in
 * this order (2026-12-13): the muted session name goes first; then the display name shrinks with an
 * ellipsis down to a share of the room (`min(its width, max(64px, 45%))`); then the tags fold into
 * "+N"; only then the name goes down to its 64px floor. The host keeps a floor of 48px. The state
 * chip steps down in whole forms (word and details, word, icon) while the name keeps its share.
 */
export function fitPaneHead(m: PaneHeadMeasure): PaneHeadFit {
	const hasTags = m.chips.length > 0;
	const labelWidth = (name: number, original: number, host: number): number => {
		const parts = [name, original, host].filter((width) => width > 0);
		return m.fixed + parts.reduce((sum, width) => sum + width, 0) + m.labelGap * Math.max(0, m.fixedCount + parts.length - 1);
	};
	const hostMin = Math.min(m.host, PANE_HOST_FLOOR);
	// The share is of the room the label's name can have: the room less what is always there.
	const share = (room: number): number => {
		const labelRoom = room - m.fixed - hostMin - m.labelGap * (m.fixedCount + 1);
		return Math.min(m.name, Math.max(PANE_NAME_FLOOR, PANE_NAME_SHARE * labelRoom));
	};

	// The state chip: the widest form that still leaves the caption its share of the room.
	let form: ActivityForm | null = null;
	let captionRoom = m.room;
	if (m.activity) {
		// The caption's share: the name at its share, the host at its floor and, with tags, one whole chip
		// and "+N" (a head that shows only "+6" has lost its tags to the chip).
		const needed = labelWidth(share(m.room), 0, hostMin) + (hasTags ? m.gap + m.chips[0]! + m.tagGap + m.more : 0);
		form = 'icon';
		for (const candidate of ['full', 'word'] as const) {
			if (m.room - m.gap - m.activity[candidate] >= needed) {
				form = candidate;
				break;
			}
		}
		captionRoom = m.room - m.gap - m.activity[form];
	}

	const tagsPart = (width: number): number => (width > 0 ? m.gap + width : 0);
	let original = false;
	let tags: PaneTagFit = { shown: 0, more: false };
	const everyChip = hasTags ? m.chips.reduce((sum, width) => sum + width, 0) + m.tagGap * (m.chips.length - 1) : 0;
	if (labelWidth(m.name, m.original, m.host) + tagsPart(everyChip) <= captionRoom) {
		original = m.original > 0;
		tags = { shown: m.chips.length, more: false };
	} else if (labelWidth(m.name, 0, m.host) + tagsPart(everyChip) <= captionRoom) {
		tags = { shown: m.chips.length, more: false };
	} else if (hasTags) {
		const budget = (name: number): number => captionRoom - m.gap - labelWidth(name, 0, hostMin);
		tags = fitPaneTags(m.chips, budget(share(captionRoom)), m.tagGap, m.more);
		if (tags.shown === 0 && !tags.more) tags = fitPaneTags(m.chips, budget(Math.min(m.name, PANE_NAME_FLOOR)), m.tagGap, m.more);
	}
	const usedTags = tags.shown > 0 ? m.chips.slice(0, tags.shown).reduce((sum, width) => sum + width, 0) + m.tagGap * (tags.shown - 1) : 0;
	const tagsWidth = usedTags + (tags.more ? (tags.shown > 0 ? m.tagGap : 0) + m.more : 0);

	// What is left goes to the name, then the host (which keeps its floor if it can).
	const kept = original ? m.original : 0;
	const nameOne = m.name > 0 ? 1 : 0;
	const hostOne = m.host > 0 ? 1 : 0;
	const overhead = labelWidth(nameOne, kept, hostOne) - nameOne - hostOne;
	const avail = captionRoom - tagsPart(tagsWidth) - overhead;
	const nameKeeps = tags.shown > 0 || tags.more ? share(captionRoom) : Math.min(m.name, PANE_NAME_FLOOR);
	const nameMax = Math.min(m.name, Math.max(nameKeeps, avail - hostMin));
	const hostMax = Math.max(0, Math.min(m.host, avail - nameMax));
	return { form, original, nameMax, hostMax, shown: tags.shown, more: tags.more, tagsWidth };
}
