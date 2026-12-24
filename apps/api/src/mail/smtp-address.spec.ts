import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import type { AuthConfigUpdate } from "../auth-config/auth-config.service";
import { AppException } from "../common/app-exception";
import { InitAuthConfig1720500000000 } from "../migrations/1720500000000-InitAuthConfig";
import { keepPasswordAtItsServer } from "./smtp-address";

/**
 * Over the product's own table: one in memory, or on PostgreSQL when `PDMUX_TEST_POSTGRES_URL` names a
 * server, as `tools/test-migration-upgrade.mjs` does (CI runs that). There it is a temporary table of one
 * connection, so nothing that is in the database is read or changed.
 */
const postgres = process.env.PDMUX_TEST_POSTGRES_URL;
const provider = postgres ? "postgres" : "sqlite";
type Smtp = NonNullable<AuthConfigUpdate["smtp"]>;
const HOME: Smtp = { enabled: true, host: "mail.home.example", port: 587, secure: false, user: "ops", from: "ops@home.example" };

let sql: SQL;
let runner: QueryRunner;
/** Runs once, after a save has read the row and before it writes. */
let meanwhile: (() => Promise<unknown>) | null;
let passedOn: AuthConfigUpdate[];
let save: (smtp: Smtp) => Promise<unknown>;

beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "smtp-address-test-secret-of-32-characters";
  sql = postgres ? new SQL(postgres, { max: 1 }) : new SQL(":memory:", { adapter: "sqlite" });
  if (postgres) await sql.unsafe(`SET search_path TO pg_temp`);
  runner = { connection: { options: { type: postgres ? "postgres" : "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
  await new InitAuthConfig1720500000000().up(runner);
  meanwhile = null;
  passedOn = [];
  const paused = (async (...query: Parameters<SQL>) => {
    const answer: unknown = await sql(...query);
    const work = meanwhile;
    meanwhile = null;
    await work?.();
    return answer;
  }) as unknown as SQL;
  // The rest of the update is PodoKit's: what it is given is looked at here, and the running API in `smtp-address.live.spec.ts`.
  const service = { update: async (update: AuthConfigUpdate) => { passedOn.push(update); return null as never; } };
  keepPasswordAtItsServer(service, paused, provider);
  save = (smtp) => service.update({ smtp });
});
afterEach(async () => {
  await new InitAuthConfig1720500000000().down(runner);
  await sql.close();
});

async function row(): Promise<unknown> {
  const [one] = await sql<{ enabled: unknown; config: string; secret: string | null }[]>`SELECT "enabled", CAST("config" AS text) AS "config", "secret" FROM "auth_config" WHERE "key" = 'smtp'`;
  if (!one) return null;
  const { host, port, from } = JSON.parse(one.config) as Smtp;
  return [host, port, from, one.secret === null ? null : decryptSecret(one.secret)];
}
async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error === null) return "ok";
  if (error instanceof AppException) return error.code;
  throw error;
}

describe("the SMTP server and its stored password", () => {
  it("[TC-PDMCP-203] another host or port needs the password again; the same one keeps it, however it is written", async () => {
    // Without a stored password there is nothing to ask for.
    expect(await codeOf(save({ ...HOME, host: "mail.before.example" }))).toBe("ok");
    expect(await codeOf(save({ ...HOME, pass: "for-home" }))).toBe("ok");
    const home = ["mail.home.example", 587, "ops@home.example", "for-home"];
    for (const change of [{ host: "mail.away.example" }, { port: 2525 }, { ...HOME, host: "mail.away.example", pass: "" }, { host: "mail.away.example", enabled: false }]) {
      expect([change, await codeOf(save(change))]).toEqual([change, "SMTP_PASSWORD_REQUIRED"]);
      expect(await row()).toEqual(home);
    }
    expect(await codeOf(save({ host: "MAIL.home.example", port: 587, user: "robot" }))).toBe("ok");
    expect(await row()).toEqual(["MAIL.home.example", 587, "ops@home.example", "for-home"]);
    expect(await codeOf(save({ host: "mail.away.example", pass: "for-away" }))).toBe("ok");
    expect(await row()).toEqual(["mail.away.example", 587, "ops@home.example", "for-away"]);
    // Only the rest is handed on: PodoKit's own write would join the two.
    expect(passedOn.every((update) => !("smtp" in update))).toBe(true);
  });

  it("[TC-PDMCP-203] settings without a port are at 587, where the mailer sends", async () => {
    await sql.unsafe(`INSERT INTO "auth_config" ("key", "config", "secret") VALUES ('smtp', '{"host":"mail.home.example","user":"ops"}', '${encryptSecret("for-home")}')`);
    expect(await codeOf(save({ port: 2525 }))).toBe("SMTP_PASSWORD_REQUIRED");
    expect(await codeOf(save({ port: 587 }))).toBe("ok");
    expect(await row()).toMatchObject({ 0: "mail.home.example", 1: 587, 3: "for-home" });
  });

  it("[TC-PDMCP-341] turning TLS off needs the password again at the same server; turning it on does not", async () => {
    const secure = async (): Promise<unknown> => {
      const [one] = await sql<{ config: string }[]>`SELECT CAST("config" AS text) AS "config" FROM "auth_config" WHERE "key" = 'smtp'`;
      return (JSON.parse(one!.config) as Smtp).secure;
    };
    await save({ ...HOME, pass: "for-home" });
    expect(await codeOf(save({ secure: true }))).toBe("ok");
    expect([await secure(), await row()]).toEqual([true, ["mail.home.example", 587, "ops@home.example", "for-home"]]);
    for (const change of [{ secure: false }, { secure: false, pass: "" }, { ...HOME }, { secure: false, enabled: false }]) {
      expect([change, await codeOf(save(change))]).toEqual([change, "SMTP_PASSWORD_REQUIRED"]);
      expect([await secure(), await row()]).toEqual([true, ["mail.home.example", 587, "ops@home.example", "for-home"]]);
    }
    expect(await codeOf(save({ secure: true, from: "late@home.example" }))).toBe("ok");
    expect(await codeOf(save({ secure: false, pass: "again" }))).toBe("ok");
    expect([await secure(), await row()]).toEqual([false, ["mail.home.example", 587, "late@home.example", "again"]]);
  });

  it("[TC-PDMCP-203] a move to no server, or to one without a user name, drops the password", async () => {
    for (const change of [{ host: "" }, { host: "mail.away.example", user: "" }]) {
      await save({ ...HOME, pass: "for-home" });
      expect(await codeOf(save(change))).toBe("ok");
      expect(await row()).toMatchObject({ 0: change.host, 3: null });
      // It does not come back with a user name.
      await save({ host: "mail.away.example", user: "ops" });
      expect(await row()).toMatchObject({ 0: "mail.away.example", 3: null });
    }
  });

  it("[TC-PDMCP-204] a save writes nothing over one that was made after it read the settings", async () => {
    const other = (change: Smtp) => async (): Promise<void> => { expect(await codeOf(save(change))).toBe("ok"); };
    // The first settings of all.
    meanwhile = other({ ...HOME, pass: "for-home" });
    expect(await codeOf(save({ ...HOME, host: "mail.away.example" }))).toBe("SMTP_SETTINGS_CHANGED");
    expect(await row()).toMatchObject({ 0: "mail.home.example", 3: "for-home" });
    // The server moves while something else is saved with the password that was there.
    meanwhile = other({ host: "mail.away.example", pass: "for-away" });
    expect(await codeOf(save({ ...HOME, from: "late@home.example" }))).toBe("SMTP_SETTINGS_CHANGED");
    expect(await row()).toEqual(["mail.away.example", 587, "ops@home.example", "for-away"]);
    // Nor is another change lost.
    meanwhile = other({ from: "first@home.example" });
    expect(await codeOf(save({ user: "late" }))).toBe("SMTP_SETTINGS_CHANGED");
    expect(await row()).toMatchObject({ 2: "first@home.example", 3: "for-away" });
    // A new password alone, or the switch alone.
    meanwhile = other({ pass: "newer" });
    expect(await codeOf(save({ user: "late" }))).toBe("SMTP_SETTINGS_CHANGED");
    expect(await row()).toMatchObject({ 3: "newer" });
    meanwhile = other({ enabled: false });
    expect(await codeOf(save({ user: "late" }))).toBe("SMTP_SETTINGS_CHANGED");
  });
});
