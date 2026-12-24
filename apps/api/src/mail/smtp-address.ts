import { keepsMailPassword, type MailServer } from "@pdmux/core";
import { encryptSecret } from "@podosoft/podokit-auth";
import type { SQL } from "bun";
import type { AuthConfigService, AuthConfigUpdate } from "../auth-config/auth-config.service";
import { authConfigParam } from "../auth-config/config-param";
import { AUTH_CONFIG } from "../auth/auth.module";
import { AppException } from "../common/app-exception";
import { DATABASE, type ServiceRegistry } from "../core/services";

/**
 * The stored SMTP password goes only to the server it was entered for: a change of the host or the port
 * asks for the password again, and so does turning TLS off. Without this, whoever may change the settings (a key of the admin tier)
 * could point them at a server of their own and read the password there.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The service is PodoKit's (`auth-config/auth-config.service.ts`, a
 * managed file). It is changed where it is registered, so every caller gets the rule. Once `upsertSmtp`
 * refuses this itself, delete this file and its registration; the tests stay.
 */
export function registerSmtpAddressRule(services: ServiceRegistry): void {
  // The desktop build has neither accounts nor mail settings, and registers no such service.
  const service = services.tryResolve(AUTH_CONFIG);
  if (!service) return;
  const { sql, provider } = services.resolve(DATABASE);
  keepPasswordAtItsServer(service, sql, provider);
}

type Provider = Parameters<typeof authConfigParam>[0];
type SmtpUpdate = NonNullable<AuthConfigUpdate["smtp"]>;

export function keepPasswordAtItsServer(service: Pick<AuthConfigService, "update">, sql: SQL, provider: Provider): void {
  const update = service.update.bind(service);
  service.update = async ({ smtp, ...rest }) => {
    // First, so that a refusal leaves the rest of the request undone. The service then does that rest and
    // makes the new settings take effect.
    if (smtp) await saveSmtp(sql, provider, smtp);
    return update(rest);
  };
}

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return objectOf(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
}

function serverOf(config: Record<string, unknown>): MailServer {
  // A row without a port is sent to 587, by the mailer as by the settings screen.
  return { host: typeof config.host === "string" ? config.host : "", port: typeof config.port === "number" ? config.port : 587, secure: config.secure === true };
}

async function saveSmtp(sql: SQL, provider: Provider, change: SmtpUpdate): Promise<void> {
  const [row] = await sql<{ enabled: boolean | number; stored: string; secret: string | null }[]>`
    SELECT "enabled", CAST("config" AS text) AS "stored", "secret" FROM "auth_config" WHERE "key" = 'smtp'
  `;
  const config = objectOf(row?.stored);
  const before = serverOf(config);
  for (const field of ["host", "port", "secure", "user", "from"] as const) {
    if (change[field] !== undefined) config[field] = change[field];
  }
  const after = serverOf(config);

  let secret = change.pass ? encryptSecret(change.pass) : (row?.secret ?? null);
  if (secret && !change.pass && !keepsMailPassword(before, after)) {
    // Without a host nothing is sent, and without a user name no password is: the stored one is dropped.
    if (after.host.trim() !== "" && config.user) {
      throw new AppException("SMTP_PASSWORD_REQUIRED", "The mail server or its encryption changed: enter the SMTP password again", 400);
    }
    secret = null;
  }

  const enabled = change.enabled ?? (row?.enabled === true || row?.enabled === 1);
  const written = authConfigParam(provider, config);
  // ⚠ WRITTEN ONLY OVER THE ROW THAT WAS READ. Two saves at the same time could otherwise leave the
  // server of one beside the password of the other.
  const saved = row
    ? await sql<{ key: string }[]>`
        UPDATE "auth_config" SET "enabled" = ${enabled}, "config" = ${written}, "secret" = ${secret}, "updatedAt" = CURRENT_TIMESTAMP
        WHERE "key" = 'smtp' AND "enabled" = ${row.enabled} AND CAST("config" AS text) = ${row.stored} AND COALESCE("secret", '') = ${row.secret ?? ""}
        RETURNING "key"
      `
    : await sql<{ key: string }[]>`
        INSERT INTO "auth_config" ("key", "enabled", "config", "secret", "updatedAt")
        VALUES ('smtp', ${enabled}, ${written}, ${secret}, CURRENT_TIMESTAMP)
        ON CONFLICT ("key") DO NOTHING RETURNING "key"
      `;
  if (saved.length === 0) throw new AppException("SMTP_SETTINGS_CHANGED", "The SMTP settings were changed meanwhile; open them again", 409);
}
