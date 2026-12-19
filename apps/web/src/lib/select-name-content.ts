/**
 * The class for a `Select.Content` that lists names somebody typed.
 *
 * ⚠ THE CAP MUST NOT BE BELOW THE TRIGGER. The list's viewport is as wide as the trigger
 * (`min-w-(--bits-select-anchor-width)`), so a cap of 24rem on a trigger of 30rem leaves
 * the viewport wider than its box and clips the right 6rem of every name. The cap is
 * 24rem or the trigger, whichever is wider, and never past the screen.
 */
export const SELECT_NAME_CONTENT =
  "max-w-[min(max(24rem,var(--bits-select-anchor-width)),var(--bits-select-content-available-width))]";
