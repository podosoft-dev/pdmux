import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";
import { apiKeyPermissions } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import type { Database } from "../database/database";
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import type { KeyCaller, KeyTeamsService } from "./key-teams.service";

/**
 * The writes of `teams:manage` on a real PostgreSQL, through the server's own Better Auth and pools, with two API replicas.
 * Runs when `PDMUX_TEST_POSTGRES_URL` names a server (`bun run test:migrations`); it makes a database of its own.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
setDefaultTimeout(60_000);

const HELD = { id: "giving", name: "teams:manage" as const, expiresAt: new Date(Date.now() + 600_000) };

async function code(work: Promise<unknown>): Promise<string> {
  try { await work; return "ok"; } catch (error) { return error instanceof AppException ? error.code : String(error); }
}

describe.skipIf(!SERVER)("the teams of a key's organization on PostgreSQL", () => {
  const name = `pdmux_key_teams_${randomUUID().replaceAll("-", "")}`;
  let admin: DataSource;
  let db: DataSource;
  let database: Database;
  let replicas: KeyTeamsService[];
  let close: () => Promise<void>;
  let blue: string;
  const caller: KeyCaller = { key: { keyId: "k1", name: "deploy", userId: "boss", tier: "admin" }, organizationId: "acme", clientAddress: "192.0.2.7" };
  const count = async (table: string): Promise<number> => Number((await db.query(`SELECT count(*) AS n FROM "${table}"`) as [{ n: string }])[0].n);

  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url: SERVER }).initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    // Before the modules below are read: they take the database from the environment.
    process.env.POSTGRES_DB = name;
    const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, "../.."), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw new Error(`The migrations did not apply (${exit}): ${stderr.slice(-2_000)}`);
    // The switches too: the settings are read once and kept for a while.
    const settings = await new DataSource({ type: "postgres", url: Object.assign(new URL(SERVER), { pathname: `/${name}` }).href }).initialize();
    for (const flag of ["organization", "teams", "apiKey"]) await settings.query(`INSERT INTO "app_setting" ("key", "value") VALUES ($1, 'true') ON CONFLICT ("key") DO UPDATE SET "value" = 'true'`, [flag]);
    await settings.destroy();

    const [{ keyTeams }, { Database: AppDatabase }, { DATABASE, ServiceRegistry }, { validateEnv }, { createAppDataSource, createDataSourceOptions }, { Host }, { ResourceShare }, { closeAuthDatabase, configureAuthQueryDatabase }] = await Promise.all([
      import("./key-teams-server.js"), import("../database/database.js"), import("../core/services.js"), import("../config/env.validation.js"),
      import("../database/app-data-source.js"), import("../hosts/host.entity.js"), import("../fleet/resource-share.entity.js"), import("../auth/db.js"),
    ]);
    db = await createAppDataSource(createDataSourceOptions(process.env) as DataSourceOptions).initialize();
    database = new AppDatabase(validateEnv(process.env));
    configureAuthQueryDatabase(database.sql);
    const services = new ServiceRegistry();
    services.register(DATABASE, database);
    const pdmux = { dataSource: db, keyPermissions: { require: async () => HELD, requireOne: async () => HELD, onTakenBack: () => undefined } as unknown as KeyPermissionsService } as Pick<PdmuxServices, "dataSource" | "keyPermissions">;
    replicas = [keyTeams(services, pdmux)!, keyTeams(services, pdmux)!];
    close = closeAuthDatabase;

    for (const id of ["boss", "ann", "ben", "cat"]) {
      await db.query(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ($1::text, $1::text, $1::text || '@example.com', true, now(), now())`, [id]);
    }
    await db.query(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES ('acme', 'Acme', 'acme', now())`);
    for (const [userId, role] of [["boss", "owner"], ["ann", "member"], ["ben", "member"]]) {
      await db.query(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-' || $1::text, 'acme', $1::text, $2, now())`, [userId, role]);
    }
    await db.query(`INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt") VALUES ('the-link', 'acme', 'new@example.com', 'member', 'pending', now() + interval '1 day', 'boss', now())`);
    // The key is read again before each write: one as Better Auth stores it.
    await db.query(`INSERT INTO "apikey" ("id", "configId", "name", "referenceId", "key", "enabled", "permissions", "createdAt", "updatedAt") VALUES ('k1', 'default', 'deploy', 'boss', 'not-a-real-hash', true, $1, now(), now()), ('k2', 'default', 'hers', 'ann', 'another-hash', true, $1, now(), now())`, [JSON.stringify(apiKeyPermissions("admin", []))]);
    blue = (await replicas[0]!.create(caller, { name: "Blue" })).team.id;
    await replicas[0]!.change(caller, blue, { add: ["ben"] });
    const [{ id: membership }] = await db.query<[{ id: string }]>(`SELECT "id" FROM "teamMember" WHERE "userId" = 'ben'`);
    const host = await db.getRepository(Host).save(db.getRepository(Host).create({ label: "box", organizationId: "personal:ben" }));
    await db.getRepository(ResourceShare).save(db.getRepository(ResourceShare).create({
      resourceType: "host", hostId: host.id, sessionKey: null, workflowId: null, homeScope: "personal:ben", teamId: blue, level: "operate", grantedBy: "ben", ownerTeamMemberId: membership,
    }));
  });
  afterAll(async () => {
    await close?.();
    await database?.close();
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.destroy();
  });

  it("[TC-PDMCP-508] makes one team of a name, of ten asked of two replicas at once", async () => {
    // Writing a team takes a while, so that who does not wait still sees none of that name.
    await db.query(`CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER slowly BEFORE INSERT ON "team" FOR EACH ROW EXECUTE FUNCTION slowly()`);
    const outcomes = await Promise.all(Array.from({ length: 10 }, (_, index) => code(replicas[index % 2]!.create(caller, { name: index % 3 === 0 ? "Green" : "green" }))));
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(1);
    expect(new Set(outcomes)).toEqual(new Set(["ok", "TEAM_NAME_TAKEN"]));
    expect(await db.query<unknown[]>(`SELECT count(*)::int AS n FROM "team" WHERE lower("name") = 'green'`)).toEqual([{ n: 1 }]);
  });

  it("[TC-PDMCP-510] makes it through Better Auth as the person, with no login session", async () => {
    const before = await count("session");
    const { team } = await replicas[0]!.create(caller, { name: "Red" });
    expect(team).toEqual({ id: expect.any(String), name: "Red" });
    expect([before, await count("session")]).toEqual([0, 0]);
    expect(await db.query<unknown[]>(`SELECT "name", "organizationId" FROM "team" WHERE "id" = $1`, [team.id])).toEqual([{ name: "Red", organizationId: "acme" }]);
    // The role is Better Auth's to judge too, and the service's first.
    expect(await code(replicas[0]!.create({ ...caller, key: { ...caller.key, keyId: "k2", userId: "ann" } }, { name: "Not hers" }))).toBe("TEAM_FORBIDDEN");
  });

  it("[TC-PDMCP-503] says what opens and ends, then puts people in and takes them out, each once for two replicas at once", async () => {
    const { plan } = await replicas[0]!.changePlan(caller, blue, { add: ["ann"], remove: ["ben"] });
    expect(plan).toMatchObject({ ends: { hosts: 1, typing: 1 }, opens: { hosts: 0 }, people: [{ userId: "ben", outcome: "removed" }, { userId: "ann", outcome: "added" }] });
    expect((await replicas[0]!.changePlan(caller, blue, { add: ["ann"] })).plan.opens).toMatchObject({ hosts: 1, typing: 1 });

    const both = await Promise.all(replicas.map((each) => each.change(caller, blue, { add: ["ann", "cat"], remove: [] })));
    const outcomes = (userId: string): string[] => both.flatMap(({ results }) => results.filter((result) => result.userId === userId).map(({ outcome, code: why }) => why ?? outcome)).sort();
    expect(outcomes("ann")).toEqual(["added", "already-in-team"]);
    expect(outcomes("cat")).toEqual(["TEAM_MEMBER_NOT_IN_ORGANIZATION", "TEAM_MEMBER_NOT_IN_ORGANIZATION"]);
    expect(await db.query<unknown[]>(`SELECT "userId" FROM "teamMember" WHERE "teamId" = $1 ORDER BY "userId"`, [blue])).toEqual([{ userId: "ann" }, { userId: "ben" }]);

    expect((await replicas[1]!.change(caller, blue, { remove: ["ann", "ben"] })).results.map(({ outcome }) => outcome)).toEqual(["removed", "removed"]);
    expect(await count("teamMember")).toBe(0);
    expect((await replicas[0]!.changePlan(caller, blue, { add: ["ann"] })).plan.opens.hosts).toBe(0);
  });

  it("[TC-PDMCP-511] lists the organization, and the waiting invitation without its id", async () => {
    const listed = await replicas[0]!.organizations(caller);
    expect(listed).toMatchObject({ organizations: [{ id: "acme", peopleTotal: 3, waitingInvitations: [{ email: "new@example.com", roles: ["member"], expiresAt: expect.any(String) }] }] });
    expect(JSON.stringify(listed)).not.toContain("the-link");
  });
});
