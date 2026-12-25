import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";
import { AppException } from "../common/app-exception";
import type { Database } from "../database/database";
import type { HeldPermission, KeyPermissionsService } from "../key-permissions/key-permissions.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { startFakeSmtp, type FakeSmtp } from "../testing/fake-smtp";
import type { KeyInvitationsService } from "./key-invitations.service";
import type { KeyCaller } from "./key-teams.service";

/**
 * The invitations of `organizations:invite` on a real PostgreSQL, through the server's own Better Auth and pools, with two API replicas.
 * Runs when `PDMUX_TEST_POSTGRES_URL` names a server (`bun run test:migrations`); it makes a database of its own.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
setDefaultTimeout(60_000);

const HELD = { id: "giving", name: "organizations:invite" as const, expiresAt: new Date(Date.now() + 600_000) };

/** What the key has now. */
let held: HeldPermission[] = [HELD];

const PEOPLE = Array.from({ length: 24 }, (_, index) => `guest${index}`);
const EMAILS = PEOPLE.map((id) => `${id}@example.com`);

async function code(work: Promise<unknown>): Promise<string> {
  try { await work; return "ok"; } catch (error) { return error instanceof AppException ? error.code : String(error); }
}

describe.skipIf(!SERVER)("the invitations of a key on PostgreSQL", () => {
  const name = `pdmux_key_invitations_${randomUUID().replaceAll("-", "")}`;
  let admin: DataSource;
  let db: DataSource;
  let database: Database;
  let replicas: KeyInvitationsService[];
  let close: () => Promise<void>;
  let smtp: FakeSmtp;
  let nth = 0;
  const callerOf = (organizationId: string): KeyCaller => ({ key: { keyId: `key-of-${organizationId}`, name: "deploy", userId: "boss", tier: "admin" }, organizationId, clientAddress: "192.0.2.7" });
  const made = async (organizationId: string, status = "pending"): Promise<Array<{ id: string; email: string }>> =>
    db.query<Array<{ id: string; email: string }>>(`SELECT "id", "email" FROM "invitation" WHERE "organizationId" = $1 AND "status" = $2`, [organizationId, status]);

  /** An organization of its own for each test, so that no limit of one is another's. */
  async function organization(): Promise<string> {
    nth += 1;
    const id = `org${nth}`;
    await db.query(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES ($1::text, $1::text, $1::text, now())`, [id]);
    await db.query(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-' || $1::text, $1::text, 'boss', 'owner', now())`, [id]);
    await db.query(`INSERT INTO "apikey" ("id", "configId", "key", "referenceId", "permissions", "enabled", "createdAt", "updatedAt") VALUES ('key-of-' || $1::text, 'default', $1::text, 'boss', '{"access":["admin"]}', true, now(), now())`, [id]);
    return id;
  }
  /** Asks two replicas in turn, all at once. */
  const all = (organizationId: string, emails: string[]): Promise<string[]> =>
    Promise.all(emails.map((email, index) => code(replicas[index % 2]!.invite(callerOf(organizationId), { email }))));

  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url: SERVER }).initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    // Before the modules below are read: they take the database from the environment.
    process.env.POSTGRES_DB = name;
    smtp = startFakeSmtp();
    Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port) });
    const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, "../.."), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw new Error(`The migrations did not apply (${exit}): ${stderr.slice(-2_000)}`);
    // The switches too: the settings are read once and kept for a while.
    const settings = await new DataSource({ type: "postgres", url: Object.assign(new URL(SERVER), { pathname: `/${name}` }).href }).initialize();
    for (const flag of ["organization", "teams"]) await settings.query(`INSERT INTO "app_setting" ("key", "value") VALUES ($1, 'true') ON CONFLICT ("key") DO UPDATE SET "value" = 'true'`, [flag]);
    await settings.destroy();

    const [{ keyInvitations }, { Database: AppDatabase }, { DATABASE, ServiceRegistry }, { validateEnv }, { createAppDataSource, createDataSourceOptions }, { closeAuthDatabase, configureAuthQueryDatabase }] = await Promise.all([
      import("./key-invitations-server.js"), import("../database/database.js"), import("../core/services.js"), import("../config/env.validation.js"),
      import("../database/app-data-source.js"), import("../auth/db.js"),
    ]);
    db = await createAppDataSource(createDataSourceOptions(process.env) as DataSourceOptions).initialize();
    database = new AppDatabase(validateEnv(process.env));
    configureAuthQueryDatabase(database.sql);
    const services = new ServiceRegistry();
    services.register(DATABASE, database);
    const pdmux = { dataSource: db, keyPermissions: { require: async () => held[0]!, held: async () => held, onTakenBack: () => undefined } as unknown as KeyPermissionsService } as Pick<PdmuxServices, "dataSource" | "keyPermissions">;
    replicas = [keyInvitations(services, pdmux)!, keyInvitations(services, pdmux)!];
    close = closeAuthDatabase;

    await db.query(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "signupApproved", "createdAt", "updatedAt") SELECT id, id, id || '@example.com', true, true, now(), now() FROM unnest($1::text[]) AS id`, [["boss", ...PEOPLE]]);
    // Writing one, or that a key made it, takes a while, so that who does not wait counts without it.
    await db.query(`CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER slowly BEFORE INSERT ON "invitation" FOR EACH ROW WHEN (NEW."id" NOT LIKE 'waiting-%') EXECUTE FUNCTION slowly()`);
    await db.query(`CREATE TRIGGER slowly BEFORE INSERT ON "api_key_permissions" FOR EACH ROW EXECUTE FUNCTION slowly()`);
  });
  afterAll(async () => {
    smtp?.stop();
    await close?.();
    await database?.close();
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.destroy();
  });

  it("[TC-PDMCP-513] makes it through Better Auth as the person, with no login session, and the mail goes out", async () => {
    const acme = await organization();
    const { invitation, mail } = await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] });
    expect([invitation.email, invitation.role, mail]).toEqual([EMAILS[0]!, "member", "accepted"]);
    const [row] = await made(acme);
    expect(smtp.mails.at(-1)).toMatchObject({ to: EMAILS[0], text: expect.stringContaining(row!.id) });
    expect(JSON.stringify(invitation)).not.toContain(row!.id);
    expect(await db.query<unknown[]>(`SELECT count(*)::int AS n FROM "session"`)).toEqual([{ n: 0 }]);
    // The role is judged for the person whose key it is.
    await db.query(`INSERT INTO "apikey" ("id", "configId", "key", "referenceId", "permissions", "enabled", "createdAt", "updatedAt") VALUES ('other-key-of-' || $1::text, 'default', 'other-' || $1::text, $2, '{"access":["admin"]}', true, now(), now())`, [acme, PEOPLE[1]!]);
    expect(await code(replicas[0]!.invite({ ...callerOf(acme), key: { ...callerOf(acme).key, keyId: `other-key-of-${acme}`, userId: PEOPLE[1]! } }, { email: EMAILS[2] }))).toBe("ORGANIZATION_FORBIDDEN");
  });

  it("[TC-PDMCP-514] says nothing of what a failing database said", async () => {
    const acme = await organization();
    await db.query(`ALTER TABLE "invitation" ADD CONSTRAINT "secret_words" CHECK ("organizationId" <> '${acme}')`);
    let failure: unknown;
    try { await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] }); } catch (error) { failure = error; }
    await db.query(`ALTER TABLE "invitation" DROP CONSTRAINT "secret_words"`);
    expect(failure).toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error", statusCode: 500 });
  });

  it("[TC-PDMCP-516] makes one invitation for an address, of ten asked of two replicas at once", async () => {
    const acme = await organization();
    const outcomes = await all(acme, Array.from({ length: 10 }, () => EMAILS[0]!));
    expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(1);
    expect(new Set(outcomes)).toEqual(new Set(["ok", "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION"]));
    expect(await made(acme)).toHaveLength(1);
  });

  it("[TC-PDMCP-527] replaces one that is over by one new one, of ten asked of two replicas at once", async () => {
    const acme = await organization();
    await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] });
    const [old] = await made(acme);
    held = [{ ...HELD, id: "given-again" }];
    try {
      const outcomes = await all(acme, Array.from({ length: 10 }, () => EMAILS[0]!));
      expect(outcomes.filter((outcome) => outcome === "ok")).toHaveLength(1);
      const [fresh, ...more] = await made(acme);
      expect([more, (await made(acme, "canceled")).map(({ id }) => id)]).toEqual([[], [old!.id]]);
      expect([await replicas[1]!.mayAccept(old!.id, PEOPLE[0]!), await replicas[1]!.mayAccept(fresh!.id, PEOPLE[0]!)]).toEqual([false, true]);
    } finally { held = [HELD]; }
  });

  it("[TC-PDMCP-527] takes a key's invitation out of the way of a person on another replica, only when it is over or sent again", async () => {
    const acme = await organization();
    const asks = (inviterId: string, resend: boolean): Promise<void> => replicas[1]!.beforePersonInvites({ inviterId, organizationId: acme, email: EMAILS[0]!.toUpperCase(), role: "member", resend, clientAddress: null });
    await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] });
    await asks("boss", false);
    await asks(PEOPLE[1]!, true);
    expect(await made(acme)).toHaveLength(1);
    await asks("boss", true);
    expect(await made(acme)).toEqual([]);
    await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] });
    held = [];
    try { await asks("boss", false); } finally { held = [HELD]; }
    expect(await made(acme)).toEqual([]);
  });

  it("[TC-PDMCP-517] never goes beyond fifty that wait, asked of two replicas at once", async () => {
    const acme = await organization();
    await db.query(`INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt")
      SELECT 'waiting-' || n, $1::text, 'w' || n || '@example.com', 'member', 'pending', now() + interval '1 day', 'boss', now() FROM generate_series(1, 49) AS n`, [acme]);
    const outcomes = await all(acme, EMAILS.slice(0, 8));
    expect([outcomes.filter((outcome) => outcome === "ok").length, outcomes.filter((outcome) => outcome === "INVITE_LIMIT").length]).toEqual([1, 7]);
    expect(await made(acme)).toHaveLength(50);
  });

  it("[TC-PDMCP-519] never goes beyond twenty an hour, asked of two replicas at once, the cancelled ones included", async () => {
    const acme = await organization();
    expect(new Set(await all(acme, EMAILS.slice(0, 19)))).toEqual(new Set(["ok"]));
    await db.query(`UPDATE "invitation" SET "status" = 'canceled' WHERE "organizationId" = $1`, [acme]);
    const outcomes = await all(acme, EMAILS.slice(16, 24));
    expect([outcomes.filter((outcome) => outcome === "ok").length, outcomes.filter((outcome) => outcome === "INVITE_HOURLY_LIMIT").length]).toEqual([1, 7]);
  });

  it("[TC-PDMCP-518] cancels what the key made when its permission is taken back, on another replica too, and not what a person made", async () => {
    const acme = await organization();
    await replicas[0]!.invite(callerOf(acme), { email: EMAILS[0] });
    await db.query(`INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "inviterId", "createdAt") VALUES ('a-persons', $1, 'p@example.com', 'admin', 'pending', now() + interval '1 day', 'boss', now())`, [acme]);
    const mine = (await made(acme)).find(({ email }) => email === EMAILS[0])!.id;
    expect([await replicas[1]!.mayAccept("a-persons", PEOPLE[0]!), await replicas[1]!.mayAccept(mine, PEOPLE[1]!)]).toEqual([true, false]);
    await replicas[1]!.takenBack(callerOf(acme).key.keyId);
    expect([(await made(acme)).map(({ id }) => id), (await made(acme, "canceled")).map(({ id }) => id)]).toEqual([["a-persons"], [mine]]);
  });
});
