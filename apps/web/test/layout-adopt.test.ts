import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostView, PrefsView } from "../src/lib/dashboard/types";

const read = vi.fn();
const list = vi.fn();
const putLayout = vi.fn();
vi.mock("../src/lib/dashboard/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/dashboard/api")>();
  return {
    ...actual,
    prefsApi: { ...actual.prefsApi, read: () => read(), putLayout: (...args: unknown[]) => putLayout(...args) },
    hostsApi: { ...actual.hostsApi, list: () => list() },
  };
});

const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");

/**
 * Another screen's layout names a host this screen's list lacks (2026-12-15).
 *
 * The layout was hydrated against the host list this screen already held. A host added on
 * another device a moment ago, or a first host read that had not answered (the feed reports no
 * error until it ends), read as "this host is gone": the pane left this screen, and this
 * screen's next edit saved the layout without it, for every device.
 */

const H1 = { id: "h1", label: "build-box", online: true, enabled: true } as unknown as HostView;
const A = { id: "rep-a", hostId: "h1", kind: "attach", session: "repro-a" };
const B = { id: "rep-b", hostId: "h2", kind: "attach", session: "repro-b" };
const prefsWith = (slots: unknown[]): PrefsView =>
  ({ layouts: [{ name: "default", isDefault: true, payload: { mode: "split4", page: 0, slots, focusId: "rep-a", zoomId: null } }], hostPrefs: {} }) as unknown as PrefsView;

function screen(hosts: HostView[], hostsOk = true): InstanceType<typeof ShellState> {
  return new ShellState({ hosts, hostsOk, prefs: prefsWith([A]), fleet: FLEET_SETTING_FALLBACK, relayMessages: {} });
}
/** What the event stream calls when another screen saved a layout (`null`: the stream reconnected). */
const layoutChanged = (state: InstanceType<typeof ShellState>): void =>
  (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
const ids = (state: InstanceType<typeof ShellState>): (string | null)[] => state.layout.slots.map((slot) => slot?.id ?? null);

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("[TC-PDWEB-370] a pane on a host this screen has not heard of yet stays on the screen", () => {
  it("keeps another device's pane on a host added a moment ago and reads the hosts again", async () => {
    // The host read this screen asks for is still out when the layout arrives.
    list.mockReturnValue(new Promise(() => {}));
    read.mockResolvedValue(prefsWith([A, B]));
    const state = screen([H1]);
    layoutChanged(state);
    await vi.waitFor(() => expect(ids(state)).toEqual(["rep-a", "rep-b"]));
    expect(list).toHaveBeenCalled();
  });
});

describe("[TC-PDWEB-371] an edit made before the host list arrived saves every pane", () => {
  it("does not save the layout without the panes whose hosts the failed first read did not list", async () => {
    // The first screen's host read failed (`hosts: []`), and the feed's own read has not answered.
    list.mockReturnValue(new Promise(() => {}));
    read.mockResolvedValue(prefsWith([A, B]));
    putLayout.mockResolvedValue(undefined);
    const state = screen([], false);
    layoutChanged(state);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await Promise.resolve();
    vi.useFakeTimers();
    state.apply({ ...state.layout, focusId: "rep-b" });
    vi.runAllTimers();
    expect(putLayout).toHaveBeenCalledTimes(1);
    const saved = putLayout.mock.calls[0]![1] as { slots: ({ id: string } | null)[] };
    expect(saved.slots.map((slot) => slot?.id ?? null)).toEqual(["rep-a", "rep-b"]);
  });
});

const H2 = { id: "h2", label: "new-box", online: true, enabled: true } as unknown as HostView;
const D = { id: "rep-d", hostId: "h-gone", kind: "attach", session: "repro-d" };
const savedIds = (call: number): (string | null)[] =>
  (putLayout.mock.calls[call]![1] as { slots: ({ id: string } | null)[] }).slots.map((slot) => slot?.id ?? null);
/** Lets the pending promise callbacks run (the re-read, the host read, the prune) under fake timers. */
const drain = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("[TC-PDWEB-372] a pane on a deleted host leaves on a host list read after the layout", () => {
  it("drops the pane and saves the layout without it once the hosts are read again", async () => {
    // The host was deleted where nothing pruned this layout; the stored layout still names it.
    vi.useFakeTimers();
    list.mockResolvedValue([H1]);
    read.mockResolvedValue(prefsWith([A, D]));
    putLayout.mockResolvedValue(undefined);
    const state = screen([H1]);
    layoutChanged(state);
    await drain();
    expect(list).toHaveBeenCalled();
    expect(ids(state)).not.toContain("rep-d");
    vi.advanceTimersByTime(1_000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(savedIds(0)).toContain("rep-a");
    expect(savedIds(0)).not.toContain("rep-d");
  });

  it("keeps the pane and saves nothing when that host read fails", async () => {
    vi.useFakeTimers();
    list.mockRejectedValue(new TypeError("fetch failed"));
    read.mockResolvedValue(prefsWith([A, D]));
    const state = screen([H1]);
    layoutChanged(state);
    await drain();
    expect(list).toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(ids(state)).toContain("rep-d");
    expect(putLayout).not.toHaveBeenCalled();
  });

  it("does not prune a newer layout on a host read that left before it was read", async () => {
    // First layout: a deleted host. While its host read is out, another screen adds host h2 and a
    // pane on it; that read left before h2 existed and must not drop the new pane.
    vi.useFakeTimers();
    const early = deferred<HostView[]>();
    const late = deferred<HostView[]>();
    list.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
    read.mockResolvedValueOnce(prefsWith([A, D])).mockResolvedValueOnce(prefsWith([A, D, B]));
    putLayout.mockResolvedValue(undefined);
    const state = screen([H1]);
    layoutChanged(state);
    await drain();
    layoutChanged(state);
    await drain();
    expect(ids(state)).toEqual(["rep-a", "rep-d", "rep-b"]);
    early.resolve([H1]);
    await drain();
    vi.advanceTimersByTime(1_000);
    expect(ids(state)).toContain("rep-b");
    expect(putLayout).not.toHaveBeenCalled();
    late.resolve([H1, H2]);
    await drain();
    vi.advanceTimersByTime(1_000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(savedIds(0)).toContain("rep-b");
    expect(savedIds(0)).not.toContain("rep-d");
  });
});

describe("[TC-PDWEB-373] a layout read that failed during a loss is made again before the next edit", () => {
  const notice = { name: "default", revision: 2, writer: "other-screen", deleted: false };
  const noticed = (state: InstanceType<typeof ShellState>): void =>
    (state as unknown as { layoutChanged: (value: typeof notice) => void }).layoutChanged(notice);

  it("reads again after a delay and the next edit saves the other screen's pane", async () => {
    vi.useFakeTimers();
    list.mockResolvedValue([H1, H2]);
    read.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(prefsWith([A, B]));
    putLayout.mockResolvedValue(undefined);
    const state = screen([H1, H2]);
    noticed(state);
    await drain();
    expect(ids(state)).toEqual(["rep-a"]);
    vi.advanceTimersByTime(1_000);
    await drain();
    expect(read).toHaveBeenCalledTimes(2);
    expect(ids(state)).toEqual(["rep-a", "rep-b"]);
    state.apply({ ...state.layout, focusId: "rep-b" });
    vi.advanceTimersByTime(1_000);
    expect(savedIds(putLayout.mock.calls.length - 1)).toEqual(["rep-a", "rep-b"]);
  });

  it("reads again the moment the server answers again", async () => {
    vi.useFakeTimers();
    list.mockResolvedValue([H1, H2]);
    read.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(prefsWith([A, B]));
    const state = screen([H1, H2]);
    state.start();
    try {
      noticed(state);
      await drain();
      expect(read).toHaveBeenCalledTimes(1);
      state.feed.connection.lost();
      state.feed.connection.alive();
      await drain();
      expect(read).toHaveBeenCalledTimes(2);
      expect(ids(state)).toEqual(["rep-a", "rep-b"]);
    } finally {
      state.stop();
    }
  });

  it("does not ask a server that stays down in a tight loop", async () => {
    vi.useFakeTimers();
    list.mockResolvedValue([H1]);
    read.mockRejectedValue(new TypeError("Failed to fetch"));
    const state = screen([H1]);
    noticed(state);
    for (let second = 0; second < 60; second += 1) {
      await drain();
      vi.advanceTimersByTime(1_000);
    }
    await drain();
    // 1 + retries after 1, 2, 4, 8, 16 and 30 s (61 s): at most seven reads in a minute.
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(read.mock.calls.length).toBeLessThanOrEqual(7);
  });
});
