import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import type { AuthSession } from "../auth/auth.service";
import { AuditService } from "../audit/audit.service";
import { InitAuditLogs1720300000000 } from "../migrations/1720300000000-InitAuditLogs";
import { actor, shareWorld, who } from "./share-world";
import { SharesService } from "./shares.service";

/**
 * Sharing with the server's audit log switched off: the real audit service over a real audit table, the real share
 * service and the real access decision. Nothing about sharing or its use depends on the log; only the rows are missing.
 */

let sql: SQL | undefined;
let world: Awaited<ReturnType<typeof shareWorld>> | undefined;
afterEach(async () => {
  await sql?.close();
  await world?.close();
  sql = undefined;
  world = undefined;
});

async function auditTable(): Promise<SQL> {
  const database = new SQL(":memory:");
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (query: string): Promise<unknown> => database.unsafe(query) } as unknown as QueryRunner;
  await new InitAuditLogs1720300000000().up(runner);
  return database;
}

const rowCount = async (database: SQL): Promise<number> => ((await database.unsafe(`SELECT COUNT(*) AS n FROM "audit_logs"`)) as { n: number }[])[0]?.n ?? -1;

async function run(auditLog: boolean): Promise<{ rows: number; levels: string[]; teams: string[] }> {
  sql = await auditTable();
  world = await shareWorld();
  const audit = new AuditService(sql, { dialect: "sqlite", enabled: async () => auditLog });
  const shares = new SharesService({ dataSource: world.db, memberships: () => world?.memberships, enabled: async () => true, audit: (entry) => audit.record({ ...entry, ip: null }) });
  const host = await world.host("personal:owner", "owner-box");
  const created = await shares.create(who("owner"), actor("owner"), { resourceType: "host", hostId: host, teamId: "t1", level: "view" });
  const levels: string[] = [];
  levels.push((await world.access.host(who("member"), host, "view")).level);
  await shares.update(who("owner"), actor("owner"), created.id, { level: "operate", confirmOperate: true });
  levels.push((await world.access.host(who("member"), host, "operate")).level);
  // A use of the share is a request the route files through the same service.
  const session = { user: { id: "member", name: "member name", email: "member@example.com" } } as unknown as AuthSession;
  await audit.recordRequest("host.files.delete", new Request("http://localhost/hosts/x/files"), session, { type: "host", id: host });
  const teams = (await shares.mine(who("owner"))).shares.map((row) => row.teamId);
  await shares.revoke(who("owner"), actor("owner"), created.id);
  await audit.close();
  return { rows: await rowCount(sql), levels, teams };
}

describe("sharing with the audit log off", () => {
  it("[TC-PDTEAM-062] sharing, changing the level, using and revoking work the same, and only the audit rows are missing", async () => {
    const on = await run(true);
    await sql?.close();
    await world?.close();
    const off = await run(false);
    expect(on.rows).toBeGreaterThanOrEqual(4);
    expect(off.rows).toBe(0);
    expect(off.levels).toEqual(on.levels);
    expect(off.levels).toEqual(["view", "operate"]);
    expect(off.teams).toEqual(on.teams);
  });
});
