import { describe, expect, it } from 'vitest';
import { fitPaneTags } from '../src/pane-tags.js';

describe('[TC-PDUI-274] fitPaneTags keeps whole chips and folds the rest', () => {
	const widths = [40, 50, 60, 70];
	it('shows everything when it all fits, with no "+N"', () => {
		expect(fitPaneTags(widths, 40 + 50 + 60 + 70 + 12, 4, 26)).toEqual({ shown: 4, more: false });
	});
	it('folds the tail into "+N" when the chips do not fit', () => {
		// 40 + 4 + 50 + 4 + 26 = 124 fits in 130; a third chip would need 124 + 64.
		expect(fitPaneTags(widths, 130, 4, 26)).toEqual({ shown: 2, more: true });
	});
	it('never counts a chip that would be cut', () => {
		expect(fitPaneTags(widths, 123, 4, 26)).toEqual({ shown: 1, more: true });
	});
	it('shows only "+N" when no whole chip fits next to it', () => {
		expect(fitPaneTags(widths, 40, 4, 26)).toEqual({ shown: 0, more: true });
	});
	it('draws nothing when even "+N" does not fit', () => {
		expect(fitPaneTags(widths, 20, 4, 26)).toEqual({ shown: 0, more: false });
	});
	it('has nothing to say without tags', () => {
		expect(fitPaneTags([], 300, 4, 26)).toEqual({ shown: 0, more: false });
	});
});

import { fitPaneHead, type PaneHeadMeasure } from '../src/pane-tags.js';

describe('[TC-PDUI-276] fitPaneHead gives way in the agreed order', () => {
	// A 40-character display name, a muted session name, a host and six tags.
	const base: PaneHeadMeasure = {
		room: 700, gap: 6, labelGap: 6, fixed: 36, fixedCount: 2,
		name: 270, original: 110, host: 33, chips: [120, 52, 120, 70, 110, 120], more: 28, tagGap: 4, activity: null,
	};
	it('shows everything when it all fits', () => {
		const fit = fitPaneHead({ ...base, room: 1400 });
		expect(fit).toMatchObject({ original: true, shown: 6, more: false });
	});
	it('drops the muted session name before a tag is folded', () => {
		// Without the session name every tag fits; with it they would not.
		const fit = fitPaneHead({ ...base, room: 270 + 33 + 36 + 6 * 3 + 6 + 120 + 52 + 120 + 70 + 110 + 120 + 20 + 40 });
		expect(fit.original).toBe(false);
		expect(fit.shown).toBe(6);
	});
	it('keeps the original absent while any tag is folded', () => {
		for (const room of [250, 300, 420, 500, 700]) {
			const fit = fitPaneHead({ ...base, room });
			if (fit.shown < 6) expect(fit.original, `room ${room}`).toBe(false);
		}
	});
	it('shows two or more tags at 700 and one at 420 with a 40-character name', () => {
		expect(fitPaneHead({ ...base, room: 700 }).shown).toBeGreaterThanOrEqual(2);
		expect(fitPaneHead({ ...base, room: 420 }).shown).toBeGreaterThanOrEqual(1);
	});
	it('shrinks the name to its share (45%) before tags fold, never below its floor', () => {
		const fit = fitPaneHead({ ...base, room: 420 });
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
		expect(fit.nameMax).toBeLessThanOrEqual(270);
		for (const room of [120, 200, 280]) expect(fitPaneHead({ ...base, room }).nameMax, `room ${room}`).toBeGreaterThanOrEqual(64);
	});
	it('keeps the host at 48px or its own width', () => {
		expect(fitPaneHead({ ...base, room: 420 }).hostMax).toBeGreaterThanOrEqual(33);
		expect(fitPaneHead({ ...base, host: 90, room: 420 }).hostMax).toBeGreaterThanOrEqual(48);
	});
	it('steps the state chip down in whole forms as the room shrinks', () => {
		const activity = { full: 230, word: 70, icon: 26 };
		const forms = [1400, 700, 420, 300, 200].map((room) => fitPaneHead({ ...base, activity, room }).form);
		expect(forms[0]).toBe('full');
		expect(forms.at(-1)).toBe('icon');
		const order = ['full', 'word', 'icon'];
		for (let i = 1; i < forms.length; i += 1) expect(order.indexOf(forms[i]!)).toBeGreaterThanOrEqual(order.indexOf(forms[i - 1]!));
	});
	it('never draws the host under its floor: it goes, and its room goes to the name', () => {
		// A phone's header while the relay reconnects (2026-12-13): the host was 7px of its 91px.
		const plain: PaneHeadMeasure = { ...base, room: 160, fixed: 16, fixedCount: 1, labelGap: 8, gap: 8, name: 79, original: 0, host: 91, chips: [], more: 0, activity: { full: 230, word: 110, icon: 16 }, spare: [16] };
		for (const room of [110, 130, 150, 170, 200, 250]) {
			for (const hostAfterName of [false, true]) {
				const fit = fitPaneHead({ ...plain, room, hostAfterName });
				if (fit.hostMax > 0) expect(fit.hostMax, `room ${room}`).toBeGreaterThanOrEqual(48);
			}
		}
	});
	it('with the host after the name, the name is whole before the host gets a pixel', () => {
		const plain: PaneHeadMeasure = { ...base, room: 160, fixed: 16, fixedCount: 1, labelGap: 8, gap: 8, name: 79, original: 0, host: 91, chips: [], more: 0, activity: { full: 230, word: 110, icon: 16 }, spare: [16], hostAfterName: true };
		// 320px: the caption leaves less than the name and the host's floor; the host goes, then the chevron.
		expect(fitPaneHead({ ...plain, room: 126 })).toMatchObject({ nameMax: 79, hostMax: 0 });
		// 390px: the name is whole and the host has the rest.
		const wide = fitPaneHead({ ...plain, room: 196 });
		expect(wide.nameMax).toBe(79);
		expect(wide.hostMax).toBeGreaterThanOrEqual(48);
		// The grid's default keeps the host's floor beside a name cut to its share.
		expect(fitPaneHead({ ...plain, room: 196, hostAfterName: false, name: 200 }).hostMax).toBeGreaterThanOrEqual(48);
	});
	it('does not draw tags in a head with none', () => {
		expect(fitPaneHead({ ...base, chips: [], more: 0 })).toMatchObject({ shown: 0, more: false, tagsWidth: 0 });
	});
});

describe('[TC-PDUI-282] "+N" and the name at its floor are what a short head keeps', () => {
	// A 600px tablet on touch (2026-12-13): three 44px buttons and the state's icon leave the caption
	// about 116px. The label carries the pane's number (16px) and the kind icon (14px).
	const tablet: PaneHeadMeasure = {
		room: 140, gap: 6, labelGap: 6, fixed: 30, fixedCount: 2,
		name: 277, original: 0, host: 33, chips: [74, 49, 104], more: 22, tagGap: 4,
		activity: { full: 120, word: 60, icon: 18 }, spare: [14, 16],
	};
	it('lets the host, then the kind icon, then the number go before "+N"', () => {
		const fit = fitPaneHead(tablet);
		expect(fit.more || fit.shown > 0, 'the tags vanished').toBe(true);
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
		expect(fit.hostMax).toBe(0);
		expect(fit.spared).toBeGreaterThanOrEqual(1);
	});
	it('drops only as many marks as it needs, and none with room', () => {
		// Caption = room - 6 - 18. With both marks the line needs 30 + 64 + 12 + 6 + 22 = 134px.
		expect(fitPaneHead({ ...tablet, room: 145 }).spared).toBe(1);
		expect(fitPaneHead({ ...tablet, room: 130 }).spared).toBe(2);
		expect(fitPaneHead({ ...tablet, room: 400 }).spared).toBe(0);
	});
	it('without marks to drop the host still goes before "+N"', () => {
		const fit = fitPaneHead({ ...tablet, spare: [], fixed: 0, fixedCount: 0, room: 24 + 64 + 6 + 22 + 6 });
		expect(fit.more).toBe(true);
		expect(fit.hostMax).toBe(0);
	});
	it('keeps the name at its floor when not even "+N" fits beside it', () => {
		const fit = fitPaneHead({ ...tablet, room: 100 });
		expect(fit).toMatchObject({ shown: 0, more: false });
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
	});
});

describe('[TC-PDUI-289] the size control ("fit to this screen") has its place in the order', () => {
	// A 64-character name, six tags and a state chip: the head a 2x2 pane draws (2026-12-14).
	const head: PaneHeadMeasure = {
		room: 700, gap: 6, labelGap: 6, fixed: 36, fixedCount: 2,
		name: 420, original: 0, host: 33, chips: [120, 52, 120, 70, 110, 120], more: 28, tagGap: 4,
		activity: { full: 150, word: 70, icon: 16 }, control: { full: 130, icon: 24 }, spare: [16, 20],
	};
	it('is not drawn when not offered, and keeps its words while the caption has room for them', () => {
		expect(fitPaneHead({ ...head, control: null }).control).toBeNull();
		expect(fitPaneHead({ ...head, chips: [], more: 0, name: 120, room: 900 }).control).toBe('full');
	});
	it('gives its words up before the chip steps down a form', () => {
		for (let room = 140; room <= 1200; room += 10) {
			const fit = fitPaneHead({ ...head, room });
			if (fit.control === 'full') expect(fit.form, `room ${room}`).toBe('full');
		}
	});
	it('goes before "+N": the line keeps its tags or "+N" wherever it keeps them without the control', () => {
		let sawControlGo = false;
		let drawnFrom: number | null = null;
		for (let room = 100; room <= 700; room += 2) {
			const fit = fitPaneHead({ ...head, room });
			const without = fitPaneHead({ ...head, control: null, room });
			if (without.shown > 0 || without.more) expect(fit.shown > 0 || fit.more, `room ${room}: "+N" went before the control`).toBe(true);
			if (fit.control === null) {
				// Off the line, the line is the line without it (the pane's menu offers it then).
				expect(fit, `room ${room}`).toEqual(without);
				if (without.more) sawControlGo = true;
				expect(drawnFrom, `room ${room}: the control left a line wider than one it was drawn on`).toBeNull();
			} else {
				drawnFrom ??= room;
				expect(fit.nameMax, `room ${room}: the name went under its floor beside the control`).toBeGreaterThanOrEqual(64);
			}
		}
		expect(sawControlGo, 'a room where "+N" keeps its place and the control goes to the menu').toBe(true);
	});
	it('leaves the head when the name\'s floor does not fit beside its icon either (a 320px pane on touch)', () => {
		// The heading of a 320px pane with four 44px buttons: 74px for the label, the chip and the control.
		const narrow = fitPaneHead({ ...head, room: 74, control: { full: 150, icon: 44 } });
		expect(narrow.control).toBeNull();
		expect(fitPaneHead({ ...head, room: 74, control: null })).toEqual(narrow);
	});
});

describe('[TC-PDUI-330] a run chip is the last chip to fold, and "+N" is what the line keeps', () => {
	it('folds every other chip before the run chip, and the run chip into "+N" last', () => {
		const widths = [80, 50, 50, 60];
		expect(fitPaneTags(widths, 260, 4, 26, true)).toEqual({ shown: 4, more: false });
		// 80 + 4 + 26 = 110: the chip with the count; anything less keeps the count alone.
		expect(fitPaneTags(widths, 150, 4, 26, true)).toEqual({ shown: 1, more: true });
		expect(fitPaneTags(widths, 110, 4, 26, true)).toEqual({ shown: 1, more: true });
		expect(fitPaneTags(widths, 109, 4, 26, true)).toEqual({ shown: 0, more: true });
		expect(fitPaneTags(widths, 25, 4, 26, true)).toEqual({ shown: 0, more: false });
		// A person's tags alone keep the old order.
		expect(fitPaneTags(widths, 120, 4, 26)).toEqual({ shown: 1, more: true });
	});

	it('draws the chip whole beside "+N" when the chevron and the name above its floor go', () => {
		// The label's room, a 12-character name, the chevron as the one mark that may go, the run's chip (icon and
		// 8 characters) and two tags the way the phone head measures them.
		const phone: PaneHeadMeasure = { room: 250, gap: 8, labelGap: 8, fixed: 16, fixedCount: 1, name: 96, original: 0, host: 80, chips: [84, 60, 70], more: 26, tagGap: 4, activity: null, spare: [16], hostAfterName: true };
		const fit = fitPaneHead({ ...phone, lead: true });
		expect(fit.shown, 'the run chip is drawn').toBeGreaterThanOrEqual(1);
		expect(fit.more, '"+N" stays with it').toBe(true);
		expect(fit.nameMax, 'the name keeps its floor').toBeGreaterThanOrEqual(64);
		expect(fit.tagsWidth).toBeLessThanOrEqual(250 - 64);
	});

	it('draws the run chip alone when it is the only chip, and never loses "+N" to it', () => {
		const alone: PaneHeadMeasure = { room: 200, gap: 8, labelGap: 8, fixed: 16, fixedCount: 1, name: 96, original: 0, host: 0, chips: [84], more: 26, tagGap: 4, activity: null, spare: [16], hostAfterName: true, lead: true };
		expect(fitPaneHead(alone)).toMatchObject({ shown: 1, more: false });
		const crowded = fitPaneHead({ ...alone, chips: [84, 60], room: 64 + 8 + 84 + 20 });
		expect(crowded.more, 'a count stays when anything is hidden').toBe(true);
	});

	it('gives the chevron and the name above its floor before the run chip folds (a 390px phone, settled)', () => {
		// Measured 2026-12-15 (Chromium, iPhone 13 profile, dpr 3, English): the label's room once "fit to this screen" and
		// the pane's menu are in the head, a 12-character name, the run's chip "acme#412" with its icon, and "+1".
		const phone: PaneHeadMeasure = { room: 175, gap: 8, labelGap: 8, fixed: 16, fixedCount: 1, name: 98, original: 0, host: 0, chips: [81], more: 26, tagGap: 4, activity: null, spare: [16], hostAfterName: true, lead: true, chipBeforeSpares: true };
		const fit = fitPaneHead(phone);
		expect(fit, 'the chip whole and the chevron gone, not "+1" beside a whole name').toMatchObject({ shown: 1, more: false, spared: 1 });
		expect(fit.nameMax, 'the name keeps its floor').toBeGreaterThanOrEqual(64);
		expect(fit.nameMax + 8 + fit.tagsWidth, 'the line is used, and not overrun').toBeCloseTo(175, 0);
		// No room for the name at its floor beside the whole chip (the 320px head): "+1" stays.
		expect(fitPaneHead({ ...phone, room: 105 })).toMatchObject({ shown: 0, more: true });
		// A run tag beside it (360px, a 3-letter name): the chip and "+1", not "+2" with 79px nobody used.
		expect(fitPaneHead({ ...phone, room: 166, name: 27, chips: [81, 48] })).toMatchObject({ shown: 1, more: true, spared: 1 });
		// A person's tag alone keeps the chevron: only a run's chip outranks it.
		expect(fitPaneHead({ ...phone, lead: false })).toMatchObject({ shown: 0, more: true, spared: 0 });
		// A grid's pane keeps its marks and folds the chip ([TC-PDUI-320]: no cut chip at 270px).
		expect(fitPaneHead({ ...phone, chipBeforeSpares: false })).toMatchObject({ shown: 0, more: true, spared: 0 });
	});

	it('keeps the name at its floor and "+N" at 270px for a held session', () => {
		const pane: PaneHeadMeasure = { room: 270 - 28 - 50, gap: 6, labelGap: 6, fixed: 36, fixedCount: 2, name: 96, original: 0, host: 40, chips: [84, 40, 70, 60], more: 26, tagGap: 4, activity: null, spare: [16, 16], lead: true };
		const fit = fitPaneHead(pane);
		expect(fit.more || fit.shown > 0, 'something of the tags is drawn').toBe(true);
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
	});
});

describe('[TC-PDUI-355] a mark that yields to the run chip goes only when that draws the chip', () => {
	// The 390px phone head of a held session whose CLI is at work (Linux Chromium): the line with the 14px state icon
	// and the chevron in it, a 12-character name, the run chip "acme#412" and "+1".
	const phone: PaneHeadMeasure = { room: 159, gap: 8, labelGap: 8, fixed: 30, fixedCount: 2, name: 98, original: 0, host: 0, chips: [81], more: 28, tagGap: 4, activity: null, spare: [16], leadSpare: 14, hostAfterName: true, lead: true, chipBeforeSpares: true };

	it('gives the mark up after the chevron, for the chip', () => {
		expect(fitPaneHead(phone)).toMatchObject({ shown: 1, more: false, spared: 1, leadSpared: true });
		expect(fitPaneHead(phone).nameMax).toBeCloseTo(70, 0);
		// The chevron alone is enough from 175px: the mark stays.
		const wider = fitPaneHead({ ...phone, room: 175 });
		expect(wider).toMatchObject({ shown: 1, more: false, spared: 1 });
		expect(wider.leadSpared).toBeUndefined();
	});

	it('keeps the mark where the chip folds without it too, for a name, and off a phone', () => {
		const kept: readonly Partial<PaneHeadMeasure>[] = [
			{ room: 133 }, // the 320px head
			{ chips: [111] }, // a longer label
			{ chips: [81, 48] }, // a run tag beside it: "+2" either way
			{ room: 175, name: 80 }, // the name would be whole without the mark
			{ room: 210, name: 220 }, // a long name beside a chip that fits
			{ lead: false }, // a person's tag
			{ chipBeforeSpares: false }, // a grid's pane
		];
		for (const change of kept) expect(fitPaneHead({ ...phone, ...change }).leadSpared, JSON.stringify(change)).toBeUndefined();
	});
});

describe('[TC-PDUI-335] "+N" takes its tight form before it is dropped', () => {
	// The 600px tablet on touch, four panes: a caption of 116px, a state icon of 18, a name of 79 with its floor of 64.
	const tablet: PaneHeadMeasure = { room: 116, gap: 6, labelGap: 4, fixed: 0, fixedCount: 0, name: 78.9, original: 0, host: 0, chips: [60, 48, 70], more: 28.2, moreTight: 20.2, tagGap: 4, activity: { full: 237, word: 66, icon: 18 }, spare: [] };

	it('draws "+N" tight where the usual one has no room, and the usual one where it fits', () => {
		const fit = fitPaneHead(tablet);
		expect(fit.more, '"+N" stays').toBe(true);
		expect(fit.tight, 'in its tight form').toBe(true);
		expect(fit.nameMax, 'the name keeps its floor').toBeGreaterThanOrEqual(64);
		expect(fitPaneHead({ ...tablet, room: 129 })).toMatchObject({ more: true });
		expect(fitPaneHead({ ...tablet, room: 129 }).tight).toBeUndefined();
		// Without a tight form measured it is lost, as before.
		expect(fitPaneHead({ ...tablet, moreTight: undefined }).more).toBe(false);
	});

	it('a run chip folds into the tight "+N" the same way', () => {
		const fit = fitPaneHead({ ...tablet, lead: true });
		expect(fit).toMatchObject({ more: true, tight: true, shown: 0 });
	});
});

describe('[TC-PDCOORD-273] the output button gives way first in a short head', () => {
	// Four panes on 1024px touch: chat, output, zoom and menu leave the caption little room.
	const short: PaneHeadMeasure = { room: 100, gap: 6, labelGap: 4, fixed: 20, fixedCount: 1, name: 90, original: 0, host: 40, chips: [60, 48, 70], more: 28, moreTight: 20, tagGap: 4, activity: null, spare: [], yields: 44 };

	it('keeps it where the name at its floor and "+N" fit beside it', () => {
		expect(fitPaneHead({ ...short, room: 400 })).toMatchObject({ yielded: false });
	});

	it('leaves it out where they do not, and keeps the name and "+N"', () => {
		const fit = fitPaneHead(short);
		expect(fit).toMatchObject({ yielded: true, more: true });
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
		expect(fitPaneHead({ ...short, yields: undefined }).yielded).toBeUndefined();
	});
});

describe('[TC-PDCOORD-273] the zoom button gives way only for the name', () => {
	// Four panes beside the list and the open panel on a touch screen: chat, zoom and menu leave 30px.
	const narrow: PaneHeadMeasure = { room: 30, gap: 6, labelGap: 4, fixed: 20, fixedCount: 1, name: 90, original: 0, host: 0, chips: [], more: 28, tagGap: 4, activity: null, spare: [], yields: 44, yieldsLast: 44 };

	it('goes where the name at its floor does not fit without the first', () => {
		const fit = fitPaneHead(narrow);
		expect(fit).toMatchObject({ yielded: true, yieldedLast: true });
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
	});

	it('stays where the first is room enough', () => {
		expect(fitPaneHead({ ...narrow, room: 60 }).yieldedLast).toBeUndefined();
		expect(fitPaneHead({ ...narrow, room: 60 }).yielded).toBe(true);
	});
});

describe('[TC-PDCOORD-273] a pane too narrow for the focus mark', () => {
	const narrow = { room: 60, gap: 6, labelGap: 4, fixed: 24, fixedCount: 2, name: 80, original: 0, host: 0, chips: [40, 40], more: 24, tagGap: 4, activity: null, mark: 24 };

	it('the mark goes before the name falls under its floor or "+N" goes', () => {
		const fit = fitPaneHead({ ...narrow, room: 110 });
		expect(fit.unmarked).toBe(true);
		expect(fit.more).toBe(true);
		expect(fit.nameMax).toBeGreaterThanOrEqual(64);
	});

	it('a line with room keeps the mark', () => {
		expect(fitPaneHead({ ...narrow, room: 300 }).unmarked).toBeUndefined();
	});
});
