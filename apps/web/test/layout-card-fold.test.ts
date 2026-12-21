import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostView, PrefsView } from "../src/lib/dashboard/types";

/**
 * Folding a host card and opening it again (TC-PDUI-215's last step, 2026-12-15). A click writes
 * the card's own preference at once (it wins on the next load, `mergeHostPrefs`) and the layout
 * after the debounce. Two clicks inside the debounce leave the layout as the server has it, so no
 * layout save is due; a fold that was saved is followed by a save of the opening. Either way the
 * server ends with the card open: no change is lost.
 */

interface Server {
  revision: number;
  layout: Record<string, unknown>;
  hostPrefs: Record<string, Record<string, unknown>>;
}
const server: Server = { revision: 0, layout: {}, hostPrefs: {} };
const putLayout = vi.fn(async (_name: string, payload: Record<string, unknown>, _writer: string | null, baseRevision: number | null) => {
  if (baseRevision !== server.revision) throw new Error(`saved on revision ${String(baseRevision)}, the server has ${server.revision}`);
  server.revision += 1;
  server.layout = payload;
  return { revision: server.revision };
});
const putHostPref = vi.fn(async (hostId: string, widgets: Record<string, unknown>) => {
  server.hostPrefs[hostId] = widgets;
  return {};
});
vi.mock("../src/lib/dashboard/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/dashboard/api")>();
  return {
    ...actual,
    prefsApi: {
      ...actual.prefsApi,
      read: async () => serverPrefs(),
      putLayout: (name: string, payload: Record<string, unknown>, writer: string | null, base: number | null) => putLayout(name, payload, writer, base),
      putHostPref: (hostId: string, widgets: Record<string, unknown>) => putHostPref(hostId, widgets),
    },
  };
});

const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");

const H1 = { id: "h1", label: "build-box", online: true, enabled: true } as unknown as HostView;
const ONE = { id: "s1", hostId: "h1", kind: "attach", session: "one" };

/** The server after the card was opened and saved: the layout row and the host's own preference both say open. */
function openOnServer(): PrefsView {
  server.revision = 7;
  server.layout = { mode: "split4", page: 0, slots: [ONE], focusId: null, zoomId: null, cards: { h1: { open: true } } };
  server.hostPrefs = { h1: { open: true } };
  return serverPrefs();
}

function serverPrefs(): PrefsView {
  return { layouts: [{ name: "default", isDefault: true, payload: structuredClone(server.layout), updatedAt: "", revision: server.revision }], hostPrefs: structuredClone(server.hostPrefs) } as unknown as PrefsView;
}

const screen = (prefs: PrefsView): InstanceType<typeof ShellState> =>
  new ShellState({ hosts: [H1], prefs, userId: "u1", fleet: FLEET_SETTING_FALLBACK, relayMessages: {} });
const savedOpen = (call: unknown[] | undefined): unknown => ((call?.[1] as { cards?: Record<string, { open?: unknown }> } | undefined)?.cards?.h1?.open);
const serverOpen = (): { layout: unknown; hostPref: unknown } => ({ layout: (server.layout.cards as Record<string, { open?: unknown }>).h1?.open, hostPref: server.hostPrefs.h1?.open });

afterEach(() => {
  putLayout.mockClear();
  putHostPref.mockClear();
  vi.useRealTimers();
});

describe("folding a host card and opening it again", () => {
  it("[TC-PDUI-215] a read after the card write makes a layout write unnecessary and a fresh screen opens the card", async () => {
    vi.useFakeTimers();
    openOnServer();
    server.layout.cards = { h1: { open: false } };
    server.hostPrefs = { h1: { open: false } };
    const state = screen(serverPrefs());
    expect(state.layout.cards.h1?.open).toBe(false);
    state.toggleCollapsed("h1");
    expect(putHostPref).toHaveBeenCalledWith("h1", expect.objectContaining({ open: true }));
    // A stream reconnect reads the authoritative row before the debounced layout save.
    (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.layout.cards.h1?.open).toBe(true);
    expect(putLayout).not.toHaveBeenCalled();
    expect(serverOpen()).toEqual({ layout: false, hostPref: true });
    state.stop();

    const fresh = screen(serverPrefs());
    expect(fresh.layout.cards.h1?.open).toBe(true);
    fresh.stop();
  });

  it("inside the debounce writes the card twice and no layout, and the server holds it open", async () => {
    vi.useFakeTimers();
    const state = screen(openOnServer());
    state.toggleCollapsed("h1");
    state.toggleCollapsed("h1");
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.layout.cards.h1?.open).toBe(true);
    expect(putHostPref.mock.calls.map((call) => call[1].open)).toEqual([false, true]);
    // The layout is what the server has: nothing to save.
    expect(putLayout).not.toHaveBeenCalled();
    expect(server.revision).toBe(7);
    expect(serverOpen()).toEqual({ layout: true, hostPref: true });
    state.stop();
  });

  it("after a fold that was saved saves the opening on the fold's revision, and the server holds it open", async () => {
    vi.useFakeTimers();
    const state = screen(openOnServer());
    state.toggleCollapsed("h1");
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(savedOpen(putLayout.mock.calls[0])).toBe(false);
    expect(serverOpen()).toEqual({ layout: false, hostPref: false });

    state.toggleCollapsed("h1");
    await vi.advanceTimersByTimeAsync(2000);
    expect(putLayout).toHaveBeenCalledTimes(2);
    expect(savedOpen(putLayout.mock.calls[1])).toBe(true);
    expect(putLayout.mock.calls[1]?.[3]).toBe(8);
    expect(server.revision).toBe(9);
    expect(serverOpen()).toEqual({ layout: true, hostPref: true });
    state.stop();
  });
});
