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
