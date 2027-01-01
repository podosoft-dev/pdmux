import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Elysia } from "elysia";
import { ServiceRegistry, type AppContext } from "../core/services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { UserLayout } from "../prefs/user-layout.entity";
import { DESKTOP } from "./desktop.module";
import { SignedOutView } from "./signed-out";
import { codeOf, pane, panesOf, payloadOf, World } from "./testing/signed-out-harness";

/** The layouts before and after server sign-in, and that no race between the two loses one. */
let world: World;
afterEach(async () => { await world.close(); mock.restore(); });

const serverLayouts = async () => (await world.server.prefs.read("remote")).layouts;

/** The product's own routes over this desktop. */
function http(): { handle(request: Request): Promise<Response> } {
  const services = new ServiceRegistry();
  services.register(PDMUX, { prefs: world.desktop.prefs, hosts: world.desktop.hosts, auth: { requireSession: async () => world.desktop.session }, database: { assertReady: () => undefined } } as unknown as PdmuxServices);
  services.register(DESKTOP, world.desktop.router);
  return new Elysia().onError(({ error }) => Response.json({ code: (error as unknown as { code: string }).code }, { status: (error as unknown as { statusCode: number }).statusCode })).use(pdmuxHttpPlugin({ services } as AppContext));
}

describe("[TC-PDDESKTOP-076] the layouts before and after sign-in are two sets", () => {
  it("leaves the account's layouts and the server alone, and brings them back at sign-in", async () => {
    world = await World.signedIn();
    const mine = await world.desktop.prefs.createLayout("local", "Work", { mode: "tab", slots: [pane("w", world.mirror)] });
    await world.sync();
    await world.control("disconnect");
    const before = await world.account(), onServer = await serverLayouts();

    const now = await world.read();
    await world.save({ mode: "split9", slots: [pane("x", world.local)] }, "signed-out", now.layouts.find((row) => row.name === "default")!.revision);
    await world.desktop.prefs.renameLayout("local", mine.name, "Renamed", null, "signed-out");
    await world.desktop.prefs.createLayout("local", "Only here", { mode: "tab" }, null, "signed-out");
    await world.desktop.prefs.removeLayout("local", mine.name, null, "signed-out");
    expect((await world.read()).layouts.map((row) => row.payload.label ?? row.name)).toEqual(expect.arrayContaining(["default", "Only here"]));
    expect((await world.read()).layouts).toHaveLength(2);
    expect(await world.account()).toEqual(before);

    await world.signIn();
    expect(await world.read()).toMatchObject({ layoutSet: "account", ...before });
    expect(await serverLayouts()).toEqual(onServer);
    await world.control("disconnect");
    // Its own set is there again too: it is made once.
    expect(payloadOf((await world.read()).layouts)?.mode).toBe("split9");
    await world.expectServerWhole();
  });
});

describe("[TC-PDDESKTOP-077] where the signed-out layouts start", () => {
  it("is the account's layouts without the server's panes, with names, labels and the default kept", async () => {
    world = await World.signedIn();
    const work = await world.desktop.prefs.createLayout("local", "Work", { mode: "tab", slots: [pane("w", world.mirror), pane("v", world.local)], cards: { [world.mirror]: { cpu: true }, [world.local]: { cpu: false } } });
    await world.control("disconnect");
    // Two screens ask at once: one set is made, not two halves.
    const [first, second] = await Promise.all([world.read(), world.read()]);
    expect(first).toEqual(second);
    expect(panesOf(payloadOf(first.layouts))).toEqual([null, world.local]);
    expect(first.layouts.find((row) => row.name === "default")?.isDefault).toBe(true);
    expect(payloadOf(first.layouts, work.name)).toMatchObject({ label: "Work", slots: [null, pane("v", world.local)], cards: { [world.local]: { cpu: false } } });
    expect(JSON.stringify(first.layouts)).not.toContain(world.mirror);
    expect(await world.desktopData.getRepository(UserLayout).count()).toBe(4);
  });
  it("is not made a second time by a request that was still making it: what was saved meanwhile stays", async () => {
    world = await World.signedIn();
    // The announcement at sign-out is the slow one; a screen reads and saves before it stores its rows.
    const real = SignedOutView.prototype.seed, before = world.desktop.announced.length;
    spyOn(SignedOutView.prototype, "seed").mockImplementationOnce(async function (this: SignedOutView, userId, payloads) {
      await world.read();
      await world.save({ mode: "mine", slots: [] }, "signed-out");
      return real.call(this, userId, payloads);
    });
    await world.control("disconnect");
    expect((await world.read()).layouts.map((row) => row.payload.mode)).toEqual(["mine"]);
    // The save's own, then the one of the request that came second: it read on instead of failing.
    expect(world.desktop.announced).toHaveLength(before + 2);
  });
  it("stays empty after the person deleted its last layout, also after a restart", async () => {
    world = await World.signedIn();
    const work = await world.desktop.prefs.createLayout("local", "Work", { mode: "tab" });
    await world.desktop.prefs.deleteLayout("local", "default");
    await world.control("disconnect");
    expect((await world.read()).layouts.map((row) => row.name)).toEqual([work.name]);
    await world.desktop.prefs.removeLayout("local", work.name, null, "signed-out");
    expect(await world.read()).toMatchObject({ layoutSet: "signed-out", layouts: [] });
    world.stop(); await world.start();
    expect(await world.read()).toMatchObject({ layoutSet: "signed-out", layouts: [] });
    expect((await world.account()).layouts.map((row) => row.name)).toEqual([work.name]);
  });
  it("leaves out a pane that names the server's host by its sync key", async () => {
    world = await World.signedIn();
    const key = `host:server:${world.remote}`;
    await world.save({ mode: "split2", slots: [pane("k", key), pane("b", world.local)] }, "account", (await world.read()).layouts[0]!.revision);
    await world.control("disconnect");
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([null, world.local]);
  });
  it("is nothing new for an app that never had a server: it keeps its layout, which the first sign-in leaves for when it is signed out", async () => {
    world = await World.open();
    await world.control("signed-out");
    await world.control("disconnect");
    expect(await world.status()).toMatchObject({ signedIn: false, signInEnded: false });
    const own = await world.desktop.prefs.createLayout("local", "Mine", { mode: "tab", slots: [pane("m", world.local)] });
    expect(await world.read()).toMatchObject({ layoutSet: "account" });
    await world.signIn();
    expect((await world.read()).layouts.map((row) => row.name)).toEqual(["default"]);
    expect((await serverLayouts()).map((row) => row.name)).toEqual(["default"]);
    await world.control("disconnect");
    expect((await world.read()).layouts.map((row) => row.name)).toContain(own.name);
  });
});

describe("[TC-PDDESKTOP-078] nothing is lost at the moment the sign-in ends", () => {
  /** The next time the sync reads the account's layouts, `run` happens first. */
  const whileComparing = (run: () => Promise<unknown>): void => {
    const { prefs } = world.desktop;
    const real = prefs.readAccount.bind(prefs);
    spyOn(prefs, "readAccount").mockImplementationOnce(async (userId) => { await run(); return real(userId); });
  };
  it("sends nothing when it ends while the rows are compared", async () => {
    world = await World.signedIn();
    whileComparing(() => world.control("disconnect"));
    await world.sync();
    expect(world.sent).toEqual([]);
    await world.signIn();
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
    await world.expectServerWhole();
  });
  it("compares every host although the screens do not show the server's any more", async () => {
    world = await World.signedIn();
    await world.control("disconnect");
    const records = await world.desktop.router.service.snapshot(world.desktop.session);
    expect(records.filter((record) => record.value === null)).toEqual([]);
    expect(records.map((record) => record.key)).toContain(`host:server:${world.remote}`);
    expect(panesOf(records.find((record) => record.key === "layout:default")?.value?.payload as Record<string, unknown>)).toContain(`host:server:${world.remote}`);
  });
  it.each(["/desktop/context", "/desktop/sync"])("keeps both sides whole when it ends while the server answers %s", async (path) => {
    world = await World.signedIn();
    const before = await world.account();
    world.during = { path, run: () => world.control("disconnect") };
    await world.sync().catch(() => undefined);
    expect(await world.account()).toEqual(before);
    await world.signIn();
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
    expect((await world.list()).map((host) => host.id)).toContain(world.mirror);
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
    await world.expectServerWhole();
  });
  it("removes a host the server deleted although the sign-in ends while it is applied", async () => {
    world = await World.signedIn();
    await world.server.hosts.remove(world.server.scope, world.remote);
    const { hosts } = world.desktop;
    const real = hosts.remove.bind(hosts);
    spyOn(hosts, "remove").mockImplementationOnce(async (scope, id) => { await world.control("disconnect"); return real(scope, id); });
    await world.sync();
    await world.signIn();
    // A row left behind without its binding would be taken for this computer's own and sent to the server.
    expect(await world.shown()).toEqual(["this-computer"]);
    expect((await world.server.hosts.list(world.server.scope)).filter((host) => host.label.startsWith("desktop:"))).toHaveLength(1);
  });

  it.each([
    ["with the revision it was made on", true],
    ["without a revision", false],
  ])("refuses a save of the account's layout that arrives after sign-out, %s", async (_name, compared) => {
    world = await World.signedIn();
    const made = (await world.read()).layouts[0]!;
    await world.control("disconnect");
    const before = await world.read();
    const late = world.save({ mode: "late", slots: [pane("a", world.mirror)] }, "account", compared ? made.revision : undefined);
    const refusal = await late.then(() => null, (error: unknown) => error);
    // No layout in the answer: a screen must have nothing to put its edit on top of.
    expect(refusal).toMatchObject({ code: "LAYOUT_SET_CHANGED", statusCode: 409, details: { layoutSet: "signed-out" } });
    expect(JSON.stringify(refusal)).not.toContain("slots");
    expect(await world.read()).toEqual(before);
    expect((await world.account()).layouts[0]).toEqual(made);
  });
  it("refuses a save, a name, a new layout and a deletion of the signed-out set after sign-in", async () => {
    world = await World.signedIn();
    const work = await world.desktop.prefs.createLayout("local", "Work", { mode: "tab" });
    await world.control("disconnect");
    const made = (await world.read()).layouts.find((row) => row.name === "default")!;
    await world.signIn();
    const before = await world.account();
    const { prefs } = world.desktop;
    expect(await codeOf(world.save({ mode: "late" }, "signed-out", made.revision))).toBe("LAYOUT_SET_CHANGED");
    expect(await codeOf(prefs.renameLayout("local", work.name, "Late", null, "signed-out"))).toBe("LAYOUT_SET_CHANGED");
    expect(await codeOf(prefs.createLayout("local", "Late", {}, null, "signed-out"))).toBe("LAYOUT_SET_CHANGED");
    expect(await codeOf(prefs.removeLayout("local", work.name, null, "signed-out"))).toBe("LAYOUT_SET_CHANGED");
    expect(await world.account()).toEqual(before);
    await world.sync();
    await world.expectServerWhole();
  });
  it("judges a save that waited for the sync's lock by the set there is when it is its turn", async () => {
    world = await World.signedIn();
    const made = (await world.read()).layouts[0]!;
    let late: Promise<string> | undefined;
    world.during = { path: "/desktop/sync", run: async () => {
      late = codeOf(world.save({ mode: "late", slots: [] }, "account", made.revision));
      await world.control("disconnect");
    } };
    await world.sync().catch(() => undefined);
    expect(await late).toBe("LAYOUT_SET_CHANGED");
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([null, world.local]);
    expect((await world.account()).layouts[0]).toEqual(made);
  });
  it("never takes a revision of one set for a row of the other, for a writer that names no set", async () => {
    world = await World.signedIn();
    const of = (view: Awaited<ReturnType<World["read"]>>): number => view.layouts[0]!.revision;
    // The closest two rows can be: the account's made in the very millisecond the other set starts.
    const now = Date.now();
    await world.desktopData.getRepository(UserLayout).update({ userId: "local" }, { createdAt: new Date(now), revision: 0 });
    const inAccount = of(await world.read());
    const clock = spyOn(Date, "now").mockReturnValue(now);
    await world.control("disconnect");
    clock.mockRestore();
    const signedOut = of(await world.read());
    expect(await codeOf(world.save({ mode: "late" }, null, inAccount))).toBe("LAYOUT_REVISION_CHANGED");
    await world.signIn();
    expect(await codeOf(world.save({ mode: "late" }, null, signedOut))).toBe("LAYOUT_REVISION_CHANGED");
  });
  it("says with the host list which layouts and connection it belongs to, and nothing when that changed meanwhile", async () => {
    world = await World.signedIn();
    const app = http();
    const list = async (): Promise<{ hosts: string[]; set: string | null; connection: string | null }> => {
      const response = await app.handle(new Request("http://127.0.0.1/hosts"));
      const hosts = (await response.json()) as Array<{ label: string }>;
      return { hosts: hosts.map((host) => host.label).sort(), set: response.headers.get("x-pdmux-layout-set"), connection: response.headers.get("x-pdmux-connection") };
    };
    const first = await list();
    expect(first).toEqual({ hosts: ["server-box", "this-computer"], set: "account", connection: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await world.control("pause");
    expect(await list()).toEqual(first);
    await world.signIn();

    // Signed out and in again while the server was asked for its host.
    world.during = { path: `/hosts/${world.remote}`, run: async () => { await world.control("disconnect"); await world.signIn(); } };
    expect(await list()).toMatchObject({ set: null, connection: null });
    expect(await list()).toEqual(first);

    await world.control("disconnect");
    expect(await list()).toEqual({ hosts: ["this-computer"], set: "signed-out", connection: "" });
    world.context = { scopeId: "org-2" };
    await world.signIn();
    const other = await list();
    expect(other).toMatchObject({ hosts: ["this-computer"], set: "account" });
    expect(other.connection).not.toBe(first.connection);
  });
  it("reads the set a screen names from its request, on every layout write", async () => {
    world = await World.signedIn();
    const work = await world.desktop.prefs.createLayout("local", "Work", { mode: "tab" });
    await world.control("disconnect");
    const before = [await world.read(), await world.account()];
    const app = http();
    for (const [method, path, body] of [
      ["POST", "", { label: "Late", payload: {} }], ["PUT", "/default", { payload: { mode: "late" } }], ["PATCH", `/${work.name}`, { label: "Late" }], ["DELETE", `/${work.name}`, undefined],
    ] as const) {
      const response = await app.handle(new Request(`http://127.0.0.1/prefs/layouts${path}`, { method, headers: { "content-type": "application/json", "x-pdmux-layout-set": "account" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      expect([response.status, await response.json()], method).toEqual([409, { code: "LAYOUT_SET_CHANGED" }]);
    }
    expect([await world.read(), await world.account()]).toEqual(before);
  });
});
