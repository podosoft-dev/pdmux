import { describe, expect, it } from "vitest";
import { revealOffset } from "../src/lib/workflows/canvas-view";

// The node panel narrows the canvas; the card being edited is panned into view by the least
// distance, and never zoomed.
describe("revealOffset", () => {
  const pane = { width: 600, height: 400 };
  const clear = { left: 80, top: 16, right: 16, bottom: 64 };

  it("leaves a card that is already in view where it is", () => {
    expect(revealOffset({ left: 200, top: 100, width: 224, height: 48 }, pane, clear)).toEqual({ x: 0, y: 0 });
  });

  it("moves a card hidden on the right just far enough to show it", () => {
    expect(revealOffset({ left: 500, top: 100, width: 224, height: 48 }, pane, clear)).toEqual({ x: 600 - 16 - 724, y: 0 });
  });

  it("moves a card under the bottom card up, and one under the tool card right", () => {
    expect(revealOffset({ left: 20, top: 380, width: 224, height: 48 }, pane, clear)).toEqual({ x: 60, y: 400 - 64 - 428 });
  });

  it("lines a card wider than the room up with the room's start", () => {
    expect(revealOffset({ left: 300, top: 100, width: 700, height: 48 }, pane, clear)).toEqual({ x: -220, y: 0 });
  });
});
