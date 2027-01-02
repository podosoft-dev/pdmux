import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assignSlot, firstEmptyIndex, type TerminalLayout } from "@pdmux/core";
import { render } from "svelte/server";
import type { HostsFrom } from "../src/lib/dashboard/listed-hosts";
import type { ElsewhereHosts, HostView, PrefsView } from "../src/lib/dashboard/types";

const read = vi.fn();
const putLayout = vi.fn();
const list = vi.fn();
const remove = vi.fn();
vi.mock("../src/lib/dashboard/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/dashboard/api")>();
  return {
    ...actual,
    hostsApi: { ...actual.hostsApi, list: (tell?: (from: HostsFrom | null) => void) => list(tell), remove: () => remove() },
    prefsApi: { ...actual.prefsApi, read: () => read(), putLayout: (...args: unknown[]) => putLayout(...args) },
  };
});

const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { ListedHosts, hostsFrom } = await import("../src/lib/dashboard/listed-hosts");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");
const { default: TerminalGrid } = await import("../../../packages/ui/src/components/TerminalGrid.svelte");

/** The desktop app lists one workspace's hosts; the account's layout holds panes of every workspace. */
const host = (id: string): HostView => ({ id, label: id, online: true, enabled: true, sessions: [] }) as unknown as HostView;
const LOCAL = host("local");
const IN_A = host("in-a");
const IN_B = host("in-b");
const A: HostsFrom = { set: "account", connection: "a" };
const B: HostsFrom = { set: "account", connection: "b" };
const pane = (id: string, hostId: string, session: string) => ({ id, hostId, kind: "attach", session });
const prefs = (elsewhere: ElsewhereHosts | undefined): PrefsView =>
  ({
    layoutSet: "account",
    hostPrefs: {},
    layouts: [{ name: "default", isDefault: true, updatedAt: "", revision: 7, payload: { mode: "split4", page: 0, slots: [pane("1", "in-a", "remote"), pane("2", "local", "mine")], focusId: null, zoomId: null } }],
    ...(elsewhere ? { elsewhere } : {}),
  }) as unknown as PrefsView;
const SEEN_FROM_A = prefs({ connection: "a", hosts: [] });
const SEEN_FROM_B = prefs({ connection: "b", hosts: [{ id: "in-a", name: "box-a" }] });

type Shell = InstanceType<typeof ShellState>;
const storage = () => {
  const data = new Map<string, string>();
  return { get length() { return data.size; }, key: (at: number) => [...data.keys()][at] ?? null, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) };
};
const open = (seeded: PrefsView, hosts: HostView[], hostsFrom: HostsFrom | null): Shell =>
  new ShellState({ hosts, hostsFrom, prefs: seeded, userId: "u1", storage: storage(), fleet: FLEET_SETTING_FALLBACK, relayMessages: {} });
const listed = (hosts: HostView[], from: HostsFrom): void =>
  void list.mockImplementation(async (tell?: (from: HostsFrom | null) => void) => { tell?.(from); return hosts; });
const sessions = (state: Shell): string[] => state.layout.slots.flatMap((slot) => (slot ? [slot.session ?? ""] : []));
const saved = (): string[][] => putLayout.mock.calls.map((call) => (call[1] as TerminalLayout).slots.flatMap((slot) => (slot ? [slot.session ?? ""] : [])));
const edit = async (state: Shell): Promise<void> => {
  state.apply(assignSlot(state.layout, firstEmptyIndex(state.layout), { hostId: "local", kind: "attach", session: "new" }));
  await vi.advanceTimersByTimeAsync(5_000);
};
/** What the shell's page does when the app says that its connection changed. */
const follow = async (state: Shell): Promise<void> => {
  await state.followConnection(false, async () => undefined);
  await vi.advanceTimersByTimeAsync(5_000);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { cookie: "" });
  putLayout.mockResolvedValue({ revision: 200 });
});
afterEach(() => {
  for (const fake of [read, putLayout, list, remove]) fake.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("[TC-PDDESKTOP-085] a page opened in another workspace keeps the panes of the first", () => {
  it("on a fresh load, and in what the person saves then", async () => {
    const state = open(SEEN_FROM_B, [LOCAL, IN_B], B);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    await edit(state);
    expect(saved()).toEqual([["remote", "mine", "new"]]);
  });

  it("when a layout is read again there", async () => {
    const state = open(SEEN_FROM_B, [LOCAL, IN_B], B);
    listed([LOCAL, IN_B], B);
    read.mockResolvedValue(SEEN_FROM_B);
    await follow(state);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    expect(putLayout).not.toHaveBeenCalled();
  });

  it("when the host list and the layouts of the load came from different workspaces", async () => {
    for (const [seeded, from] of [[SEEN_FROM_A, B], [SEEN_FROM_B, A]] as const) expect(sessions(open(seeded, [LOCAL], from))).toEqual(["remote", "mine"]);
  });

  it("drops the pane of a host that was deleted, on a fresh load", () => {
    expect(sessions(open(SEEN_FROM_A, [LOCAL], A))).toEqual(["mine"]);
  });

  it("drops it on an open page too, when the host was deleted while the other workspace was selected", async () => {
    const state = open(SEEN_FROM_A, [LOCAL, IN_A], A);
    listed([LOCAL, IN_B], B);
    read.mockResolvedValue(SEEN_FROM_B);
    await follow(state);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    listed([LOCAL], A);
    read.mockResolvedValue(SEEN_FROM_A);
    await follow(state);
    expect(sessions(state)).toEqual(["mine"]);
    expect(saved()).toEqual([["mine"]]);
  });

  it("changes nothing with a server that does not say it: a missing host is a deleted one", () => {
    expect(sessions(open({ ...prefs(undefined), layoutSet: undefined }, [LOCAL], null))).toEqual(["mine"]);
  });
});

describe("[TC-PDDESKTOP-085] the pane of a host in another workspace does not look broken", () => {
  const cutOff = (state: Shell): void => { state.transportLoss.lost = { "in-a": true, "in-b": true }; };
  it("has its name, and is not a lost connection", () => {
    const state = open(SEEN_FROM_B, [LOCAL, IN_B], B);
    expect(state.elsewhereHosts).toEqual([{ id: "in-a", name: "box-a", online: false, elsewhere: true }]);
    cutOff(state);
    expect([state.paneCutOff("in-a"), state.paneCutOff("in-b")]).toEqual([false, true]);
  });

  it("and the phone's head does not say that it reconnects, which it says of a host of this workspace", () => {
    const state = open(SEEN_FROM_B, [LOCAL, IN_B], B);
    state.hostTransports = { "in-a": "reconnecting", "in-b": "open" };
    expect(state.reconnecting).toBe(false);
    state.hostTransports = { "in-a": "reconnecting", "in-b": "reconnecting" };
    expect(state.reconnecting).toBe(true);
    const page = readFileSync(new URL("../src/routes/(shell)/terminals/+page.svelte", import.meta.url), "utf8");
    expect(page).toContain("shell.reconnecting ? i18n.t.dash.terminal.reconnecting");
  });

  it("is an ordinary host again in its own workspace", () => {
    const state = open(prefs({ connection: "a", hosts: [{ id: "in-a", name: "box-a" }] }), [LOCAL, IN_A], A);
    expect(state.elsewhereHosts).toEqual([]);
  });

  it("says where the host is, in place of 'not reachable'", () => {
    const state = open(SEEN_FROM_B, [LOCAL, IN_B], B);
    // The first pane alone: every pane carries the words of its own state.
    const draw = (hosts: unknown[]): string =>
      render(TerminalGrid as never, { props: { layout: state.layout, hosts, adapter: {} } as never }).body.split('data-pdmux-pane="2"')[0]!;
    const words = draw([...state.gridHosts, ...state.elsewhereHosts]);
    expect(words).toContain("another workspace");
    expect(words).toContain("box-a");
    expect(words).not.toContain("not reachable");
    expect(draw(state.gridHosts)).toContain("not reachable");
  });
});

describe("[TC-PDDESKTOP-085] only an answer about this pane and this host list takes a pane away", () => {
  const answered = (connection: string, hosts: string[] = []): InstanceType<typeof ListedHosts> => {
    const known = new ListedHosts();
    known.note([LOCAL], A);
    known.noteLayouts(prefs({ connection, hosts: hosts.map((id) => ({ id, name: id })) }));
    return known;
  };

  it("of the same connection as the list", () => {
    expect(answered("a").gone("in-a", "account")).toBe(true);
    expect(answered("b").gone("in-a", "account")).toBe(false);
    expect(answered("a", ["in-a"]).gone("in-a", "account")).toBe(false);
    expect(answered("a").gone("never-saved", "account")).toBe(false);
  });

  it("given after the host left the list: a listed host that leaves it may have moved", () => {
    const known = answered("a");
    known.note([LOCAL, IN_A], A);
    known.note([LOCAL], A);
    expect(known.gone("in-a", "account")).toBe(false);
    known.noteLayouts(SEEN_FROM_A);
    expect(known.gone("in-a", "account")).toBe(true);
  });

  it("so a pane added just before the switch survives a host removal in the other workspace", async () => {
    const state = open(SEEN_FROM_A, [LOCAL, IN_A, host("new-in-a")], A);
    state.apply(assignSlot(state.layout, firstEmptyIndex(state.layout), { hostId: "new-in-a", kind: "attach", session: "fresh" }));
    listed([LOCAL, IN_B], B);
    read.mockResolvedValue(SEEN_FROM_B);
    putLayout.mockRejectedValue(new TypeError("the server is away"));
    await follow(state);
    remove.mockResolvedValue({ credentialsLeft: [] });
    listed([LOCAL], B);
    await state.removeHost("in-b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessions(state)).toEqual(["remote", "mine", "fresh"]);
    for (const slots of saved()) expect(slots).toEqual(["remote", "mine", "fresh"]);
  });

  it("and the host the person deletes here loses its panes at once, saved or not", async () => {
    const state = open(SEEN_FROM_A, [LOCAL, IN_A, IN_B], A);
    state.apply(assignSlot(state.layout, firstEmptyIndex(state.layout), { hostId: "in-b", kind: "attach", session: "theirs" }));
    remove.mockResolvedValue({ credentialsLeft: [] });
    listed([LOCAL, IN_A], A);
    await state.removeHost("in-b");
    expect(sessions(state)).toEqual(["remote", "mine"]);
  });
});

describe("[TC-PDDESKTOP-085] what the page does when the app's connection changes", () => {
  it("reads the layouts first, then its own data, then the hosts", async () => {
    const order: string[] = [];
    const state = open(SEEN_FROM_A, [LOCAL, IN_A], A);
    read.mockImplementation(async () => { order.push("layouts"); return SEEN_FROM_B; });
    list.mockImplementation(async (tell?: (from: HostsFrom | null) => void) => { order.push("hosts"); tell?.(B); return [LOCAL, IN_B]; });
    await state.followConnection(false, async () => { order.push("page"); });
    expect(order.filter((step, at) => order.indexOf(step) === at)).toEqual(["layouts", "page", "hosts"]);
    expect(state.elsewhereHosts.map((entry) => entry.id)).toEqual(["in-a"]);
  });

  it("the shell hands it both kinds of change", async () => {
    const source = readFileSync(new URL("../src/routes/(shell)/+layout.svelte", import.meta.url), "utf8");
    expect(source).toMatch(/reload: \(signInChanged\) => shell\.followConnection\(signInChanged, invalidateAll\)/);
  });
});

/** The web edition: one organization is active, and the list and the layouts both name it. */
describe("[TC-PDDESKTOP-088] the web page keeps the panes of the person's other organizations", () => {
  const ORG_A: HostsFrom = { connection: "org-a" }, ORG_B: HostsFrom = { connection: "org-b" };
  const web = (elsewhere: ElsewhereHosts): PrefsView => ({ ...prefs(elsewhere), layoutSet: undefined });
  const FROM_B = web({ connection: "org-b", hosts: [{ id: "in-a", name: "box-a" }] });
  const FROM_A = web({ connection: "org-a", hosts: [] });

  it("a list names its organization, and an older server's none", () => {
    expect(hostsFrom(new Headers({ "x-pdmux-connection": "org-a" }))).toEqual(ORG_A);
    expect(hostsFrom(new Headers())).toBeNull();
  });

  it("on a load with another organization active, and in the next save", async () => {
    const state = open(FROM_B, [LOCAL, IN_B], ORG_B);
    expect(state.elsewhereHosts.map((entry) => entry.name)).toEqual(["box-a"]);
    state.toggleList();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved()).toEqual([["remote", "mine"]]);
  });

  it("in a tab that only receives a layout saved with such a pane", async () => {
    const before = web({ connection: "org-b", hosts: [] });
    before.layouts = [{ ...before.layouts[0]!, payload: { ...before.layouts[0]!.payload, slots: [pane("2", "local", "mine")] } }];
    const state = open(before, [LOCAL, IN_B], ORG_B);
    listed([LOCAL, IN_B], ORG_B);
    read.mockResolvedValue({ ...FROM_B, layouts: [{ ...FROM_B.layouts[0]!, revision: 8 }] });
    (state as unknown as { layoutChanged: (notice: unknown) => void }).layoutChanged({ name: "default", revision: 8, writer: "another" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    expect(putLayout).not.toHaveBeenCalled();
  });

  it("when another tab makes another organization active, and then it says where the host is", async () => {
    const state = open(FROM_A, [LOCAL, IN_A], ORG_A);
    listed([LOCAL, IN_B], ORG_B);
    read.mockResolvedValue(FROM_B);
    await state.feed.refresh();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    expect(putLayout).not.toHaveBeenCalled();
    expect(state.elsewhereHosts.map((entry) => entry.id)).toEqual(["in-a"]);
  });

  it("and drops the pane of a host that is nowhere, on a load and on a layout received", async () => {
    const nowhere = web({ connection: "org-b", hosts: [] });
    expect(sessions(open(nowhere, [LOCAL, IN_B], ORG_B))).toEqual(["mine"]);
    const state = open(FROM_B, [LOCAL, IN_B], ORG_B);
    listed([LOCAL, IN_B], ORG_B);
    read.mockResolvedValue(nowhere);
    (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved()).toEqual([["mine"]]);
  });
});

describe("[TC-PDDESKTOP-089] a pane nobody could be asked about", () => {
  it("stays, is not saved away, and does not claim another workspace", async () => {
    const unsure = prefs({ connection: "b", hosts: [], unsure: ["in-a"] });
    const state = open(unsure, [LOCAL, IN_B], B);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    listed([LOCAL, IN_B], B);
    read.mockResolvedValue(unsure);
    await follow(state);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    expect(putLayout).not.toHaveBeenCalled();
    expect(state.elsewhereHosts).toEqual([]);
  });
});

describe("[TC-PDDESKTOP-103] a pane of a computer that is a host in no workspace", () => {
  const KEY = "host:3b0f1f5e-0000-4000-8000-000000000001:3b0f1f5e-0000-4000-8000-000000000002";
  const ORG: HostsFrom = { connection: "org" };
  const stored = (hostId: string, revision: number, unsure: string[]): PrefsView => ({
    hostPrefs: {}, elsewhere: { connection: "org", hosts: [], unsure },
    layouts: [{ name: "default", isDefault: true, updatedAt: "", revision, payload: { mode: "split4", page: 0, slots: [pane("1", hostId, "remote"), pane("2", "local", "mine")], focusId: null, zoomId: null } }],
  }) as unknown as PrefsView;

  it("stays in what is shown and saved, and is the host's pane on an open page once the computer is shared", async () => {
    const state = open(stored(KEY, 7, [KEY]), [LOCAL], ORG);
    expect(sessions(state)).toEqual(["remote", "mine"]);
    await edit(state);
    expect(saved()).toEqual([["remote", "mine", "new"]]);
    putLayout.mockClear();
    listed([LOCAL, IN_A], ORG);
    read.mockResolvedValue(stored("in-a", 300, []));
    (state as unknown as { layoutChanged: (notice: null) => void }).layoutChanged(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.layout.slots.map((slot) => slot?.hostId)).toEqual(["in-a", "local"]);
    expect(putLayout).not.toHaveBeenCalled();
  });

  it("is a computer that is not shared here, and no host that is gone or reconnecting", () => {
    const state = open(stored(KEY, 7, [KEY]), [LOCAL], ORG);
    expect(state.elsewhereHosts).toEqual([{ id: KEY, name: "", online: false, elsewhere: true, unshared: true }]);
    state.transportLoss.lost = { [KEY]: true };
    state.hostTransports = { [KEY]: "reconnecting" };
    expect([state.paneCutOff(KEY), state.reconnecting]).toEqual([false, false]);
    const hosts = [...state.gridHosts, ...state.elsewhereHosts.map((entry) => ({ ...entry, name: "Computer not shared here" }))];
    const body = render(TerminalGrid as never, { props: { layout: state.layout, hosts, adapter: {} } as never }).body.split('data-pdmux-pane="2"')[0]!;
    expect(body).toContain("a computer that is not shared here");
    expect(body).not.toContain("not reachable");
    expect(body).not.toContain("data-pdmux-detach");
    expect(body).not.toContain("data-pdmux-history");
    // The key is in attributes that name the pane to the app; no text a person reads has it.
    expect(body.replace(/<[^>]*>/g, "")).not.toContain(KEY);
    const page = readFileSync(new URL("../src/routes/(shell)/terminals/+page.svelte", import.meta.url), "utf8");
    expect(page).toContain("host.unshared ? i18n.t.pdmux.pane.unsharedHost");
  });
});
