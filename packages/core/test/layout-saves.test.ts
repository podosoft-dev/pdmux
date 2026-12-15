import { describe, expect, it } from 'vitest';
import { LAYOUT_SAVES_MAX, layoutSaveLanded, readLayoutSaves, withLayoutSave } from '../src/layout-saves.js';

describe('[TC-PDWEB-407] the list of saves that landed on a layout row', () => {
	it('tells a landed save from one that did not, by page and revision', () => {
		const saves = withLayoutSave(withLayoutSave(null, 'p1', 5), 'p2', 6);
		expect(saves).toEqual({ from: null, list: [{ page: 'p1', on: 5 }, { page: 'p2', on: 6 }] });
		expect(layoutSaveLanded(saves, 'p1', 5)).toBe(true);
		expect(layoutSaveLanded(saves, 'p1', 6)).toBe(false);
		expect(layoutSaveLanded(saves, 'p2', 5)).toBe(false);
		// No list: no compared save landed since the server began keeping one.
		expect(layoutSaveLanded(null, 'p1', 5)).toBe(false);
	});

	it(`keeps the newest ${LAYOUT_SAVES_MAX} and does not answer for a save older than those`, () => {
		let saves = null as ReturnType<typeof withLayoutSave> | null;
		for (let on = 1; on <= LAYOUT_SAVES_MAX + 2; on += 1) saves = withLayoutSave(saves, `p${on}`, on);
		expect(saves!.list).toHaveLength(LAYOUT_SAVES_MAX);
		expect(saves!.from).toBe(3);
		expect(layoutSaveLanded(saves, 'p2', 2)).toBeNull();
		expect(layoutSaveLanded(saves, 'p3', 3)).toBe(true);
		expect(layoutSaveLanded(saves, 'x', 3)).toBe(false);
	});

	it('reads only a well-formed list from a stored payload', () => {
		expect(readLayoutSaves({ saves: { from: null, list: [{ page: 'p1', on: 5 }] } })).toEqual({ from: null, list: [{ page: 'p1', on: 5 }] });
		expect(readLayoutSaves({ saves: { from: 2, list: [] } })).toEqual({ from: 2, list: [] });
		for (const bad of [null, 'x', {}, { saves: [] }, { saves: { from: '1', list: [] } }, { saves: { from: null, list: [{ page: 1, on: 5 }] } }, { saves: { from: null, list: [{ page: 'p', on: 1.5 }] } }]) {
			expect(readLayoutSaves(bad)).toBeNull();
		}
	});
});
