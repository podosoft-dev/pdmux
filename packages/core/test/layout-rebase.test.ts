import { describe, expect, it } from 'vitest';
import { rebaseLayout } from '../src/layout-rebase.js';
import { mergeRemoteLayout, sameArrangement } from '../src/layout-sync.js';
import {
	adoptNativeSession,
	assignSlot,
	clearSlot,
	defaultLayout,
	firstEmptyIndex,
	normalizeLayout,
	removeSlot,
	renameSlotSessions,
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

const shellAt = (layout: TerminalLayout, hostId = 'h1'): TerminalLayout => assignSlot(layout, firstEmptyIndex(layout), { hostId, kind: 'shell', session: null });
const live = (layout: TerminalLayout): TerminalSlot[] => layout.slots.filter((slot): slot is TerminalSlot => Boolean(slot));

describe('[TC-PDTERM-217] rebaseLayout: panes with no identity of their own opened on two screens at once', () => {
	it('keeps both shells when two screens open a new shell at the same moment', () => {
		const base = layoutOf([pane('s1')]);
		const a = shellAt(base);
		const b = shellAt(base);
		// Both got `s2` from nextSlotId and the same target: only the birth tells them apart.
		expect(live(a)[1]!.id).toBe(live(b)[1]!.id);
		const merged = rebaseLayout(base, b, a);
		expect(live(merged)).toHaveLength(3);
		expect(new Set(live(merged).map((slot) => slot.id)).size).toBe(3);
		// The other screen then takes the result in: still three, its own shell untouched.
		expect(rebaseLayout(base, a, merged).slots.filter(Boolean)).toHaveLength(3);
	});

	it('keeps both when two screens start a new session under the same suggested name', () => {
		const base = layoutOf([pane('s1')]);
		const target = { hostId: 'h1', kind: 'new' as const, session: 'w2', backend: 'native' as const };
		const a = assignSlot(base, 1, target);
		const b = assignSlot(base, 1, target);
		expect(live(rebaseLayout(base, b, a))).toHaveLength(3);
	});

	it('still shows a pane on an existing session once when both opened it', () => {
		const base = layoutOf([pane('s1')]);
		const target = { hostId: 'h1', kind: 'attach' as const, session: 'main' };
		const a = assignSlot(base, 1, target);
		const b = assignSlot(base, 1, target);
		expect(live(rebaseLayout(base, b, a))).toHaveLength(2);
	});

	it('mints a birth only for a pane with no identity of its own, and a stored layout keeps it', () => {
		const base = layoutOf([]);
		expect(live(shellAt(base))[0]!.born).toMatch(/^[0-9a-f]{16}$/);
		expect(live(assignSlot(base, 0, { hostId: 'h1', kind: 'attach', session: 'main' }))[0]!.born).toBeUndefined();
		const stored = JSON.parse(JSON.stringify(shellAt(base))) as TerminalLayout;
		expect(normalizeLayout(stored, [], { fleetKnown: false }).slots[0]).toEqual(stored.slots[0]);
	});
});

describe('[TC-PDTERM-218] rebaseLayout: a pane both screens got from one saved layout stays one', () => {
	it('shows one shell when the save of it landed before this screen read the layout again', () => {
		const base = layoutOf([pane('s1')]);
		const ours = shellAt(base);
		// The save reached the server, its answer did not reach this screen: the server's layout is ours.
		const theirs = JSON.parse(JSON.stringify(ours)) as TerminalLayout;
		const merged = rebaseLayout(base, ours, theirs);
		expect(live(merged)).toHaveLength(2);
		expect(live(merged).map((slot) => slot.id)).toEqual(['s1', 's2']);
	});

	it('keeps a shell from the saved layout as one pane when another screen opened a second one', () => {
		const saved = shellAt(layoutOf([pane('s1')]));
		const ours = { ...saved, focusId: 's2' };
		const theirs = shellAt(saved);
		expect(live(rebaseLayout(saved, ours, theirs)).map((slot) => slot.id)).toEqual(['s1', 's2', 's3']);
	});
});

describe('[TC-PDTERM-215] rebaseLayout: a change made on one screen alone survives, field by field', () => {
	const tag = { name: 'ops', color: '#e11d48', textColor: '#fde047' };
	const native: TerminalSlot = { id: 's1', hostId: 'h1', kind: 'attach', session: 'work', backend: 'native', sessionId: 'u1', intent: 'attach', label: 'api', tags: [tag] };
	const tmux: TerminalSlot = { id: 's2', hostId: 'h1', kind: 'attach', session: 'legacy', backend: 'tmux', tmuxId: '$1', label: 'old' };
	const making: TerminalSlot = { id: 's3', hostId: 'h1', kind: 'new', session: 'fresh', backend: 'native', born: '0123456789abcdef' };
	const start = layoutOf([native, tmux, making], { mode: 'split2', focusId: 's1', cards: { h1: { collapsed: false } } } as Partial<TerminalLayout>);
	const patch = (id: string, change: (slot: TerminalSlot) => TerminalSlot) => (layout: TerminalLayout): TerminalLayout => ({
		...layout,
		slots: layout.slots.map((slot) => (slot?.id === id ? change(slot) : slot)),
	});
	const relabel = (id: string, label: string) => patch(id, (slot) => ({ ...slot, label }));

	it('keeps the phone\'s tag colour when the desktop saved the session rename first (the reported case)', () => {
		// The phone renamed the session and then recoloured the tag; the desktop followed the rename
		// and saved before the phone's debounce ended, so the phone put its edit on top of that.
		const renamed = renameSlotSessions(start, 'h1', { sessionId: 'u1' }, 'mobile-work');
		const phone = setSlotPresentation(renamed, 's1', { label: 'api', tags: [{ name: 'ops', color: '#ffffff' }] });
		const out = rebaseLayout(start, phone, renamed);
		expect(out.slots.filter((slot) => slot?.sessionId === 'u1')).toHaveLength(1);
		expect(out.slots[0]).toMatchObject({ session: 'mobile-work', label: 'api', tags: [{ name: 'ops', color: '#ffffff' }] });
		expect(out.slots[0]!.tags![0]!.textColor).toBeUndefined();
	});

	// Every field a pane carries. \`satisfies\` fails the type check when a field is added and not listed here.
	const paneFields = {
		id: 'identity: the cell entry itself',
		hostId: 'identity: a pane never moves to another host',
		kind: 'a session being made becomes attached (row "session made")',
		session: 'renamed (rows "native rename", "tmux rename")',
		backend: 'a tmux pane reopened as native (row "tmux reopened native")',
		sessionId: 'rows "session made", "tmux reopened native"',
		tmuxId: 'row "tmux reopened native" drops it',
		intent: 'row "session made"',
		born: 'kept through "session made"',
		label: 'row "label"',
		tags: 'rows "tag colour", "tag text colour", "tag added"',
	} satisfies Record<keyof TerminalSlot, string>;
	void paneFields;

	// One screen makes \`change\`; the other makes \`other\` on the same pane at the same time. Both survive,
	// whichever screen saved first: the result is both edits applied one after the other.
	const paneCases: Array<{ name: string; change: (layout: TerminalLayout) => TerminalLayout; other: (layout: TerminalLayout) => TerminalLayout }> = [
		{ name: 'label', change: relabel('s1', 'payments'), other: patch('s1', (slot) => ({ ...slot, tags: [{ ...tag, color: '#ffffff' }] })) },
		{ name: 'tag colour', change: patch('s1', (slot) => ({ ...slot, tags: [{ ...tag, color: '#ffffff' }] })), other: relabel('s1', 'payments') },
		{ name: 'tag text colour', change: patch('s1', (slot) => ({ ...slot, tags: [{ name: 'ops', color: '#e11d48' }] })), other: relabel('s1', 'payments') },
		{ name: 'tag added', change: patch('s1', (slot) => ({ ...slot, tags: [tag, { name: 'db', color: '#2563eb' }] })), other: relabel('s1', 'payments') },
		{ name: 'native rename', change: (layout) => renameSlotSessions(layout, 'h1', { sessionId: 'u1' }, 'renamed'), other: relabel('s1', 'payments') },
		{ name: 'tmux rename', change: (layout) => renameSlotSessions(layout, 'h1', { tmuxId: '$1' }, 'legacy-renamed'), other: relabel('s2', 'newer') },
		{ name: 'tmux reopened native', change: (layout) => adoptNativeSession(layout, 's2', 'u2'), other: relabel('s2', 'newer') },
		{ name: 'session made', change: (layout) => adoptNativeSession(layout, 's3', 'u3'), other: relabel('s3', 'fresh one') },
		{ name: 'moved', change: (layout) => swapSlots(layout, 0, 3), other: relabel('s1', 'payments') },
	];
	const shown = (layout: TerminalLayout): unknown[] => layout.slots.map((slot) => (slot ? { ...slot } : null));

	for (const { name, change, other } of paneCases) {
		it(`pane ${name}: survives when this screen made it and when the other screen did`, () => {
			const both = other(change(start));
			expect(shown(rebaseLayout(start, change(start), other(start)))).toEqual(shown(both));
			expect(shown(rebaseLayout(start, other(start), change(start)))).toEqual(shown(both));
		});
	}

	// Every field a layout carries: shared ones merge, this screen's view state stays this screen's.
	const SHARED = 'shared: the change of either screen survives';
	const VIEW = 'this screen\'s view state: this screen\'s value stays (mergeRemoteLayout keeps it the same way)';
	const layoutFields = {
		mode: SHARED,
		slots: 'the pane rows above',
		cards: SHARED,
		clickAction: SHARED,
		page: VIEW,
		zoomId: VIEW,
		focusId: VIEW,
		sidebarOpen: VIEW,
		sidebarWidth: VIEW,
		hostPanelOpen: VIEW,
		dockOpen: VIEW,
		dockWidth: VIEW,
		filesOpen: VIEW,
		filesShare: VIEW,
		filesTarget: VIEW,
		chatOpen: VIEW,
		chatPin: VIEW,
		dockRefsHidden: VIEW,
		dockDetailHeight: VIEW,
		dockTarget: VIEW,
	} satisfies Record<keyof TerminalLayout, string>;
	const changed: { [K in keyof TerminalLayout]?: TerminalLayout[K] } = {
		mode: 'split9',
		cards: { h1: { collapsed: true } } as TerminalLayout['cards'],
		clickAction: start.clickAction === 'focus' ? 'zoom' : 'focus',
		page: 1,
		zoomId: 's2',
		focusId: 's2',
		sidebarOpen: !start.sidebarOpen,
		sidebarWidth: start.sidebarWidth + 40,
		hostPanelOpen: !start.hostPanelOpen,
		dockOpen: !start.dockOpen,
		dockWidth: start.dockWidth + 40,
		filesOpen: !start.filesOpen,
		filesShare: start.filesShare === 0.5 ? 0.4 : 0.5,
		filesTarget: { hostId: 'h1', path: '/srv' },
		chatOpen: !start.chatOpen,
		chatPin: { hostId: 'h1', backend: 'tmux', sessionKey: '$1', name: 'work' },
		dockRefsHidden: !start.dockRefsHidden,
		dockDetailHeight: 240,
		dockTarget: { hostId: 'h1', repo: 'r1' },
	};
	for (const [field, rule] of Object.entries(layoutFields) as Array<[keyof TerminalLayout, string]>) {
		if (field === 'slots') continue;
		it(`layout ${field} (${rule.split(':')[0]})`, () => {
			const value = changed[field];
			expect(value).toBeDefined();
			expect(JSON.stringify(value)).not.toBe(JSON.stringify(start[field]));
			const mine = { ...start, [field]: value } as TerminalLayout;
			const otherPane = relabel('s2', 'newer')(start);
			const ours = rebaseLayout(start, mine, otherPane);
			expect(ours[field]).toEqual(value);
			expect(ours.slots[1]?.label).toBe('newer');
			const theirs = rebaseLayout(start, relabel('s2', 'newer')(start), mine);
			expect(theirs[field]).toEqual(rule === SHARED ? value : start[field]);
			expect(theirs.slots[1]?.label).toBe('newer');
		});
	}
});
