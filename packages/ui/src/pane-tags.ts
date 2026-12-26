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
 * @param lead whether the first chip is a run's chip: the last chip to fold, after every other tag. "+N" stays
 *   beside it whenever anything is hidden (a head that hides tags says how many), so with other chips the run's chip
 *   is drawn only together with "+N"; without room for both only "+N" stays
 */
export function fitPaneTags(widths: readonly number[], room: number, gap: number, moreWidth: number, lead = false): PaneTagFit {
	const count = widths.length;
	if (count === 0) return { shown: 0, more: false };
	const span = (take: number): number => widths.slice(0, take).reduce((sum, width) => sum + width, 0) + gap * Math.max(0, take - 1);
	if (span(count) <= room) return { shown: count, more: false };
	for (let take = count - 1; take >= (lead ? 1 : 0); take -= 1) {
		const used = take === 0 ? moreWidth : span(take) + gap + moreWidth;
		if (used <= room) return { shown: take, more: true };
	}
	// With a run's chip the loop stopped at one chip and "+N": without room for both only the count stays,
	// since a chip drawn with tags hidden and no count would hide how many.
	if (lead && count === 1 && span(1) <= room) return { shown: 1, more: false };
	if (lead && moreWidth <= room) return { shown: 0, more: true };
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

/** The two forms of the size control ("fit to this screen"): its icon and words, or the icon alone. */
export type SizeControlForm = 'full' | 'icon';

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
	/**
	 * The size control's width in each form, or absent when the pane does not offer it. Its words go to
	 * the icon before the state chip loses a form; its icon goes before "+N" does (the pane's menu
	 * offers it then), so "+N" stays the last thing beside the name.
	 */
	control?: Readonly<Record<SizeControlForm, number>> | null;
	/**
	 * Widths of fixed items of the label that may go, in the order they go (marks the head can live
	 * without, such as the kind icon). Each is counted in `fixed` and `fixedCount`; its gap goes with it.
	 * They are the last to give way: only when the name at its floor and "+N" do not fit beside them.
	 */
	spare?: readonly number[];
	/**
	 * The host ranks below the whole name: it gets what the name leaves, or is not drawn (a phone's
	 * header, where the host is also in the session sheet). By default the host keeps its floor beside a
	 * name cut to its share (a grid, where panes of several hosts sit side by side).
	 */
	hostAfterName?: boolean;
	/**
	 * Whether the first chip is a workflow run's chip. It is the last chip to fold, after every other
	 * tag and after "+N": it folds only when the name at its floor and the chip do not fit together.
	 */
	lead?: boolean;
	/**
	 * A phone's header (one session on screen, its marks also in the session sheet): the spare marks go
	 * before the run's chip folds into "+N". A grid's pane keeps its marks and folds the chip first, so a
	 * narrow pane draws no cut chip (`[TC-PDUI-320]`).
	 */
	chipBeforeSpares?: boolean;
	/**
	 * With `lead` and `chipBeforeSpares`: the width of a mark, counted in `fixed` and `fixedCount`, that says
	 * something the head would rather keep (a CLI at work) but less than the run's chip. It goes after every
	 * `spare`, and only when that draws the chip: never for the name, and never when the chip would still fold.
	 */
	leadSpare?: number;
	/** The width of "+N" in its tight form (less padding), tried when the line has no room for the usual one. */
	moreTight?: number;
	/**
	 * The width (with its gap) of one of the app's buttons that gives way first, when the line is short: the
	 * output button, which the pane's menu offers then. `room` is the line's room WITH that button drawn.
	 */
	yields?: number;
	/**
	 * The same for the button that gives way last (zoom, which the menu offers then): only where the name
	 * at its floor does not fit with the first one gone and the focus mark out of the line.
	 */
	yieldsLast?: number;
	/**
	 * The width (with its gap) of the focus mark beside the caption, already taken out of `room`. It goes
	 * when the name at its floor and "+N" do not fit beside it: the head's tone says the same.
	 */
	mark?: number;
}

export interface PaneHeadFit {
	/** "+N" is drawn in its tight form. */
	tight?: boolean;
	/** The app's `yields` button is not drawn. */
	yielded?: boolean;
	/** Nor is its `yieldsLast` button: a pane always names its session. */
	yieldedLast?: boolean;
	/** The focus mark is not drawn; its words stay for a screen reader. */
	unmarked?: boolean;
	form: ActivityForm | null;
	/**
	 * The size control's form, or null when it is not drawn: not offered, or a line too short for the
	 * name at its floor, the chip and "+N" beside the control's icon (the pane's menu offers it then).
	 */
	control: SizeControlForm | null;
	/** Whether the muted session name beside a display name is drawn. */
	original: boolean;
	/** The widest the name and the host may be; they end in an ellipsis past it. */
	nameMax: number;
	hostMax: number;
	shown: number;
	more: boolean;
	/** Width of the tags' box: the shown chips and "+N", or 0. */
	tagsWidth: number;
	/** How many of the `spare` items, from the first, are not drawn. */
	spared: number;
	/** The `leadSpare` mark is not drawn: its room draws the run's chip. */
	leadSpared?: boolean;
}

/**
 * The whole line, decided from measured widths. When the line is short the parts give way in
 * this order (2026-12-13): the muted session name goes first; then the display name shrinks with an
 * ellipsis down to a share of the room (`min(its width, max(64px, 45%))`); then the tags fold into
 * "+N"; only then the name goes down to its 64px floor. The host keeps a floor of 48px. The state
 * chip steps down in whole forms (word and details, word, icon) while the name keeps its share.
 *
 * ⚠ THE NAME AT ITS FLOOR AND "+N" ARE WHAT THE LINE KEEPS. When even they do not fit, the host goes
 * below its floor, then the `spare` items go one at a time (2026-12-13, a 600px tablet on touch: 44px
 * buttons left the caption 116px, and the "+3" disappeared while the label kept its icon). Only a line
 * too short for the name at its floor and "+N" with every spare gone loses "+N".
 *
 * THE SIZE CONTROL (2026-12-14, one size owner per session) is the line's one action. Its words
 * ("Fit to this screen") go after the muted session name and before the chip steps down a form: they
 * stay only while the caption keeps its share beside them. Its icon stays only while the name at its
 * floor, the chip (its icon at least) and "+N" all fit beside it; failing that the line is fitted
 * without it and the pane's menu offers it as its first item. ⚠ "+N" OUTLIVES THE CONTROL: it is
 * there because tags once vanished with no count left, and a person reported it (2026-12-13). A
 * 390px pane on touch with six tags kept the control and lost "+6" before this order.
 */
export function fitPaneHead(m: PaneHeadMeasure): PaneHeadFit {
	const fit = fitMarked(m);
	if (!m.yieldsLast || fit.keepsName) return fit.result;
	const without = fitMarked({ ...m, room: m.room + (m.yields ?? 0) + m.yieldsLast, yields: undefined });
	return { ...without.result, ...(m.yields ? { yielded: true } : {}), yieldedLast: true };
}

interface Fit {
	result: PaneHeadFit;
	/** The name at its floor and, with tags, "+N" or a chip fit. */
	keeps: boolean;
	/** The name at its floor fits. */
	keepsName: boolean;
}

function fitMarked(m: PaneHeadMeasure): Fit {
	const first = fitButtons(m);
	if (!m.mark || first.keeps) return first;
	const roomier = fitButtons({ ...m, room: m.room + m.mark });
	return { ...roomier, result: { ...roomier.result, unmarked: true } };
}

/** The line with the app's button that gives way first: drawn while nothing else has to give way for it. */
function fitButtons(m: PaneHeadMeasure): Fit {
	const named = (fit: Fit): boolean => fit.keeps && fit.result.nameMax >= Math.min(m.name, PANE_NAME_FLOOR) - 0.5;
	const whole = fitWhole(m);
	if (!m.yields) return { ...whole, keeps: named(whole) };
	const { result } = whole;
	if (named(whole) && result.spared === 0 && (!m.control || result.control !== null)) return { ...whole, result: { ...result, yielded: false }, keeps: true };
	const without = fitWhole({ ...m, room: m.room + m.yields });
	return { ...without, result: { ...without.result, yielded: true }, keeps: named(without) };
}

function fitWhole(m: PaneHeadMeasure): Fit {
	const once = (measure: PaneHeadMeasure): ReturnType<typeof fitHead> => {
		const fit = fitHead(measure);
		return measure.control && !fit.keeps ? fitHead({ ...measure, control: null }) : fit;
	};
	const wide = once(m);
	// ⚠ THE LAST ROOM IS "+N"'S OWN (2026-12-14, a 600px tablet on touch, four panes: the caption was 116px, the
	// name at its floor 64, the state icon 18 and two gaps 12 left 22px for a "+N" of 28). The count is drawn in
	// its tight form, with less padding, before it is dropped: a head that hides tags says how many.
	if (!wide.keeps && m.chips.length > 0 && m.moreTight !== undefined && m.moreTight < m.more) {
		const tight = once({ ...m, more: m.moreTight });
		if (tight.keeps) return { result: { ...tight.result, tight: true }, keeps: true, keepsName: true };
	}
	return wide;
}

function fitHead(m: PaneHeadMeasure): Fit {
	const spare = m.spare ?? [];
	// The size control first takes its icon's room; the chip chooses its form in what is left, and the
	// control's words come back only when the caption keeps its share beside the chip's form.
	const iconRoom = m.control ? m.gap + m.control.icon : 0;
	const form = activityForm({ ...m, room: m.room - iconRoom });
	const control = controlForm(m, form);
	const lineRoom = m.control && control ? m.room - m.gap - m.control[control] : m.room;
	const tries = [0, ...spare.map((_, index) => index + 1)].map((spared) => {
		const dropped = spare.slice(0, spared).reduce((sum, width) => sum + width, 0);
		const fit = fitLine({ ...m, room: lineRoom, fixed: m.fixed - dropped, fixedCount: m.fixedCount - spared }, form);
		return { ...fit, result: { ...fit.result, control, spared } };
	});
	// The mark that yields to the run's chip alone goes last: only when no try with it draws the chip.
	if (m.lead && m.chipBeforeSpares && m.leadSpare !== undefined && !tries.some((fit) => fit.keepsChip)) {
		const fixed = m.fixed - spare.reduce((sum, width) => sum + width, 0) - m.leadSpare;
		const fit = fitLine({ ...m, room: lineRoom, fixed, fixedCount: m.fixedCount - spare.length - 1 }, form);
		if (fit.keepsChip) return { result: { ...fit.result, control, spared: spare.length, leadSpared: true }, keeps: fit.keeps, keepsName: true };
	}
	// The fewest spares gone that keeps the name's floor and "+N"; failing that, the name's floor alone.
	// ⚠ ON A PHONE A RUN'S CHIP OUTRANKS THE MARKS TOO (2026-12-15, 390px): "+N" alone kept the line, so the
	// chevron stayed and the run's chip folded into "+1" once "fit to this screen" took its room, although
	// the name above its floor and the chevron could give it. There the chip folds only when the name at its
	// floor and the chip do not fit together with every spare gone. A grid's pane keeps its marks: at 270px
	// they would have bought a cut chip.
	let chosen = (m.lead && m.chipBeforeSpares ? tries.find((fit) => fit.keepsChip) : undefined) ?? tries.find((fit) => fit.keeps) ?? tries.find((fit) => fit.keepsName) ?? tries[tries.length - 1]!;
	// The name outranks the marks: a mark also goes when that is what draws the name whole (a phone's
	// header at 320px cut the name by 1px beside its chevron), and never at the cost of a tag.
	if (chosen.result.nameMax < m.name - 0.5) {
		const kept = chosen.result;
		const whole = tries.slice(tries.indexOf(chosen) + 1).find(({ result }) => result.nameMax >= m.name - 0.5 && result.shown >= kept.shown && result.more === kept.more);
		if (whole) chosen = whole;
	}
	return { result: chosen.result, keeps: chosen.keeps, keepsName: chosen.keepsName };
}

/** The label's width: its fixed items, the parts that are there, and the gaps between them. */
function labelWidthOf(m: PaneHeadMeasure, name: number, original: number, host: number): number {
	const parts = [name, original, host].filter((width) => width > 0);
	return m.fixed + parts.reduce((sum, width) => sum + width, 0) + m.labelGap * Math.max(0, m.fixedCount + parts.length - 1);
}

/** The name's share of a room: the room less what is always there. */
function nameShare(m: PaneHeadMeasure, room: number): number {
	const labelRoom = room - m.fixed - Math.min(m.host, PANE_HOST_FLOOR) - m.labelGap * (m.fixedCount + 1);
	return Math.min(m.name, Math.max(PANE_NAME_FLOOR, PANE_NAME_SHARE * labelRoom));
}

/**
 * The caption's share of a room: the name at its share, the host at its floor and, with tags, one
 * whole chip and "+N" (a head that shows only "+6" has lost its tags to the chip).
 */
function captionNeed(m: PaneHeadMeasure, room: number): number {
	return labelWidthOf(m, nameShare(m, room), 0, Math.min(m.host, PANE_HOST_FLOOR)) + (m.chips.length > 0 ? m.gap + m.chips[0]! + m.tagGap + m.more : 0);
}

/** The state chip: the widest form that still leaves the caption its share of the room (every item drawn). */
function activityForm(m: PaneHeadMeasure): ActivityForm | null {
	if (!m.activity) return null;
	const needed = captionNeed(m, m.room);
	for (const candidate of ['full', 'word'] as const) {
		if (m.room - m.gap - m.activity[candidate] >= needed) return candidate;
	}
	return 'icon';
}

/** The size control: its words while the caption keeps its share beside the chip's form, else its icon. */
function controlForm(m: PaneHeadMeasure, form: ActivityForm | null): SizeControlForm | null {
	if (!m.control) return null;
	const room = m.room - m.gap - m.control.full - (m.activity && form ? m.gap + m.activity[form] : 0);
	return room >= captionNeed(m, m.room) ? 'full' : 'icon';
}

/**
 * One try at the line with the label's fixed items as given. `keepsName` says whether the name fits at
 * its floor, `keeps` whether "+N" (or a chip) fits beside it too.
 */
function fitLine(m: PaneHeadMeasure, form: ActivityForm | null): { result: PaneHeadFit; keeps: boolean; keepsName: boolean; keepsChip: boolean } {
	const hasTags = m.chips.length > 0;
	const labelWidth = (name: number, original: number, host: number): number => labelWidthOf(m, name, original, host);
	let hostMin = Math.min(m.host, PANE_HOST_FLOOR);
	const share = (room: number): number => nameShare(m, room);
	const captionRoom = m.activity && form ? m.room - m.gap - m.activity[form] : m.room;
	const floorName = Math.min(m.name, PANE_NAME_FLOOR);

	const tagsPart = (width: number): number => (width > 0 ? m.gap + width : 0);
	let original = false;
	let nameAtFloor = false;
	let tags: PaneTagFit = { shown: 0, more: false };
	const everyChip = hasTags ? m.chips.reduce((sum, width) => sum + width, 0) + m.tagGap * (m.chips.length - 1) : 0;
	if (labelWidth(m.name, m.original, m.host) + tagsPart(everyChip) <= captionRoom) {
		original = m.original > 0;
		tags = { shown: m.chips.length, more: false };
	} else if (labelWidth(m.name, 0, m.host) + tagsPart(everyChip) <= captionRoom) {
		tags = { shown: m.chips.length, more: false };
	} else if (hasTags) {
		const budget = (name: number, host: number): number => captionRoom - m.gap - labelWidth(name, 0, host);
		tags = fitPaneTags(m.chips, budget(share(captionRoom), hostMin), m.tagGap, m.more, m.lead);
		// With a run's chip, "+N" alone is not a fit yet: the name goes to its floor and the host goes first,
		// and only then does the count stand alone.
		const unfit = (): boolean => tags.shown === 0 && (m.lead === true || !tags.more);
		if (unfit()) {
			nameAtFloor = true;
			tags = fitPaneTags(m.chips, budget(floorName, hostMin), m.tagGap, m.more, m.lead);
		}
		// The host goes below its floor before "+N" goes.
		if (unfit()) {
			hostMin = 0;
			tags = fitPaneTags(m.chips, budget(floorName, 0), m.tagGap, m.more, m.lead);
		}
	}
	const usedTags = tags.shown > 0 ? m.chips.slice(0, tags.shown).reduce((sum, width) => sum + width, 0) + m.tagGap * (tags.shown - 1) : 0;
	const tagsWidth = usedTags + (tags.more ? (tags.shown > 0 ? m.tagGap : 0) + m.more : 0);

	// What is left goes to the name, then the host (which keeps its floor if it can).
	const kept = original ? m.original : 0;
	const nameOne = m.name > 0 ? 1 : 0;
	const hostOne = m.host > 0 ? 1 : 0;
	const overhead = labelWidth(nameOne, kept, hostOne) - nameOne - hostOne;
	const avail = captionRoom - tagsPart(tagsWidth) - overhead;
	const nameKeeps = (tags.shown > 0 || tags.more) && !nameAtFloor ? share(captionRoom) : floorName;
	let nameMax = Math.min(m.name, Math.max(nameKeeps, m.hostAfterName ? avail : avail - hostMin));
	let hostMax = Math.max(0, Math.min(m.host, avail - nameMax));
	// ⚠ NEVER A STUB (2026-12-13): a host under its floor is not drawn, and its room and its gap go to
	// the name. A phone's header drew 7px of a 91px host beside a name cut to 63 of its 79px.
	if (m.host > 0 && hostMax < Math.min(m.host, PANE_HOST_FLOOR) - 0.5) {
		hostMax = 0;
		nameMax = Math.min(m.name, Math.max(nameMax, avail + m.labelGap));
	}
	const keepsName = labelWidth(floorName, 0, 0) <= captionRoom;
	// "+N" alone keeps the line; `keepsChip` says whether a run's chip itself is drawn, which `fitHead` prefers.
	const keeps = keepsName && (hasTags ? tags.shown > 0 || tags.more : true);
	return { result: { form, control: null, original, nameMax, hostMax, shown: tags.shown, more: tags.more, tagsWidth, spared: 0 }, keeps, keepsName, keepsChip: keepsName && tags.shown > 0 };
}
