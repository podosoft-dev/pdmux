import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assignSlot, firstEmptyIndex, type TerminalLayout } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import type { HostsFrom } from "../src/lib/dashboard/listed-hosts";
import type { HostView, LayoutSet, PrefsView } from "../src/lib/dashboard/types";

const read = vi.fn();
const putLayout = vi.fn();
const list = vi.fn();
const remove = vi.fn();
const create = vi.fn();
const rename = vi.fn();
vi.mock("../src/lib/dashboard/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/dashboard/api")>();
  return {
    ...actual,
    hostsApi: { ...actual.hostsApi, list: (tell?: (from: HostsFrom | null) => void) => list(tell), remove: () => remove() },
    prefsApi: { ...actual.prefsApi, read: () => read(), putLayout: (...args: unknown[]) => putLayout(...args), createLayout: () => create(), renameLayout: () => rename() },
  };
});

const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { LAYOUT_SET_HEADER } = await import("../src/lib/dashboard/api");
const { APP_FORWARDED_REQUEST_HEADERS, APP_RELAYED_RESPONSE_HEADERS } = await import("../src/lib/server/proxy-headers");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");
const { UNSAVED_LAYOUT_PREFIX } = await import("../src/lib/dashboard/layout-unsaved");

/** The desktop app keeps one set of layouts for the account and one for signed out, under the same names. */

const host = (id: string): HostView => ({ id, label: id, online: true, enabled: true, sessions: [] }) as unknown as HostView;
const LOCAL = host("local");
const SERVER = host("server");
const pane = (id: string, hostId: string, session: string) => ({ id, hostId, kind: "attach", session });
const payload = (slots: unknown[]): Record<string, unknown> => ({ mode: "split4", page: 0, slots, focusId: null, zoomId: null });
const row = (name: string, slots: unknown[], revision: number) => ({ name, isDefault: name === "default", payload: payload(slots), updatedAt: "", revision });
const prefs = (layoutSet: LayoutSet | undefined, layouts: ReturnType<typeof row>[]): PrefsView =>
  ({ ...(layoutSet ? { layoutSet } : {}), layouts, hostPrefs: {} }) as unknown as PrefsView;
const ACCOUNT = prefs("account", [row("default", [pane("a", "server", "remote"), pane("b", "local", "mine")], 7), row("layout-1", [pane("c", "server", "other")], 3)]);
const SIGNED_OUT = prefs("signed-out", [row("default", [pane("b", "local", "mine")], 100), row("layout-1", [], 101)]);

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
type Shell = InstanceType<typeof ShellState>;

/** What the app is signed in to, as its host list names it. */
const OUT: HostsFrom = { set: "signed-out", connection: "" };
const HERE: HostsFrom = { set: "account", connection: "first" };
const ELSEWHERE: HostsFrom = { set: "account", connection: "second" };
const listed = (hosts: HostView[], from: HostsFrom | null): void =>
  void list.mockImplementation(async (tell?: (from: HostsFrom | null) => void) => {
    tell?.(from);
    return hosts;
  });
const fromOf = (seeded: PrefsView): HostsFrom | null => (seeded.layoutSet === undefined ? null : seeded.layoutSet === "account" ? HERE : OUT);

const screen = (storage: Storage, seeded: PrefsView, hosts: HostView[] = [LOCAL, SERVER], hostsFrom: HostsFrom | null = fromOf(seeded)): Shell =>
  new ShellState({ hosts, hostsFrom, prefs: seeded, userId: "u1", storage, fleet: FLEET_SETTING_FALLBACK, relayMessages: {} });
const sessions = (state: Shell): Array<string | null> => state.layout.slots.filter(Boolean).map((slot) => slot!.session ?? null);
const addPane = (layout: TerminalLayout, session: string): TerminalLayout => assignSlot(layout, firstEmptyIndex(layout), { hostId: "local", kind: "attach", session });
const leave = (state: Shell): void => (state as unknown as { leave: () => void }).leave();
const layoutChanged = (state: Shell): void => (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
};
const kept = (storage: Storage): string[] => [...storage.data.keys()].filter((key) => key.startsWith(UNSAVED_LAYOUT_PREFIX));
const savedSlots = (): string[] => putLayout.mock.calls.map((call) => JSON.stringify(call[1]));

let jar: Map<string, string>;
beforeEach(() => {
  vi.useFakeTimers();
  jar = new Map();
  vi.stubGlobal("document", {
    get cookie(): string {
      return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    set cookie(line: string) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    },
  });
  listed([LOCAL], OUT);
  putLayout.mockResolvedValue({ revision: 200 });
});
afterEach(() => {
  read.mockReset();
  putLayout.mockReset();
  list.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("[TC-PDDESKTOP-078] a late layout save never reaches the other set", () => {
  it("names the set it was made on, and the web proxy passes that name on", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    state.apply(addPane(state.layout, "new"));
    await vi.advanceTimersByTimeAsync(700);
    expect(putLayout.mock.calls[0]![4]).toBe("account");
    expect(APP_FORWARDED_REQUEST_HEADERS).toContain(LAYOUT_SET_HEADER);
  });

  it("sends the name as a header with every layout write", async () => {
    const { prefsApi: real } = await vi.importActual<typeof import("../src/lib/dashboard/api")>("../src/lib/dashboard/api");
    const { api } = await import("../src/lib/api");
    const sent: unknown[] = [];
    // The options are the last argument of each call.
    const keep = async (...args: unknown[]): Promise<never> => {
      sent.push((args.at(-1) as { headers?: Record<string, string> }).headers?.[LAYOUT_SET_HEADER]);
      return {} as never;
    };
    const spies = (["put", "post", "patch", "del"] as const).map((method) => vi.spyOn(api, method).mockImplementation(keep));
    await real.putLayout("default", {}, "w", 7, "signed-out");
    await real.createLayout("two", {}, "w", "account");
    await real.renameLayout("layout-1", "two", "w", "account");
    await real.deleteLayout("layout-1", "w", "account");
    await real.putLayout("default", {}, "w", 7);
    for (const spy of spies) spy.mockRestore();
    expect(sent).toEqual(["signed-out", "account", "account", "account", undefined]);
  });

  it("names nothing to a server, which keeps one set", async () => {
    const state = screen(memoryStorage(), prefs(undefined, ACCOUNT.layouts as never));
    state.apply(addPane(state.layout, "new"));
    await vi.advanceTimersByTimeAsync(700);
    expect(putLayout.mock.calls[0]).toHaveLength(4);
  });

  it("drops an edit refused as the other set's: not put on top, not kept, and reads again", async () => {
    const storage = memoryStorage();
    const state = screen(storage, ACCOUNT);
    putLayout.mockImplementation(() => Promise.reject(new ApiError("LAYOUT_SET_CHANGED", "signed out", 409)));
    read.mockResolvedValue(SIGNED_OUT);
    state.apply(addPane(state.layout, "late"));
    // The page also kept it, as one closing inside the debounce does.
    leave(state);
    await settle();
    expect(putLayout).toHaveBeenCalledTimes(1);
    expect(sessions(state)).toEqual(["mine"]);
    expect(kept(storage)).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).toHaveBeenCalledTimes(1);
  });

  it("drops the edit of the old set when a read answers with the new one, before it is saved", async () => {
    const storage = memoryStorage();
    const state = screen(storage, ACCOUNT);
    read.mockResolvedValue(SIGNED_OUT);
    state.apply(addPane(state.layout, "late"));
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessions(state)).toEqual(["mine"]);
    expect(savedSlots().join()).not.toContain("late");
  });

  it("drops at load the edit a closed page kept on the other set, under the same layout name", async () => {
    const storage = memoryStorage();
    putLayout.mockReturnValue(new Promise(() => undefined));
    const closed = screen(storage, ACCOUNT);
    closed.apply(addPane(closed.layout, "late"));
    leave(closed);
    expect(kept(storage)).toHaveLength(1);
    putLayout.mockReset();
    const next = screen(storage, SIGNED_OUT, [LOCAL]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessions(next)).toEqual(["mine"]);
    expect(putLayout).not.toHaveBeenCalled();
    expect(kept(storage)).toEqual([]);
  });

  it("[TC-PDDESKTOP-098] says whose terminals the panes are as the layout of another person comes", async () => {
    const other = { ...ACCOUNT, layoutSet: "account:0123456789abcdef" } as PrefsView;
    const state = screen(memoryStorage(), ACCOUNT);
    const mine = state.paneOwner;
    read.mockResolvedValue(ACCOUNT);
    layoutChanged(state);
    await settle();
    expect(state.paneOwner).toBe(mine);
    // The same hosts and sessions, and still other terminals (`TerminalGrid` `owner`).
    read.mockResolvedValue(other);
    layoutChanged(state);
    await settle();
    expect(state.paneOwner).not.toBe(mine);
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });

  it("does not prune a hidden server pane when the app signed out between the layout and the host read", async () => {
    const state = screen(memoryStorage(), SIGNED_OUT, [LOCAL]);
    // Signing in: the account's layouts are read, and the app is signed out again before the hosts are.
    read.mockResolvedValueOnce(ACCOUNT).mockResolvedValue(SIGNED_OUT);
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).not.toHaveBeenCalled();
    expect(sessions(state)).toEqual(["mine"]);
  });
});

const OTHER = host("other");
const edited = (): string[] => putLayout.mock.calls.flatMap((call) => (call[1] as TerminalLayout).slots.map((slot) => slot?.session ?? "-"));

describe("[TC-PDDESKTOP-076] only a deleted host takes its panes out of the saved layout", () => {
  it("is told what a host list belongs to, through the web proxy", async () => {
    const { hostsApi: real } = await vi.importActual<typeof import("../src/lib/dashboard/api")>("../src/lib/dashboard/api");
    const names = { "x-pdmux-layout-set": "account", "x-pdmux-connection": "first" };
    const told: Array<HostsFrom | null> = [];
    const answers = [Response.json([LOCAL], { headers: names }), Response.json([LOCAL])];
    vi.stubGlobal("location", { origin: "http://127.0.0.1" });
    vi.stubGlobal("fetch", async () => answers.shift()!);
    expect(await real.list((from) => told.push(from))).toEqual([LOCAL]);
    await real.list((from) => told.push(from));
    expect(told).toEqual([HERE, null]);
    for (const name of Object.keys(names)) expect(APP_RELAYED_RESPONSE_HEADERS).toContain(name);
  });

  it("keeps them through a sign-in to another workspace or account", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    read.mockResolvedValue(SIGNED_OUT);
    layoutChanged(state);
    await settle();
    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL, OTHER], ELSEWHERE);
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).not.toHaveBeenCalled();
    // What the person does then is saved, with the panes of the other workspace in it.
    state.apply(addPane(state.layout, "new"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(edited()).toEqual(expect.arrayContaining(["remote", "mine", "new"]));
  });

  it("keeps them through a workspace switch, also when a layout is read again there", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    listed([LOCAL, OTHER], ELSEWHERE);
    read.mockResolvedValue(ACCOUNT);
    await state.feed.refresh();
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).not.toHaveBeenCalled();
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });

  it("keeps them when the page opened with the hosts of the signed-out app and the account's layouts", async () => {
    const state = screen(memoryStorage(), ACCOUNT, [LOCAL], OUT);
    listed([LOCAL, SERVER], HERE);
    await state.feed.refresh();
    state.apply(addPane(state.layout, "new"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(edited()).toEqual(expect.arrayContaining(["remote", "mine", "new"]));
  });

  it.each([["the signed-out app's", OUT], ["changing while it was read", null]])("keeps them when the host list is %s", async (_name, from) => {
    const state = screen(memoryStorage(), SIGNED_OUT, [LOCAL]);
    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL], from);
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).not.toHaveBeenCalled();
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });

  it("takes them out when the host is deleted: here, on another screen, and after a workspace switch", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL], HERE);
    await state.feed.refresh();
    layoutChanged(state);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(edited()).not.toContain("remote");
    expect(edited()).toContain("mine");

    putLayout.mockClear();
    remove.mockResolvedValue({ credentialsLeft: [] });
    const moved = screen(memoryStorage(), ACCOUNT);
    listed([LOCAL, OTHER], ELSEWHERE);
    await moved.feed.refresh();
    moved.apply(assignSlot(moved.layout, firstEmptyIndex(moved.layout), { hostId: "other", kind: "attach", session: "theirs" }));
    await vi.advanceTimersByTimeAsync(5_000);
    putLayout.mockClear();
    listed([LOCAL], ELSEWHERE);
    await moved.removeHost("other");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(edited()).toEqual(expect.arrayContaining(["remote", "mine"]));
    expect(edited()).not.toContain("theirs");
  });

  it("keeps them when the app signs out while a host is being deleted", async () => {
    const state = screen(memoryStorage(), ACCOUNT, [LOCAL, SERVER, OTHER]);
    remove.mockResolvedValue({ credentialsLeft: [] });
    listed([LOCAL], OUT);
    await state.removeHost("other");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(putLayout).not.toHaveBeenCalled();
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });
});

describe("[TC-PDDESKTOP-078] what the person does to the layouts while the app signs out", () => {
  it("switches to no layout of the set left behind", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    read.mockResolvedValue(SIGNED_OUT);
    await state.switchLayout("layout-1");
    expect(state.activeName).toBe("default");
    expect(sessions(state)).toEqual(["mine"]);
    state.apply(addPane(state.layout, "new"));
    await vi.advanceTimersByTimeAsync(700);
    expect(putLayout.mock.calls[0]![4]).toBe("signed-out");
  });

  it.each(["made", "refused"])("stays on the new set when a layout being created is %s after it", async (outcome) => {
    const state = screen(memoryStorage(), ACCOUNT);
    let answer!: () => void;
    create.mockReturnValue(new Promise((resolve, reject) => {
      answer = () => (outcome === "made" ? resolve(row("layout-9", [], 9)) : reject(new ApiError("LAYOUT_LIMIT_REACHED", "full", 409)));
    }));
    const creating = state.createLayout("Mine").catch(() => undefined);
    read.mockResolvedValue(SIGNED_OUT);
    layoutChanged(state);
    await settle();
    answer();
    await creating;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.activeName).toBe("default");
    expect(sessions(state)).toEqual(["mine"]);
    expect(putLayout).not.toHaveBeenCalled();
  });

  it("shows the other set when a rename is refused for it", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    rename.mockRejectedValue(new ApiError("LAYOUT_SET_CHANGED", "signed out", 409));
    read.mockResolvedValue(SIGNED_OUT);
    await expect(state.renameLayout("layout-1", "Two")).rejects.toThrow("signed out");
    await settle();
    expect(sessions(state)).toEqual(["mine"]);
  });
});

describe("[TC-PDDESKTOP-079] an open screen follows a sign-out and a sign-in", () => {
  it("shows the other set's layout and hosts without a reload, and closes what the gone host had open", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    await state.dock.openHost("server").catch(() => undefined);
    state.files.hostId = "server";
    state.chat.show({ hostId: "server", sessionKey: "$1", name: "remote", host: "server" });
    expect(state.chat.open).toBe(true);
    const counted = vi.fn();
    state.feed.onNotesChanged(counted);
    state.feed.onNotificationsChanged(counted);
    read.mockResolvedValue(SIGNED_OUT);
    await state.signInChanged();
    expect(sessions(state)).toEqual(["mine"]);
    expect(state.feed.hosts.map((item) => item.id)).toEqual(["local"]);
    expect(state.dock.hostId).toBeNull();
    expect(state.files.hostId).toBeNull();
    expect(state.chat.open).toBe(false);
    expect(counted).toHaveBeenCalledTimes(2);

    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL, SERVER], HERE);
    await state.signInChanged();
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });

  it("[TC-PDDESKTOP-092] shows another person's layouts as a set of its own: nothing of the first one's is saved into it", async () => {
    vi.stubGlobal("location", { origin: "http://127.0.0.1" });
    vi.stubGlobal("fetch", async () => Response.json([LOCAL], { headers: { "x-pdmux-layout-set": "account:0123456789abcdef", "x-pdmux-connection": "other" } }));
    const { hostsApi: real } = await vi.importActual<typeof import("../src/lib/dashboard/api")>("../src/lib/dashboard/api");
    let told: HostsFrom | null = null;
    await real.list((from) => { told = from; });
    expect(told!).toEqual({ set: "account:0123456789abcdef", connection: "other" });

    const state = screen(memoryStorage(), ACCOUNT);
    read.mockResolvedValue(ACCOUNT);
    await state.switchLayout("layout-1");
    state.layout = assignSlot(state.layout, firstEmptyIndex(state.layout), { hostId: "local", kind: "attach", session: "late" } as never);
    read.mockResolvedValue(prefs("account:0123456789abcdef", [row("default", [pane("x", "local", "theirs")], 5), row("layout-1", [], 6)]));
    listed([LOCAL], told);
    await state.followConnection(false, async () => undefined);
    expect([state.activeName, sessions(state)]).toEqual(["default", ["theirs"]]);
    await vi.advanceTimersByTimeAsync(5_000).catch(() => undefined);
    expect(putLayout.mock.calls.filter((call) => JSON.stringify(call).includes("late"))).toEqual([]);
    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL, SERVER], HERE);
    await state.followConnection(false, async () => undefined);
    expect(state.activeName).toBe("layout-1");
  });

  it("remembers the layout chosen on this device for each set", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    read.mockResolvedValue(ACCOUNT);
    await state.switchLayout("layout-1");
    read.mockResolvedValue(SIGNED_OUT);
    await state.signInChanged();
    expect(state.activeName).toBe("default");
    read.mockResolvedValue(ACCOUNT);
    listed([LOCAL, SERVER], HERE);
    await state.signInChanged();
    expect(state.activeName).toBe("layout-1");
    expect(sessions(state)).toEqual(["other"]);
  });
});

describe("[TC-PDDESKTOP-101] what a person wrote in a chat and did not send is that person's", () => {
  const OTHER = prefs("account:2", [row("default", [pane("b", "local", "mine")], 50)]);
  const to = { hostId: "local", backend: "tmux", sessionKey: "$1", name: "mine", host: "local" } as Parameters<Shell["chat"]["boxOf"]>[0];
  /** The app says it is signed in to another account, or to none. */
  const become = async (state: Shell, next: PrefsView, from: HostsFrom): Promise<void> => {
    listed([LOCAL], from);
    read.mockResolvedValue(next);
    await state.signInChanged();
  };

  it("is not shown to who signs in next, and is there again with its writer", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    state.chat.show(to);
    state.chat.boxOf(to).write("for the first person only", "ai");
    await become(state, SIGNED_OUT, OUT);
    expect([state.chat.open, state.chat.drafts.size, state.chat.boxOf(to).text]).toEqual([false, 0, ""]);
    await become(state, OTHER, { set: "account:2", connection: "other" });
    expect([state.chat.drafts.size, state.chat.boxOf(to).text]).toEqual([0, ""]);
    state.chat.boxOf(to).write("the second one's", "note");
    await become(state, ACCOUNT, HERE);
    expect([state.chat.open, state.chat.boxOf(to).text, state.chat.boxOf(to).to]).toEqual([false, "for the first person only", "ai"]);
    await become(state, OTHER, { set: "account:2", connection: "other" });
    expect(state.chat.boxOf(to).text).toBe("the second one's");
  });

  it("is kept through a read of the same person's layouts", async () => {
    const state = screen(memoryStorage(), ACCOUNT);
    state.chat.boxOf(to).write("half a sentence", "ai");
    await become(state, ACCOUNT, ELSEWHERE);
    expect(state.chat.boxOf(to).text).toBe("half a sentence");
  });
});
