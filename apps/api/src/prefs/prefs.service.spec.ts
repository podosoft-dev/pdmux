import { beforeEach, describe, expect, it } from "bun:test";
import type { Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { HostService } from "../hosts/host-service.entity";
import { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { MAX_LAYOUTS_PER_USER, PrefsService, type LayoutChange } from "./prefs.service";
import { UserHostPref } from "./user-host-pref.entity";
import { UserLayout } from "./user-layout.entity";

const ORG_A = "org-a";
const ORG_B = "org-b";
const ALICE = "user-alice";
const BOB = "user-bob";

/**
 * A database read hands out a copy of the row, never the stored object. A fake that shares it lets
 * a check made in JS on what was read pass for the compare in the UPDATE's WHERE: [TC-PDWEB-389]
 * stayed green with the revision taken out of that WHERE (2026-12-15 review). Every read and
 * save of these fakes answers with a copy.
 */
function copyingRows<T extends object>(repo: Repository<T>): Repository<T> {
  const copied = new Set<PropertyKey>(["find", "findOne", "save"]);
  return new Proxy(repo, {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (!copied.has(key) || typeof value !== "function") return value;
      return async (...args: unknown[]) => structuredClone(await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });
}

function build(): { prefs: PrefsService; hosts: HostsService; changes: LayoutChange[]; layouts: FakeRepository<UserLayout> } {
  const hostRepo = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const gitRootRepo = new FakeRepository<HostGitRoot>();
  const hosts = new HostsService(
    hostRepo.asRepository(),
    new FakeRepository<HostService>().asRepository(),
    gitRootRepo.asRepository(),
    settings,
    fakeAgentReleases(),
    fakeDataSource(),
  );
  // Each row is made at its own moment, as the database's `createdAt` default makes it.
  const layouts = new FakeRepository<UserLayout>({ isDefault: false, updatedAt: new Date(), get createdAt() { return new Date(); } } as Partial<UserLayout>);
  const hostPrefs = new FakeRepository<UserHostPref>({ updatedAt: new Date() });
  const changes: LayoutChange[] = [];
  const events = { publishLayoutChanged: (change: LayoutChange): void => { changes.push(change); } };
  return { prefs: new PrefsService(copyingRows(layouts.asRepository()), copyingRows(hostPrefs.asRepository()), hosts, events), hosts, changes, layouts };
}

describe("PrefsService", () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it("[TC-PDUSER-001] round-trips layouts and per-host widgets for the session user", async () => {
    const host = await ctx.hosts.create(ORG_A, { label: "build-01" });

    await ctx.prefs.putLayout(ALICE, "work", { grid: "2x2", panes: [{ machine: "build-01" }] }, true);
    await ctx.prefs.putHostPref(ALICE, ORG_A, host.id, { agents: true, resources: false });

    const mine = await ctx.prefs.read(ALICE);
    expect(mine.layouts).toHaveLength(1);
    expect(mine.layouts[0]?.payload).toEqual({ grid: "2x2", panes: [{ machine: "build-01" }] });
    expect(mine.hostPrefs[host.id]).toEqual({ agents: true, resources: false });

    // Another user's personalisation is another user's.
    expect(await ctx.prefs.read(BOB)).toEqual({ layouts: [], hostPrefs: {} });

    // Saving the same name again replaces it rather than piling up rows.
    await ctx.prefs.putLayout(ALICE, "work", { grid: "3x3" }, true);
    const updated = await ctx.prefs.read(ALICE);
    expect(updated.layouts).toHaveLength(1);
    expect(updated.layouts[0]?.payload).toEqual({ grid: "3x3" });
  });

  it("[TC-PDUSER-002] keeps exactly one default layout per user", async () => {
    await ctx.prefs.putLayout(ALICE, "work", { grid: "2x2" }, true);
    await ctx.prefs.putLayout(ALICE, "night", { grid: "1x1" }, true);
    await ctx.prefs.putLayout(BOB, "bob-default", { grid: "4x4" }, true);

    const alice = await ctx.prefs.read(ALICE);
    expect(alice.layouts.filter((layout) => layout.isDefault).map((l) => l.name)).toEqual(["night"]);
    // Demotion never crosses the user boundary.
    const bob = await ctx.prefs.read(BOB);
    expect(bob.layouts[0]?.isDefault).toBe(true);
  });

  it("[TC-PDUSER-004] validates layout names and deletes by name", async () => {
    await expect(ctx.prefs.putLayout(ALICE, "", {}, false)).rejects.toBeInstanceOf(AppException);
    await expect(ctx.prefs.putLayout(ALICE, "x".repeat(65), {}, false)).rejects.toBeInstanceOf(AppException);
    await expect(ctx.prefs.putLayout(ALICE, "../etc", {}, false)).rejects.toBeInstanceOf(AppException);

    await ctx.prefs.putLayout(ALICE, "work", { grid: "2x2" }, false);
    expect(await ctx.prefs.deleteLayout(ALICE, "work")).toEqual({ name: "work" });
    await expect(ctx.prefs.deleteLayout(ALICE, "work")).rejects.toBeInstanceOf(AppException);
    // Deleting someone else's layout by name is a 404, not a silent success.
    await ctx.prefs.putLayout(BOB, "work", { grid: "2x2" }, false);
    await expect(ctx.prefs.deleteLayout(ALICE, "work")).rejects.toBeInstanceOf(AppException);
  });

  it("[TC-PDUSER-003] refuses a host preference outside the caller's scope", async () => {
    const host = await ctx.hosts.create(ORG_A, { label: "build-01" });

    await expect(ctx.prefs.putHostPref(ALICE, ORG_B, host.id, { agents: true })).rejects.toBeInstanceOf(
      AppException,
    );
    expect(await ctx.prefs.read(ALICE)).toEqual({ layouts: [], hostPrefs: {} });
  });

  it("[TC-PDUSER-005] keeps at most 12 layouts, with names unique ignoring case", async () => {
    await ctx.prefs.putLayout(ALICE, "default", { mode: "split4" }, true);
    const first = await ctx.prefs.createLayout(ALICE, "Build", { mode: "split2" });
    expect(first.name).toMatch(/^layout-[0-9a-f]{8}$/);
    expect(first.payload.label).toBe("Build");
    expect(first.isDefault).toBe(false);
    await expect(ctx.prefs.createLayout(ALICE, "  build ", {})).rejects.toMatchObject({ code: "LAYOUT_LABEL_TAKEN" });
    // The default row reads as its name, so a new layout cannot take that name either.
    await expect(ctx.prefs.createLayout(ALICE, "DEFAULT", {})).rejects.toMatchObject({ code: "LAYOUT_LABEL_TAKEN" });
    await expect(ctx.prefs.createLayout(ALICE, "", {})).rejects.toMatchObject({ code: "LAYOUT_LABEL_INVALID" });
    await expect(ctx.prefs.createLayout(ALICE, "x".repeat(65), {})).rejects.toMatchObject({ code: "LAYOUT_LABEL_INVALID" });
    // 64 characters is allowed, counted as characters and not bytes.
    await ctx.prefs.createLayout(ALICE, "\uac00".repeat(64), {});
    for (let index = 3; index < MAX_LAYOUTS_PER_USER; index += 1) await ctx.prefs.createLayout(ALICE, `Layout ${index}`, {});
    expect((await ctx.prefs.read(ALICE)).layouts).toHaveLength(12);
    await expect(ctx.prefs.createLayout(ALICE, "Thirteenth", {})).rejects.toMatchObject({ code: "LAYOUT_LIMIT_REACHED" });
    await expect(ctx.prefs.putLayout(ALICE, "another", {}, false)).rejects.toMatchObject({ code: "LAYOUT_LIMIT_REACHED" });
    // Another person's count is their own.
    await ctx.prefs.createLayout(BOB, "Build", {});
  });

  it("[TC-PDUSER-005] renames a saved layout, keeps its name on a save, and guards the built-in one", async () => {
    await ctx.prefs.putLayout(ALICE, "default", { mode: "split4" }, true);
    const night = await ctx.prefs.createLayout(ALICE, "Night", { mode: "tab" });
    await expect(ctx.prefs.renameLayout(ALICE, night.name, "default")).rejects.toMatchObject({ code: "LAYOUT_LABEL_TAKEN" });
    await ctx.prefs.renameLayout(ALICE, night.name, "Late night");
    // A screen saving its grid does not know the name; the name stays.
    await ctx.prefs.saveScreenLayout(ALICE, night.name, { mode: "split9" }, undefined);
    const rows = (await ctx.prefs.read(ALICE)).layouts;
    expect(rows.find((row) => row.name === night.name)?.payload).toMatchObject({ mode: "split9", label: "Late night" });
    // Nothing takes the default from the built-in row through a screen's save.
    await ctx.prefs.saveScreenLayout(ALICE, night.name, { mode: "split9" }, true);
    expect((await ctx.prefs.read(ALICE)).layouts.filter((row) => row.isDefault).map((row) => row.name)).toEqual(["default"]);
    await expect(ctx.prefs.renameLayout(ALICE, "default", "Mine")).rejects.toMatchObject({ code: "LAYOUT_BUILT_IN" });
    await expect(ctx.prefs.removeLayout(ALICE, "default")).rejects.toMatchObject({ code: "LAYOUT_BUILT_IN" });
    expect(await ctx.prefs.removeLayout(ALICE, night.name)).toEqual({ name: night.name });
  });

  it("[TC-PDUSER-007] a screen's late save does not bring a deleted layout back", async () => {
    // A fresh account: the built-in row is created by the first save, as an older page does it.
    await ctx.prefs.saveScreenLayout(ALICE, "default", { mode: "split4" }, true);
    expect((await ctx.prefs.read(ALICE)).layouts.map((row) => [row.name, row.isDefault])).toEqual([["default", true]]);
    const pair = await ctx.prefs.createLayout(ALICE, "Pair", { mode: "split2" });
    await ctx.prefs.removeLayout(ALICE, pair.name);
    await expect(ctx.prefs.saveScreenLayout(ALICE, pair.name, { mode: "split2" }, undefined)).rejects.toMatchObject({ code: "LAYOUT_NOT_FOUND", statusCode: 404 });
    expect((await ctx.prefs.read(ALICE)).layouts.map((row) => row.name)).toEqual(["default"]);
    // The desktop sync replays a record it was given, and may create the row.
    await ctx.prefs.putLayout(ALICE, "layout-0a1b2c3d", { mode: "tab", label: "From desktop" }, false);
    expect((await ctx.prefs.read(ALICE)).layouts.map((row) => row.name).sort()).toEqual(["default", "layout-0a1b2c3d"]);
  });

  it("[TC-PDUSER-006] announces every change to the owner's layouts with the writer", async () => {
    await ctx.prefs.putLayout(ALICE, "default", { mode: "split4", revision: 1234 }, true, "tab-a");
    const created = await ctx.prefs.createLayout(ALICE, "Build", {}, "tab-b");
    await ctx.prefs.renameLayout(ALICE, created.name, "CI", "tab-b");
    await ctx.prefs.removeLayout(ALICE, created.name, null);
    expect(ctx.changes.map(({ revision: _revision, ...rest }) => rest)).toEqual([
      { userId: ALICE, name: "default", writer: "tab-a" },
      { userId: ALICE, name: created.name, writer: "tab-b" },
      { userId: ALICE, name: created.name, writer: "tab-b" },
      { userId: ALICE, name: created.name, writer: null, deleted: true },
    ]);
    // The revision of a save is the one its payload carries (the desktop sync keeps it).
    expect(ctx.changes[0]?.revision).toBe(1234);
  });

  it("[TC-PDWEB-388] a save made on an older revision is refused with the layout to save on top of", async () => {
    const { prefs } = build();
    const first = await prefs.saveScreenLayout(ALICE, "default", { slots: ["s1"] }, undefined);
    const r0 = first.revision;
    // Screen B adds a pane on the first revision; screen A's late save of what it read is refused.
    const b = await prefs.saveScreenLayout(ALICE, "default", { slots: ["s1", "s2"] }, undefined, "screen-b", r0);
    expect(b.revision).toBe(r0 + 1);
    const refused = await prefs.saveScreenLayout(ALICE, "default", { slots: ["s1"], focusId: "s1" }, undefined, "screen-a", r0).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AppException);
    expect((refused as AppException).code).toBe("LAYOUT_REVISION_CHANGED");
    expect((refused as AppException).statusCode).toBe(409);
    const details = (refused as AppException).details as { revision: number; layout: { payload: { slots: string[] }; revision: number } };
    expect(details.revision).toBe(r0 + 1);
    expect(details.layout.payload.slots).toEqual(["s1", "s2"]);
    expect((await prefs.read(ALICE)).layouts[0]?.payload.slots).toEqual(["s1", "s2"]);
    // On top of revision 1 it is stored, and a save without a revision stores as before (and moves the revision).
    expect((await prefs.saveScreenLayout(ALICE, "default", { slots: ["s1", "s2"], focusId: "s1" }, undefined, "screen-a", r0 + 1)).revision).toBe(r0 + 2);
    expect((await prefs.saveScreenLayout(ALICE, "default", { slots: ["old"] }, undefined)).revision).toBe(r0 + 3);
    const named = await prefs.createLayout(ALICE, "Desk", { slots: [] });
    expect((await prefs.renameLayout(ALICE, named.name, "Desk 2")).revision).toBe(named.revision + 1);
  });

  it("[TC-PDWEB-389] two saves made on one revision at the same moment: exactly one is stored", async () => {
    const { prefs } = build();
    const r0 = (await prefs.saveScreenLayout(ALICE, "default", { slots: [] }, undefined)).revision;
    const outcomes = await Promise.allSettled([
      prefs.saveScreenLayout(ALICE, "default", { slots: ["a"] }, undefined, "screen-a", r0),
      prefs.saveScreenLayout(ALICE, "default", { slots: ["b"] }, undefined, "screen-b", r0),
    ]);
    const stored = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as AppException] : []));
    expect(stored).toHaveLength(1);
    expect(refused.map((error) => error.code)).toEqual(["LAYOUT_REVISION_CHANGED"]);
    const row = (await prefs.read(ALICE)).layouts[0]!;
    expect(row.revision).toBe(r0 + 1);
    expect((refused[0]!.details as { layout: { payload: unknown } }).layout.payload).toEqual(row.payload);
  });

  it("[TC-PDWEB-407] lists each compared save that lands; a refusal, a rename, a default change and a sent list do not touch it", async () => {
    const { prefs } = build();
    const forged = { from: null, list: [{ page: "forged", on: 1 }] };
    const desk = await prefs.createLayout(ALICE, "Desk", { slots: [], saves: forged }, "page-a");
    const savesOf = async (): Promise<{ revision: number; saves: unknown }> => {
      const row = (await prefs.read(ALICE)).layouts.find((entry) => entry.name === desk.name)!;
      return { revision: row.revision, saves: (row.payload as Record<string, unknown>).saves };
    };
    expect((await savesOf()).saves).toBeUndefined();
    const r0 = desk.revision;
    await prefs.saveScreenLayout(ALICE, desk.name, { slots: ["a"] }, undefined, "page-a", r0);
    const refusedSave = await prefs.saveScreenLayout(ALICE, desk.name, { slots: ["b"] }, undefined, "page-b", r0).catch((error: unknown) => error);
    expect((refusedSave as AppException).code).toBe("LAYOUT_REVISION_CHANGED");
    await prefs.renameLayout(ALICE, desk.name, "Desk 2");
    // Made the default without a revision (a key, the desktop sync), then demoted by another default.
    await prefs.putLayout(ALICE, desk.name, { slots: ["a"], saves: forged }, true);
    await prefs.putLayout(ALICE, "default", { slots: [] }, true);
    expect(await savesOf()).toEqual({ revision: r0 + 4, saves: { from: null, list: [{ page: "page-a", on: r0 }] } });
  });

  it("[TC-PDWEB-402] every write moves the revision, also two at once without one, and a layout made again never reuses a number", async () => {
    // A count made from what was read is lost when another write read the same row (`copyingRows`).
    const { prefs, layouts } = build();
    const r0 = (await prefs.saveScreenLayout(ALICE, "default", { slots: [] }, undefined)).revision;
    // An older page, a key and the desktop sync store without a revision: two at the same moment are two writes.
    await Promise.all([
      prefs.saveScreenLayout(ALICE, "default", { slots: ["old-page"] }, undefined),
      prefs.putLayout(ALICE, "default", { slots: ["desktop"] }, undefined),
    ]);
    const r2 = (await prefs.read(ALICE)).layouts[0]!.revision;
    expect(r2).toBe(r0 + 2);
    // So a screen holding the number after the first of them cannot save over the second.
    const late = await prefs.saveScreenLayout(ALICE, "default", { slots: ["screen"] }, undefined, "screen-a", r0 + 1).catch((error: unknown) => error);
    expect((late as AppException).code).toBe("LAYOUT_REVISION_CHANGED");
    // A rename and a default taken by another layout are writes too.
    const desk = await prefs.createLayout(ALICE, "Desk", { slots: [] });
    expect((await prefs.renameLayout(ALICE, desk.name, "Desk 2")).revision).toBe(desk.revision + 1);
    await prefs.putLayout(ALICE, desk.name, { slots: [] }, true);
    expect((await prefs.read(ALICE)).layouts.find((entry) => entry.name === "default")!.revision).toBe(r2 + 1);
    // Deleted and made again (the desktop sync replays both): the new row's numbers are above every old one.
    const held = (await prefs.read(ALICE)).layouts.find((entry) => entry.name === desk.name)!.revision;
    await prefs.deleteLayout(ALICE, desk.name);
    await Bun.sleep(2);
    const again = await prefs.putLayout(ALICE, desk.name, { slots: ["new"] }, false);
    expect(again.revision).toBeGreaterThan(held);
    for (let i = 0; i < 4; i += 1) await prefs.putLayout(ALICE, desk.name, { slots: ["new", String(i)] }, false);
    const reused = await prefs.saveScreenLayout(ALICE, desk.name, { slots: ["stale"] }, undefined, "screen-a", held).catch((error: unknown) => error);
    expect((reused as AppException).code).toBe("LAYOUT_REVISION_CHANGED");
    expect((await prefs.read(ALICE)).layouts.find((entry) => entry.name === desk.name)!.payload.slots).toEqual(["new", "3"]);
    expect(layouts.rows.find((row) => row.name === desk.name)!.revision).toBe(4);
  });
});
