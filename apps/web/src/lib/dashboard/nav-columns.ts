/**
 * How many columns the shell's main menu takes (TC-PDWEB-069): two when every label fits whole,
 * one only when one cannot.
 *
 * ⚠ THE LABELS DECIDE, NOT A FIXED WIDTH (2026-12-10, the fifth sidebar review). A container query
 * at 17rem kept a 235px Korean column in one column of six rows, although its widest pair needed
 * 182px of a 216px menu. The cutoff had been sized for English "Workflows" with a "99+" count
 * beside it, and the count no longer takes row width (it sits on the icon).
 *
 * The grid flows by row, so entry `i` lands in column `i % 2`, and each column is as wide as its
 * widest entry (`minmax(max-content, 1fr)`). Two columns fit when those two widths and the gap
 * between them fit the menu; nothing is cut and nothing overflows.
 */
export type NavColumns = 1 | 2;

/**
 * `needs` are the entries' whole widths in menu order (padding, icon, gap, the untruncated label),
 * `width` the menu's, `gap` the grid's column gap. An unmeasured menu (`width` 0) keeps two, the
 * first paint for every width people use.
 */
export function navColumns(needs: readonly number[], width: number, gap: number): NavColumns {
  if (needs.length < 2) return 1;
  if (width <= 0) return 2;
  let left = 0;
  let right = 0;
  needs.forEach((need, index) => {
    if (index % 2 === 0) left = Math.max(left, need);
    else right = Math.max(right, need);
  });
  return left + gap + right <= width ? 2 : 1;
}
