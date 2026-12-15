import { afterEach, describe, expect, it, vi } from "vitest";
import { assignSlot, firstEmptyIndex, type TerminalLayout } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import type { HostView, PrefsView } from "../src/lib/dashboard/types";

const read = vi.fn();
const putLayout = vi.fn();
const createLayout = vi.fn();
vi.mock("../src/lib/dashboard/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/dashboard/api")>();
  return {
    ...actual,
    prefsApi: { ...actual.prefsApi, read: () => read(), putLayout: (...args: unknown[]) => putLayout(...args), createLayout: (...args: unknown[]) => createLayout(...args) },
  };
});

const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");
const { UNSAVED_LAYOUT_PREFIX, unsavedKey } = await import("../src/lib/dashboard/layout-unsaved");

/**
 * The wiring of the revision saver into the shell (2026-12-15): the record a closing page keeps,
 * what the next load does with it, a change notice while an edit is unsaved, and the save before
 * a switch. The pieces have their own tests; these fail when the shell stops calling them.
 */

const H1 = { id: "h1", label: "build-box", online: true, enabled: true } as unknown as HostView;
const ONE = { id: "s1", hostId: "h1", kind: "attach", session: "one" };
const payload = (slots: unknown[]): Record<string, unknown> => ({ mode: "split4", page: 0, slots, focusId: null, zoomId: null });
const prefsWith = (slots: unknown[], revision: number, extra: PrefsView["layouts"] = []): PrefsView =>
  ({ layouts: [{ name: "default", isDefault: true, payload: payload(slots), updatedAt: "", revision }, ...extra], hostPrefs: {} }) as unknown as PrefsView;

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    get length(): number {
      return data.size;
    },
    key: (index: number): string | null => [...data.keys()][index] ?? null,
    getItem: (key: string): string | null => data.get(key) ?? null,
    setItem: (key: string, value: string): void => void data.set(key, value),
    removeItem: (key: string): void => void data.delete(key),
  };
}
type Storage = ReturnType<typeof memoryStorage>;

const screen = (storage: Storage, prefs: PrefsView): InstanceType<typeof ShellState> =>
  new ShellState({ hosts: [H1], prefs, userId: "u1", storage, fleet: FLEET_SETTING_FALLBACK, relayMessages: {} });
const sessions = (state: InstanceType<typeof ShellState>): Array<string | null> => state.layout.slots.map((slot) => slot?.session ?? null);
const addPane = (layout: TerminalLayout, session: string): TerminalLayout => assignSlot(layout, firstEmptyIndex(layout), { hostId: "h1", kind: "attach", session });
const leave = (state: InstanceType<typeof ShellState>): void => (state as unknown as { leave: () => void }).leave();
const layoutChanged = (state: InstanceType<typeof ShellState>): void =>
  (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

afterEach(() => {
  read.mockReset();
  putLayout.mockReset();
  vi.useRealTimers();
});

const withSaves = (prefs: PrefsView, list: Array<{ page: string; on: number }>): PrefsView => {
  (prefs.layouts[0]!.payload as Record<string, unknown>).saves = { from: null, list };
  return prefs;
};

describe("[TC-PDWEB-400] the shell keeps, settles and saves an edit around a reload, a notice and a switch", () => {
  /** A page that added a pane and closed inside the debounce; its save is still on its way. */
  function closedPage(): { storage: Storage; edit: TerminalLayout } {
    const storage = memoryStorage();
    putLayout.mockReturnValue(new Promise(() => undefined));
    const page = screen(storage, prefsWith([ONE], 7));
    page.apply(addPane(page.layout, "mine"));
    leave(page);
    return { storage, edit: page.layout };
  }

  it("saves at page close on the revision the edit was made on, and keeps it as sent", () => {
    const { storage, edit } = closedPage();
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[0]).toBe("default");
    expect(putLayout.mock.calls[0]?.[3]).toBe(7);
    const kept = JSON.parse(storage.data.get(unsavedKey("u1", "default", ""))!) as { revision: number; sent: boolean; edit: TerminalLayout };
    expect(kept).toMatchObject({ revision: 7, sent: true });
    expect(kept.edit.slots).toEqual(edit.slots);
  });

  it("does nothing on the next load when that save landed, also after another screen closed the pane", async () => {
    vi.useFakeTimers();
    const landed = closedPage();
    putLayout.mockReset().mockResolvedValue({ revision: 9 });
    // The row lists the saves that landed on it, as the server writes it (`saves`; this page's id is "").
    const next = screen(landed.storage, withSaves(prefsWith(landed.edit.slots, 8), [{ page: "", on: 7 }]));
    expect(sessions(next)).toEqual(["one", "mine"]);
    const closed = closedPage();
    putLayout.mockReset().mockResolvedValue({ revision: 10 });
    const after = screen(closed.storage, withSaves(prefsWith([ONE], 9), [{ page: "", on: 7 }, { page: "other", on: 8 }]));
    expect(sessions(after)).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).not.toHaveBeenCalled();
    // Taken once (the first-paint cache the save writes is another key).
    expect([...closed.storage.data.keys()].filter((key) => key.startsWith(UNSAVED_LAYOUT_PREFIX))).toEqual([]);
  });

  it("puts the edit on top on the next load when the page saw its save refused, although two more writes followed", async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const theirs = { id: "s2", hostId: "h1", kind: "attach", session: "theirs" };
    // The closing page's save is refused while the page still runs (back from the back-forward
    // cache); its retry never gets an answer, the page is gone before.
    putLayout
      .mockRejectedValueOnce(new ApiError("LAYOUT_REVISION_CHANGED", "saved elsewhere", 409, { revision: 8, layout: { payload: payload([ONE, theirs]), revision: 8 } }))
      .mockReturnValue(new Promise(() => undefined));
    const page = screen(storage, prefsWith([ONE], 7));
    page.apply(addPane(page.layout, "mine"));
    leave(page);
    await settle();
    const kept = JSON.parse(storage.data.get(unsavedKey("u1", "default", ""))!) as { revision: number; refused?: boolean };
    expect(kept).toMatchObject({ revision: 8, refused: true });
    putLayout.mockReset().mockResolvedValue({ revision: 11 });
    // Revisions 9 and 10 were written by other screens: counting alone took the edit for landed.
    const next = screen(storage, prefsWith([ONE, theirs], 10));
    expect(sessions(next)).toEqual(["one", "theirs", "mine"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[3]).toBe(10);
  });

  it("puts the edit on top on the next load when the save did not land", async () => {
    vi.useFakeTimers();
    const { storage } = closedPage();
    putLayout.mockReset().mockResolvedValue({ revision: 9 });
    const theirs = { id: "s2", hostId: "h1", kind: "attach", session: "theirs" };
    // Another screen took revision 8 first: the closing page's save was refused.
    const next = screen(storage, prefsWith([ONE, theirs], 8));
    expect(sessions(next)).toEqual(["one", "theirs", "mine"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[3]).toBe(8);
  });

  it("[TC-PDWEB-407] puts the edit on top when its save never landed and a rename and a default change moved the revision twice", async () => {
    vi.useFakeTimers();
    const { storage } = closedPage();
    putLayout.mockReset().mockResolvedValue({ revision: 10 });
    // Revision 8 is a rename, 9 a default change; the row lists no save (its payload has no `saves`).
    const next = screen(storage, prefsWith([ONE], 9));
    expect(sessions(next)).toEqual(["one", "mine"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout.mock.calls[0]?.[3]).toBe(9);
  });

  it("puts a pending edit on top of the newer layout a change notice brings", async () => {
    putLayout.mockResolvedValue({ revision: 9 });
    const state = screen(memoryStorage(), prefsWith([ONE], 7));
    state.apply(addPane(state.layout, "mine"));
    read.mockResolvedValue(prefsWith([ONE, { id: "s2", hostId: "h1", kind: "attach", session: "theirs" }], 8));
    layoutChanged(state);
    await settle();
    expect(sessions(state)).toEqual(["one", "theirs", "mine"]);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[3]).toBe(8);
  });

  it("saves the pending edit into its own layout before a switch", async () => {
    putLayout.mockResolvedValue({ revision: 8 });
    const state = screen(memoryStorage(), prefsWith([ONE], 7));
    state.apply(addPane(state.layout, "mine"));
    const desk = { name: "desk", isDefault: false, payload: payload([]), updatedAt: "", revision: 3 } as unknown as PrefsView["layouts"][number];
    read.mockResolvedValue(prefsWith([ONE], 7, [desk]));
    await state.switchLayout("desk");
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[0]).toBe("default");
    expect(putLayout.mock.invocationCallOrder[0]!).toBeLessThan(read.mock.invocationCallOrder[0]!);
    expect(state.activeName).toBe("desk");
  });
});

describe("[TC-PDWEB-409] an edit made while a new layout is being made", () => {
  it("is saved into the new layout and not into the one it was made from, also past the debounce", async () => {
    vi.useFakeTimers();
    putLayout.mockReset().mockResolvedValue({ revision: 4 });
    read.mockResolvedValue(prefsWith([ONE], 7));
    let answer: (value: unknown) => void = () => undefined;
    createLayout.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const page = screen(memoryStorage(), prefsWith([ONE], 7));
    const making = page.createLayout("Desk");
    page.apply(addPane(page.layout, "mine"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).not.toHaveBeenCalled();
    answer({ name: "layout-desk", isDefault: false, payload: payload([ONE]), updatedAt: "", revision: 3 });
    await making;
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(putLayout.mock.calls[0]?.[0]).toBe("layout-desk");
    expect(putLayout.mock.calls[0]?.[3]).toBe(3);
    expect((putLayout.mock.calls[0]?.[1] as TerminalLayout).slots.map((slot) => slot?.session ?? null)).toContain("mine");
  });
});
