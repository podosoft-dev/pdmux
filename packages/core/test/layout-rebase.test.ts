import { describe, expect, it } from 'vitest';
import { rebaseLayout } from '../src/layout-rebase.js';
import { mergeRemoteLayout, sameArrangement } from '../src/layout-sync.js';
import {
	assignSlot,
	clearSlot,
	defaultLayout,
	firstEmptyIndex,
	removeSlot,
	setSlotPresentation,
	swapSlots,
	type GridCell,
	type GridMode,
	type TerminalLayout,
	type TerminalSlot,
} from '../src/terminal-grid.js';

const pane = (id: string, hostId = 'h1', session = id): TerminalSlot => ({ id, hostId, kind: 'attach', session });
const layoutOf = (slots: GridCell[], extra: Partial<TerminalLayout> = {}): TerminalLayout => ({ ...defaultLayout(), mode: 'split4', slots, ...extra });
const ids = (layout: TerminalLayout): Array<string | null> => layout.slots.map((slot) => slot?.id ?? null);
const add = (layout: TerminalLayout, hostId: string, session: string): TerminalLayout =>
	assignSlot(layout, firstEmptyIndex(layout), { hostId, kind: 'attach', session });

describe('[TC-PDTERM-215] rebaseLayout: this screen\'s edit on top of a newer layout', () => {
	const start = layoutOf([pane('s1'), pane('s2')], { focusId: 's1' });

	it('keeps a pane the other screen added while this one changed its focus and widths (the reported case)', () => {
		const ours = { ...start, focusId: 's2', sidebarWidth: 260 };
		const theirs = add(start, 'h2', 'new');
		const out = rebaseLayout(start, ours, theirs);
		expect(ids(out)).toEqual(['s1', 's2', 's3']);
		expect(out.slots[2]).toBe(theirs.slots[2]);
		expect(out.focusId).toBe('s2');
		expect(out.sidebarWidth).toBe(260);
	});

	it('closes a pane this screen closed, and keeps the other screen\'s new pane', () => {
		const out = rebaseLayout(start, clearSlot(start, 0), add(start, 'h2', 'new'));
		expect(ids(out)).toEqual([null, 's2', 's3']);
	});

	it('keeps a pane closed that the other screen closed, although this screen moved it', () => {
		const out = rebaseLayout(start, swapSlots(start, 0, 3), clearSlot(start, 0));
		expect(ids(out)).toEqual([null, 's2']);
		expect(out.focusId).toBeNull();
	});

	it('takes this screen\'s move when the other screen moved nothing', () => {
		const out = rebaseLayout(start, swapSlots(start, 0, 1), add(start, 'h2', 'new'));
		expect(ids(out)).toEqual(['s2', 's1', 's3']);
	});

	it('keeps the newer arrangement when both moved into one cell, and places this screen\'s new pane in it', () => {
		const ours = add(swapSlots(start, 0, 2), 'h3', 'mine');
		const theirs = swapSlots(start, 1, 2);
		const out = rebaseLayout(start, ours, theirs);
		expect(ids(out)).toEqual(['s1', 's3', 's2']);
		expect(out.slots[1]).toMatchObject({ hostId: 'h3', session: 'mine' });
	});

	it('gives this screen\'s pane a new id when both added a different pane under one id', () => {
		const ours = add(start, 'h3', 'mine');
		const theirs = add(start, 'h2', 'theirs');
		const out = rebaseLayout(start, { ...ours, focusId: 's3' }, theirs);
		expect(out.slots.map((slot) => slot && `${slot.id}:${slot.session}`)).toEqual(['s1:s1', 's2:s2', 's3:theirs', 's4:mine']);
		expect(out.focusId).toBe('s4');
	});

	it('shows one pane when both added the same pane (a save that reached the server before a reload)', () => {
		const ours = add(start, 'h2', 'same');
		const out = rebaseLayout(start, ours, ours);
		expect(ids(out)).toEqual(['s1', 's2', 's3']);
	});

	it('treats an id handed out again after a close as another pane', () => {
		const theirs = assignSlot(clearSlot(start, 1), 1, { hostId: 'h9', kind: 'shell' });
		const ours = setSlotPresentation(start, 's2', { label: 'renamed' });
		const out = rebaseLayout(start, ours, theirs);
		expect(out.slots.map((slot) => slot && `${slot.id}:${slot.hostId}:${slot.label ?? ''}`)).toEqual(['s1:h1:', 's2:h9:']);
	});

	it('takes this screen\'s name for a pane it renamed, and the other screen\'s where it did not', () => {
		const ours = setSlotPresentation(start, 's1', { label: 'mine' });
		const theirs = setSlotPresentation(start, 's2', { label: 'theirs' });
		const out = rebaseLayout(start, ours, theirs);
		expect(out.slots.map((slot) => slot?.label)).toEqual(['mine', 'theirs']);
	});

	it('takes this screen\'s grid mode and click action where it changed them, the other screen\'s otherwise', () => {
		expect(rebaseLayout(start, { ...start, mode: 'split9' }, { ...start, clickAction: 'focus' })).toMatchObject({ mode: 'split9', clickAction: 'focus' });
		expect(rebaseLayout(start, start, { ...start, mode: 'tab' }).mode).toBe('tab');
	});

	it('merges host cards per host', () => {
		const base = { ...start, cards: { h1: { collapsed: false }, h2: { collapsed: false } } } as TerminalLayout;
		const ours = { ...base, cards: { ...base.cards, h1: { collapsed: true } } } as TerminalLayout;
		const theirs = { ...base, cards: { ...base.cards, h2: { collapsed: true } } } as TerminalLayout;
		expect(rebaseLayout(base, ours, theirs).cards).toEqual({ h1: { collapsed: true }, h2: { collapsed: true } });
	});

	it('changes nothing of the newer layout when this screen changed nothing', () => {
		const theirs = add(swapSlots(start, 0, 1), 'h2', 'new');
		const out = rebaseLayout(start, start, theirs);
		expect(sameArrangement(out, theirs)).toBe(true);
		out.slots.forEach((slot, index) => expect(slot).toBe(theirs.slots[index]));
	});
});

/** mulberry32: one seed, one sequence, so a failure prints the seed that reproduces it. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

const MODES: GridMode[] = ['tab', 'split2', 'split4', 'split9'];

function edit(layout: TerminalLayout, next: () => number, tag: string, count: number): TerminalLayout {
	let out = layout;
	for (let step = 0; step < count; step += 1) {
		const filled = out.slots.flatMap((slot, index) => (slot ? [index] : []));
		const roll = next();
		const any = (): number => Math.floor(next() * (out.slots.length + 2));
		if (roll < 0.3) out = add(out, `h${Math.floor(next() * 3)}`, `${tag}${step}`);
		else if (roll < 0.45 && filled.length) out = clearSlot(out, filled[Math.floor(next() * filled.length)]!);
		else if (roll < 0.6) out = swapSlots(out, any(), any());
		else if (roll < 0.65) out = removeSlot(out, any());
		else if (roll < 0.75 && filled.length) out = setSlotPresentation(out, out.slots[filled[0]!]!.id, { label: `${tag}${step}` });
		else if (roll < 0.8) out = { ...out, mode: MODES[Math.floor(next() * MODES.length)]! };
		else if (filled.length) out = { ...out, focusId: out.slots[filled[Math.floor(next() * filled.length)]!]!.id };
	}
	return out;
}

const panes = (layout: TerminalLayout): TerminalSlot[] => layout.slots.flatMap((slot) => (slot ? [slot] : []));
const target = (slot: TerminalSlot): string => `${slot.hostId}/${slot.kind}/${slot.session}`;

/** What must survive: every pane both kept, and every pane either added (by what it shows, ids may change). */
function expected(start: TerminalLayout, sides: TerminalLayout[]): string[] {
	const startIds = new Map(panes(start).map((slot) => [slot.id, target(slot)]));
	const kept = [...startIds].filter(([id, what]) => sides.every((side) => panes(side).some((slot) => slot.id === id && target(slot) === what)));
	const added = sides.flatMap((side) => panes(side).filter((slot) => startIds.get(slot.id) !== target(slot)).map(target));
	return [...kept.map(([, what]) => what), ...new Set(added)].sort();
}

describe('[TC-PDTERM-216] rebaseLayout: random edits on two and three screens lose no pane and show none twice', () => {
	it('ends with both screens equal, every kept and added pane once', () => {
		for (let seed = 1; seed <= 400; seed += 1) {
			const next = random(seed);
			const start = edit(layoutOf([]), next, 'z', 4);
			const a = edit(start, next, 'a', 1 + Math.floor(next() * 5));
			const b = edit(start, next, 'b', 1 + Math.floor(next() * 5));
			// A saves first; B's save is refused and B saves its edit on top; A, with nothing unsaved, takes it in.
			const server = rebaseLayout(start, b, a);
			const aShows = mergeRemoteLayout(a, server);
			const context = `seed ${seed}`;
			expect(sameArrangement(aShows, server), context).toBe(true);
			const shown = panes(server);
			expect(new Set(shown.map((slot) => slot.id)).size, context).toBe(shown.length);
			expect(shown.map(target).sort(), context).toEqual(expected(start, [a, b]));
		}
	});

	it('holds with a third screen saving on top of the second', () => {
		for (let seed = 1000; seed < 1300; seed += 1) {
			const next = random(seed);
			const start = edit(layoutOf([]), next, 'z', 4);
			const [a, b, c] = ['a', 'b', 'c'].map((tag) => edit(start, next, tag, 1 + Math.floor(next() * 4)));
			const second = rebaseLayout(start, b!, a!);
			const third = rebaseLayout(start, c!, second);
			const shown = panes(third);
			const context = `seed ${seed}`;
			expect(new Set(shown.map((slot) => slot.id)).size, context).toBe(shown.length);
			expect(shown.map(target).sort(), context).toEqual(expected(start, [a!, b!, c!]));
		}
	});
});
