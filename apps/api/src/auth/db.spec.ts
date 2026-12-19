import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseProviderName } from "@podosoft/podokit-runtime";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { postgresPool } from "./db";
import { AuthPostgresPool } from "./postgres-pool";

function databaseProvider(): DatabaseProviderName {
  return PROVIDERS.database;
}

describe("auth database pool", () => {
  it("applies the pool limits and the query timeout from the environment", () => {
    if (databaseProvider() !== "postgres") {
      expect(postgresPool).toBeNull();
      return;
    }
    const env = validateEnv(process.env);
    expect(postgresPool).toBeInstanceOf(AuthPostgresPool);
    expect(postgresPool?.options).toMatchObject({
      max: env.DB_AUTH_POOL_MAX,
      connectionTimeoutMillis: env.DB_CONNECT_TIMEOUT_MS,
      idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
      query_timeout: env.DB_QUERY_TIMEOUT_MS,
    });
  });
});

describe("auth database on SQLite", () => {
  // db.ts opens its database when it loads, so it runs in a process of its own,
  // on a new file, whichever database the application selected.
  it("stores a new user although the application wrote since the address was looked up", async () => {
    const root = mkdtempSync(join(tmpdir(), "auth-database-"));
    const file = join(root, "auth.sqlite");
    const script = `
      const { Database } = await import("bun:sqlite");
      const { betterAuth } = await import("better-auth");
      const { getMigrations } = await import("better-auth/db/migration");
      const { authDatabase } = await import(${JSON.stringify(join(__dirname, "db.ts"))});
      const application = new Database(${JSON.stringify(file)}, { create: true });
      application.run("PRAGMA journal_mode = WAL");
      application.run("CREATE TABLE note (text TEXT NOT NULL)");
      const hash = async (password) => {
        application.run("INSERT INTO note VALUES ('written')");
        return password;
      };
      const auth = betterAuth({
        database: authDatabase,
        secret: "auth-database-test-secret-with-32-characters",
        baseURL: "http://localhost:5002",
        emailAndPassword: { enabled: true, password: { hash } },
        logger: { disabled: true },
      });
      await (await getMigrations(auth.options)).runMigrations();
      const body = { email: "person@example.com", password: "password-0123456789", name: "A" };
      const signedUp = await auth.api.signUpEmail({ body }).then(({ user }) => user.email, (error) => error.body.code);
      console.log(signedUp);
      process.exit(0);`;
    try {
      const child = Bun.spawn([process.execPath, "--eval", script], {
        cwd: join(__dirname, "../.."),
        env: { ...process.env, DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${file}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stdout: stdout.trim(), stderr: code === 0 ? "" : stderr }).toEqual({
        code: 0,
        stdout: "person@example.com",
        stderr: "",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
