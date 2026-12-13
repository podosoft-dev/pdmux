import { afterEach, expect, it } from "bun:test";
import type { DataSource } from "typeorm";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { DesktopRecord } from "./desktop-record.entity";
import { DesktopService, recordHash } from "./desktop.service";
import type { AuthSession } from "../auth/auth.service";
import type { HostsService } from "../hosts/hosts.service";
import { PrefsService } from "../prefs/prefs.service";
import { UserHostPref } from "../prefs/user-host-pref.entity";
import { UserLayout } from "../prefs/user-layout.entity";

let source: DataSource | undefined;
afterEach(async () => { if (source?.isInitialized) await source.destroy(); source = undefined; });

it("[TC-PDDESKTOP-012] caching a host view never writes back the rest of a stale binding", async () => {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  const records = source.getRepository(DesktopRecord);
  const service = new DesktopService({} as PdmuxServices, records);
  await records.save(records.create({ id: "binding", scopeId: "org", userId: "user", key: "host:device:1", kind: "host", origin: "device",
    connectionKey: "", hostId: crypto.randomUUID(), value: { label: "before" }, cachedView: null }));
  // The host list read this row, then a sync stored a newer value while that read waited on the desktop.
  const stale = await records.findOneByOrFail({ id: "binding" });
  await records.update({ id: "binding" }, { value: { label: "after" } });
  await service.cacheView(stale, { label: "after", connected: true });
  const row = await records.findOneByOrFail({ id: "binding" });
  expect(row.value).toEqual({ label: "after" });
  expect(row.cachedView).toEqual({ label: "after", connected: true });
});

it("[TC-PDDESKTOP-055] a layout both sides changed is never held as a conflict: the newer write wins", async () => {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  const prefs = new PrefsService(source.getRepository(UserLayout), source.getRepository(UserHostPref), {} as HostsService);
  const pdmux = { prefs, hosts: { list: async () => [] } } as unknown as PdmuxServices;
  const service = new DesktopService(pdmux, source.getRepository(DesktopRecord));
  const session = { user: { id: "user" }, session: {} } as unknown as AuthSession;
  const deviceId = crypto.randomUUID();
  const value = (mode: string, revision: number): Record<string, unknown> => ({ name: "default", isDefault: true, payload: { mode, revision } });
  const push = (next: Record<string, unknown>, base: string | null) => service.sync(session, { version: 1, deviceId, name: "Desktop",
    changes: [{ key: "layout:default", kind: "layout", origin: "personal", value: next, base }] });

  const first = await push(value("split4", 1_000), null);
  expect(first.conflicts).toEqual([]);
  const base = first.records.find(record => record.key === "layout:default")!.hash;

  // The web saved a newer grid after the desktop's last sync; the desktop's own edit is older.
  await prefs.putLayout("user", "default", { mode: "split2", revision: 3_000 }, true);
  const older = await push(value("split9", 2_000), base);
  expect(older.conflicts).toEqual([]);
  expect(older.records.find(record => record.key === "layout:default")?.value).toEqual(value("split2", 3_000));

  // Both changed again, and this time the desktop wrote last.
  await prefs.putLayout("user", "default", { mode: "tab", revision: 4_000 }, true);
  const newer = await push(value("split9", 5_000), recordHash(value("split2", 3_000)));
  expect(newer.conflicts).toEqual([]);
  expect((await prefs.read("user")).layouts[0]?.payload).toEqual({ mode: "split9", revision: 5_000 });

  // A saved layout made on the desktop reaches the server through the sync, which creates the
  // row from the record (the screen route would refuse a name that has no row).
  const saved = { name: "layout-0a1b2c3d", isDefault: false, payload: { mode: "tab", label: "Desk", revision: 6_000 } };
  const created = await service.sync(session, { version: 1, deviceId, name: "Desktop",
    changes: [{ key: "layout:layout-0a1b2c3d", kind: "layout", origin: "personal", value: saved, base: null }] });
  expect(created.conflicts).toEqual([]);
  expect((await prefs.read("user")).layouts.find(row => row.name === "layout-0a1b2c3d")?.payload).toEqual(saved.payload);
});
