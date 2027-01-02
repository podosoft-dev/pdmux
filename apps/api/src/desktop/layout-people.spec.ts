import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readLayoutSaves } from "@pdmux/core";
import { UserLayout } from "../prefs/user-layout.entity";
import { DesktopConnection } from "./desktop-connection.entity";
import { DesktopRecord } from "./desktop-record.entity";
import { getAuth } from "../auth/auth-provider";
import { ProductLogger } from "../logging/product-logger";
import { decideLayout } from "./layout-merge";
import { upgradeAccounts } from "./server-accounts";
import { serverIdentity } from "./server-identity";
import { codeOf, COOKIE, pane, panesOf, payloadOf, SERVER, World } from "./testing/signed-out-harness";

/** Whose layouts a desktop keeps, and which side of a layout a sync keeps. */
const B = "org-b";
const AHEAD = 3_600_000;
let world: World;

const settle = async (): Promise<void> => { await world.sync(); await world.sync(); };
const onServer = async (userId = "remote", name = "default") => payloadOf((await world.server.prefs.readAccount(userId)).layouts, name);
const onDesktop = async (name = "default") => payloadOf((await world.read()).layouts, name);
const names = async (): Promise<string[]> => (await world.read()).layouts.map((row) => row.name).sort();
const idsOf = (payload: Record<string, unknown> | undefined): string[] => ((payload?.slots ?? []) as Array<{ id: string } | null>).flatMap((slot) => (slot ? [slot.id] : [])).sort();
const putOnServer = (userId: string, slots: unknown[], more: Record<string, unknown> = {}, name = "default") =>
  world.server.prefs.putLayout(userId, name, { mode: "split4", slots, revision: Date.now(), ...more }, name === "default");
/** A grid saved on the desktop's screen, as the web edition sends it. */
const arrange = async (slots: unknown[], name = "default"): Promise<void> => {
  const { layouts, layoutSet } = await world.read();
  const now = layouts.find((row) => row.name === name);
  await world.save({ mode: "split4", ...now?.payload, slots }, layoutSet ?? null, now?.revision, name);
};
const mirrorOf = async (id: string): Promise<string[]> =>
  (await world.desktopData.getRepository(DesktopRecord).findBy({ key: `host:server:${id}` })).flatMap((row) => (row.hostId ? [row.hostId] : []));
/** The computer of an app updated from 0.34.0, whose shell holds a saved sign-in. */
const updated = async (name: string, before: () => void = () => undefined): Promise<void> => {
  await world.close(); mock.restore(); before();
  world = await World.left(name);
  await world.control("saved-session");
};
const stored = () => (world.desktop.router.client as unknown as { state: { layoutHome?: string | null; accounts: Record<string, { url: string; scopeId: string; person: string }> } }).state;
/** Done while the server cannot be reached, so no sync has sent it. */
const away = async (work: () => Promise<void>): Promise<void> => {
  world.mood = "unreachable";
  await world.sync().catch(() => undefined);
  await work();
};

/** Signs in while no synchronization gets through. */
const interrupted = async (): Promise<void> => {
  const { fetch: real } = globalThis;
  globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
    if (String(request[0]).endsWith("/desktop/sync")) throw new TypeError("away");
    return real(...request);
  }, { preconnect: (): void => {} });
  try { expect((await world.signIn()).status).toBe(200); } finally { globalThis.fetch = real; }
};

beforeEach(async () => {
  world = await World.signedIn();
  world.organizations = [{ id: B, name: "B" }];
  await world.move(null);
});
afterEach(async () => { await world.close(); mock.restore(); });

describe("[TC-PDDESKTOP-092] each person on each server has their own account layouts", () => {
  const second = pane("s", "3b0f1f5e-0000-4000-8000-000000000002");
  const own = [second.hostId as string];

  it("two people in turn: neither arrangement reaches the other, on the server or on the screen", async () => {
    await putOnServer("second", [second], { revision: Date.now() - AHEAD });
    const first = panesOf(await onServer());
    await world.become("second"); await settle();
    expect(panesOf(await onDesktop())).toEqual(own);
    expect(panesOf(await onServer("second"))).toEqual(own);
    await arrange([second, pane("b", world.local)]); await settle();
    expect(panesOf(await onServer("second"))).toHaveLength(2);
    expect(panesOf(await onServer())).toEqual(first);
    await world.become("remote"); await settle();
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local]);
    expect(panesOf(await onServer())).toEqual(first);
  });

  it("an edit made while the server was away waits for its own person", async () => {
    await putOnServer("second", [second], { revision: Date.now() - AHEAD });
    await away(() => arrange([pane("a", world.mirror), pane("b", world.local), pane("late", world.local)]));
    world.mood = "up";
    await world.become("second"); await settle();
    expect(JSON.stringify(world.sent)).not.toContain("late");
    expect(panesOf(await onServer("second"))).toEqual(own);
    await world.become("remote"); await settle();
    expect(idsOf(await onServer())).toEqual(["a", "b", "late"]);
  });

  it("a second person without a layout starts with none, and the first one's is not sent for them", async () => {
    await world.become("second"); await settle();
    expect((await world.read()).layouts).toEqual([]);
    expect(await onServer("second")).toBeUndefined();
    await arrange([pane("x", world.local)]); await settle();
    expect(idsOf(await onServer("second"))).toEqual(["x"]);
  });

  it("a save made on the first person's layouts is refused once the second is signed in", async () => {
    const { layoutSet, layouts } = await world.read();
    await world.become("second");
    expect(await codeOf(world.save(layouts[0]!.payload, layoutSet!))).toBe("LAYOUT_SET_CHANGED");
  });

  it("an update keeps the one set there is for the person it was last synchronized with", async () => {
    await updated("edited");
    await putOnServer("second", [second], { revision: Date.now() - AHEAD });
    expect(idsOf(await onDesktop())).toEqual(["a", "b", "late"]);
    await world.become("second"); await settle();
    expect(panesOf(await onServer("second"))).toEqual(own);
    await world.become("remote"); await settle();
    expect(idsOf(await onDesktop())).toEqual(["a", "b", "late"]);
    expect(idsOf(await onServer())).toEqual(["a", "b", "late"]);
  });

  it("an update keeps what both sides last had: what the web took out meanwhile does not come back", async () => {
    await updated("synced");
    const { slots, ...rest } = (await onServer())!;
    await putOnServer("remote", (slots as Array<{ id: string } | null>).map((slot) => (slot?.id === "b" ? null : slot)), rest);
    await world.server.prefs.removeLayout("remote", "web-made");
    await world.move(null); await settle();
    expect(idsOf(await onDesktop())).toEqual(["a"]);
    expect(idsOf(await onServer())).toEqual(["a"]);
    expect(await names()).toEqual(["default"]);
  });

  it.each(["moved", "moved-two-people", "moved-two-servers"])("an update after the server moved keeps the person's set, its base and the edits since (%s)", async (state) => {
    await updated(state);
    expect(idsOf(await onDesktop())).toEqual(["a", "b", "late"]);
    const { slots, ...rest } = (await onServer())!;
    await putOnServer("remote", (slots as Array<{ id: string } | null>).map((slot) => (slot?.id === "b" ? null : slot)), rest);
    await world.move(null); await settle();
    expect((await world.status()).error).toBeNull();
    for (const now of [await onDesktop(), await onServer()]) expect(idsOf(now)).toEqual(["a", "late"]);
    // Each pane names a host the screens list, not the row of the old address.
    const listed = (await world.list()).map((host) => host.id);
    for (const hostId of panesOf(await onDesktop()).filter(Boolean)) expect(listed).toContain(hostId);
    world.sent.splice(0);
    await world.become("second"); await settle();
    expect(JSON.stringify(world.sent)).not.toContain("late");
  });

  it("an update after the move does not take a pane from the web by what an earlier workspace had", async () => {
    await updated("workspaces");
    await putOnServer("remote", [...((await onServer())!.slots as unknown[]), { ...pane("c", panesOf(await onServer())[0]!) }]);
    await world.move(null); await settle();
    for (const now of [await onDesktop(), await onServer()]) expect(idsOf(now)).toEqual(["b", "c"]);
  });

  it("an update sends the set to nobody where the selected person is not surely the one who synchronized last", async () => {
    const warned: string[] = [];
    await updated("lent", () => { spyOn(ProductLogger.prototype, "warn").mockImplementation((text) => { warned.push(text); }); });
    const rows = () => world.desktopData.getRepository(UserLayout).find({ where: { userId: "local" }, order: { name: "ASC" } });
    const before = await rows();
    expect(before.length).toBeGreaterThan(0);
    const servers = [await onServer("remote"), await onServer("second")];
    for (const person of ["second", "remote", "third"]) { await world.become(person); await settle(); }
    expect(JSON.stringify(world.sent)).not.toContain("private");
    expect([await onServer("remote"), await onServer("second"), await onServer("third")]).toEqual([...servers, undefined]);
    expect(await rows()).toEqual(before);
    expect(warned.filter((text) => text.includes("sent to no server"))).toHaveLength(1);
  });

  it("an update asks of the set what only the selected person's last synchronization left, and nothing of another's", async () => {
    const left = await Bun.file(join(__dirname, "testing/left-by-0.34.0/moved-two-people.json")).json() as { desktop: { desktop_connections: Array<{ state: string }> } };
    const read = () => JSON.parse(left.desktop.desktop_connections[0]!.state) as Parameters<typeof upgradeAccounts>[0];
    const last = (userId: string) => Object.values(read().accounts).find((account) => account.userId === userId && Object.keys(account.bases).length > 0)!.bases["layout:default"]!.record.value as { payload: { slots: unknown[] } };
    const mine = last("remote"), other = last("second").payload.slots;
    const owned = (...slots: unknown[]): boolean => {
      const state = read();
      upgradeAccounts(state, [["layout:default", { ...mine, payload: { ...mine.payload, slots } }]]);
      return state.layoutHome !== null;
    };
    const added = { ...pane("new", "nobody-synchronized-it") };
    expect(owned(...mine.payload.slots, added)).toBe(true);
    expect(owned(...mine.payload.slots, ...other)).toBe(false);
    expect(owned(added)).toBe(false);
  });

  it("an update that ends before its first synchronization, and runs again, loses no edit", async () => {
    await updated("edited");
    for (let end = 0; end < 2; end += 1) { world.stop(); await world.start(); }
    await world.move(null); await settle();
    for (const now of [await onDesktop(), await onServer()]) expect(idsOf(now)).toEqual(["a", "b", "late"]);
  });

  it("an update while signed out goes on with what the only person had then, signed out and in their account", async () => {
    await world.close(); mock.restore();
    world = await World.left("signed-out");
    const seen = await world.read();
    expect([seen.layoutSet, idsOf(payloadOf(seen.layouts))]).toEqual(["signed-out", ["out"]]);
    await world.move(null); await settle();
    for (const now of [await onDesktop(), await onServer()]) expect(idsOf(now)).toEqual(["out"]);
  });

  it("the set an update gave to nobody is where the signed-out layouts start, without the server's hosts", async () => {
    await updated("lent");
    expect((await world.read()).layouts).toEqual([]);
    await world.control("disconnect");
    const seen = await world.read();
    expect([seen.layoutSet, idsOf(payloadOf(seen.layouts))]).toEqual(["signed-out", ["b", "private"]]);
    await world.become("second"); await settle();
    expect(JSON.stringify(world.sent)).not.toContain("private");
  });

  it("an update of an app that never got through to its server is a first sign-in of its only person", async () => {
    await updated("never");
    expect(idsOf(await onDesktop())).toEqual(["only"]);
    const before = await onServer();
    await world.move(null); await settle();
    expect(await onServer()).toEqual(before);
    expect(idsOf(await onDesktop())).toEqual(["a"]);
    await world.control("disconnect");
    expect(idsOf(await onDesktop())).toEqual(["only"]);
  });

  it("somebody who signed in while the app was back on 0.34.0 is not the owner of the first set", async () => {
    await updated("back-another");
    expect((await world.read()).layoutSet).not.toBe("account");
    const server = await onServer();
    await world.become("remote"); await settle();
    // What the older app left is not the first person's either, and their layouts did not go with it.
    expect(await onServer()).toEqual(server);
    expect(idsOf(await onDesktop())).toEqual(["a", "b"]);
    expect(JSON.stringify(world.sent)).not.toContain('"x"');
  });

  it("and the first person keeps it where they synchronized last there", async () => {
    await updated("back-same");
    expect([(await world.read()).layoutSet, idsOf(await onDesktop())]).toEqual(["account", ["a", "b", "more"]]);
    await world.become("second"); await settle();
    expect(JSON.stringify(world.sent)).not.toContain("more");
  });
});

describe("[TC-PDDESKTOP-092] the first sign-in of a computer leaves the account's layouts as they are", () => {
  /** What the app's first start makes (`LocalAgent.seedLayout`). */
  const start = () => ({ id: "slot-1", hostId: world.local, kind: "new", session: "main", backend: "native", intent: "ensure" });
  /** A new profile with this computer's layout, and the account's layouts on the server, whose clock may be another. */
  const fresh = async (slots: () => unknown[], account: Record<string, string[]>, ahead = 0): Promise<void> => {
    await world.close(); mock.restore();
    world = await World.open();
    await world.server.prefs.deleteLayout("remote", "default");
    for (const [name, ids] of Object.entries(account)) await putOnServer("remote", ids.map((id) => pane(id, world.remote)), { revision: Date.now() + ahead }, name);
    await arrange(slots());
  };
  const signedOut = async () => { await world.control("disconnect"); return world.read(); };
  const serverAll = async () => (await world.server.prefs.readAccount("remote")).layouts.map(({ name, payload, isDefault }) => ({ name, payload, isDefault }));

  it.each([
    ["one", { default: ["a", "b"] }, -AHEAD], ["one, written later", { default: ["a", "b"] }, AHEAD],
    ["one with the same pane id", { default: ["slot-1", "b"] }, -AHEAD], ["several", { default: ["a"], "web-made": ["c", "d"] }, -AHEAD],
    ["one of another name", { "web-made": ["c"] }, -AHEAD],
  ] as const)("with %s on the server", async (_what, account, ahead) => {
    await fresh(() => [start()], account as unknown as Record<string, string[]>, ahead);
    const before = await serverAll();
    expect((await world.signIn()).status).toBe(200);
    await settle();
    expect(await serverAll()).toEqual(before);
    expect(world.sent.filter((change) => change.kind === "layout")).toEqual([]);
    expect(await names()).toEqual(Object.keys(account).sort());
    for (const [name, ids] of Object.entries(account)) expect(idsOf(await onDesktop(name))).toEqual([...ids].sort());
    const out = await signedOut();
    expect([out.layoutSet, out.layouts.map((row) => row.name), payloadOf(out.layouts)?.slots]).toEqual(["signed-out", ["default"], [start()]]);
  });

  it.each([["none", {}], ["one without a pane", { default: [] }]])("with %s on the server the account gets this computer's", async (_what, account) => {
    await fresh(() => [start()], account);
    await world.signIn(); await settle();
    for (const now of [await onServer(), await onDesktop()]) expect(idsOf(now)).toEqual(["slot-1"]);
    expect(payloadOf((await signedOut()).layouts)?.slots).toEqual([start()]);
  });

  it("panes and layouts the person arranged before it stay on this computer, signed out", async () => {
    await fresh(() => [start(), pane("mine", world.local)], { default: ["a"] });
    const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "split2", slots: [pane("o", world.local)] });
    const before = await serverAll();
    // The server is not reached at once, and the person goes on.
    const { fetch: real } = globalThis;
    globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
      if (String(request[0]).endsWith("/desktop/sync")) throw new TypeError("away");
      return real(...request);
    }, { preconnect: (): void => {} });
    await world.signIn();
    globalThis.fetch = real;
    await arrange([start(), pane("mine", world.local), pane("later", world.local)]);
    await settle();
    expect(await serverAll()).toEqual(before);
    expect([await names(), idsOf(await onDesktop())]).toEqual([["default"], ["a"]]);
    const { layouts } = await signedOut();
    expect([idsOf(payloadOf(layouts)), idsOf(payloadOf(layouts, own.name))]).toEqual([["later", "mine", "slot-1"], ["o"]]);
    // Signing in again changes neither side.
    await world.signIn(); await settle();
    expect([await serverAll(), idsOf(await onDesktop())]).toEqual([before, ["a"]]);
  });

  it("nor does a second person's, whose first sign-in comes later", async () => {
    await putOnServer("second", [pane("s", "3b0f1f5e-0000-4000-8000-000000000002")], { revision: Date.now() - AHEAD });
    const before = await onServer("second");
    await world.control("disconnect");
    await arrange([start()]);
    await world.become("second"); await settle();
    expect(await onServer("second")).toEqual(before);
    expect(idsOf(await onDesktop())).toEqual(["s"]);
    expect(idsOf(payloadOf((await signedOut()).layouts))).toEqual(["slot-1"]);
  });

  describe("[TC-PDDESKTOP-102] that was interrupted before the first synchronization", () => {
    const later = () => pane("later", world.local);

    it.each([["a", { default: ["a"] }], ["none", {}]])("the panes added after signing in again stay signed out (%s on the server)", async (_what, account) => {
      await fresh(() => [start()], account as Record<string, string[]>);
      const before = await serverAll();
      await interrupted();
      expect(idsOf(payloadOf((await signedOut()).layouts))).toEqual(["slot-1"]);
      await interrupted();
      await arrange([start(), later()]);
      const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "split2", slots: [pane("o", world.local)] });
      world.stop(); await world.start();
      await world.signIn(); await settle();
      if (before.length > 0) expect([await serverAll(), await names(), idsOf(await onDesktop())]).toEqual([before, ["default"], ["a"]]);
      else expect(idsOf(await onServer())).toEqual(["later", "slot-1"]);
      const { layouts } = await signedOut();
      expect([idsOf(payloadOf(layouts)), idsOf(payloadOf(layouts, own.name))]).toEqual([["later", "slot-1"], ["o"]]);
      expect(layouts.filter((row) => row.isDefault).map((row) => row.name)).toEqual(["default"]);
    });

    it("what was arranged signed out meanwhile stays too, and what was closed on either side stays closed", async () => {
      await fresh(() => [start(), pane("out", world.local), pane("in", world.local)], { default: ["a"] });
      await interrupted(); await signedOut();
      await arrange([start(), null, pane("in", world.local), pane("there", world.local)]);
      await interrupted();
      await arrange([start(), pane("out", world.local), null, later()]);
      await settle();
      expect(idsOf(payloadOf((await signedOut()).layouts))).toEqual(["later", "slot-1", "there"]);
    });

    it("a layout deleted signed out does not come back when nothing was changed in it", async () => {
      await fresh(() => [start()], { default: ["a"] });
      const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "tab", slots: [pane("o", world.local)] });
      await interrupted(); await signedOut();
      await world.desktop.prefs.removeLayout("local", own.name);
      await interrupted(); await arrange([start(), later()]); await settle();
      expect((await signedOut()).layouts.map((row) => row.name)).toEqual(["default"]);
    });

    it("a state that does not say what the signed-out layouts started from (0.34.1) loses no pane", async () => {
      await fresh(() => [start()], { default: ["a"] });
      await interrupted(); await signedOut(); await arrange([start(), pane("there", world.local)]);
      await interrupted(); await arrange([start(), later()]);
      world.stop();
      const rows = world.desktopData.getRepository(DesktopConnection);
      const row = await rows.findOneByOrFail({ userId: "local" });
      delete row.state.signedOutFrom;
      await rows.save({ userId: "local", state: row.state });
      await world.start(); await world.signIn(); await settle();
      expect(idsOf(payloadOf((await signedOut()).layouts))).toEqual(["later", "slot-1", "there"]);
    });

    it("nothing of another person gets in, and no pane of a server's host", async () => {
      await fresh(() => [start()], { default: ["a"] });
      await putOnServer("second", [pane("s", "3b0f1f5e-0000-4000-8000-000000000002")]);
      await interrupted(); await arrange([start(), later()]); await signedOut();
      await world.become("second"); await settle();
      await arrange([...((await onDesktop())!.slots as unknown[]), pane("private", world.local)]); await settle();
      await world.control("disconnect");
      world.server.session.user.id = "remote";
      await interrupted();
      // One synchronization that brings the hosts and ends before the layouts.
      const ends = spyOn(world.desktop.prefs, "startSignedOut").mockRejectedValueOnce(new Error("disk"));
      await world.sync().catch(() => undefined); ends.mockRestore();
      const [mirror] = (await mirrorOf(world.remote)).slice(-1);
      await arrange([start(), later(), pane("on-server", mirror!), pane("last", world.local)]);
      await settle();
      expect(idsOf(payloadOf((await signedOut()).layouts))).toEqual(["last", "later", "slot-1"]);
      expect(idsOf(await onServer("second"))).toEqual(["private", "s"]);
    });

    it("keeps every layout, also where both sets together are more than one person may make", async () => {
      await fresh(() => [start()], { default: ["a"] });
      await interrupted(); await signedOut();
      const make = async (what: string) => { for (let at = 1; at < 12; at += 1) await world.desktop.prefs.createLayout("local", `${what} ${at}`, { mode: "tab", slots: [pane(`${what}${at}`, world.local)] }); };
      await make("out"); await interrupted(); await make("in"); await settle();
      expect((await world.status()).error).toBeNull();
      expect((await signedOut()).layouts).toHaveLength(23);
    });

    it("a pane that got another id signed out is there once after five failures", async () => {
      await fresh(() => [start()], { default: ["a"] });
      await interrupted(); await signedOut();
      await arrange([start(), { ...pane("slot-2", world.local), session: "there" }]);
      await interrupted();
      await arrange([start(), { ...pane("slot-2", world.local), session: "later" }]);
      for (let time = 0; time < 5; time += 1) {
        // The set is carried over, and storing that the start is over fails.
        const fails = spyOn(world.desktop.router.client as unknown as { started(): void }, "started").mockImplementation(() => { throw new Error("disk"); });
        await world.sync().catch(() => undefined);
        expect(fails).toHaveBeenCalled();
        fails.mockRestore();
      }
      await settle();
      const { layouts } = await signedOut();
      expect((payloadOf(layouts)!.slots as Array<{ session: string }>).map((slot) => slot.session).sort()).toEqual(["later", "main", "there"]);
    });

    it.each([["before any of them is taken", "layout:"], ["after one was", "layout:web-made"]])("five failures %s leave one set of each, and no copy", async (_when, refused) => {
      await fresh(() => [start()], { default: ["a"], "web-made": ["c"] });
      const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "tab", slots: [pane("o", world.local)] });
      await interrupted(); await signedOut(); await interrupted();
      await arrange([start(), later()]);
      for (let time = 0; time < 5; time += 1) {
        const { service } = world.desktop.router, apply = service.apply.bind(service);
        const fails = spyOn(service, "apply").mockImplementation((session, record, workspaces) => record.key.startsWith(refused) ? Promise.reject(new Error("disk")) : apply(session, record, workspaces));
        await world.sync().catch(() => undefined);
        expect((await world.status()).error).toBe("DESKTOP_SYNC_FAILED");
        fails.mockRestore();
        world.stop(); await world.start(); await interrupted();
      }
      await settle();
      expect([idsOf(await onDesktop()), idsOf(await onDesktop("web-made")), await names()]).toEqual([["a"], ["c"], ["default", "web-made"]]);
      const { layouts } = await signedOut();
      expect(Object.fromEntries(layouts.map((row) => [row.name, idsOf(row.payload)]))).toEqual({ default: ["later", "slot-1"], [own.name]: ["o"] });
      expect(await world.desktopData.getRepository(UserLayout).count()).toBe(4);
      for (const left of ["signedOutFrom", "layoutStart"]) expect(stored()).not.toHaveProperty(left);
    });
  });
});

describe("[TC-PDDESKTOP-093] the same server at a new address", () => {
  const NEW = "https://moved.example.test";
  const moveServer = (): void => { world.addresses.clear(); world.addresses.add(NEW); world.url = NEW; };
  const accounts = () => Object.values(stored().accounts);

  it("is the one it was: the sync works, every pane stays, and an edit that waited arrives", async () => {
    await away(() => arrange([pane("a", world.mirror), pane("b", world.local), pane("late", world.mirror)]));
    world.mood = "up"; moveServer();
    await world.move(null); await settle();
    expect(await world.status()).toMatchObject({ connected: true, error: null, serverUrl: NEW });
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local, world.mirror]);
    expect(panesOf(await onServer()).filter((id) => id === world.remote)).toHaveLength(2);
    expect(await mirrorOf(world.remote)).toEqual([world.mirror]);
    expect(accounts().map((account) => account.url)).toEqual([NEW]);
  });

  it("also for its other workspaces, which were not opened at the new address yet", async () => {
    const box = (await world.server.hosts.create(B, { label: "box-b" })).id;
    await world.move(B); await settle();
    const [mirror] = await mirrorOf(box);
    await arrange([pane("a", world.mirror), pane("c", mirror!)]); await settle();
    moveServer();
    await world.move(null); await settle();
    expect(accounts().map((account) => account.url)).toEqual([NEW, NEW]);
    expect(panesOf(await onServer())).toEqual([world.remote, box]);
    await world.move(B); await settle();
    expect(panesOf(await onDesktop())).toEqual([world.mirror, mirror!]);
    expect(accounts()).toHaveLength(2);
  });

  it("that does not say who it is: the sync works, with the layouts the server has", async () => {
    await updated("synced");
    world.serverId = undefined;
    moveServer();
    const before = await onServer();
    await world.move(null); await settle();
    expect(await world.status()).toMatchObject({ connected: true, error: null });
    expect(await onServer()).toEqual(before);
    expect(panesOf(await onDesktop())).toHaveLength(2);
    expect(panesOf(await onDesktop())).not.toContain(null);
  });

  describe("is known by a word made from its secret and the person", () => {
    const before = process.env.BETTER_AUTH_SECRET;
    const secret = (value: string | undefined): void => { if (value === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = value; };
    const who = (id: string, key = false) => ({ user: { id }, ...(key ? { apiKey: { keyId: "k", tier: "admin" as const } } : {}) });
    beforeEach(() => secret("a".repeat(40)));
    afterEach(() => secret(before));

    it("which only that person's sessions hear, and no API key", async () => {
      spyOn((await getAuth().$context).adapter, "findMany").mockResolvedValue([]);
      const ask = (cookie: string) => world.server.app.handle(new Request(`${SERVER}/desktop/context`, { headers: { cookie } }));
      const word = serverIdentity(who("remote"))!;
      expect(await (await ask(COOKIE)).json()).toMatchObject({ userId: "remote", server: word });
      const refused = await ask("session=none");
      expect([refused.status, (await refused.text()).includes(word)]).toEqual([401, false]);
      world.server.session.user.id = "second";
      expect(await (await ask(COOKIE)).text()).not.toContain(word);
      world.server.session.user.id = "remote"; world.server.session.apiKey = { keyId: "k", tier: "admin" } as never;
      expect(await (await ask(COOKIE)).json()).not.toHaveProperty("server");
    });

    it("that no update may change", () => {
      // ⚠ A server that says another one is a new server to every desktop.
      expect(serverIdentity(who("remote"))).toBe("f57e999fde46972045e9cc25d7e00bc2497c04cb992397d08f5655f71563d30a");
    });

    it("that is another one for another secret, and none where the secret is everybody's", () => {
      const one = serverIdentity(who("remote"));
      secret("b".repeat(40));
      expect(serverIdentity(who("remote"))).not.toBe(one);
      for (const shared of [undefined, "", "change-me-in-production-min-32-characters"]) { secret(shared); expect(serverIdentity(who("remote"))).toBeUndefined(); }
    });
  });

  it("is known at the new address when it said who it is only after an update, without another sign-in", async () => {
    await updated("synced");
    world.serverId = undefined;
    await world.move(null);
    world.serverId = "server-one";
    await settle();
    moveServer();
    await world.move(null); await settle();
    expect(accounts().map((account) => account.url)).toEqual([NEW]);
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local]);
  });

  it("another server that takes the address over while the app is connected gets nothing", async () => {
    await arrange([pane("late", world.local)]);
    world.serverId = "server-two"; world.sent.splice(0);
    expect(await codeOf(world.sync())).toBe("DESKTOP_SCOPE_CHANGED");
    expect([world.sent, (await world.status()).signedIn]).toEqual([[], false]);
  });

  it("is not another server at the old address, even one with the same person in it", async () => {
    await away(() => arrange([pane("late", world.local)]));
    world.mood = "up"; world.serverId = "server-two";
    const before = await onServer();
    await world.move(null); await settle();
    expect(await onServer()).toEqual(before);
    expect(JSON.stringify(world.sent)).not.toContain("late");
    // An account of its own: the first one's hosts stay with the first.
    expect(accounts()).toHaveLength(2);
    world.serverId = "server-one";
    await world.move(null); await settle();
    expect(idsOf(await onServer())).toEqual(["late"]);
  });
});

describe("[TC-PDDESKTOP-093] another computer of the person, whose host is in the personal space and in an organization", () => {
  const deviceId = "a0000000-0000-4000-8000-00000000000a", key = `host:${deviceId}:a0000000-0000-4000-8000-0000000000a1`;
  const mirrors = async () => (await world.desktopData.getRepository(DesktopRecord).findBy({ key })).map((row) => row.hostId);
  /** That host's rows among the hosts the screens list now. */
  const listed = async (): Promise<unknown[]> => {
    const ids = await mirrors();
    return (await world.list()).map((host) => host.id).filter((id) => ids.includes(id as string));
  };
  /** Both workspaces synchronize, each with a row of its own for that host, and a pane on it names the one the screens list. */
  const expectBoth = async (): Promise<void> => {
    for (const workspace of [B, null, B]) {
      await world.move(workspace); await settle();
      expect(await world.status()).toMatchObject({ connected: true, error: null, scopeId: workspace ?? "personal:remote" });
      expect(await listed()).toHaveLength(1);
    }
    expect(new Set(await mirrors()).size).toBe(2);
    expect(await mirrors()).not.toContain(null);
    await arrange([pane("c", (await listed())[0] as string)]); await settle();
    for (const workspace of [null, B]) {
      await world.move(workspace); await settle();
      expect([idsOf(await onDesktop()), idsOf(await onServer())]).toEqual([["c"], ["c"]]);
      expect(panesOf(await onDesktop())).toEqual(await listed() as string[]);
      const { revision } = (await world.read()).layouts[0]!;
      await settle();
      expect((await world.read()).layouts[0]!.revision).toBe(revision);
    }
  };

  it("does not stop the synchronization of the workspace opened second", async () => {
    const { session, router } = world.server;
    for (const organizationId of [null, B]) {
      session.session.activeOrganizationId = organizationId;
      await router.service.sync(session, { version: 1, deviceId, name: "A", changes: [{ key, kind: "host", origin: deviceId, base: null,
        value: { label: "computer-a", address: null, description: null, tags: [], sortOrder: 1, enabled: true, services: [], roots: [] } }] });
    }
    await world.move(null); await settle();
    await expectBoth();
  });

  it("nor on a computer whose rows 0.34.0 wrote, where it had stopped", async () => {
    await updated("two-computers");
    expect(await mirrors()).toHaveLength(1);
    await expectBoth();
  });
});

describe("[TC-PDDESKTOP-093] another server at the address the first one left before an update", () => {
  it("gets nothing of it", async () => {
    await updated("moved");
    await world.move(null); await settle();
    await away(() => arrange([pane("private", world.local)]));
    world.mood = "up"; world.serverId = "server-two"; world.addresses.add(SERVER); world.url = SERVER; world.sent.splice(0);
    await world.move(null); await settle();
    expect(JSON.stringify(world.sent)).not.toContain("private");
    expect((await world.read()).layoutSet).not.toBe("account");
  });
});

describe("[TC-PDDESKTOP-094] an edit that was not sent yet outlives a workspace switch", () => {
  const edited = () => arrange([pane("a", world.mirror), pane("b", world.local), pane("new", world.local)]);
  beforeEach(async () => {
    // The server's clock is an hour ahead: the stamp of its layout is later than any the desktop makes.
    await putOnServer("remote", (await onServer())!.slots as unknown[], { revision: Date.now() + AHEAD });
    await settle();
  });

  it("where nobody changed the layout on the server", async () => {
    await edited();
    await world.move(B); await settle();
    expect(idsOf(await onServer())).toEqual(["a", "b", "new"]);
    expect(idsOf(await onDesktop())).toEqual(["a", "b", "new"]);
  });

  it.each([-AHEAD, 2 * AHEAD])("where a web screen changed it too: both edits are in it (%i)", async (ahead) => {
    await edited();
    await putOnServer("remote", [...((await onServer())!.slots as unknown[]), pane("web", world.remote)], { revision: Date.now() + ahead });
    await world.move(B); await settle();
    expect(idsOf(await onServer())).toEqual(["a", "b", "new", "web"]);
    expect(idsOf(await onDesktop())).toEqual(["a", "b", "new", "web"]);
  });

  it("where the server's write comes between the two requests of a sync", async () => {
    await edited();
    const slots = (await onServer())!.slots as unknown[];
    let requests = 0;
    const hold = (): void => {
      world.during = { path: "/desktop/sync", run: async () => {
        requests += 1;
        if (requests === 1) hold();
        else await putOnServer("remote", [...slots, pane("web", world.remote)], { revision: Date.now() - AHEAD });
      } };
    };
    hold();
    await world.sync(); await settle();
    expect(requests).toBe(2);
    expect(idsOf(await onServer())).toEqual(["a", "b", "new", "web"]);
  });

  const on = (id: string, session: string, hostId = world.local) => ({ ...pane(id, hostId), session });
  const sessions = (payload: Record<string, unknown> | undefined): string[] => ((payload?.slots ?? []) as Array<{ session: string } | null>).flatMap((slot) => (slot ? [slot.session] : [])).sort();
  /** A sync whose second answer, the one to the edit, never arrives. */
  const unanswered = async (): Promise<void> => {
    const { fetch: real } = globalThis;
    let requests = 0;
    globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
      const answer = await real(...request);
      if (String(request[0]).endsWith("/desktop/sync") && (requests += 1) === 2) throw new TypeError("connection reset");
      return answer;
    }, { preconnect: (): void => {} });
    try { await world.sync().catch(() => undefined); } finally { globalThis.fetch = real; }
  };

  it("whose answer is lost after the server stored it is there once, however often that happens", async () => {
    await arrange([on("s1", "one")]); await settle();
    await arrange([on("s1", "one"), on("s2", "mine")]);
    await putOnServer("remote", [...((await onServer())!.slots as unknown[]), on("s2", "web", world.remote)]);
    await unanswered();
    // What was sent is known to an app that starts again.
    world.stop(); await world.start(); await world.move(null);
    await unanswered(); await unanswered();
    await settle();
    for (const now of [await onServer(), await onDesktop()]) expect(sessions(now)).toEqual(["mine", "one", "web"]);
  });

  it("and what was changed here after the lost answer is sent on top of it", async () => {
    await arrange([on("s1", "one")]); await settle();
    await arrange([on("s1", "one"), on("s2", "mine")]);
    await unanswered();
    await arrange([on("s1", "one"), on("s2", "other")]);
    await settle();
    for (const now of [await onServer(), await onDesktop()]) expect(sessions(now)).toEqual(["one", "other"]);
  });

  describe("[TC-PDDESKTOP-104] with an edit on the web between the lost answer and the next sync", () => {
    /** A web screen's own save, compared and noted in the row as `PUT /prefs/layouts/:name` does. */
    const web = async (change: (slots: Array<Record<string, unknown> | null>) => unknown[], name = "default"): Promise<void> => {
      const { payload, revision } = (await world.server.prefs.readAccount("remote")).layouts.find((row) => row.name === name)!;
      await world.server.prefs.saveScreenLayout("remote", name, { ...payload, slots: change(payload.slots as never) }, undefined, "web-page", revision);
    };
    const both = async (...want: string[]): Promise<void> => {
      await settle();
      for (const now of [await onServer(), await onDesktop()]) {
        expect(sessions(now)).toEqual(want);
        expect(new Set(idsOf(now)).size).toBe(want.length);
      }
    };
    const here = async (...added: unknown[]): Promise<void> => arrange([...((await onDesktop())!.slots as unknown[]), ...added]);
    /** Here and on the web a pane was added under one id, and the answer to the merged layout is lost. */
    const collided = async (): Promise<void> => {
      await arrange([on("s1", "one")]); await settle();
      await here(on("s2", "mine"));
      await web((slots) => [...slots, on("s2", "web", world.remote)]);
      await unanswered();
      expect(sessions(await onServer())).toEqual(["mine", "one", "web"]);
    };

    it("a pane that got another id in the merge is there once", async () => {
      await collided();
      await web((slots) => [...slots, on("s9", "more", world.remote)]);
      await both("mine", "more", "one", "web");
    });

    it("also after five lost answers, each with the app started again, and nothing stays behind", async () => {
      await collided();
      for (let time = 0; time < 5; time += 1) {
        await web((slots) => [...slots, on(`s${100 * (time + 1)}`, `w${time}`, world.remote)]);
        world.stop(); await world.start(); await interrupted();
        await here(on(`s${100 * (time + 1)}`, `d${time}`));
        await unanswered();
      }
      await web((slots) => [...slots, on("s9", "more", world.remote)]);
      await both("d0", "d1", "d2", "d3", "d4", "mine", "more", "one", "w0", "w1", "w2", "w3", "w4", "web");
      expect(Object.values((stored() as unknown as { layoutPending: Record<string, object> }).layoutPending)).toEqual([{}]);
    });

    it("a pane the web renamed or closed after it arrived is not added again", async () => {
      await collided();
      await web((slots) => slots.map((slot) => (slot?.session === "mine" ? { ...slot, session: "renamed" } : slot)));
      await both("one", "renamed", "web");
      await here(on("s7", "again")); await unanswered();
      await web((slots) => slots.filter((slot) => slot?.session !== "again"));
      await both("one", "renamed", "web");
    });

    it("an equal pane that the web really added is there beside ours", async () => {
      await collided();
      await web((slots) => [...slots, on("s8", "mine")]);
      await both("mine", "mine", "one", "web");
    });

    it("an edit made here after the lost answer is kept beside the web's, with an equal pane as well", async () => {
      await collided();
      await here(on("s7", "mine"), on("s8", "here"));
      await web((slots) => [...slots, on("s9", "more", world.remote)]);
      await both("here", "mine", "mine", "more", "one", "web");
    });

    it("a pane of the web's that is closed here before the merged layout was sent stays closed", async () => {
      const box = (await world.server.hosts.create(world.server.scope, { label: "box-2" })).id;
      await collided();
      await web((slots) => [...slots, on("s9", "more", world.remote)]);
      await here(on("s7", "here"));
      // Removing a host sends no layout, and puts the two edits together here.
      const gone = await world.desktop.router.client!.cloudRequest({ hostKey: `host:server:${box}`, method: "DELETE", path: `/hosts/${(await mirrorOf(box))[0]}`, headers: {} }, null, new AbortController().signal);
      expect([gone.status, sessions(await onDesktop())]).toEqual([200, ["here", "mine", "more", "one", "web"]]);
      await arrange(((await onDesktop())!.slots as Array<{ session: string } | null>).map((slot) => (slot?.session === "more" ? null : slot)));
      await both("here", "mine", "one", "web");
    });

    it("a save that did not arrive is sent with everything in it", async () => {
      await arrange([on("s1", "one")]); await settle();
      await here(on("s2", "mine"));
      const { fetch: real } = globalThis;
      let requests = 0;
      globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
        if (String(request[0]).endsWith("/desktop/sync") && (requests += 1) === 2) throw new TypeError("never left");
        return real(...request);
      }, { preconnect: (): void => {} });
      try { await world.sync().catch(() => undefined); } finally { globalThis.fetch = real; }
      expect([requests, sessions(await onServer())]).toEqual([2, ["one"]]);
      // A pane under our id, and one equal to ours under another.
      await web((slots) => [...slots, on("s2", "web", world.remote), on("s5", "mine")]);
      await both("mine", "mine", "one", "web");
    });

    /** A sync whose edit never leaves. */
    const unsent = async (): Promise<void> => {
      const { fetch: real } = globalThis;
      let requests = 0;
      globalThis.fetch = Object.assign(async (...request: Parameters<typeof fetch>) => {
        if (String(request[0]).endsWith("/desktop/sync") && (requests += 1) === 2) throw new TypeError("never left");
        return real(...request);
      }, { preconnect: (): void => {} });
      try { await world.sync().catch(() => undefined); } finally { globalThis.fetch = real; }
      expect(requests).toBe(2);
    };

    describe("and a second save that never left before it", () => {
      beforeEach(async () => { await arrange([on("s1", "one"), on("s2", "two")]); await settle(); });

      it("a pane closed by the first and put back by the second is there", async () => {
        await arrange([on("s1", "one")]); await unanswered();
        await arrange([on("s1", "one"), on("s2", "two")]); await unsent();
        await web((slots) => [...slots, on("s9", "more", world.remote)]);
        await both("more", "one", "two");
      });

      it("a pane the first added and the web closed stays closed, and one it renamed is there once", async () => {
        await here(on("s3", "three"), on("s4", "four")); await unanswered();
        await here(on("s5", "five")); await unsent();
        await web((slots) => slots.flatMap((slot) => (slot?.session === "three" ? [] : [slot?.session === "four" ? { ...slot, session: "renamed" } : slot])));
        await both("five", "one", "renamed", "two");
      });
    });

    it("a layout made here whose first save was not answered takes what the web changed in it", async () => {
      const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "split4", slots: [on("o1", "own")] });
      await unanswered();
      await web(() => [on("o1", "renamed")], own.name);
      await settle();
      for (const now of [await onServer("remote", own.name), await onDesktop(own.name)]) expect(sessions(now)).toEqual(["renamed"]);
    });

    it("a server that does not note the save (an older one) loses no pane", async () => {
      const put = world.server.prefs.putLayout.bind(world.server.prefs);
      spyOn(world.server.prefs, "putLayout").mockImplementation((...args) => put(...(args.slice(0, 7) as Parameters<typeof put>)));
      await collided();
      await web((slots) => [...slots, on("s9", "more", world.remote), on("s8", "mine")]);
      await both("mine", "mine", "more", "one", "web");
    });

    it("the list of saves stays one a web page can read", async () => {
      await collided();
      const saves = readLayoutSaves((await world.server.prefs.readAccount("remote")).layouts.find((row) => row.name === "default")!.payload)!;
      expect(saves.from).toBeNull();
      expect(saves.list.filter((save) => save.page === "web-page")).toHaveLength(1);
      const made = saves.list.map((save) => save.on);
      expect(made).toEqual([...made].sort((a, b) => a - b));
    });
  });

  it("waits while a host is removed, which does not fail because of it", async () => {
    await edited(); world.sent.splice(0);
    const client = world.desktop.router.client!;
    const done = await client.cloudRequest({ hostKey: `host:server:${world.remote}`, method: "DELETE", path: `/hosts/${world.mirror}`, headers: {} }, null, new AbortController().signal);
    expect(done.status).toBe(200);
    expect(world.sent.filter((change) => change.kind === "layout")).toEqual([]);
    await settle();
    expect(idsOf(await onServer())).toContain("new");
  });

  it("a layout deleted here stays deleted, and comes back when it was changed on the server meanwhile", async () => {
    for (const name of ["one", "two"]) await putOnServer("remote", [], { label: name }, name);
    await settle();
    for (const name of ["one", "two"]) await world.desktop.prefs.removeLayout("local", name);
    await putOnServer("remote", [pane("web", world.remote)], { label: "two" }, "two");
    await world.move(B); await settle();
    expect(await names()).toEqual(["default", "two"]);
    expect(await onServer("remote", "one")).toBeUndefined();
  });
});

describe("[TC-PDDESKTOP-095] a layout deleted in the web edition goes from the desktop", () => {
  beforeEach(async () => { await putOnServer("remote", [], { label: "Web" }, "web-made"); await settle(); });

  it("in a workspace that was never opened there, and one not sent yet stays and is sent", async () => {
    expect(await names()).toEqual(["default", "web-made"]);
    const own = await world.desktop.prefs.createLayout("local", "Own", { mode: "tab", slots: [pane("o", world.local)] });
    await world.server.prefs.removeLayout("remote", "web-made");
    await world.move(B); await settle();
    expect(await names()).toEqual(["default", own.name].sort());
    expect(await onServer("remote", "web-made")).toBeUndefined();
    expect(await onServer("remote", own.name)).toBeDefined();
  });

  it("but not when it was edited here meanwhile", async () => {
    await arrange([pane("o", world.local)], "web-made");
    await world.server.prefs.removeLayout("remote", "web-made");
    await world.move(B); await settle();
    expect(await names()).toContain("web-made");
    expect(idsOf(await onServer("remote", "web-made"))).toEqual(["o"]);
  });

  it("and not when the server only does not know it, as after its database was restored", async () => {
    await world.server.prefs.deleteLayout("remote", "web-made");
    await world.forgetOnServer("layout:web-made");
    await world.move(B); await settle();
    expect(await names()).toContain("web-made");
    expect(await onServer("remote", "web-made")).toBeUndefined();
  });
});

describe("[TC-PDDESKTOP-094] two desktops and a web screen", () => {
  it("come to an end with their writes, whatever each of them did", () => {
    type Value = { name: string; isDefault: boolean; payload: Record<string, unknown> & { slots: Array<Record<string, unknown>> } };
    let seed = 7;
    const random = (below: number): number => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % below; };
    for (let run = 0; run < 1_000; run += 1) {
      const start: Value = { name: "default", isDefault: true, payload: { mode: "split4", slots: [pane("s1", "h")] } };
      let server = start, made = 0;
      const desktops = [0, 1].map(() => ({ base: start, mine: start }));
      const edit = (value: Value): Value => {
        const slots = [...value.payload.slots];
        const kind = random(3);
        if (kind === 0) slots.splice(random(slots.length + 1), 1);
        else if (kind === 1) slots.reverse();
        else slots.push({ ...pane(`s${slots.length + 1}`, "h"), session: `n${made += 1}` });
        return { ...value, payload: { ...value.payload, slots, focusId: null, page: random(2), revision: random(1_000) } };
      };
      const sync = (desktop: { base: Value; mine: Value }): number => {
        const decision = decideLayout({ base: desktop.base, mine: desktop.mine, theirs: server, deleted: false });
        const writes = decision.take !== "same" && decision.take !== "theirs";
        if (writes) server = decision.take === "merged" ? decision.value as Value : desktop.mine;
        desktop.base = desktop.mine = server;
        return writes ? 1 : 0;
      };
      for (let step = 0; step < 6; step += 1) {
        const who = random(3);
        if (who === 2) server = edit(server); else desktops[who]!.mine = edit(desktops[who]!.mine);
        if (random(2)) sync(desktops[random(2)]!);
      }
      let writes = 0;
      for (let round = 0; round < 10; round += 1) for (const desktop of desktops) writes += sync(desktop);
      expect(writes).toBeLessThanOrEqual(2);
      expect(desktops.map((desktop) => desktop.mine)).toEqual([server, server]);
    }
  });
});
