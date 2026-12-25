import { Database as SqliteDatabase } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { admin as adminPlugin } from "better-auth/plugins";
import { Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";

import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import type { AuthSession } from "../auth/auth.service";
import { sqliteAuthDatabase } from "../auth/sqlite-auth-database";
import { PeopleService, type UserStore } from "./people.service";

/**
 * The one write of `users:approve` on Better Auth's own adapter, on SQLite and, when `PDMUX_TEST_POSTGRES_URL` names a
 * server, on PostgreSQL, where booleans, nulls and two writers at once behave differently. The permission check is a
 * stand-in here; `approvals.live.spec.ts` asks the real one.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_people_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

type Row = Record<string, unknown>;
interface Adapter extends UserStore {
  create(query: { model: "user"; data: Row; forceAllowId: true }): Promise<Row>;
  findMany(query: { model: "user" }): Promise<Row[]>;
  update(query: { model: "user"; where: { field: string; value: string }[]; update: Row }): Promise<unknown>;
}

async function authOn(database: unknown): Promise<Adapter> {
  const auth = betterAuth({
    database: database as never,
    secret: "a-test-secret-of-at-least-thirty-two-characters",
    baseURL: "http://127.0.0.1",
    plugins: [adminPlugin()],
    user: { additionalFields: { signupApproved: { type: "boolean", required: false, defaultValue: true, input: false } } },
  });
  await (await getMigrations(auth.options)).runMigrations();
  return (await auth.$context).adapter as unknown as Adapter;
}

const DATABASES: { name: string; skip: boolean; open: () => Promise<{ adapter: Adapter; close: () => Promise<void> }> }[] = [
  {
    name: "SQLite",
    skip: false,
    open: async () => {
      const db = new SqliteDatabase(":memory:", { strict: true });
      return { adapter: await authOn(sqliteAuthDatabase(db)), close: async () => db.close() };
    },
  },
  {
    name: "PostgreSQL",
    skip: !SERVER,
    open: async () => {
      const root = new Client({ connectionString: SERVER });
      await root.connect();
      await root.query(`CREATE DATABASE "${NAME}"`);
      const url = new URL(SERVER);
      url.pathname = `/${NAME}`;
      const pool = new Pool({ connectionString: url.toString() });
      const db = new Kysely<object>({ dialect: new PostgresDialect({ pool }) });
      return {
        adapter: await authOn({ db, type: "postgres" }),
        close: async () => {
          await db.destroy();
          await root.query(`DROP DATABASE IF EXISTS "${NAME}"`);
          await root.end();
        },
      };
    },
  },
];

const KEY_SESSION = {
  user: { id: "owner", name: "Owner", email: "owner@example.com", role: "admin" },
  session: {},
  apiKey: { keyId: "key-1", name: "approver", tier: "admin" },
} as unknown as AuthSession;
const HELD = { id: "giving-1", name: "users:approve" as const, expiresAt: new Date(Date.now() + 86_400_000) };

for (const database of DATABASES) {
  describe.skipIf(database.skip)(`approving a sign-up on ${database.name}`, () => {
    let adapter: Adapter;
    let close: () => Promise<void> = async () => undefined;
    const audits: AuditEntry[] = [];
    let unregister: () => void = () => undefined;

    beforeAll(async () => {
      ({ adapter, close } = await database.open());
      await add("owner", { role: "admin", signupApproved: true });
    }, 60_000);
    afterAll(async () => { await close(); });
    afterEach(() => { audits.length = 0; unregister(); });

    async function add(id: string, more: Row = {}): Promise<void> {
      await adapter.create({
        model: "user", forceAllowId: true,
        data: { id, name: `Person ${id} 🙂`, email: `${id}@example.com`, emailVerified: false, role: "user", banned: false, signupApproved: false, createdAt: new Date(), updatedAt: new Date(), ...more },
      });
    }
    const row = async (id: string): Promise<Row> => (await adapter.findMany({ model: "user" })).find((user) => user.id === id)!;
    const service = (users: UserStore = adapter): PeopleService => new PeopleService({ users: async () => users, permissions: () => ({ require: async () => HELD }) });
    const record = (): void => {
      unregister = setAuditRecorder({ record: async (entry) => { audits.push(entry); }, recordLater: (entry) => { audits.push(entry); } });
    };
    const approve = (userId: string, users?: UserStore) => service(users).approveSignUp(KEY_SESSION, "192.0.2.7", { userId, confirm: true });
    const code = async (work: Promise<unknown>): Promise<string> => work.then(() => "done", (error: { code?: string }) => error.code ?? String(error));
    const unchanged = (before: Row, after: Row): void => {
      expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
    };

    it("[TC-PDMCP-495] writes signupApproved and no other field, also for an account whose ban column is empty", async () => {
      for (const [id, banned] of [["one", false], ["two", null]] as const) {
        await add(id, { banned });
        const before = await row(id);
        expect(await approve(id)).toMatchObject({ userId: id, approved: true, email: `${id}@example.com` });
        unchanged({ ...before, signupApproved: true }, await row(id));
      }
    });

    it("[TC-PDMCP-495] refuses every field it does not know, and a userId that is no text", async () => {
      await add("extra");
      const before = await row("extra");
      for (const body of [{ userId: "extra", confirm: true, role: "admin" }, { userId: "extra", confirm: true, signupApproved: true }, { userId: "extra", confirm: "true" }, { userId: ["extra"] }, {}, null, "extra"]) {
        expect([body, await code(service().approveSignUp(KEY_SESSION, null, body))]).toEqual([body, "VALIDATION_ERROR"]);
      }
      unchanged(before, await row("extra"));
    });

    it("[TC-PDMCP-498] refuses another role, no role, a banned account, one that waits for nothing and one that is not there", async () => {
      await add("boss", { role: "admin" });
      await add("double", { role: "user,admin" });
      await add("bare", { role: null });
      await add("out", { banned: true });
      await add("in", { signupApproved: true });
      for (const [id, refusal] of [["boss", "USER_APPROVAL_PERSON_ONLY"], ["double", "USER_APPROVAL_PERSON_ONLY"], ["bare", "USER_APPROVAL_PERSON_ONLY"], ["out", "USER_APPROVAL_PERSON_ONLY"], ["in", "USER_NOT_PENDING"]] as const) {
        const before = await row(id);
        expect([id, await code(approve(id))]).toEqual([id, refusal]);
        expect([id, await code(service().approveSignUp(KEY_SESSION, null, { userId: id }))]).toEqual([id, refusal]);
        unchanged(before, await row(id));
      }
      expect(await code(approve("nobody"))).toBe("USER_NOT_FOUND");
    });

    it("[TC-PDMCP-498] changes nothing when the role or the ban changes between the read and the write", async () => {
      // The last one could still be approved as it is now: the caller is told to try again, not that nothing waits.
      for (const [id, before, change] of [["late-role", {}, { role: "admin" }], ["late-ban", {}, { banned: true }], ["late-column", { banned: null }, { banned: false }]] as const) {
        await add(id, before);
        const between: UserStore = {
          findOne: (query) => adapter.findOne(query),
          updateMany: async (query) => {
            await adapter.update({ model: "user", where: [{ field: "id", value: id }], update: change });
            return adapter.updateMany(query);
          },
        };
        record();
        expect([id, await code(approve(id, between))]).toEqual([id, "USER_CHANGED"]);
        expect([id, Boolean((await row(id)).signupApproved), audits.length]).toEqual([id, false, 0]);
        unregister();
      }
    });

    it("[TC-PDMCP-499] changes once and records once when two calls both read the account as waiting", async () => {
      await add("twice");
      let reading = 0;
      let both = (): void => undefined;
      const together = new Promise<void>((resolve) => { both = resolve; });
      // Each call reads before either writes.
      const held: UserStore = {
        findOne: async (query) => {
          const found = await adapter.findOne(query);
          if (query.where[0]!.value === "twice" && ++reading <= 2) {
            if (reading === 2) both();
            await together;
          }
          return found;
        },
        updateMany: (query) => adapter.updateMany(query),
      };
      record();
      const said = await Promise.all([code(approve("twice", held)), code(approve("twice", held))]);
      expect(said.sort()).toEqual(["USER_NOT_PENDING", "done"]);
      expect(audits.map(({ action }) => action)).toEqual(["user.update"]);
    });

    it("[TC-PDMCP-500] without confirm: true says who it is and writes nothing", async () => {
      await add("asked");
      const before = await row("asked");
      record();
      for (const body of [{ userId: "asked" }, { userId: "asked", confirm: false }]) {
        expect(await service().approveSignUp(KEY_SESSION, null, body)).toMatchObject({ approved: false, name: "Person asked 🙂", email: "asked@example.com", emailVerified: false });
      }
      unchanged(before, await row("asked"));
      expect(audits).toEqual([]);
    });

    it("[TC-PDMCP-501] records the person, the key, the permission and the address it was asked from", async () => {
      await add("recorded");
      record();
      await approve("recorded");
      expect(audits).toEqual([{
        action: "user.update", actorId: "owner", actorName: "Person owner 🙂", actorEmail: "owner@example.com",
        targetType: "user", targetId: "recorded", targetLabel: "recorded@example.com", ip: "192.0.2.7",
        metadata: { apiKey: { id: "key-1", name: "approver" }, permission: { id: "giving-1", name: "users:approve" }, changed: ["signupApproved"] },
      }]);
    });
  });
}
