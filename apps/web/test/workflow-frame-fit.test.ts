import { describe, expect, it } from "vitest";
import { headFitter } from "../src/lib/workflows/frame-fit";

/**
 * A head as the browser has it: the level drawn changes only when the pending draw is flushed, and whether the name
 * is cut is read from what is drawn now and the head's width now. `need` is the width each level needs for the name
 * to show whole.
 */
function head(width: number, need: readonly number[]) {
  const state = { width, wanted: 0, drawn: 0, sets: [] as number[] };
  const fitter = headFitter({
    set: (level) => {
      state.wanted = level;
      state.sets.push(level);
    },
    overflows: () => state.width < (need[state.drawn] ?? 0),
    flush: async () => {
      await Promise.resolve();
      state.drawn = state.wanted;
    },
  });
  return { state, settle: fitter };
}

// The name shows whole at 300px with everything, 240px with the word folded, 200px with the count shortened too.
const NEED = [300, 240, 200];

describe("[TC-PDFLOW-346] a repeat frame's head settles at the right fold when two settles run at once", () => {
  it("[TC-PDFLOW-346] the first draw and a resize together fold the word only, where that is enough", async () => {
    const { state, settle } = head(250, NEED);
    await Promise.all([settle(), settle()]);
    expect(state.drawn).toBe(1);
  });

  it("[TC-PDFLOW-346] a resize to a wide head while a settle runs ends with nothing folded", async () => {
    const { state, settle } = head(220, NEED);
    const first = settle();
    await Promise.resolve();
    await Promise.resolve();
    state.width = 400;
    await Promise.all([first, settle()]);
    expect(state.drawn).toBe(0);
  });

  it("[TC-PDFLOW-346] folds no further than the count, however narrow", async () => {
    const { state, settle } = head(100, NEED);
    await settle();
    expect(state.drawn).toBe(2);
  });
});
