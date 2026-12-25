import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import { createAppDataSource } from "../database/app-data-source";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { ProductLogger } from "../logging/product-logger";
import { ApiKeyPermission } from "./key-permission.entity";
import { KEY_PERMISSION_NAMES, KeyPermissionsService, OPEN_KEY_PERMISSIONS, permissionAudit, REFUSAL_RECORD_EVERY_MS, startKeyPermissionsSweep, type KeyPermissionDays, type PermissionKey } from "./key-permissions.service";

/** The one check and the records behind it, on a real database file; time and the giver's role are the test's. */

const DAY = 86_400_000;
const START = Date.parse("2026-12-24T00:00:00.000Z");
const REFUSAL = { code: "CREDENTIAL_PERSON_REQUIRED", message: "Host credentials need a signed-in person, not an API key", status: 403 };
const key = (more: Partial<PermissionKey> = {}): PermissionKey => ({ keyId: "key-1", name: "ci runner", userId: "boss", tier: "admin", ...more });

let root = "";
let db: DataSource;
let clock = START;
let admins: Set<string>;
let service: KeyPermissionsService;
let audits: AuditEntry[] = [];
let restore: () => void;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pdmux-key-permissions-"));
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: [ApiKeyPermission], synchronize: true });
  await db.initialize();
  clock = START;
  admins = new Set(["boss"]);
  service = new KeyPermissionsService(db, async (userId) => admins.has(userId), () => clock, KEY_PERMISSION_NAMES);
  audits = [];
  restore = setAuditRecorder({ record: async (entry) => { audits.push(entry); }, recordLater: (entry) => { audits.push(entry); } });
});
afterEach(async () => {
  restore();
  if (db.isInitialized) await db.destroy();
  rmSync(root, { recursive: true, force: true });
});

/** What the check says: `yes`, or the refusal's code and the permission it names. */
async function asks(who: PermissionKey, permission: (typeof KEY_PERMISSION_NAMES)[number] = "hosts:credentials"): Promise<string> {
  try {
    await service.require(who, permission, REFUSAL);
    return "yes";
  } catch (error) {
    const { code, details, message } = error as { code: string; details: { permission: string }; message: string };
    expect(message).toContain(details.permission);
    return `${code} ${details.permission}`;
  }
}
const NO = "CREDENTIAL_PERSON_REQUIRED hosts:credentials";

describe("the check of an extra permission", () => {
  it("[TC-PDMCP-185] a key without one holds none, and one opens nothing but itself", async () => {
    expect(await service.held(key())).toEqual([]);
    for (const name of KEY_PERMISSION_NAMES) expect(await asks(key(), name)).toBe(`CREDENTIAL_PERSON_REQUIRED ${name}`);
    await service.give("boss", "key-1", ["hosts:credentials"], 7);
    expect(await asks(key())).toBe("yes");
    for (const name of KEY_PERMISSION_NAMES.slice(1)) expect(await asks(key(), name)).toBe(`CREDENTIAL_PERSON_REQUIRED ${name}`);
    // Another key of the same person, and a key that says it is this one but is somebody else's.
    expect(await asks(key({ keyId: "key-2" }))).toBe(NO);
    admins.add("other");
    expect(await asks(key({ userId: "other" }))).toBe(NO);
  });

  it("[TC-PDMCP-185] a permission the key's tier is too low for, or that this version does not know, opens nothing", async () => {
    await service.give("boss", "key-1", KEY_PERMISSION_NAMES, 7);
    const at = async (tier: PermissionKey["tier"]): Promise<string[]> => (await service.held(key({ tier }))).map(({ name }) => name).sort();
    expect(await at("admin")).toEqual([...KEY_PERMISSION_NAMES].sort());
    expect(await at("write")).toEqual(["conversations:use", "runs:override", "teams:share"]);
    expect(await at("read")).toEqual([]);
    await db.getRepository(ApiKeyPermission).update({ permission: "teams:share" }, { permission: "everything" });
    expect(await at("write")).toEqual(["conversations:use", "runs:override"]);
  });

  it("[TC-PDMCP-187] it is given for one of four lengths, and refused from the moment it ends", async () => {
    for (const days of [0, 91, 365, Infinity, Number.NaN, undefined]) {
      await expect(service.give("boss", "key-1", ["hosts:credentials"], days as KeyPermissionDays)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(await db.getRepository(ApiKeyPermission).count()).toBe(0);
    for (const days of [1, 7, 30, 90] as const) {
      clock = START;
      const [given] = await service.give("boss", "key-1", ["hosts:credentials"], days);
      expect(given?.expiresAt.getTime()).toBe(START + days * DAY);
      clock = START + days * DAY - 1;
      expect(await asks(key())).toBe("yes");
      clock += 1;
      expect(await asks(key())).toBe(NO);
    }
  });

  it("[TC-PDMCP-188] it counts only while its giver is a server administrator, and again for the rest of its time", async () => {
    await service.give("boss", "key-1", ["hosts:credentials"], 7);
    admins.delete("boss");
    expect(await asks(key())).toBe(NO);
    admins.add("boss");
    expect(await asks(key())).toBe("yes");
    clock = START + 7 * DAY;
    expect(await asks(key())).toBe(NO);
  });

  it("[TC-PDMCP-189] taken back, it is refused from the next call; nobody else takes it back, and no one twice", async () => {
    const [credentials] = await service.give("boss", "key-1", ["hosts:credentials", "teams:share"], 7);
    const id = credentials?.id ?? "";
    await expect(service.takeBack("other", id)).rejects.toMatchObject({ code: "KEY_PERMISSION_NOT_FOUND" });
    expect(await asks(key())).toBe("yes");
    await service.takeBack("boss", id);
    expect(await asks(key())).toBe(NO);
    expect((await service.held(key())).map(({ name }) => name)).toEqual(["teams:share"]);
    await expect(service.takeBack("boss", id)).rejects.toMatchObject({ code: "KEY_PERMISSION_NOT_FOUND" });
  });

  it("[TC-PDMCP-205] only a permission whose group is open counts, and today those are all nine", async () => {
    expect(OPEN_KEY_PERMISSIONS).toEqual(["hosts:credentials", "hosts:ai-sign-in", "hosts:ai-cli", "runs:override", "conversations:use", "teams:share", "users:approve", "teams:manage", "organizations:invite"]);
    await service.give("boss", "key-1", KEY_PERMISSION_NAMES, 7);
    const real = new KeyPermissionsService(db, async () => true, () => clock);
    expect((await real.held(key())).map(({ name }) => name).sort()).toEqual(["conversations:use", "hosts:ai-cli", "hosts:ai-sign-in", "hosts:credentials", "organizations:invite", "runs:override", "teams:manage", "teams:share", "users:approve"]);
  });

  it("[TC-PDMCP-206] taking back says so only when it ended something: not when it was given anew or taken back in between", async () => {
    const rows = db.getRepository(ApiKeyPermission);
    const read = rows.findOneBy.bind(rows);
    for (const between of ["given", "taken"] as const) {
      const [old] = await service.give("boss", "key-1", ["runs:override"], 7);
      const spy = spyOn(rows, "findOneBy").mockImplementationOnce(async (where) => {
        const row = await read(where);
        if (between === "given") await service.give("boss", "key-1", ["runs:override"], 30);
        else await service.takeBack("boss", old?.id ?? "");
        return row;
      });
      await expect(service.takeBack("boss", old?.id ?? "")).rejects.toMatchObject({ code: "KEY_PERMISSION_NOT_FOUND" });
      spy.mockRestore();
      expect(await asks(key(), "runs:override")).toBe(between === "given" ? "yes" : "CREDENTIAL_PERSON_REQUIRED runs:override");
    }
  });

  it("[TC-PDMCP-207] a key that keeps asking leaves one row for a permission and an hour", async () => {
    for (let turn = 0; turn < 20; turn += 1) expect(await asks(key())).toBe(NO);
    expect(audits).toHaveLength(1);
    await asks(key(), "runs:override");
    await asks(key({ keyId: "key-2" }));
    expect(audits).toHaveLength(3);
    clock = START + REFUSAL_RECORD_EVERY_MS - 1;
    await asks(key());
    expect(audits).toHaveLength(3);
    clock += 1;
    await asks(key());
    await asks(key());
    expect(audits).toHaveLength(4);
  });

  it("[TC-PDMCP-207] a refusal after a permission was given or taken back is recorded, within the hour too", async () => {
    await asks(key(), "runs:override");
    await asks(key());
    expect(audits).toHaveLength(2);
    const [given] = await service.give("boss", "key-1", ["runs:override"], 7);
    // Given, but the key's tier is too low for it.
    await asks(key({ tier: "read" }), "runs:override");
    expect(audits).toHaveLength(3);
    await service.takeBack("boss", given?.id ?? "");
    for (let turn = 0; turn < 3; turn += 1) await asks(key(), "runs:override");
    expect(audits).toHaveLength(4);
    // Another permission of the key keeps its hour.
    await asks(key());
    expect(audits).toHaveLength(4);
  });

  it("[TC-PDMCP-190] the old ones are looked for every hour, from the server's start", async () => {
    const jobs: Record<string, () => Promise<unknown>> = {};
    const every: Record<string, unknown> = {};
    let swept = 0;
    startKeyPermissionsSweep({
      process: async (name: string, work: () => Promise<unknown>) => { jobs[name] = work; return () => undefined; },
      schedule: async (_id: string, name: string, _data: unknown, when: unknown) => { every[name] = when; },
    } as never, { sweep: async () => { swept += 1; } });
    const [name = ""] = Object.keys(jobs);
    await jobs[name]?.();
    expect([swept, every]).toEqual([1, { [name]: { everyMs: 3_600_000 } }]);
  });

  it("[TC-PDMCP-190] given five times, one record lives; what ended goes after 90 days and not before", async () => {
    const rows = db.getRepository(ApiKeyPermission);
    for (let turn = 0; turn < 5; turn += 1) {
      clock = START + turn;
      await service.give("boss", "key-1", ["runs:override"], 90);
    }
    const open = (await rows.find()).filter(({ endedAt }) => endedAt === null);
    expect([await rows.count(), open.length, open[0]?.grantedAt.getTime()]).toEqual([5, 1, START + 4]);
    expect(await service.held(key())).toEqual([{ id: open[0]?.id ?? "", name: "runs:override", expiresAt: new Date(START + 4 + 90 * DAY) }]);

    clock = START + 90 * DAY;
    await service.sweep();
    // The first ended when the second was given, a moment after the start.
    expect(await rows.count()).toBe(5);
    clock = START + 4 + 90 * DAY;
    await service.sweep();
    expect((await rows.find()).map(({ id }) => id)).toEqual([open[0]?.id ?? ""]);
    // The last one only ran out, 90 days after it was given, and is kept as long as the others were.
    clock = START + 4 + 180 * DAY - 1;
    await service.sweep();
    expect(await rows.count()).toBe(1);
    clock += 1;
    await service.sweep();
    expect(await rows.count()).toBe(0);
  });

  it("[TC-PDMCP-191] permissions that cannot be read are none", async () => {
    await service.give("boss", "key-1", ["hosts:credentials"], 7);
    const unsure = new KeyPermissionsService(db, async () => { throw new Error("no role to read"); }, () => clock, KEY_PERMISSION_NAMES);
    const log = spyOn(ProductLogger.prototype, "error").mockImplementation(() => undefined);
    await expect(unsure.require(key(), "hosts:credentials", REFUSAL)).rejects.toMatchObject({ code: REFUSAL.code, details: { permission: "hosts:credentials", unread: true } });
    const logged = log.mock.calls;
    log.mockRestore();
    expect(logged).toEqual([["The extra permissions of API key key-1 could not be read: no role to read"]]);
    expect(audits.map(({ metadata }) => metadata)).toMatchObject([{ permission: { name: "hosts:credentials" }, unread: true }]);
    // One that is only missing is not said to be unread.
    expect(await asks(key({ keyId: "key-2" }))).toBe(NO);
    expect(audits[1]?.metadata).not.toHaveProperty("unread");
    await db.destroy();
    expect(await asks(key())).toBe(NO);
    // Whoever only asks what there is hears that it could not be read.
    await expect(service.held(key())).rejects.toThrow();
  });

  it("[TC-PDMCP-192] what either of two permissions opens is refused with both names, and recorded once an hour", async () => {
    const either = (): Promise<unknown> => service.requireOne(key(), ["teams:manage", "organizations:invite"], REFUSAL).then(({ name }) => name, (error: unknown) => error);
    const both = { permission: "teams:manage", permissions: ["teams:manage", "organizations:invite"] };
    expect(await either()).toMatchObject({ details: both, message: expect.stringContaining("missing permission: teams:manage or organizations:invite") });
    await either();
    expect(audits.map(({ metadata }) => metadata)).toMatchObject([{ permission: { name: "teams:manage" }, permissions: both.permissions }]);
    for (const name of both.permissions as ("teams:manage" | "organizations:invite")[]) {
      const [given] = await service.give("boss", "key-1", [name], 7);
      expect(await either()).toBe(name);
      await service.takeBack("boss", given!.id);
      const before = audits.length;
      await either();
      expect([name, audits.length - before]).toEqual([name, 1]);
    }
  });

  it("[TC-PDMCP-192] a refusal is recorded with the key's name and the permission; what is done with one names which giving let it", async () => {
    expect(await asks(key())).toBe(NO);
    expect(audits).toEqual([{
      action: "key.permission.refused", actorId: "boss", targetType: "api-key", targetId: "key-1", targetLabel: "ci runner",
      metadata: { apiKey: { id: "key-1", name: "ci runner" }, permission: { name: "hosts:credentials" }, code: "CREDENTIAL_PERSON_REQUIRED" },
    }]);
    audits = [];
    const [given] = await service.give("boss", "key-1", ["hosts:credentials"], 7);
    const held = await service.require(key(), "hosts:credentials", REFUSAL);
    expect(permissionAudit(held)).toEqual({ permission: { id: given?.id ?? "", name: "hosts:credentials" } });
    // The door that used it writes the row, with what it did.
    expect(audits).toEqual([]);
  });
});
