import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import { assignSlot, defaultLayout, firstEmptyIndex, swapSlots, type TerminalLayout } from "@pdmux/core";
import { LAYOUT_SAVE_TRIES, createRevisionSaver } from "../src/lib/dashboard/layout-revision";
import { UNSAVED_LAYOUT_KEY, keepUnsavedLayout, takeUnsavedLayout } from "../src/lib/dashboard/layout-unsaved";

const start: TerminalLayout = {
  ...defaultLayout(),
  mode: "split4",
  slots: [{ id: "s1", hostId: "h1", kind: "attach", session: "one" }],
  focusId: "s1",
};
const addPane = (layout: TerminalLayout, session: string): TerminalLayout =>
  assignSlot(layout, firstEmptyIndex(layout), { hostId: "h2", kind: "attach", session });
const sessions = (layout: TerminalLayout): Array<string | null> => layout.slots.map((slot) => slot?.session ?? null);
const refused = (layout: TerminalLayout, revision: number): ApiError =>
  new ApiError("LAYOUT_REVISION_CHANGED", "saved elsewhere", 409, { revision, layout: { payload: layout, revision } });

/** A screen: what it shows, a server that stores on the right revision only, and a manual clock. */
function screen(server: { layout: TerminalLayout; revision: number }, options: { failWith?: () => unknown } = {}) {
  let shown = start;
  const timers: Array<() => void> = [];
  const saves: Array<{ layout: TerminalLayout; base: number | null }> = [];
  const save = vi.fn(async (_name: string, layout: TerminalLayout, base: number | null) => {
    saves.push({ layout, base });
    const failure = options.failWith?.();
    if (failure) throw failure;
    if (base !== null && base !== server.revision) throw refused(server.layout, server.revision);
    server.layout = layout;
    server.revision += 1;
    return { revision: server.revision };
  });
  const reread = vi.fn();
  const saver = createRevisionSaver({
    save,
    name: () => "default",
    current: () => shown,
    show: (next) => {
      shown = next;
    },
    remote: (payload) => payload as TerminalLayout,
    reread,
    schedule: (fn) => timers.push(fn),
    cancel: () => undefined,
  });
  saver.synced(start, 0);
  return {
    saver,
    saves,
    save,
    reread,
    shown: () => shown,
    edit(next: TerminalLayout) {
      shown = next;
      saver.queue(next);
    },
    tick: () => timers.splice(0).forEach((fn) => fn()),
  };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

describe("[TC-PDWEB-390] a refused layout save puts this screen's edit on top and saves again", () => {
  it("keeps the pane another screen added while this screen's focus change waited for its debounce", async () => {
    const server = { layout: start, revision: 0 };
    const a = screen(server);
    a.edit({ ...start, focusId: null, sidebarWidth: 250 });
    // Screen B adds a pane and saves first.
    server.layout = addPane(start, "two");
    server.revision = 1;
    a.tick();
    await settle();
    expect(a.saves.map((entry) => entry.base)).toEqual([0, 1]);
    expect(sessions(server.layout)).toEqual(["one", "two"]);
    expect(server.layout.sidebarWidth).toBe(250);
    expect(sessions(a.shown())).toEqual(["one", "two"]);
    expect(a.saver.pending()).toBe(false);
  });

  it(`stops after ${LAYOUT_SAVE_TRIES} refusals in a row and waits for the next read`, async () => {
    const server = { layout: start, revision: 0 };
    const a = screen(server);
    a.save.mockImplementation(async (_name, _layout, base) => {
      a.saves.push({ layout: _layout, base });
      server.revision += 1;
      throw refused(server.layout, server.revision);
    });
    a.edit(addPane(start, "mine"));
    a.tick();
    await settle();
    a.tick();
    await settle();
    expect(a.save).toHaveBeenCalledTimes(LAYOUT_SAVE_TRIES);
    expect(a.saver.pending()).toBe(true);
  });
});

describe("[TC-PDWEB-391] an edit made offline or left at page close is saved on top of the newer layout", () => {
  it("keeps a failed save's edit, does not retry on a timer, and saves it on top of the next read", async () => {
    const server = { layout: start, revision: 0 };
    let offline = true;
    const a = screen(server, { failWith: () => (offline ? new TypeError("Failed to fetch") : null) });
    a.edit(swapSlots(start, 0, 1));
    a.tick();
    await settle();
    a.tick();
    expect(a.save).toHaveBeenCalledTimes(1);
    expect(a.saver.pending()).toBe(true);
    // Meanwhile screen B added a pane; back online, the read finds it.
    offline = false;
    server.layout = addPane(start, "two");
    server.revision = 1;
    a.saver.rebase(server.layout, 1);
    await settle();
    // This screen moved its pane to the second cell; the other screen's new pane takes the first empty one.
    expect(sessions(server.layout)).toEqual(["two", "one"]);
  });

  it("keeps an unsaved edit at page close for the same person and layout only, once", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) };
    const record = { userId: "u1", name: "default", base: start, edit: addPane(start, "mine"), at: 1000 };
    keepUnsavedLayout(storage, record);
    expect(takeUnsavedLayout(storage, "u2", "default", 2000)).toBeNull();
    expect(data.has(UNSAVED_LAYOUT_KEY)).toBe(false);
    keepUnsavedLayout(storage, record);
    expect(takeUnsavedLayout(storage, "u1", "default", 2000)?.edit.slots).toHaveLength(2);
    expect(takeUnsavedLayout(storage, "u1", "default", 2000)).toBeNull();
    keepUnsavedLayout(storage, record);
    expect(takeUnsavedLayout(storage, "u1", "default", 1000 + 25 * 60 * 60 * 1000)).toBeNull();
  });
});

describe("[TC-PDWEB-392] a change notice while an edit is unsaved", () => {
  it("puts the edit on top at once and saves on the newer revision", async () => {
    const server = { layout: start, revision: 0 };
    const a = screen(server);
    a.edit(addPane(start, "mine"));
    server.layout = addPane(start, "theirs");
    server.revision = 1;
    a.saver.rebase(server.layout, 1);
    expect(sessions(a.shown())).toEqual(["one", "theirs", "mine"]);
    await settle();
    expect(a.saves.map((entry) => entry.base)).toEqual([1]);
    expect(sessions(server.layout)).toEqual(["one", "theirs", "mine"]);
  });

  it("lets a save on its way answer first, then reads again", async () => {
    const server = { layout: start, revision: 0 };
    const a = screen(server);
    a.edit(addPane(start, "mine"));
    a.tick();
    a.saver.rebase(addPane(start, "theirs"), 5);
    await settle();
    expect(a.save).toHaveBeenCalledTimes(1);
    expect(a.reread).toHaveBeenCalledTimes(1);
  });

  it("does not write when nothing is unsaved: two screens do not answer each other", async () => {
    const server = { layout: start, revision: 0 };
    const a = screen(server);
    a.saver.synced(addPane(start, "theirs"), 1);
    a.saver.flush();
    a.tick();
    await settle();
    expect(a.save).not.toHaveBeenCalled();
  });
});
