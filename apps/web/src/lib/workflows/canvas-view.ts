/**
 * How far to pan the canvas so one card is in view, decided without the canvas library.
 *
 * The node panel narrows the canvas (beside it on a wide screen, under it on a phone), and
 * the card being edited must stay visible. The least move wins: a card already inside the
 * clear area does not move at all, and the zoom is never changed — a person who zoomed in
 * to read keeps reading at that size.
 */
export type Box = { left: number; top: number; width: number; height: number };
export type Insets = { left: number; top: number; right: number; bottom: number };

function axis(start: number, size: number, low: number, high: number): number {
  // Larger than the room: line its start up with the room's start.
  if (size > high - low) return low - start;
  if (start < low) return low - start;
  if (start + size > high) return high - (start + size);
  return 0;
}

/** The shift, in screen pixels, that brings `card` (relative to the pane) inside `pane` less `clear`. */
export function revealOffset(card: Box, pane: { width: number; height: number }, clear: Insets): { x: number; y: number } {
  return {
    x: axis(card.left, card.width, clear.left, pane.width - clear.right),
    y: axis(card.top, card.height, clear.top, pane.height - clear.bottom),
  };
}
