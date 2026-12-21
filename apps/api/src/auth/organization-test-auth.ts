import { Database as SqliteDatabase } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization, type OrganizationOptions } from "better-auth/plugins";
import type { QueryRunner } from "typeorm";
import { CreateTeamManager1797400100000 } from "../migrations/1797400100000-CreateTeamManager";
import { UniqueOrganizationMembers1797400200000 } from "../migrations/1797400200000-UniqueOrganizationMembers";
import { waitingSqlite } from "../database/sqlite-wait";
import { orgAc, orgRoles } from "./org-permissions";
import { sqliteAuthDatabase } from "./sqlite-auth-database";

// Test support: a Better Auth instance with organizations and teams on its own
// SQLite file, and the application's connection to the same file.

export interface TestUser {
  id: string;
  email: string;
  /** One set of request headers per signed-in session. */
  sessions: Headers[];
}

export interface TestSession {
  userId: string;
  activeOrganizationId: string | null;
  activeTeamId: string | null;
}

export interface TestOrganizationSetup {
  organizationHooks?: OrganizationOptions["organizationHooks"];
  plugins?: BetterAuthPlugin[];
}

function createAuth(database: SqliteDatabase, setup: TestOrganizationSetup) {
  return betterAuth({
    database: sqliteAuthDatabase(database),
    secret: "organization-test-secret-0123456789abcdef",
    baseURL: "http://localhost:5002",
    emailAndPassword: { enabled: true, password: { hash: async (value) => value, verify: async () => true } },
    rateLimit: { enabled: false },
    plugins: [
      organization({
        ac: orgAc,
        roles: orgRoles,
        teams: { enabled: true, defaultTeam: { enabled: false }, allowRemovingAllTeams: true },
        ...(setup.organizationHooks ? { organizationHooks: setup.organizationHooks } : {}),
        sendInvitationEmail: async () => undefined,
      }),
      ...(setup.plugins ?? []),
    ],
  });
}

export type TestAuth = ReturnType<typeof createAuth>;

export interface OrganizationTestAuth {
  auth: TestAuth;
  /** The application's connection, which enforces foreign keys like the app's. */
  sql: SQL;
  /** Runs an application migration on that connection. */
  migrations: QueryRunner;
  user(name: string, sessions?: number): Promise<TestUser>;
  organization(owner: TestUser, name: string): Promise<string>;
  addMember(organizationId: string, user: TestUser, role?: "owner" | "admin" | "manager" | "member"): Promise<void>;
  team(owner: TestUser, organizationId: string, name: string): Promise<string>;
  sessions(user: TestUser): Promise<TestSession[]>;
  close(): Promise<void>;
}

/** `setup` receives the application's connection before the instance exists. */
export async function startOrganizationAuth(
  setup: (sql: SQL) => TestOrganizationSetup = () => ({}),
): Promise<OrganizationTestAuth> {
  const directory = await mkdtemp(join(tmpdir(), "podokit-organizations-"));
  const path = join(directory, "auth.sqlite");
  const database = new SqliteDatabase(path, { create: true, strict: true });
  database.run("PRAGMA journal_mode = WAL");
  // As the app opens them: a busy timeout of 0, and a write waits on a timer.
  database.run("PRAGMA busy_timeout = 0");
  const open = (): SQL => new SQL(`sqlite://${path}`);
  const sql = waitingSqlite(open(), open);
  await sql`PRAGMA busy_timeout = 0`;
  await sql`PRAGMA foreign_keys = ON`;
  const auth = createAuth(database, setup(sql));
  await (await getMigrations(auth.options)).runMigrations();
  const migrations = {
    connection: { options: { type: "better-sqlite3" } },
    query: (query: string): Promise<unknown> => sql.unsafe(query),
  } as unknown as QueryRunner;
  await new CreateTeamManager1797400100000().up(migrations);
  await new UniqueOrganizationMembers1797400200000().up(migrations);

  const signedIn = (response: Response): Headers =>
    new Headers({ cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") });

  return {
    auth,
    sql,
    migrations,
    async user(name, sessions = 1) {
      const credentials = { email: `${name}@example.com`, password: "Podokit3e-Str0ng!pw" };
      const response = await auth.api.signUpEmail({ body: { ...credentials, name }, asResponse: true });
      const { user } = (await response.clone().json()) as { user: { id: string } };
      const headers = [signedIn(response)];
      while (headers.length < sessions) {
        headers.push(signedIn(await auth.api.signInEmail({ body: credentials, asResponse: true })));
      }
      return { id: user.id, email: credentials.email, sessions: headers };
    },
    async organization(owner, name) {
      const created = await auth.api.createOrganization({ body: { name, slug: name }, headers: owner.sessions[0]! });
      return created.id;
    },
    async addMember(organizationId, user, role = "member") {
      await auth.api.addMember({ body: { organizationId, userId: user.id, role } });
    },
    async team(owner, organizationId, name) {
      const created = await auth.api.createTeam({ body: { organizationId, name }, headers: owner.sessions[0]! });
      return created.id;
    },
    async sessions(user) {
      const rows = await sql<TestSession[]>`
        SELECT "userId", "activeOrganizationId", "activeTeamId" FROM "session"
        WHERE "userId" = ${user.id} ORDER BY "createdAt", "id"
      `;
      return rows.map(({ userId, activeOrganizationId, activeTeamId }) => ({ userId, activeOrganizationId, activeTeamId }));
    },
    async close() {
      await sql.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
