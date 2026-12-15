import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import { assignSlot, defaultLayout, firstEmptyIndex, swapSlots, type TerminalLayout } from "@pdmux/core";
import { LAYOUT_SAVE_TRIES, createRevisionSaver } from "../src/lib/dashboard/layout-revision";
import {
  UNSAVED_LAYOUT_PREFIX,
  UNSAVED_MAX_AGE_MS,
  UNSAVED_PER_PERSON_MAX,
  type UnsavedLayout,
  keepUnsavedLayout,
  settleUnsaved,
  takeUnsavedLayouts,
  unsavedKey,
} from "../src/lib/dashboard/layout-unsaved";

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

/** localStorage as a Map, with the key listing the real one has; `full` refuses writes until a removal. */
function memoryStorage(options: { blocked?: boolean; room?: number } = {}) {
  const data = new Map<string, string>();
  const reads: string[] = [];
  const guard = (): void => {
    if (options.blocked) throw new DOMException("denied", "SecurityError");
  };
  return {
    data,
    reads,
    get length(): number {
      guard();
      return data.size;
    },
    key: (index: number): string | null => {
      guard();
      return [...data.keys()][index] ?? null;
    },
    getItem: (key: string): string | null => {
      guard();
      reads.push(key);
      return data.get(key) ?? null;
    },
    setItem: (key: string, value: string): void => {
      guard();
      if (options.room !== undefined && data.size >= options.room) throw new DOMException("full", "QuotaExceededError");
      data.set(key, value);
    },
    removeItem: (key: string): void => {
      guard();
      data.delete(key);
    },
  };
}

const record = (over: Partial<UnsavedLayout>): UnsavedLayout => ({
  userId: "u1",
  name: "default",
  page: "p1",
  base: start,
  revision: 5,
  edit: addPane(start, "mine"),
  sent: true,
  at: 1000,
  ...over,
});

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
    const storage = memoryStorage();
    keepUnsavedLayout(storage, record({}));
    expect(takeUnsavedLayouts(storage, "u2", "default", 2000)).toEqual([]);
    expect(takeUnsavedLayouts(storage, "u1", "other", 2000)).toEqual([]);
    expect(takeUnsavedLayouts(storage, "u1", "default", 2000).map((kept) => kept.edit.slots.length)).toEqual([2]);
    expect(takeUnsavedLayouts(storage, "u1", "default", 2000)).toEqual([]);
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

describe("[TC-PDUI-110] saving the layout", () => {
  it("coalesces a burst into one write and skips a no-op", async () => {
    const a = screen({ layout: start, revision: 0 });
    // A splitter drag emits a layout per pointer move.
    a.edit({ ...start, sidebarWidth: 301 });
    a.edit({ ...start, sidebarWidth: 302 });
    a.edit({ ...start, sidebarWidth: 303 });
    a.tick();
    await settle();
    expect(a.saves.map((entry) => entry.layout.sidebarWidth)).toEqual([303]);
    // Paging back and forth returns a layout the server already has.
    a.edit({ ...start, sidebarWidth: 303 });
    a.tick();
    await settle();
    expect(a.saves).toHaveLength(1);
  });

  it("saves an identical layout again after a failed write", async () => {
    let fail = true;
    const a = screen({ layout: start, revision: 0 }, { failWith: () => (fail ? new Error("offline") : undefined) });
    a.edit({ ...start, sidebarWidth: 320 });
    a.tick();
    await settle();
    fail = false;
    a.edit({ ...start, sidebarWidth: 320 });
    a.tick();
    await settle();
    expect(a.saves).toHaveLength(2);
  });

  it("writes nothing more once disposed", () => {
    const a = screen({ layout: start, revision: 0 });
    a.saver.dispose();
    a.edit(addPane(start, "late"));
    a.saver.flush();
    a.tick();
    expect(a.saves).toHaveLength(0);
  });
});

describe("[TC-PDWEB-400] an edit kept at page close or after a layout switch is settled on the next load", () => {
  const server = (layout: TerminalLayout): TerminalLayout => JSON.parse(JSON.stringify(layout)) as TerminalLayout;

  it("does nothing for a save that landed, and puts one that did not on top", () => {
    const kept = record({});
    // Not sent (a save was still on its way), or the server is still on that revision: it did not land.
    expect(settleUnsaved({ ...kept, sent: false }, server(kept.edit), 6)).toBe("apply");
    // A refusal the page saw: not landed, however many writes followed.
    expect(settleUnsaved({ ...kept, refused: true }, server(kept.edit), 6)).toBe("apply");
    expect(settleUnsaved({ ...kept, refused: true }, server(start), 9)).toBe("apply");
    expect(settleUnsaved(kept, server(start), 5)).toBe("apply");
    // One on, showing the edit: it landed.
    expect(settleUnsaved(kept, server(kept.edit), 6)).toBe("landed");
    // One on with another arrangement: another write took that revision and this save was refused.
    expect(settleUnsaved(kept, addPane(start, "theirs"), 6)).toBe("apply");
  });

  it("does not open again a pane another screen closed after the save landed", () => {
    const kept = record({});
    const mine = kept.edit.slots.findIndex((slot) => slot?.session === "mine");
    const closed = { ...kept.edit, slots: kept.edit.slots.map((slot, at) => (at === mine ? null : slot)) };
    expect(settleUnsaved(kept, closed, 7)).toBe("landed");
  });

  it("keeps a save refused twice after the screen moved to another layout, and one that failed", async () => {
    const kept: unknown[] = [];
    const serverState = { layout: start, revision: 0 };
    let shown = start;
    let name = "default";
    const saves: Array<{ name: string; base: number | null }> = [];
    let refuseAll = true;
    const saver = createRevisionSaver({
      save: async (to, layout, base) => {
        saves.push({ name: to, base });
        if (refuseAll) throw refused(addPane(start, `other-${saves.length}`), 10 + saves.length);
        serverState.layout = layout;
        return { revision: ++serverState.revision };
      },
      name: () => name,
      current: () => shown,
      show: (next) => {
        shown = next;
      },
      remote: (payload) => payload as TerminalLayout,
      keep: (entry) => kept.push(entry),
      schedule: () => 0,
      cancel: () => undefined,
    });
    saver.synced(start, 0);
    shown = addPane(start, "mine");
    saver.queue(shown);
    expect(saver.flush()).toBe(true);
    // Switch while the save is on its way.
    saver.reset();
    name = "desk";
    shown = start;
    await settle();
    expect(saves.map((entry) => entry.name)).toEqual(["default", "default"]);
    expect(kept).toHaveLength(1);
    const entry = kept[0] as { name: string; edit: TerminalLayout; revision: number; sent: boolean };
    expect(entry).toMatchObject({ name: "default", revision: 11, sent: false, refused: true });
    expect(sessions(entry.edit)).toEqual(["one", "other-1", "mine"]);
  });

  it("tells whether the save of what the screen shows left on flush", async () => {
    const a = screen({ layout: start, revision: 0 });
    a.edit(addPane(start, "first"));
    expect(a.saver.flush()).toBe(true);
    a.edit(addPane(a.shown(), "second"));
    // The first save is still on its way: the second edit waits for it.
    expect(a.saver.flush()).toBe(false);
    await settle();
  });
});

describe("[TC-PDWEB-401] kept edits are per person, layout and page, and storage problems cost no error", () => {
  it("keeps both edits of two tabs closing together, oldest first, and takes each once", () => {
    const storage = memoryStorage();
    keepUnsavedLayout(storage, record({ page: "tab-b", at: 2000, edit: addPane(start, "b") }));
    keepUnsavedLayout(storage, record({ page: "tab-a", at: 1500, edit: addPane(start, "a") }));
    const taken = takeUnsavedLayouts(storage, "u1", "default", 3000);
    expect(taken.map((entry) => entry.page)).toEqual(["tab-a", "tab-b"]);
    expect(takeUnsavedLayouts(storage, "u1", "default", 3000)).toEqual([]);
  });

  it("neither reads nor deletes another person's record, also an old one", () => {
    const storage = memoryStorage();
    keepUnsavedLayout(storage, record({ userId: "u2", at: 0 }));
    const theirs = unsavedKey("u2", "default", "p1");
    keepUnsavedLayout(storage, record({ at: UNSAVED_MAX_AGE_MS * 3 }));
    takeUnsavedLayouts(storage, "u1", "default", UNSAVED_MAX_AGE_MS * 3);
    expect(storage.data.has(theirs)).toBe(true);
    expect(storage.reads.filter((key) => key === theirs)).toEqual([]);
  });

  it("drops this person's records older than a day and keeps at most a fixed number", () => {
    const storage = memoryStorage();
    storage.data.set("pdmux.layout.unsaved.v1", "{}");
    keepUnsavedLayout(storage, record({ name: "old", at: 0 }));
    for (let i = 0; i < UNSAVED_PER_PERSON_MAX + 3; i += 1) keepUnsavedLayout(storage, record({ page: `p${i}`, at: UNSAVED_MAX_AGE_MS + i }));
    const mine = [...storage.data.keys()].filter((key) => key.startsWith(UNSAVED_LAYOUT_PREFIX));
    expect(mine).toHaveLength(UNSAVED_PER_PERSON_MAX);
    expect(storage.data.has("pdmux.layout.unsaved.v1")).toBe(false);
    expect(takeUnsavedLayouts(storage, "u1", "old", UNSAVED_MAX_AGE_MS * 2)).toEqual([]);
    expect(takeUnsavedLayouts(storage, "u1", "default", UNSAVED_MAX_AGE_MS + 20).map((entry) => entry.page)).toEqual(
      Array.from({ length: UNSAVED_PER_PERSON_MAX }, (_, i) => `p${i + 3}`),
    );
  });

  it("costs no error when storage is blocked or full, and a full one keeps the newest", () => {
    const blocked = memoryStorage({ blocked: true });
    expect(() => keepUnsavedLayout(blocked, record({}))).not.toThrow();
    expect(takeUnsavedLayouts(blocked, "u1", "default", 2000)).toEqual([]);
    const full = memoryStorage({ room: 2 });
    full.data.set("other-app", "x");
    keepUnsavedLayout(full, record({ page: "p1" }));
    expect(() => keepUnsavedLayout(full, record({ page: "p2", at: 1100 }))).not.toThrow();
    expect(full.data.has("other-app")).toBe(true);
    expect(takeUnsavedLayouts(full, "u1", "default", 2000).map((entry) => entry.page)).toEqual(["p2"]);
  });
});

describe("[TC-PDWEB-406] a layout switch while a save is on its way keeps the next layout's revision", () => {
  const lay = (...names: string[]): TerminalLayout => ({
    ...defaultLayout(),
    mode: "split4",
    slots: names.map((session, at) => ({ id: `p${at + 1}`, hostId: "h1", kind: "attach" as const, session })),
    focusId: null,
  });

  /** Two layouts on a server that compares revisions; the first save waits until `release`. */
  function rig() {
    let shown = lay("a");
    let name = "one";
    const rows: Record<string, { layout: TerminalLayout; revision: number }> = { one: { layout: lay("a"), revision: 1 }, two: { layout: lay("b"), revision: 7 } };
    const calls: Array<{ name: string; base: number | null }> = [];
    let release: () => void = () => undefined;
    let hold = false;
    const timers: Array<() => void> = [];
    const reread = vi.fn();
    const saver = createRevisionSaver({
      save: async (target, layout, base) => {
        calls.push({ name: target, base });
        if (hold) {
          hold = false;
          await new Promise<void>((resolve) => (release = resolve));
        }
        const row = rows[target]!;
        if (base !== null && base !== row.revision) throw refused(row.layout, row.revision);
        row.layout = layout;
        row.revision += 1;
        return { revision: row.revision };
      },
      name: () => name,
      current: () => shown,
      show: (next) => (shown = next),
      remote: (payload) => payload as TerminalLayout,
      reread,
      schedule: (fn) => timers.push(fn),
      cancel: () => undefined,
    });
    saver.synced(shown, 1);
    const edit = (next: TerminalLayout): void => {
      shown = next;
      saver.queue(next);
    };
    /** `switchLayout`: flush, the read answers before the PUT does, `showLayout` resets and takes "two" in. */
    const switchBeforeAnswer = async (): Promise<void> => {
      edit({ ...shown, mode: "split2" });
      hold = true;
      saver.flush();
      saver.reset();
      name = "two";
      shown = rows.two!.layout;
      saver.synced(rows.two!.layout, 7);
      release();
      await settle();
    };
    return { saver, rows, calls, reread, edit, switchBeforeAnswer, shown: () => shown, tick: () => timers.splice(0).forEach((fn) => fn()) };
  }

  it("names the next layout's revision on its next save", async () => {
    const r = rig();
    await r.switchBeforeAnswer();
    r.edit({ ...r.shown(), mode: "split2" });
    r.saver.flush();
    await settle();
    expect(r.calls[1]).toEqual({ name: "two", base: 7 });
  });

  it("keeps the pane another screen added to the next layout while this screen's edit waited", async () => {
    const r = rig();
    await r.switchBeforeAnswer();
    r.edit({ ...r.shown(), mode: "split2" });
    r.rows.two = { layout: lay("b", "c"), revision: 8 };
    r.saver.rebase(r.rows.two.layout, 8);
    await settle();
    expect(sessions(r.rows.two.layout)).toContain("c");
    expect(r.rows.two.layout.mode).toBe("split2");
  });

  it("does not store a save with no base: it reads first, and the server's panes stay", async () => {
    const r = rig();
    r.saver.reset();
    r.edit({ ...r.shown(), mode: "split2" });
    r.tick();
    expect(r.calls).toHaveLength(0);
    expect(r.reread).toHaveBeenCalledTimes(1);
    r.rows.one = { layout: lay("a", "c"), revision: 3 };
    r.saver.rebase(r.rows.one.layout, 3);
    await settle();
    expect(sessions(r.shown())).toEqual(["a", "c"]);
    r.edit({ ...r.shown(), mode: "split2" });
    r.saver.flush();
    await settle();
    expect(r.calls).toEqual([{ name: "one", base: 3 }]);
    expect(sessions(r.rows.one!.layout)).toEqual(["a", "c"]);
  });
});

describe("[TC-PDWEB-407] a rename or a default change moves the revision, and a kept edit is still settled right", () => {
  // Kept at close: page "p1" sent its edit on revision 5. The row's payload lists the saves that
  // landed on it (`saves`), and a rename or a default change moves the revision without one.
  const stored = (layout: TerminalLayout, list: Array<{ page: string; on: number }> | null, from: number | null = null): Record<string, unknown> =>
    list ? { ...layout, saves: { from, list } } : { ...layout };

  it("puts on top an edit whose save never arrived, after a rename and a default change", () => {
    const kept = record({});
    // 6 is the rename, 7 the default change: no save landed on the row.
    expect(settleUnsaved(kept, start, 7, stored(start, null))).toBe("apply");
  });

  it("puts on top an edit refused unseen, when the one other write after it was a rename", () => {
    const kept = record({});
    const theirs = addPane(start, "theirs");
    expect(settleUnsaved(kept, theirs, 7, stored(theirs, [{ page: "p2", on: 5 }]))).toBe("apply");
  });

  it("does nothing for a save that landed, followed by a rename, or by another screen closing its pane", () => {
    const kept = record({});
    expect(settleUnsaved(kept, kept.edit, 7, stored(kept.edit, [{ page: "p1", on: 5 }]))).toBe("landed");
    expect(settleUnsaved(kept, start, 7, stored(start, [{ page: "p1", on: 5 }, { page: "p2", on: 6 }]))).toBe("landed");
  });

  it("counts revisions as before when the list no longer reaches back to the save", () => {
    const kept = record({});
    expect(settleUnsaved(kept, start, 30, stored(start, [{ page: "p2", on: 29 }], 20))).toBe("landed");
    expect(settleUnsaved(kept, start, 6, stored(start, [{ page: "p2", on: 29 }], 20))).toBe("apply");
  });
});

describe("[TC-PDWEB-410] a save refused or failed after the dashboard was left keeps its edit", () => {
  for (const failure of ["refused", "offline"] as const) {
    it(`keeps the edit of a save ${failure === "refused" ? "refused" : "not answered"} after dispose`, async () => {
      let shown = start;
      const theirs = addPane(start, "theirs");
      const kept: Array<{ edit: TerminalLayout; sent: boolean; refused?: boolean }> = [];
      const save = vi.fn(async (_name: string, _layout: TerminalLayout, base: number | null) => {
        if (failure === "offline") throw new TypeError("Failed to fetch");
        if (base === 0) throw refused(theirs, 1);
        return { revision: 2 };
      });
      const saver = createRevisionSaver({
        save,
        name: () => "default",
        current: () => shown,
        show: (next) => (shown = next),
        remote: (payload) => payload as TerminalLayout,
        keep: (record) => kept.push(record),
        schedule: () => 0,
        cancel: () => undefined,
      });
      saver.synced(start, 0);
      shown = addPane(start, "mine");
      saver.queue(shown);
      saver.flush();
      saver.dispose();
      await settle();
      expect(kept).toHaveLength(1);
      const names = sessions(kept[0]!.edit).filter((name) => name !== null).sort();
      expect(names).toEqual(failure === "refused" ? ["mine", "one", "theirs"] : ["mine", "one"]);
      expect(kept[0]).toMatchObject(failure === "refused" ? { sent: false, refused: true } : { sent: true });
    });
  }
});
