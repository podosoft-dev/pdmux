import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { DesktopConnection } from "./desktop-connection.entity";
import { codeOf, pane, panesOf, payloadOf, World } from "./testing/signed-out-harness";

/** What is shown before and after the desktop is signed in to its server, over real databases and the real sync. */
let world: World;
afterEach(async () => { await world.close(); mock.restore(); });

const request = (path: string, method = "GET"): Request => new Request(`http://127.0.0.1${path}`, { method });
const state = async (): Promise<Record<string, unknown>> => (await world.desktopData.getRepository(DesktopConnection).findOneByOrFail({ userId: "local" })).state;
async function setState(change: (state: Record<string, unknown>) => void): Promise<void> {
  const rows = world.desktopData.getRepository(DesktopConnection);
  const row = await rows.findOneByOrFail({ userId: "local" });
  change(row.state);
  await rows.save({ userId: "local", state: row.state });
}

describe("[TC-PDDESKTOP-073] a signed-out desktop has no server host anywhere", () => {
  it("hides it from the list, the detail, every host route, the terminal and MCP, and shows the same id after sign-in", async () => {
    world = await World.signedIn();
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
    await world.control("disconnect");

    const { router, hosts, scope } = world.desktop;
    expect(await world.shown()).toEqual(["this-computer"]);
    for (const [method, path] of [["GET", ""], ["PATCH", ""], ["DELETE", ""], ["GET", "/metrics"], ["GET", "/tokens"]] as const) {
      expect(await codeOf(router.forward(request(`/hosts/${world.mirror}${path}`, method))), `${method} ${path}`).toBe("HOST_NOT_FOUND");
    }
    expect(await codeOf(router.forward(request(`/terminal/${world.mirror}/copy-mode`, "POST")))).toBe("HOST_NOT_FOUND");
    expect(await codeOf(router.terminalBinding(request(`/terminal/ws?hostId=${world.mirror}`)))).toBe("HOST_NOT_FOUND");
    expect(await router.terminalBinding(request(`/terminal/ws?hostId=${world.local}`))).toBeNull();

    const gateway = new ApiFleetGateway({ keyId: "k", userId: "local", organizationId: scope, tier: "admin", effectiveTier: "admin", keyName: "k", canApprove: false, credential: "mcp-token" },
      { audit: () => undefined, hosts, origin: "http://127.0.0.1", scopeLabel: "mine" } as never);
    expect((await gateway.listHosts({})).map((host) => host.label)).toEqual(["this-computer"]);
    expect(await codeOf(gateway.detail(world.mirror))).toBe("HOST_NOT_FOUND");
    // ⚠ The worst case: the mirror's row removed here would delete the server's host at the next sync.
    expect(await codeOf(gateway.deleteHost(world.mirror))).toBe("HOST_NOT_FOUND");
    expect(await hosts.listIds(scope)).toEqual([world.local]);
    expect(await codeOf(hosts.reorder(scope, [world.mirror, world.local]))).toBe("HOST_NOT_FOUND");

    await world.signIn();
    expect((await world.list()).map((host) => host.id).sort()).toEqual([world.local, world.mirror].sort());
    await world.expectServerWhole();
  });

  it("does not answer with the last state of a host the server was asked for while the sign-in ended", async () => {
    world = await World.signedIn();
    world.during = { path: `/hosts/${world.remote}`, run: () => world.control("disconnect") };
    expect(await world.shown()).toEqual(["this-computer"]);
  });
});

describe("[TC-PDDESKTOP-074] a server that is away is not a sign-out", () => {
  it.each([503, "unreachable"] as const)("keeps its hosts as offline rows and the account's layout (%s)", async (mood) => {
    world = await World.signedIn();
    world.mood = mood;
    await world.sync().catch(() => undefined);
    const check = async (): Promise<void> => {
      expect(await world.status()).toMatchObject({ signedIn: true, signInEnded: false });
      expect((await world.list()).find((host) => host.id === world.mirror)).toMatchObject({ label: "server-box", online: false, connected: false, origin: { kind: "server", readOnly: true } });
      expect(await world.read()).toMatchObject({ layoutSet: "account" });
      expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
    };
    await check();
    // The app opened without the network: its first connect fails, and it is still signed in.
    world.stop(); await world.start();
    await check();
    expect((await world.signIn()).status).not.toBe(200);
    await check();
    world.mood = "up";
    await world.signIn();
    expect((await world.list()).find((host) => host.id === world.mirror)).toMatchObject({ online: true });
    await world.expectServerWhole();
  });

  it("nor is a workspace switch that waits for the server, also when the app is closed meanwhile", async () => {
    world = await World.signedIn();
    world.desktop.announced.splice(0);
    const unchanged = async (): Promise<void> => {
      expect(await world.status()).toMatchObject({ signedIn: true, signInEnded: false, connected: false });
      expect(await world.shown()).toEqual(["server-box", "this-computer"]);
      expect((await world.list()).find((host) => host.id === world.mirror)).toMatchObject({ online: false });
      expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
      expect(await world.read()).toMatchObject({ layoutSet: "account" });
    };
    await world.control("pause");
    await unchanged();
    world.sent.splice(0);
    await world.sync();
    expect(world.sent).toEqual([]);
    world.mood = "unreachable";
    expect((await world.signIn()).status).not.toBe(200);
    await unchanged();
    expect(world.desktop.announced).toEqual([]);
    world.stop(); await world.start();
    await unchanged();

    world.mood = 401;
    await world.signIn();
    expect(await world.status()).toMatchObject({ signedIn: false, signInEnded: true });
  });
  it("ends what the other workspace relayed, and announces no layout for it", async () => {
    world = await World.signedIn();
    const { router, feed, scope, session, announced } = world.desktop;
    const binding = (await router.service.binding(session, world.mirror))!;
    spyOn(router.client!, "cloudRequest").mockImplementation(async (_input, _body, signal) =>
      new Response(new ReadableStream({ start(out) { signal.addEventListener("abort", () => out.close(), { once: true }); } })));
    const closed: Array<number | undefined> = [];
    router.openTerminal({ send: () => 1, close: (code?: number) => { closed.push(code); } }, { session, binding, request: request("/terminal/ws") });
    world.server.feed.add(world.server.scope, { kind: "session.notification", hostId: world.remote, hostName: "server-box", session: { key: "$1", name: "main" }, url: "/terminals", text: { en: { title: "t", body: "" }, ko: { title: "t", body: "" } } });
    await world.sync();
    expect(feed.page(scope, `${feed.epoch}.0`).items).toHaveLength(1);
    announced.splice(0);

    // Back in the workspace it was in: everything goes on.
    await world.control("pause");
    await world.signIn();
    expect(closed).toEqual([]);
    expect(feed.page(scope, `${feed.epoch}.0`).items).toHaveLength(1);

    await world.control("pause");
    world.context = { scopeId: "org-2" };
    expect((await world.signIn()).status).toBe(200);
    expect(closed[0]).toBe(1008);
    expect(feed.page(scope, `${feed.epoch}.0`).items).toEqual([]);
    expect(await world.shown()).toEqual(["this-computer"]);
    // An open page reads a layout that is announced, and the other workspace's panes are not listed here.
    expect(announced).toEqual([]);
  });

  /** The stored state of an app from before it kept whether it is signed in. */
  const updated = async (): Promise<void> => {
    world = await World.signedIn();
    world.stop();
    await setState((stored) => { delete stored.signedIn; delete stored.endedBy; });
    await world.start();
  };
  it("nor for an updated app that holds a saved sign-in and is opened with no network", async () => {
    await updated();
    await world.control("saved-session");
    // The window opens here, before any connect is through.
    expect(await world.read()).toMatchObject({ layoutSet: "account" });
    world.mood = "unreachable";
    await world.signIn();
    expect(await world.status()).toMatchObject({ signedIn: true, signInEnded: false });
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
    expect(await state()).toMatchObject({ signedIn: true });
    world.mood = 401;
    await world.signIn();
    expect(await world.status()).toMatchObject({ signedIn: false, signInEnded: true });
  });
  it("and its first sign-out starts from the account's layouts of that moment", async () => {
    await updated();
    await world.control("saved-session");
    await world.read();
    await world.signIn();
    await world.save({ mode: "later", slots: [pane("z", world.local)] }, "account", (await world.read()).layouts[0]!.revision);
    await world.control("disconnect");
    expect(payloadOf((await world.read()).layouts)?.mode).toBe("later");
  });
  it("but a saved session does not undo a sign-out, nor sign in an app that had no server", async () => {
    world = await World.signedIn();
    await world.control("disconnect");
    await world.control("saved-session");
    expect(await world.status()).toMatchObject({ signedIn: false });
    await world.close(); mock.restore();
    world = await World.open();
    await world.control("saved-session");
    expect(await world.status()).toMatchObject({ signedIn: false });
  });
});

describe("[TC-PDDESKTOP-075] an ended sign-in is still ended after a restart", () => {
  const signedOut = async (signInEnded: boolean): Promise<void> => {
    expect(await world.status()).toMatchObject({ signedIn: false, signInEnded, connected: false });
    expect(await world.shown()).toEqual(["this-computer"]);
    expect(await world.read()).toMatchObject({ layoutSet: "signed-out" });
  };
  it("after the person signed out", async () => {
    world = await World.signedIn();
    await world.control("disconnect");
    await signedOut(false);
    world.stop(); await world.start();
    await signedOut(false);
    // The shell finds no saved session at launch, which does not make it the server's doing.
    await world.control("signed-out");
    await signedOut(false);
  });
  it.each([401, 403] as const)("after the server refused the session while running, and at the next connect (%s)", async (mood) => {
    world = await World.signedIn();
    world.mood = mood;
    expect(await codeOf(world.sync())).toBe("DESKTOP_SESSION_EXPIRED");
    await signedOut(true);
    world.stop(); await world.start();
    await signedOut(true);

    world.mood = "up"; await world.signIn();
    expect(await world.status()).toMatchObject({ signedIn: true, signInEnded: false });
    world.stop(); await world.start();
    world.mood = mood;
    expect((await world.signIn()).status).not.toBe(200);
    await signedOut(true);
  });
  it("and keeps the server's reason when a new sign-in is started and given up", async () => {
    world = await World.signedIn();
    world.mood = 401;
    await world.sync().catch(() => undefined);
    // The shell sends "disconnect" before it opens the sign-in, and again when its window is closed.
    await world.control("disconnect");
    await world.control("disconnect");
    await signedOut(true);
    world.stop(); await world.start();
    await signedOut(true);

    // Started while still signed in, it was the person who left that sign-in.
    world.mood = "up"; await world.signIn();
    await world.control("disconnect");
    await signedOut(false);
  });
  it("when the app starts without a usable saved session", async () => {
    world = await World.signedIn();
    world.stop(); await world.start();
    await world.control("signed-out");
    await signedOut(true);
    // Signing in again starts with the shell's "disconnect"; given up, the reason is still told.
    await world.control("disconnect");
    await signedOut(true);
  });
  it("after an update from an app that did not keep the sign-in state", async () => {
    world = await World.signedIn();
    world.stop();
    await setState((stored) => { delete stored.signedIn; delete stored.endedBy; });
    await world.start();
    await signedOut(false);
    await world.control("disconnect");
    await world.control("signed-out");
    await signedOut(true);
    expect(await state()).toMatchObject({ signedIn: false, endedBy: "server" });
    // The layout that held the server's host was not changed by any of it.
    expect(panesOf(payloadOf((await world.account()).layouts))).toEqual([world.mirror, world.local]);
    await world.signIn();
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
    await world.expectServerWhole();
  });
  it.each([
    ["the session is another account's, in another workspace", "DESKTOP_SCOPE_CHANGED", () => { world.context = { userId: "somebody-else", scopeId: "org-2" }; }],
    ["another server answers, in another workspace", "DESKTOP_SCOPE_CHANGED", () => { world.serverId = "server-two"; world.context = { scopeId: "org-2" }; }],
    ["the session is another account's", "DESKTOP_SCOPE_CHANGED", () => { world.context = { userId: "somebody-else" }; }],
    ["the server refuses who it is (401)", "DESKTOP_SESSION_EXPIRED", () => { world.identity = () => new Response(null, { status: 401 }); }],
    ["the server refuses who it is (403)", "DESKTOP_SESSION_EXPIRED", () => { world.identity = () => new Response(null, { status: 403 }); }],
    ["the server names somebody else", "DESKTOP_SCOPE_CHANGED", () => { world.identity = () => Response.json({ user: { id: "somebody-else", name: "S", email: "s@example.test" } }); }],
  ] as const)("when %s", async (_name, code, change) => {
    world = await World.signedIn();
    change();
    // Who it is, is asked again every half minute.
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 31_000);
    expect(await codeOf(world.sync())).toBe(code);
    clock.mockRestore();
    await signedOut(true);
  });
  it("but not by the refusal of an older connect that arrives after a newer one went through", async () => {
    world = await World.signedIn();
    await world.control("pause");
    world.during = { path: "/desktop/context", run: async () => { expect((await world.signIn()).status).toBe(200); world.mood = 401; } };
    expect((await world.signIn()).status).toBe(401);
    world.mood = "up";
    expect(await world.status()).toMatchObject({ signedIn: true, connected: true });
  });
  it("and a connect that the person ended while the screens were told does not go on", async () => {
    world = await World.signedIn();
    await world.control("disconnect");
    const { prefs } = world.desktop;
    const real = prefs.announceSet.bind(prefs);
    spyOn(prefs, "announceSet").mockImplementationOnce(async (userId) => { await world.control("disconnect"); await real(userId); });
    const started = spyOn(globalThis, "setInterval");
    expect(await world.signIn()).toMatchObject({ status: 409, body: { error: { code: "DESKTOP_CONNECTION_CANCELLED" } } });
    expect(started).not.toHaveBeenCalled();
    await signedOut(false);
  });
  it("and is signed out now although it could not be stored", async () => {
    world = await World.signedIn();
    const store = (world.desktop.router.client as unknown as { store: { save(row: unknown): Promise<unknown> } }).store;
    spyOn(store, "save").mockRejectedValueOnce(new Error("disk full"));
    const written = spyOn(process.stderr, "write").mockReturnValue(true);
    const logged = spyOn(process.stdout, "write").mockReturnValue(true);
    expect((await world.control("disconnect")).status).toBe(200);
    written.mockRestore(); logged.mockRestore();
    await signedOut(false);
  });
  it("and stopping the app alone ends nothing", async () => {
    world = await World.signedIn();
    world.stop();
    expect(await state()).toMatchObject({ signedIn: true });
  });
});

describe("[TC-PDDESKTOP-113] a sign-in the server moved to another workspace by itself", () => {
  const left = async (): Promise<void> => {
    await world.moveOnServer("org-2");
    world.sent.splice(0);
    expect(await codeOf(world.sync())).toBe("DESKTOP_SCOPE_CHANGED");
  };
  it("is kept and only paused, and nothing is sent to either workspace", async () => {
    world = await World.signedIn();
    const before = (await world.read()).layouts;
    await left();
    expect(await world.status()).toMatchObject({ signedIn: true, signInEnded: false, connected: false, workspaceLeft: true, error: null });
    expect(await state()).toMatchObject({ signedIn: true });
    expect([world.sent, (await world.read()).layoutSet, (await world.read()).layouts]).toEqual([[], "account", before]);
    // And it is not asked again until the shell connects.
    await world.sync();
    expect(world.sent).toEqual([]);
  });
  it("closes the terminals of the workspace it left at once, and goes on when the shell connects again", async () => {
    world = await World.signedIn();
    const closed = spyOn(world.desktop.router, "closeServerTerminals");
    await left();
    // At once, not when it is connected again: until then what is typed would go to the workspace it left.
    expect(closed).toHaveBeenCalled();
    expect((await world.signIn()).status).toBe(200);
    expect(await world.status()).toMatchObject({ signedIn: true, connected: true, scopeId: "org-2", workspaceLeft: false, error: null });
    await world.sync();
    await world.moveOnServer(null);
    expect(await codeOf(world.sync())).toBe("DESKTOP_SCOPE_CHANGED");
    await world.signIn();
    expect(panesOf(payloadOf((await world.read()).layouts))).toEqual([world.mirror, world.local]);
    await world.expectServerWhole();
  });
  it("is told once: a connect that fails is the shell's to repeat, and the sign-in still holds", async () => {
    world = await World.signedIn();
    await left();
    world.mood = 503;
    expect((await world.signIn()).status).toBe(409);
    expect(await world.status()).toMatchObject({ signedIn: true, connected: false, workspaceLeft: false });
    world.mood = "up";
    await world.signIn();
    expect(await world.status()).toMatchObject({ connected: true, scopeId: "org-2" });
  });
  it("is over when the person signs out meanwhile", async () => {
    world = await World.signedIn();
    await left();
    await world.control("disconnect");
    expect(await world.status()).toMatchObject({ signedIn: false, signInEnded: false, workspaceLeft: false });
  });
});

describe("[TC-PDDESKTOP-115] the hosts of a workspace the server moved this sign-in out of", () => {
  const left = async (): Promise<void> => {
    world = await World.signedIn();
    await world.moveOnServer("org-2");
    expect(await codeOf(world.sync())).toBe("DESKTOP_SCOPE_CHANGED");
  };
  /** As `GET /hosts` names it beside the list. */
  const connectionOf = async (): Promise<string | undefined> => (await world.desktop.router.shownFrom(world.desktop.session))?.connection;
  /** What a page needs to keep a pane: the layouts are read on the connection the list is of, and say where its host is. */
  const expectKept = async (): Promise<void> => {
    const prefs = await world.read();
    expect(prefs).toMatchObject({ layoutSet: "account", elsewhere: { connection: "", hosts: [{ id: world.mirror, name: "server-box" }] } });
    expect([panesOf(payloadOf(prefs.layouts)), await connectionOf()]).toEqual([[world.mirror, world.local], ""]);
  };

  it("leave the list at once, also by their id, and their panes stay", async () => {
    await left();
    expect(await world.shown()).toEqual(["this-computer"]);
    await expect(world.desktop.hosts.get(world.desktop.scope, world.mirror)).rejects.toMatchObject({ code: "HOST_NOT_FOUND" });
    // Nor does a request for it go to the server.
    for (const [method, path] of [["GET", ""], ["PATCH", ""], ["DELETE", ""], ["GET", "/metrics"]] as const) {
      expect(await codeOf(world.desktop.router.forward(new Request(`http://127.0.0.1/hosts/${world.mirror}${path}`, { method })))).toBe("HOST_NOT_FOUND");
    }
    // A page still open on one of its terminals asks with the id it has; this computer's are opened as before.
    const terminal = (id: string) => world.desktop.router.terminalBinding(new Request(`http://127.0.0.1/terminal/ws?hostId=${id}`));
    expect(await codeOf(terminal(world.mirror))).toBe("HOST_NOT_FOUND");
    expect(await terminal(world.local)).toBeNull();
    await expectKept();
  });
  it("stay away while the shell cannot connect, and nothing of them is deleted on the server", async () => {
    await left();
    world.mood = 503;
    expect((await world.signIn()).status).toBe(409);
    expect(await world.status()).toMatchObject({ signedIn: true, workspaceLeft: false });
    expect(await world.shown()).toEqual(["this-computer"]);
    await expectKept();
    // Nor does a restart bring them back.
    world.stop();
    await world.start();
    await world.control("saved-session");
    expect(await world.shown()).toEqual(["this-computer"]);
    await expectKept();
    world.mood = "up";
    expect((await world.signIn()).status).toBe(200);
    expect(await connectionOf()).not.toBe("");
    await world.move(null);
    expect([await world.shown(), panesOf(payloadOf((await world.read()).layouts))]).toEqual([["server-box", "this-computer"], [world.mirror, world.local]]);
    await world.expectServerWhole();
  });
  it("are still listed, as offline, while the server is only away or a switch by hand is under way", async () => {
    world = await World.signedIn();
    await world.control("pause");
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
    expect(await connectionOf()).not.toBe("");
  });
  it("are those of a person who signed out, when the person does that meanwhile", async () => {
    await left();
    await world.control("disconnect");
    expect(await world.status()).toMatchObject({ signedIn: false });
    expect(await world.shown()).toEqual(["this-computer"]);
    await world.moveOnServer(null);
    await world.signIn();
    expect(await world.shown()).toEqual(["server-box", "this-computer"]);
  });
});

describe("[TC-PDDESKTOP-119] what the app hears about its server link", () => {
  it("is the workspace it is connected to, also when that one does not have this computer", async () => {
    world = await World.signedIn();
    const ask = async (): Promise<Record<string, unknown>> => (await world.control("link-target", { hostId: world.local })).body;
    const { target, account } = await ask() as { target: Record<string, string>; account: Record<string, string> };
    expect(account).toEqual({ serverUrl: world.url, accountKey: target.accountKey, userId: target.userId });
    expect(account.accountKey).toMatch(/^[0-9a-f]{64}$/);
    const unknown = (await world.control("link-target", { hostId: "127e5a71-f95f-4f69-9a3a-6e0151eecf62" })).body;
    expect(unknown).toEqual({ target: null, account });
    await world.control("pause");
    expect(await ask()).toEqual({ target: null, account: null });
  });
});

describe("[TC-PDDESKTOP-080] who is signed in", () => {
  it("is still said while the server is away, and not after the sign-in ended", async () => {
    world = await World.signedIn();
    const person = { name: "Remote user", email: "remote@example.test" };
    await world.control("pause");
    expect(await world.status()).toMatchObject({ connected: false, signedIn: true, user: person });
    world.context = { scopeId: "org-2" };
    world.identity = () => new Response(null, { status: 503 });
    await world.signIn();
    // Another workspace may be another account's: nobody is named until the server says who.
    expect(await world.status()).toMatchObject({ signedIn: true, user: null });
    world.identity = null;
    await world.sync();
    expect(await world.status()).toMatchObject({ user: person });
    await world.control("disconnect");
    expect(await world.status()).toMatchObject({ signedIn: false, user: null });
  });
});

describe("[TC-PDDESKTOP-079] what is open follows the sign-in", () => {
  it("closes the server's terminals, takes its notices back and announces the layouts", async () => {
    world = await World.signedIn();
    const { router, feed, scope, session, announced } = world.desktop;
    const binding = (await router.service.binding(session, world.mirror))!;
    spyOn(router.client!, "cloudRequest").mockImplementation(async (input, _body, signal) => {
      if (input.method !== "WS") return Response.json({});
      return new Response(new ReadableStream({ start(out) { signal.addEventListener("abort", () => out.close(), { once: true }); } }));
    });
    const closed: Array<number | undefined> = [];
    const socket = { send: () => 1, close: (code?: number) => { closed.push(code); } };
    router.openTerminal(socket, { session, binding, request: request("/terminal/ws") });

    const notice = (title: string) => ({ kind: "session.notification" as const, hostId: world.remote, hostName: "server-box", session: { key: "$1", name: "main" }, url: "/terminals", text: { en: { title, body: "" }, ko: { title, body: "" } } });
    const own = feed.add(scope, { ...notice("own"), hostId: world.local });
    const cursor = feed.cursor;
    world.server.feed.add(world.server.scope, notice("relayed"));
    await world.sync();
    expect(feed.page(scope, cursor).items.map((item) => item.hostId)).toEqual([world.mirror]);

    announced.splice(0);
    await world.control("disconnect");
    expect(closed[0]).toBe(1008);
    expect(router.terminalMessage(socket, "x")).toBe(false);
    const after = feed.page(scope, `${feed.epoch}.0`);
    expect(after.items.map((item) => item.id)).toEqual([own!.id]);
    expect(after.withdrawn).toHaveLength(1);
    expect(announced).toMatchObject([{ userId: "local", name: "default", writer: null }]);

    announced.splice(0);
    await world.signIn();
    expect(announced).toContainEqual(expect.objectContaining({ userId: "local", name: "default", writer: null }));
    await world.status().then((status) => expect(status).toMatchObject({ signedIn: true }));
  });
  it("shows no notice that was on its way when the sign-in ended", async () => {
    world = await World.signedIn();
    const { router, feed, scope } = world.desktop;
    world.server.feed.add(world.server.scope, { kind: "session.notification", hostId: world.remote, hostName: "server-box", session: { key: "$1", name: "main" }, url: "/terminals", text: { en: { title: "t", body: "" }, ko: { title: "t", body: "" } } });
    const real = router.service.bindings.bind(router.service);
    // Held where the notices are matched to this desktop's hosts, after the sync's own reads.
    world.during = { path: "/notifications", run: async () => {
      spyOn(router.service, "bindings").mockImplementationOnce(async (session) => { const rows = await real(session); await world.control("disconnect"); return rows; });
    } };
    await world.sync();
    expect(await world.status()).toMatchObject({ signedIn: false });
    expect(feed.page(scope, `${feed.epoch}.0`).items).toEqual([]);
  });
});
