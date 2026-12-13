import { describe, expect, it } from 'vitest';
import { fitPaneTags } from '../src/pane-tags.js';

describe('[TC-NEW-A1] fitPaneTags keeps whole chips and folds the rest', () => {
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
