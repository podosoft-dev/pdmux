import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { LayoutHosts } from "../prefs/layout-hosts";
import { DesktopRecord } from "./desktop-record.entity";
import { pane, panesOf, payloadOf, World } from "./testing/signed-out-harness";

/** One person, one server, two workspaces: the layouts are the person's and hold panes of both. */
const B = "org-b";
let world: World;
/** The server's host of workspace B, and the id this desktop gave its mirror. */
let remoteB = "";
let mirrorB = "";

const mirrorOf = async (id: string): Promise<string> =>
  (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key: `host:server:${id}` })).hostId ?? "";
const onServer = async () => payloadOf((await world.server.prefs.readAccount(world.server.session.user.id)).layouts)!;
const onDesktop = async () => payloadOf((await world.account()).layouts)!;
const elsewhere = async () => (await world.read()).elsewhere;
/** The server's layout writes since the last call. */
const writes = (): string[] => world.server.announced.splice(0).map((change) => change.name);
const sent = (): string => JSON.stringify(world.sent.splice(0));
/** A grid saved on the desktop's screen, in the workspace it is in now. */
const arrange = async (slots: unknown[], more: Record<string, unknown> = {}): Promise<void> => {
  const { layouts, layoutSet } = await world.read();
  const now = layouts.find((row) => row.name === "default");
  await world.save({ ...now?.payload, slots, ...more }, layoutSet!, now?.revision);
};
/** A screen on the web saves the account's layout, which the server notes in the row (`saves`). */
const arrangeOnWeb = async (slots: unknown[], more: Record<string, unknown> = {}): Promise<void> => {
  const user = world.server.session.user.id;
  const row = (await world.server.prefs.read(user)).layouts.find((entry) => entry.name === "default")!;
  await world.server.prefs.saveScreenLayout(user, "default", { ...row.payload, slots, ...more }, undefined, "web-screen", row.revision);
};
/** The connect made one sync already; these are the next periods. */
const settle = async (): Promise<void> => { await world.sync(); await world.sync(); };

beforeEach(async () => {
  world = await World.signedIn();
  world.organizations = [{ id: B, name: "B" }];
  remoteB = (await world.server.hosts.create(B, { label: "box-b" })).id;
  await world.move(null);
  writes();
});
afterEach(async () => { await world.close(); mock.restore(); });

/** Through the workspaces in turn: both stored layouts stay as they are, and the server is not written to. */
async function expectUntouchedThrough(scopes: Array<string | null>): Promise<void> {
  const desktop = await onDesktop();
  const server = await onServer();
  for (const scope of scopes) {
    await world.move(scope); await settle();
    expect(writes()).toEqual([]);
    expect(await onDesktop()).toEqual(desktop);
    expect(await onServer()).toEqual(server);
  }
}

describe("[TC-PDDESKTOP-081] a workspace switch and back changes no stored layout and writes nothing to the server", () => {
  it("A, B, A without an edit", () => expectUntouchedThrough([B, null, B, null]));

  it("with panes of both workspaces and of this computer, and a layout a web screen saved", async () => {
    await world.move(B);
    mirrorB = await mirrorOf(remoteB);
    await arrange([pane("a", world.mirror), pane("b", world.local), pane("c", mirrorB)]);
    await settle();
    const slots = (await onServer()).slots as Array<{ hostId: string }>;
    expect([slots[0]?.hostId, slots[2]?.hostId]).toEqual([world.remote, remoteB]);
    await arrangeOnWeb(slots, { mode: "split4" });
    await settle();
    expect((await onDesktop()).mode).toBe("split4");
    writes();
    await expectUntouchedThrough([null, B, null]);
  });

  it("through a sign-out and a sign-in, and a restart of the app", async () => {
    await world.move(B); await settle();
    await world.control("disconnect");
    world.stop(); await world.start();
    await expectUntouchedThrough([B, null]);
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local]);
    expect(panesOf(await onServer())[0]).toBe(world.remote);
  });

  it("with a layout without a revision, and without what the last sync left", async () => {
    await world.server.prefs.putLayout("remote", "default", { mode: "tab", slots: [pane("a", world.remote)] }, true);
    await world.sync();
    delete (world.desktop.router.client as unknown as { state: { layoutSets?: unknown } }).state.layoutSets;
    await world.sync(); writes();
    expect(panesOf(await onDesktop())).toEqual([world.mirror]);
    await expectUntouchedThrough([B, null]);
  });
});

describe("[TC-PDDESKTOP-082] an edit in another workspace keeps the panes and card settings of the first", () => {
  beforeEach(async () => {
    await world.desktop.prefs.putHostPref("local", world.desktop.scope, world.mirror, { collapsed: true });
    await arrange([pane("a", world.mirror), pane("b", world.local)], { cards: { [world.mirror]: { order: 1 } } });
    await world.sync();
    await world.move(B); await settle();
    mirrorB = await mirrorOf(remoteB);
    writes();
  });
  const expectCards = async (): Promise<void> => {
    expect((await onServer()).cards).toEqual({ [world.remote]: { order: 1 } });
    expect((await onDesktop()).cards).toEqual({ [world.mirror]: { order: 1 } });
    expect((await world.account()).hostPrefs[world.mirror]).toEqual({ collapsed: true });
    expect((await world.server.prefs.readAccount("remote")).hostPrefs[world.remote]).toEqual({ collapsed: true });
  };

  it("made on the desktop", async () => {
    await arrange([pane("a", world.mirror), pane("b", world.local), pane("c", mirrorB)]);
    await settle();
    expect(writes()).toEqual(["default"]);
    const server = panesOf(await onServer());
    expect([server[0], server[2]]).toEqual([world.remote, remoteB]);
    await world.move(null); await settle();
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local, mirrorB]);
    expect(panesOf(await onServer())).toEqual(server);
    await expectCards();
  });

  it("made on the server", async () => {
    await arrangeOnWeb([...((await onServer()).slots as unknown[]), pane("c", remoteB)]);
    await settle();
    expect(writes()).toEqual(["default"]);
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local, mirrorB]);
    await world.move(null); await settle();
    expect(writes()).toEqual([]);
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local, mirrorB]);
    await expectCards();
  });

  it("made on the server with a host of a workspace this desktop never opened", async () => {
    const remoteC = (await world.server.hosts.create("org-c", { label: "box-c" })).id;
    await arrangeOnWeb([...((await onServer()).slots as unknown[]), pane("d", remoteC)]);
    await settle(); writes();
    expect((await elsewhere())?.hosts).toContainEqual({ id: remoteC, name: "box-c" });
    await world.move("org-c"); await settle();
    expect(writes()).toEqual([]);
    expect(panesOf(await onDesktop())).toEqual([world.mirror, world.local, await mirrorOf(remoteC)]);
  });
});

describe("[TC-PDDESKTOP-083] a host that was deleted is not a host of another workspace", () => {
  it("names the hosts of the other workspace, and the connection that is true for", async () => {
    const first = await elsewhere();
    expect(first?.hosts).toEqual([]);
    await world.move(B); await settle();
    const second = await elsewhere();
    expect(second?.hosts).toEqual([{ id: world.mirror, name: "server-box" }]);
    expect(second?.connection).not.toBe(first!.connection);
    await world.control("disconnect");
    expect(await elsewhere()).toBeUndefined();
  });

  it("deleted on the server while the desktop was in the other workspace", async () => {
    await world.move(B); await settle();
    await world.server.hosts.remove(world.server.scope, world.remote);
    await settle();
    await world.move(null); await settle();
    // The stored pane still names it, and nothing says that it is somewhere else: the page drops it.
    expect((await elsewhere())?.hosts).toEqual([]);
    expect(panesOf(await onDesktop())).toEqual([world.remote, world.local]);
    await arrange([pane("b", world.local)]);
    await settle();
    await world.move(B); await settle();
    expect((await elsewhere())?.hosts).toEqual([]);
    expect(panesOf(await onDesktop())).toEqual([world.local]);
    expect(panesOf(await onServer())).toHaveLength(1);
  });

  it("a pane of a host nobody has, in an account with one workspace", async () => {
    world.organizations = [];
    await world.move(null);
    await arrangeOnWeb([pane("x", crypto.randomUUID())]);
    await settle();
    expect((await elsewhere())?.hosts).toEqual([]);
  });
});

describe("[TC-PDDESKTOP-084] nothing of another account leaves the computer with a layout", () => {
  it("sends a second person of the same server no host of the first, in any form", async () => {
    await world.move(B); await settle();
    mirrorB = await mirrorOf(remoteB);
    await world.server.prefs.putHostPref("remote", B, remoteB, { collapsed: true });
    await arrange([pane("a", world.mirror), pane("b", world.local), pane("c", mirrorB)], { cards: { [world.mirror]: { order: 1 } } });
    await settle();
    // A host of a workspace this desktop never opened: the layout names it by the server's own id.
    const unopened = (await world.server.hosts.create("org-c", { label: "box-c" })).id;
    await arrangeOnWeb([...((await onServer()).slots as unknown[]), pane("d", unopened)]);
    await settle();
    expect(panesOf(await onDesktop())).toContain(unopened);
    sent();
    await world.become("second");
    await settle();
    // As the one set an older app kept for both of them could hold.
    await arrange([pane("a", world.mirror), pane("c", mirrorB), pane("d", unopened), pane("e", world.local)], { cards: { [world.mirror]: { order: 1 } } });
    await settle();
    const all = sent();
    expect(all).toContain("layout:default");
    for (const id of [world.remote, world.mirror, remoteB, mirrorB, unopened]) expect(all).not.toContain(id);
    expect((await elsewhere())?.hosts).toEqual([]);
  });

  it("keeps the pane of a host two people of one workspace share, whoever is signed in", async () => {
    await world.move(B); await settle();
    mirrorB = await mirrorOf(remoteB);
    await arrange([pane("c", mirrorB)]);
    await settle();
    // The second person's own layout on the server names the same host.
    const now = Date.now() + 1_000;
    await world.server.prefs.putLayout("second", "default", { mode: "tab", slots: [pane("s", remoteB)], revision: now }, true);
    await world.become("second");
    // In their own space: the host is in the workspace they share, which this desktop never opened for them.
    await settle();
    expect(panesOf(await onDesktop())).toEqual([remoteB]);
    expect((await elsewhere())?.hosts).toEqual([{ id: remoteB, name: "box-b" }]);
    await arrange([...((await onDesktop()).slots as unknown[]), pane("e", world.local)]);
    await settle();
    expect(panesOf(await onServer())[0]).toBe(remoteB);
  });

  it("sends a server nothing of another server's hosts", async () => {
    await world.move(B); await settle();
    await world.server.prefs.deleteLayout("remote", "default");
    const { state } = world.desktop.router.client as unknown as { state: { layoutHome: string; accounts: Record<string, { url: string; person: string; server?: string }> } };
    for (const account of Object.values(state.accounts)) Object.assign(account, { url: "https://other.example.test", person: "other", server: "server-other" });
    state.layoutHome = "other";
    sent();
    await world.move("org-c"); await settle();
    await arrange([pane("a", world.mirror), pane("e", world.local)]); await settle();
    const all = sent();
    expect(all).toContain("layout:default");
    for (const id of [world.remote, world.mirror, remoteB]) expect(all).not.toContain(id);
  });
});

describe("[TC-PDDESKTOP-089] a pane stays for a host that is elsewhere, and not for ever", () => {
  const LOST = "11111111-1111-4111-8111-111111111111";
  const known = async () => { const view = await elsewhere(); return { hosts: view?.hosts.map((host) => host.name), unsure: view?.unsure }; };
  const NOWHERE = { hosts: [], unsure: undefined };

  it("a host that was deleted long ago is nowhere, also for a person in several workspaces", async () => {
    await arrangeOnWeb([pane("x", LOST)]);
    await settle();
    expect(panesOf(await onDesktop())).toEqual([LOST]);
    expect(await known()).toEqual(NOWHERE);
  });

  it("a host of a workspace never opened here is there until the server deletes it", async () => {
    const remoteC = (await world.server.hosts.create("org-c", { label: "box-c" })).id;
    await arrangeOnWeb([pane("x", remoteC)]);
    await settle();
    expect(await known()).toEqual({ hosts: ["box-c"], unsure: undefined });
    // The last answer holds while the server is away, also after a restart of the app.
    world.mood = "unreachable";
    await world.sync().catch(() => undefined);
    world.stop(); await world.start();
    expect(await known()).toEqual({ hosts: ["box-c"], unsure: undefined });
    world.mood = "up";
    await world.server.hosts.remove("org-c", remoteC);
    await world.signIn(); await settle();
    expect(await known()).toEqual(NOWHERE);
  });

  it("the server names a computer a desktop app shares by its own name, not by the key of its row", async () => {
    const view = await world.server.prefs.read("remote");
    const found = await new LayoutHosts(world.server.hosts["hosts"], world.server.router.service["records"], async () => true).elsewhere("remote", B, view.layouts.map((row) => row.payload));
    expect(found.hosts.map((host) => host.name).sort()).toEqual(["server-box", "this-computer"]);
  });

  it("a mirrored host deleted in a workspace that is not open is nowhere at the next sync", async () => {
    await world.move(B); await settle();
    expect(await known()).toEqual({ hosts: ["server-box"], unsure: undefined });
    await world.server.hosts.remove(world.server.scope, world.remote);
    await settle();
    expect(await known()).toEqual(NOWHERE);
  });

  it("a workspace the person left is forgotten, its panes go, and its hosts' ids stay on this computer", async () => {
    await world.move(B); await settle();
    mirrorB = await mirrorOf(remoteB);
    await arrange([pane("a", world.mirror), pane("c", mirrorB)]);
    await settle();
    await world.move(null); await settle();
    expect(await known()).toEqual({ hosts: ["box-b"], unsure: undefined });
    const accounts = () => Object.values((world.desktop.router.client as unknown as { state: { accounts: Record<string, { scopeId: string }> } }).state.accounts).map((account) => account.scopeId).sort();
    expect(accounts()).toEqual(["org-b", "personal:remote"]);
    world.organizations = []; world.member = () => false;
    await settle();
    expect(accounts()).toEqual(["personal:remote"]);
    expect(await known()).toEqual(NOWHERE);
    expect(panesOf(await onDesktop())[0]).toBe(world.mirror);
    sent();
    await world.become("second"); await settle();
    const all = sent();
    for (const id of [remoteB, mirrorB]) expect(all).not.toContain(id);
  });

  it("a workspace the person is in again has its hosts again", async () => {
    await world.move(B); await settle();
    await arrange([pane("c", await mirrorOf(remoteB))]);
    await settle();
    const organizations = world.organizations;
    world.organizations = []; world.older = true;
    await world.move(null); await settle();
    world.organizations = organizations;
    await world.move(B); await settle();
    await arrangeOnWeb([pane("c", remoteB)]);
    await settle(); await world.move(null); await settle();
    expect((await known()).hosts).toEqual(["box-b"]);
  });

  it("a host of a workspace the person left is gone also where the server does not say so", async () => {
    await world.move(B); await settle();
    world.older = true;
    world.organizations = [{ id: "org-d", name: "D" }];
    await world.move(null); await settle();
    await arrangeOnWeb([pane("c", remoteB)]);
    await settle();
    expect(panesOf(await onDesktop())).toEqual([remoteB]);
    expect(await known()).toEqual(NOWHERE);
  });

  it("a server that lists no organizations, or a full list, takes none away", async () => {
    await world.move(B); await settle();
    await world.move(null); await settle();
    const count = () => Object.keys((world.desktop.router.client as unknown as { state: { accounts: object } }).state.accounts).length;
    for (const organizations of [undefined, Array.from({ length: 100 }, (_, at) => ({ id: `org-${at}`, name: "" }))]) {
      world.organizations = organizations as never;
      await settle();
      expect(count()).toBe(2);
    }
  });

  it("a pane saved here before the server heard of it is not gone", async () => {
    await arrange([pane("b", world.local)]); await settle();
    await world.move(B); await settle();
    // Saved in this workspace while the server is away: its answer was about a layout without the pane.
    world.mood = "unreachable";
    await arrange([pane("b", world.local), pane("a", world.mirror), pane("x", LOST)]);
    await world.sync().catch(() => undefined);
    expect(await known()).toEqual({ hosts: ["server-box"], unsure: [LOST] });
  });

  it("what the server could not find out stays, and says no more than that", async () => {
    await arrangeOnWeb([pane("x", LOST)]);
    world.member = () => { throw new Error("database away"); };
    await arrangeOnWeb([pane("x", LOST), pane("b", remoteB)]);
    await settle();
    expect(await known()).toEqual({ hosts: [], unsure: [LOST, remoteB] });
  });

  it("an old answer is not used once the server was reached again and could not be asked yet", async () => {
    const remoteC = (await world.server.hosts.create("org-c", { label: "box-c" })).id;
    await arrangeOnWeb([pane("x", remoteC)]);
    world.member = () => false;
    await settle();
    expect(await known()).toEqual(NOWHERE);
    world.member = () => true;
    world.during = { path: "/desktop/sync", run: async () => { world.mood = 503; } };
    await world.signIn();
    expect(await known()).toEqual({ hosts: [], unsure: [remoteC] });
  });

  it("an API key is not told of the person's other workspaces", async () => {
    await arrangeOnWeb([pane("b", remoteB)]);
    world.server.session.apiKey = { keyId: "k", tier: "admin" } as never;
    await settle();
    expect(await known()).toEqual({ hosts: [], unsure: [remoteB] });
  });

  it("a server from before this answer: a pane is kept and not explained, a mirror is where it was seen", async () => {
    world.older = true;
    const remoteC = (await world.server.hosts.create("org-c", { label: "box-c" })).id;
    await world.move(B); await settle();
    await arrangeOnWeb([...((await onServer()).slots as unknown[]), pane("x", remoteC)]);
    await settle();
    expect(await known()).toEqual({ hosts: ["server-box"], unsure: [remoteC] });
  });
});
