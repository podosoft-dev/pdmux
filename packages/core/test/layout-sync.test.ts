import { describe, expect, it } from 'vitest';
import { defaultLayout, type TerminalLayout, type TerminalSlot } from '../src/terminal-grid.js';
import { mergeRemoteLayout, sameArrangement } from '../src/layout-sync.js';

const slot = (id: string, over: Partial<TerminalSlot> = {}): TerminalSlot => ({ id, hostId: 'h1', kind: 'attach', session: id, ...over });
const layout = (over: Partial<TerminalLayout>): TerminalLayout => ({ ...defaultLayout(), ...over });

describe('[TC-PDCORE-114] mergeRemoteLayout: the arrangement travels, the view state stays', () => {
	it('takes the grid, cells, cards and click action from the other screen', () => {
		const local = layout({ mode: 'split2', slots: [slot('a'), slot('b')], clickAction: 'zoom' });
		const remote = layout({
			mode: 'split4',
			slots: [slot('b'), slot('a', { label: 'build', tags: [{ name: 'ci', color: '#1d4ed8' }] }), null, slot('c')],
			cards: { h1: { order: 2 } },
			clickAction: 'focus',
		});
		const merged = mergeRemoteLayout(local, remote);
		expect(merged.mode).toBe('split4');
		expect(merged.slots).toEqual(remote.slots);
		expect(merged.cards).toEqual(remote.cards);
		expect(merged.clickAction).toBe('focus');
	});

	it('keeps this screen\'s focus, zoom, page, list and docks', () => {
		const local = layout({
			mode: 'split2',
			slots: [slot('a'), slot('b'), slot('c')],
			page: 1,
			focusId: 'c',
			zoomId: 'b',
			sidebarOpen: false,
			sidebarWidth: 410,
			dockOpen: true,
			dockWidth: 600,
			filesOpen: true,
			filesShare: 30,
			hostPanelOpen: true,
		});
		const remote = layout({
			mode: 'split2',
			slots: [slot('a'), slot('b'), slot('c'), slot('d')],
			focusId: 'a',
			zoomId: null,
			sidebarOpen: true,
			dockOpen: false,
			filesOpen: false,
		});
		const merged = mergeRemoteLayout(local, remote);
		expect(merged.slots).toHaveLength(4);
		expect({
			page: merged.page,
			focusId: merged.focusId,
			zoomId: merged.zoomId,
			sidebarOpen: merged.sidebarOpen,
			sidebarWidth: merged.sidebarWidth,
			dockOpen: merged.dockOpen,
			dockWidth: merged.dockWidth,
			filesOpen: merged.filesOpen,
			filesShare: merged.filesShare,
			hostPanelOpen: merged.hostPanelOpen,
		}).toEqual({ page: 1, focusId: 'c', zoomId: 'b', sidebarOpen: false, sidebarWidth: 410, dockOpen: true, dockWidth: 600, filesOpen: true, filesShare: 30, hostPanelOpen: true });
	});

	it('clears a focus or zoom on a pane the other screen removed, and pulls the page back', () => {
		const local = layout({ mode: 'tab', slots: [slot('a'), slot('b'), slot('c')], page: 2, focusId: 'c', zoomId: 'c' });
		const remote = layout({ mode: 'split4', slots: [slot('a'), slot('b')] });
		const merged = mergeRemoteLayout(local, remote);
		expect(merged.focusId).toBeNull();
		expect(merged.zoomId).toBeNull();
		expect(merged.page).toBe(0);
	});

	it('returns this screen\'s own object when only the view state differs', () => {
		const local = layout({ mode: 'split4', slots: [slot('a')], sidebarOpen: false, focusId: 'a' });
		const remote = layout({ mode: 'split4', slots: [slot('a')], sidebarOpen: true, focusId: null, dockOpen: true });
		expect(sameArrangement(local, remote)).toBe(true);
		expect(mergeRemoteLayout(local, remote)).toBe(local);
	});
});
