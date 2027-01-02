import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import type { SyncResult } from "@pdmux/desktop-protocol";
import type { AuthSession } from "../auth/auth.service";
import { DesktopRecord } from "./desktop-record.entity";
import { recordHash } from "./desktop.service";
import { panePlaces } from "./workspaces";
import { codeOf, pane, panesOf, payloadOf, World } from "./testing/signed-out-harness";

/** A person in an organization whose hosts they may not manage, signed in with the desktop. */
const B = "org-b";
let world: World;
/** The organization's host on the server. */
let box = "";

const labels = async (): Promise<string[]> => (await world.server.hosts.list(B)).map((host) => host.label).sort();
const may = (manage: boolean): void => { world.server.session.user.role = manage ? "admin" : "user"; };
const mirror = async (): Promise<string> => (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key: `host:server:${box}` })).hostId!;
const ownKey = async (): Promise<string> => `host:${(await world.desktop.router.client!.access("local")).deviceId}:${world.local}`;
/** What the server has of this computer in the organization, by its name there. */
const ownOnServer = async (): Promise<unknown> => {
  const answer = await world.server.router.service.sync(world.server.session, { version: 1, deviceId: crypto.randomUUID(), name: "Reader", changes: [] });
  const key = await ownKey();
  return answer.records.find((record) => record.key === key)?.value?.label;
};
const rename = async (label: string): Promise<void> => { await world.desktop.hosts.update(world.desktop.scope, world.local, { label }); };

beforeEach(async () => {
  world = await World.signedIn();
  world.organizations = [{ id: B, name: "B" }];
  box = (await world.server.hosts.create(B, { label: "box-b" })).id;
  world.manager = false;
});
afterEach(async () => { await world.close(); mock.restore(); });

describe.each([["this server", false], ["a server of 0.34.0", true]])("[TC-PDDESKTOP-097] a member's desktop with %s", (_name, refusesWhole) => {
  beforeEach(async () => { world.refusesWhole = refusesWhole; await world.move(B); await world.sync(); });

  it("lists the organization's hosts and this computer, which stays out of the organization", async () => {
    expect(await world.shown()).toEqual(["box-b", "this-computer"]);
    expect(await labels()).toEqual(["box-b"]);
    expect(await world.status()).toMatchObject({ connected: true, error: null, conflicts: [], notShared: true });
    expect((await world.desktop.hosts.get(world.desktop.scope, world.local)).enabled).toBe(true);
  });

  it("follows the person's rights both ways without a new connection", async () => {
    may(true); await world.sync();
    expect(await labels()).toHaveLength(2);
    expect(await ownOnServer()).toBe("this-computer");
    expect((await world.status()).notShared).toBe(false);
    may(false); await rename("renamed-here"); await world.sync(); await world.sync();
    expect(await ownOnServer()).toBe("this-computer");
    expect(await world.shown()).toEqual(["box-b", "renamed-here"]);
    // It is still a host there, and a change that only an administrator can make is not a conflict to settle.
    expect(await world.status()).toMatchObject({ error: null, conflicts: [], notShared: false });
    may(true); await world.sync();
    expect(await ownOnServer()).toBe("renamed-here");
  });

  it("says nothing of it in another workspace, also when the first synchronization there fails", async () => {
    world.during = { path: "/desktop/sync", run: () => Promise.reject(new TypeError("gone")) };
    await world.move(null);
    expect(await world.status()).toMatchObject({ connected: true, error: "DESKTOP_SYNC_FAILED", notShared: false });
  });

  it("takes what an administrator changes", async () => {
    await world.server.hosts.update(B, box, { label: "box-renamed" });
    await world.server.hosts.create(B, { label: "box-new" });
    await world.sync();
    expect(await world.shown()).toEqual(["box-new", "box-renamed", "this-computer"]);
    await world.server.hosts.remove(B, box); await world.sync();
    expect(await world.shown()).toEqual(["box-new", "this-computer"]);
  });

  it("keeps this computer when an administrator takes it out of the organization, and asks once it may be added again", async () => {
    may(true); await world.sync(); may(false); await world.sync();
    const row = (await world.server.hosts.list(B)).find((entry) => entry.id !== box)!;
    await world.server.hosts.remove(B, row.id);
    await world.sync(); await world.sync();
    expect(await world.shown()).toEqual(["box-b", "this-computer"]);
    expect(await world.status()).toMatchObject({ error: null, conflicts: [], notShared: true });
    may(true); await world.sync();
    expect(await world.shown()).toEqual(["box-b", "this-computer"]);
    expect((await world.status()).conflicts).toMatchObject([{ key: await ownKey(), server: { value: null } }]);
    expect(await labels()).toEqual(["box-b"]);
  });

  it("removes no host of the organization", async () => {
    const id = await mirror();
    const request = new Request(`http://127.0.0.1/hosts/${id}`, { method: "DELETE" });
    const refused = await world.desktop.router.forward(request).then((response) => response?.status, (error: unknown) => (error as { statusCode: number }).statusCode);
    expect(refused).toBe(403);
    expect(await labels()).toEqual(["box-b"]);
    await world.sync();
    expect(await world.shown()).toEqual(["box-b", "this-computer"]);
    expect((await world.status()).error).toBeNull();
  });

  it("synchronizes layouts and card settings, and names this computer as the host it is in the person's own workspace", async () => {
    const own = panesOf(payloadOf((await world.server.prefs.readAccount("remote")).layouts))[1];
    expect(own).toMatch(/^[0-9a-f-]{36}$/);
    const id = await mirror();
    await world.desktop.prefs.putHostPref("local", world.desktop.scope, world.local, { collapsed: true });
    await world.desktop.prefs.putHostPref("local", world.desktop.scope, id, { collapsed: true });
    const { layouts, layoutSet } = await world.read();
    const now = layouts.find((row) => row.name === "default")!;
    await world.save({ ...now.payload, slots: [pane("a", world.mirror), pane("b", world.local), pane("c", id)] }, layoutSet!, now.revision);
    await world.sync(); await world.sync();
    const account = await world.server.prefs.readAccount("remote");
    expect(panesOf(payloadOf(account.layouts))).toEqual([world.remote, own!, box]);
    expect(account.hostPrefs[box]).toEqual({ collapsed: true });
    expect(panesOf(payloadOf((await world.account()).layouts))).toEqual([world.mirror, world.local, id]);
    expect((await world.status()).error).toBeNull();
  });
});

describe("[TC-PDDESKTOP-097] the server's own check, whatever an app sends", () => {
  const deviceId = crypto.randomUUID();
  const host = (label: string): Record<string, unknown> => ({ label, address: null, description: null, tags: [], sortOrder: 0, enabled: true, services: [], roots: [] });
  const send = (changes: unknown[], session: AuthSession = world.server.session): Promise<SyncResult> =>
    world.server.router.service.sync(session, { version: 1, deviceId, name: "Desktop", changes });
  beforeEach(async () => { await world.move(B); });

  it("refuses each host change by itself and answers the rest", async () => {
    const theirs = `host:server:${box}`, mine = `host:${deviceId}:${crypto.randomUUID()}`, unknown = `host:server:${crypto.randomUUID()}`;
    const base = (await send([])).records.find((record) => record.key === theirs)!.hash;
    const layout = { name: "desk", isDefault: false, payload: { mode: "tab", slots: [pane("a", theirs)], revision: 1 } };
    for (const value of [host("taken"), null]) {
      for (const more of [{ base }, { base: null }, { base, resolution: "local" }, { base, resolution: "local", resolutionBase: base }]) {
        const answer = await send([{ key: theirs, kind: "host", origin: "server", value, ...more }]);
        expect(answer.refused).toEqual([theirs]);
        expect(answer.conflicts).toEqual([]);
        expect(answer.records.find((record) => record.key === theirs)?.hash).toBe(base);
      }
    }
    const answer = await send([
      { key: mine, kind: "host", origin: deviceId, value: host("mine"), base: null },
      { key: unknown, kind: "host", origin: "server", value: host("claimed"), base: null },
      { key: `widgets:${mine}`, kind: "widgets", origin: "personal", value: { hostKey: mine, widgets: { collapsed: true } }, base: null },
      { key: `widgets:${theirs}`, kind: "widgets", origin: "personal", value: { hostKey: theirs, widgets: { collapsed: true } }, base: null },
      { key: "layout:desk", kind: "layout", origin: "personal", value: layout, base: null },
    ]);
    expect(answer.refused?.sort()).toEqual([mine, unknown, `widgets:${mine}`].sort());
    expect(Object.keys(answer.hostIds)).toEqual([theirs]);
    expect(await labels()).toEqual(["box-b"]);
    const account = await world.server.prefs.readAccount("remote");
    expect(account.hostPrefs[box]).toEqual({ collapsed: true });
    expect(panesOf(payloadOf(account.layouts, "desk"))).toEqual([box]);
  });

  it("gives an app of 0.34.0 a conflict for its own computer, so that it keeps its own value", async () => {
    const key = `host:${deviceId}:${crypto.randomUUID()}`;
    may(true);
    const shared = await send([{ key, kind: "host", origin: deviceId, value: host("shared"), base: null }]);
    expect(shared.refused).toBeUndefined();
    may(false);
    const answer = await send([{ key, kind: "host", origin: deviceId, value: host("renamed"), base: recordHash(host("shared")) }]);
    expect(answer.refused).toEqual([key]);
    expect(answer.conflicts.map((conflict) => [conflict.key, conflict.server.value?.label])).toEqual([[key, "shared"]]);
  });

  it("refuses a key that may not manage hosts the whole call, as before", async () => {
    may(true);
    const session = { ...world.server.session, apiKey: { keyId: "key", tier: "write" } } as unknown as AuthSession;
    const change = { key: `host:server:${box}`, kind: "host", origin: "server", value: host("taken"), base: null };
    expect(await codeOf(send([change], session))).toBe("API_KEY_FORBIDDEN");
    may(false);
    expect(await codeOf(send([change], session))).toBe("FLEET_ADMIN_REQUIRED");
  });
});

describe("[TC-PDDESKTOP-103] a computer that is a host in no workspace", () => {
  const onServer = async () => payloadOf((await world.server.prefs.readAccount("remote")).layouts);
  const onDesktop = async () => payloadOf((await world.account()).layouts);
  const arrange = async (slots: unknown[]): Promise<void> => {
    const { layouts, layoutSet } = await world.read();
    const now = layouts.find((row) => row.name === "default");
    await world.save({ mode: "split4", ...now?.payload, slots }, layoutSet!, now?.revision);
  };
  const saveOnWeb = async (slots: unknown[]): Promise<void> => {
    await world.server.prefs.saveScreenLayout("remote", "default", { ...(await onServer()), slots }, undefined);
  };
  const own = async () => (await world.server.hosts.list(B)).find((host) => host.id !== box)?.id;
  /** What `GET /prefs` says of the layouts' hosts. */
  const said = async () => world.server.router.service.pdmux.layoutHosts!.elsewhere("remote", B, (await world.server.prefs.read("remote")).layouts.map((row) => row.payload));

  beforeEach(async () => {
    await world.close(); mock.restore();
    world = await World.open();
    world.organizations = [{ id: B, name: "B" }];
    box = (await world.server.hosts.create(B, { label: "box-b" })).id;
    world.manager = false;
    await world.server.prefs.putLayout("remote", "default", { mode: "split4", slots: [pane("x", box)], revision: Date.now() }, true);
    await world.move(B); await world.sync();
    await arrange([pane("x", await mirror()), pane("own", world.local)]);
    await world.sync();
  });

  it("has its pane on the server by its sync key, which is not said to be gone", async () => {
    expect(panesOf(await onServer())).toEqual([box, await ownKey()]);
    expect(await said()).toEqual({ hosts: [], unsure: [await ownKey()] });
  });

  it("has the pane of its host there once it is shared, and nothing changes here", async () => {
    const before = await onDesktop();
    may(true); await world.sync();
    expect(panesOf(await onServer())).toEqual([box, (await own())!]);
    expect(await said()).toEqual({ hosts: [] });
    const { revision } = (await world.server.prefs.readAccount("remote")).layouts[0]!;
    for (let time = 0; time < 5; time += 1) await world.sync();
    expect((await world.server.prefs.readAccount("remote")).layouts[0]!.revision).toBe(revision);
    expect(await onDesktop()).toEqual(before);
    expect((await world.status()).error).toBeNull();
  });

  it("also where a page saves the key again after that", async () => {
    may(true); await world.sync();
    await saveOnWeb([pane("x", box), pane("own", await ownKey()), pane("web", box)]);
    await world.sync(); await world.sync();
    expect(panesOf(await onServer())).toEqual([box, (await own())!, box]);
    expect(panesOf(await onDesktop())).toEqual([await mirror(), world.local, await mirror()]);
  });

  it("becomes the host's pane on the person's other computer as well", async () => {
    const deviceId = crypto.randomUUID(), other = `host:${deviceId}:${crypto.randomUUID()}`;
    await saveOnWeb([pane("x", box), pane("own", await ownKey()), pane("other", other)]);
    await world.sync();
    expect(panesOf(await onDesktop())[2]).toBe(other);
    expect((await world.read()).elsewhere).toMatchObject({ unsure: [other] });
    may(true);
    await world.server.router.service.sync(world.server.session, { version: 1, deviceId, name: "Other", changes: [{ key: other, kind: "host", origin: deviceId, base: null,
      value: { label: "other", address: null, description: null, tags: [], sortOrder: 0, enabled: true, services: [], roots: [] } }] });
    await world.sync();
    const row = (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key: other })).hostId!;
    expect(panesOf(await onDesktop())[2]).toBe(row);
    expect((await world.list()).map((host) => host.id)).toContain(row);
  });

  describe("[TC-PDDESKTOP-111] that was shared and is taken out again", () => {
    const takeOut = async (): Promise<string> => { const id = (await own())!; await world.removeOnWeb(id); return id; };
    const expectOwn = async (count: number): Promise<void> => {
      expect(panesOf(await onDesktop())).toEqual([await mirror(), ...Array<string>(count).fill(world.local)]);
      expect(panesOf(await onServer())).toEqual([box, ...Array<string>(count).fill(await ownKey())]);
      expect(await said()).toEqual({ hosts: [], unsure: [await ownKey()] });
      expect(await world.status()).toMatchObject({ error: null, connected: true });
    };
    const more = async (): Promise<void> => {
      const { slots } = (await onDesktop())!;
      await arrange([...(slots as unknown[]), pane("more", world.local)]);
      await world.sync();
    };

    it.each([["saved before it was shared", false], ["added while it was shared", true]])("keeps its pane %s", async (_when, added) => {
      may(true); await world.sync();
      if (added) await more();
      may(false);
      await takeOut(); await world.sync(); await world.sync();
      await expectOwn(added ? 2 : 1);
    });

    it("keeps the panes added after that, also after a restart", async () => {
      may(true); await world.sync(); may(false);
      await takeOut(); await world.sync(); await more();
      world.stop(); await world.start(); await world.move(B); await world.sync();
      await expectOwn(2);
    });

    it("keeps a pane added in another workspace after that", async () => {
      const C = "org-c";
      world.organizations.push({ id: C, name: "C" });
      world.manager = true; await world.move(C); await world.sync();
      const removed = (await world.server.hosts.list(C))[0]!.id;
      world.manager = false; await world.move(B); await world.sync();
      await world.server.hosts.remove(C, removed);
      await more(); await world.sync();
      expect(panesOf(await onServer())).not.toContain(removed);
      expect(panesOf(await onDesktop()).filter((id) => id === world.local)).toHaveLength(2);
    });

    it("its removal by a person whose desktop may manage the hosts leaves no pane of an unknown host", async () => {
      may(true); await world.sync();
      const id = await takeOut(); await world.sync(); await world.sync();
      expect(await world.shown()).toEqual(["box-b"]);
      expect(panesOf(await onServer())).toEqual([box, id]);
      expect(await said()).toEqual({ hosts: [] });
    });

    describe("[TC-PDDESKTOP-112] while a person who may manage the hosts is signed out", () => {
      const become = async (userId: string, manager: boolean): Promise<void> => {
        await world.control("disconnect");
        world.server.session.user.id = userId; world.manager = manager;
        await world.move(B); await world.sync();
      };
      const settings = (): Promise<unknown> => world.desktop.prefs.putHostPref("local", world.desktop.scope, world.local, { open: true });
      beforeEach(async () => {
        await world.server.prefs.putLayout("second", "default", { mode: "split4", slots: [pane("s", box)], revision: Date.now() }, true);
        await become("second", true); await become("remote", false);
        await takeOut();
      });

      it("is removed from their app without a question, and its unsent card settings with it", async () => {
        await settings();
        await become("second", true); await world.sync();
        expect(await world.status()).toMatchObject({ error: null, conflicts: [] });
        expect(await world.shown()).toEqual(["box-b"]);
        expect(await labels()).toEqual(["box-b"]);
      });

      it("goes on after that where its card settings were synchronized", async () => {
        await become("second", true); await world.sync();
        world.local = (await world.desktop.hosts.create(world.desktop.scope, { label: "this-computer" })).id;
        await settings(); await world.sync(); await world.sync();
        await takeOut(); await world.sync();
        for (let time = 0; time < 3; time += 1) {
          await world.sync();
          expect(await world.status()).toMatchObject({ error: null, conflicts: [] });
        }
        expect(await world.shown()).toEqual(["box-b"]);
      });

      it("is asked about when it was changed here meanwhile, and the layouts go on", async () => {
        await rename("renamed-here"); await settings();
        await become("second", true); await world.sync();
        expect((await world.status()).conflicts).toMatchObject([{ key: await ownKey(), server: { value: null } }]);
        const boxHere = (await world.list()).find((host) => host.label === "box-b")!.id as string;
        await arrange([pane("s", boxHere), pane("new", boxHere)]); await world.sync();
        expect(panesOf(payloadOf((await world.server.prefs.readAccount("second")).layouts))).toEqual([box, box]);
        expect(await world.status()).toMatchObject({ error: null });
        expect(await world.shown()).toEqual(["box-b", "renamed-here"]);
      });

      it("card settings of a host that is gone stop no layout of the same call", async () => {
        const key = `host:server:${box}`;
        const layout = { name: "desk", isDefault: false, payload: { mode: "tab", slots: [], revision: 1 } };
        await world.server.hosts.remove(B, box);
        may(true);
        for (const more of [{ base: null }, { base: "0", resolution: "local", resolutionBase: recordHash(null) }]) {
          const answer = await world.server.router.service.sync(world.server.session, { version: 1, deviceId: crypto.randomUUID(), name: "Desktop", changes: [
            { key: `widgets:${key}`, kind: "widgets", origin: "personal", value: { hostKey: key, widgets: { open: true } }, ...more },
            { key: "layout:desk", kind: "layout", origin: "personal", value: layout, base: null },
          ] });
          expect(answer.conflicts).toEqual([]);
          expect(answer.records.find((record) => record.key === "layout:desk")?.value).toMatchObject({ name: "desk" });
        }
      });
    });

    describe("while the person was in their own workspace in between", () => {
      const slotsOnServer = async () => panesOf(await onServer());
      /** The id this computer had as a host of the organization. */
      let gone = "", personal = "";
      beforeEach(async () => {
        may(true); await world.sync(); may(false);
        gone = await takeOut(); await world.sync();
        await world.move(null); await world.sync();
        await world.move(B); await world.sync();
        personal = (await world.server.hosts.list("personal:remote")).find((host) => host.label !== "server-box")!.id;
      });

      it("keeps its panes when one of them is changed, and names them by no host that is gone", async () => {
        expect(await slotsOnServer()).toEqual([box, personal]);
        world.sent.splice(0);
        await arrange([pane("x", await mirror()), { ...pane("own", world.local), session: "renamed" }, pane("more", world.local)]);
        for (let time = 0; time < 3; time += 1) {
          await world.sync();
          expect(await slotsOnServer()).toEqual([box, personal, personal]);
          expect(panesOf(await onDesktop())).toEqual([await mirror(), world.local, world.local]);
        }
        // The app itself says which host it is, to a server that would have written the one that is gone.
        expect(world.sent.filter((change) => change.kind === "layout").map((change) => panesOf(change.value?.payload as Record<string, unknown>)))
          .toEqual([[`host:server:${box}`, personal, personal]]);
        expect(await world.status()).toMatchObject({ error: null });
      });

      it("the server writes no host that is gone, whatever an app calls this computer", async () => {
        const key = await ownKey(), { deviceId } = await world.desktop.router.client!.access("local");
        const send = async (name: string, id: string) => {
          const answer = await world.server.router.service.sync(world.server.session, { version: 1, deviceId, name: "Desktop", changes: [
            { key: `layout:${name}`, kind: "layout", origin: "personal", base: null, value: { name, isDefault: false, payload: { mode: "tab", slots: [pane("a", id)], revision: Date.now() + 60_000 } } },
          ] });
          return panesOf(answer.records.find((record) => record.key === `layout:${name}`)!.value!.payload as Record<string, unknown>);
        };
        expect(await send("default", key)).toEqual([personal]);
        // Layouts that had no pane of it yet.
        expect(await send("new", key)).toEqual([key]);
        expect(await send("dead", gone)).toEqual([key]);
        // And a host of somebody else's workspace stays what the app said, without a word about it.
        const foreign = `host:${crypto.randomUUID()}:${crypto.randomUUID()}`;
        const theirs = { user: { id: "stranger" }, session: {} } as unknown as AuthSession;
        const { hostIds } = await world.server.router.service.sync(theirs, { version: 1, deviceId: foreign.split(":")[1], name: "Theirs", changes: [{ key: foreign, kind: "host", origin: foreign.split(":")[1], base: null,
          value: { label: "theirs", address: null, description: null, tags: [], sortOrder: 0, enabled: true, services: [], roots: [] } }] });
        expect(await send("foreign", hostIds[foreign]!)).toEqual([hostIds[foreign]!]);
      });

      it("no screen of this computer is told that it is gone, whatever the server says of that id", () => {
        const key = `host:${crypto.randomUUID()}:${world.local}`;
        const here = { url: "", userId: "", scopeId: B, person: "", bases: {}, organizations: [{ id: B, name: "B" }], removed: [gone], hostIds: { [key]: gone }, elsewhere: { hosts: [], unsure: [], asked: [gone] } };
        expect(panePlaces({ here }, "here")(gone)).toEqual({ place: "gone" });
        expect(panePlaces({ here }, "here", new Set([key]))(gone)).toEqual({ place: "unsure" });
      });

      it("a pane that an earlier version left under the host that is gone is its own again, and was not closed", async () => {
        await arrange([pane("x", await mirror()), pane("own", gone)]);
        await saveOnWeb([pane("x", box), pane("own", gone)]);
        expect((await world.read()).elsewhere?.unsure).toContain(gone);
        await world.sync(); await world.sync();
        expect(panesOf(await onDesktop())).toEqual([await mirror(), world.local]);
        expect(await slotsOnServer()).toHaveLength(2);
        expect(await slotsOnServer()).not.toContain(gone);
      });
    });

    it("[TC-PDDESKTOP-112] its card settings stop no synchronization while the person has not chosen, and stay here", async () => {
      may(true); await world.sync(); may(false);
      await takeOut(); await world.sync(); may(true); await world.sync();
      await world.desktop.prefs.putHostPref("local", world.desktop.scope, world.local, { collapsed: true });
      await world.sync(); await world.sync();
      expect((await world.status()).error).toBeNull();
      expect((await world.account()).hostPrefs[world.local]).toEqual({ collapsed: true });
    });

    it("[TC-PDDESKTOP-112] is shared again as a new host when the person chooses this computer's", async () => {
      may(true); await world.sync(); may(false);
      const before = await takeOut(); await world.sync();
      may(true); await world.sync();
      const key = await ownKey();
      expect((await world.status()).conflicts).toMatchObject([{ key }]);
      const answer = await world.desktop.app.handle(new Request("http://127.0.0.1/desktop/resolve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, choice: "local" }) }));
      expect([answer.status, await answer.json()]).toMatchObject([200, { error: null, conflicts: [] }]);
      const now = (await own())!;
      expect(now).not.toBe(before);
      await world.sync();
      expect(await ownOnServer()).toBe("this-computer");
      expect(panesOf(await onServer())).toEqual([box, now]);
      expect(panesOf(await onDesktop())).toEqual([await mirror(), world.local]);
      expect(await world.shown()).toEqual(["box-b", "this-computer"]);
      // A layout that still names the host it was before: the app knows that one too.
      await world.server.prefs.putLayout("remote", "late", { mode: "tab", slots: [pane("a", before)], revision: Date.now() }, false);
      await world.sync();
      expect(panesOf(payloadOf((await world.account()).layouts, "late"))).toEqual([world.local]);
    });

    it("[TC-PDDESKTOP-112] and a second person's panes of this computer are its panes again", async () => {
      await world.server.prefs.putLayout("second", "default", { mode: "split4", slots: [pane("s", box)], revision: Date.now() }, true);
      const become = async (userId: string): Promise<void> => {
        await world.control("disconnect");
        world.server.session.user.id = userId;
        await world.move(B); await world.sync();
      };
      world.manager = true; await world.move(B); await world.sync(); world.manager = false;
      await become("second");
      const boxHere = (await world.list()).find((host) => host.label === "box-b")!.id as string;
      await arrange([pane("s", boxHere), pane("theirs", world.local)]); await world.sync();
      await become("remote");
      await takeOut(); await world.sync();
      may(true); await world.sync(); await world.desktop.router.client!.sync({ key: await ownKey(), choice: "local" }); may(false);
      const now = (await own())!;
      expect(panesOf(payloadOf((await world.server.prefs.readAccount("second")).layouts))).toEqual([box, now]);
      await become("second");
      expect(panesOf(await onDesktop())).toEqual([boxHere, world.local]);
      expect(panesOf(payloadOf((await world.server.prefs.readAccount("second")).layouts))).toEqual([box, now]);
    });

    it("keeps its panes where the person's other computer hears of it later, and edits them before", async () => {
      may(true); await world.sync(); may(false);
      const first = world.computer, other = await world.addComputer();
      world.use(other); await world.move(B); await world.sync();
      const row = (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key: `host:${(await first.desktop.router.client!.access("local")).deviceId}:${first.local}` })).hostId!;
      world.use(first); await takeOut(); await world.sync();
      const key = await ownKey();
      world.use(other);
      try {
        await arrange([pane("x", await mirror()), pane("own", row), pane("late", row)]);
        for (let time = 0; time < 3; time += 1) await world.sync();
        world.use(first); await world.sync();
        expect(panesOf(await onServer())).toEqual([box, key, key]);
        expect(panesOf(await onDesktop())).toEqual([await mirror(), world.local, world.local]);
      } finally { world.use(other); world.stop(); await other.data.destroy(); world.use(first); }
    });

    it("[TC-PDDESKTOP-112] and so are the panes of it on the person's other computer, which knew only that it was removed", async () => {
      may(true); await world.sync(); may(false);
      const first = world.computer, other = await world.addComputer();
      world.use(other); await world.move(B); await world.sync();
      world.use(first); await takeOut();
      world.use(other); await world.sync();
      world.use(first); await world.sync();
      may(true); await world.sync(); await world.desktop.router.client!.sync({ key: await ownKey(), choice: "local" }); may(false);
      const now = (await own())!, key = await ownKey();
      world.use(other);
      try {
        await world.sync(); await world.sync();
        expect(panesOf(await onServer())).toEqual([box, now]);
        const row = (await world.desktopData.getRepository(DesktopRecord).findOneByOrFail({ key })).hostId!;
        expect(panesOf(await onDesktop())).toEqual([await mirror(), row]);
        expect((await world.list()).map((host) => host.id)).toContain(row);
      } finally { world.stop(); await other.data.destroy(); world.use(first); }
    });
  });
});
