import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsString, MaxLength, MinLength } from "class-validator";
import { Elysia } from "elysia";

import { apiKeyOfSession, recordUsable, tierOf } from "../auth/api-key-policy";
import { API_KEY_NOT_FOUND, API_KEYS_DISABLED, apiKeyView, betterAuthApiKeys, type ApiKeyRepository } from "../auth/api-keys";
import { SETTINGS } from "../auth/auth.module";
import type { AuthSession } from "../auth/auth.service";
import { signedInThroughApp } from "../auth/session-client";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { isDesktopRuntime } from "../desktop/local-auth";
import { isAdmin } from "../fleet/session-scope";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import type { ApiKeyPermission } from "./key-permission.entity";
import {
  KEY_PERMISSION_DAYS,
  KEY_PERMISSIONS,
  OPEN_KEY_PERMISSIONS,
  tierAllows,
  type KeyPermission,
  type KeyPermissionDays,
} from "./key-permissions.service";

/** Every route of the plugin, for the API contract. */
export const KEY_PERMISSION_HTTP_ROUTES = [
  "GET /account/api-key-permissions",
  "POST /account/api-key-permissions",
  "DELETE /account/api-key-permissions/:id",
] as const;

class GiveDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  keyId!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(OPEN_KEY_PERMISSIONS.length)
  /** ⚠ ONLY WHAT IS OPEN: a name whose group nothing uses yet is refused as an unknown one is. */
  @IsIn(OPEN_KEY_PERMISSIONS, { each: true })
  permissions!: KeyPermission[];

  /** ⚠ REQUIRED: there is no permission without an end. */
  @IsIn(KEY_PERMISSION_DAYS)
  days!: KeyPermissionDays;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A person's own session. The desktop app takes no API keys, so it has nothing to give one. */
async function personOf(pdmux: PdmuxServices, request: Request): Promise<AuthSession> {
  if (isDesktopRuntime()) throw new AppException("KEY_PERMISSIONS_UNAVAILABLE", "The desktop app has no API keys", 404);
  const session = await pdmux.auth.requireInteractiveSession(request);
  if (apiKeyOfSession(session)) throw new AppException("API_KEY_FORBIDDEN", "API keys cannot manage permissions.", 403, { reason: "account-management" });
  return session;
}

/** Signed in as themselves: not through the phone app, and not an administrator who opened somebody else's account. */
function signedInAsThemselves(session: AuthSession): boolean {
  const { impersonatedBy } = session.session as { impersonatedBy?: unknown };
  return !signedInThroughApp(session) && (impersonatedBy === undefined || impersonatedBy === null || impersonatedBy === "");
}

interface PermissionView {
  id: string;
  name: string;
  grantedAt: string;
  expiresAt: string;
}

function permissionView(row: ApiKeyPermission): PermissionView {
  return { id: row.id, name: row.permission, grantedAt: row.grantedAt.toISOString(), expiresAt: row.expiresAt.toISOString() };
}

function auditTarget(row: ApiKeyPermission, name: string | null): { type: string; id: string; label?: string; metadata: Record<string, unknown> } {
  return {
    type: "api-key", id: row.keyId, ...(name === null ? {} : { label: name }),
    metadata: { key: { id: row.keyId, name }, permission: { id: row.id, name: row.permission }, expiresAt: row.expiresAt.toISOString() },
  };
}

/**
 * Giving an API key extra permissions and taking them back (docs/MCP.md §1).
 *
 * ⚠ NO KEY REACHES THESE, WHATEVER IT HOLDS. A key that could give or extend a permission would outlive the decision
 * of the person who gave it one.
 */
export const keyPermissionsPlugin = (context: Parameters<AppPlugin>[0], keys: Pick<ApiKeyRepository, "list" | "find"> = betterAuthApiKeys()): ReturnType<AppPlugin> => {
  const pdmux = context.services.resolve(PDMUX);
  const keysOn = async (): Promise<boolean> => (await context.services.resolve(SETTINGS).flags()).apiKey;

  return new Elysia({ name: "pdmux.key-permissions.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/account/api-key-permissions", async ({ request }) => {
      const session = await personOf(pdmux, request);
      const enabled = await keysOn();
      const [records, rows] = await Promise.all([enabled ? keys.list(session.user.id) : [], pdmux.keyPermissions.list(session.user.id)]);
      return {
        enabled,
        mayGive: signedInAsThemselves(session) && isAdmin(session),
        days: KEY_PERMISSION_DAYS,
        permissions: OPEN_KEY_PERMISSIONS.map((name) => ({ name, tier: KEY_PERMISSIONS[name] })),
        keys: records.map((record) => {
          const { id, name, start, tier } = apiKeyView(record);
          return {
            id, name, start, tier, usable: tier !== null && recordUsable(record, new Date()),
            permissions: rows.filter((row) => row.keyId === id && pdmux.keyPermissions.isOpen(row.permission)).map(permissionView),
          };
        }),
      };
    })
    .post("/account/api-key-permissions", async ({ request, body, set }) => {
      const session = await personOf(pdmux, request);
      if (!signedInAsThemselves(session)) {
        throw new AppException("KEY_PERMISSION_PERSON_REQUIRED", "Sign in on the web as yourself to give an API key extra permissions.", 403);
      }
      // The role as it is stored now, not only as the session has it.
      if (!isAdmin(session) || !(await pdmux.keyPermissions.isServerAdmin(session.user.id))) {
        throw new AppException("ADMIN_REQUIRED", "Only a server administrator can give an API key extra permissions.", 403);
      }
      if (!(await keysOn())) throw new AppException(API_KEYS_DISABLED, "This feature is disabled.", 404);
      const input = dto(GiveDto, body);
      const record = await keys.find(input.keyId);
      // Somebody else's key and no key are one answer.
      if (!record || record.referenceId !== session.user.id) throw new AppException(API_KEY_NOT_FOUND, "API key not found.", 404);
      if (!recordUsable(record, new Date())) throw new AppException("KEY_PERMISSION_KEY_ENDED", "This API key has expired or is turned off.", 409);
      const low = input.permissions.find((permission) => !tierAllows(tierOf(record.permissions), permission));
      if (low) {
        throw new AppException("KEY_PERMISSION_TIER_TOO_LOW", `${low} needs an API key of the ${KEY_PERMISSIONS[low]} tier.`, 409, { permission: low, tier: KEY_PERMISSIONS[low] });
      }
      const given = await pdmux.keyPermissions.give(session.user.id, record.id, input.permissions, input.days);
      for (const row of given) await pdmux.audit.recordRequest("key.permission.give", request, session, auditTarget(row, record.name ?? null));
      set.status = 201;
      return { permissions: given.map(permissionView) };
    })
    // Taking back only narrows, so whoever gave it may, also when they are no administrator any more.
    .delete("/account/api-key-permissions/:id", async ({ request, params }) => {
      const session = await personOf(pdmux, request);
      if (!UUID.test(params.id)) throw new AppException("KEY_PERMISSION_NOT_FOUND", "This permission does not exist.", 404);
      const row = await pdmux.keyPermissions.takeBack(session.user.id, params.id);
      // It is taken back by now, so a name that cannot be read costs neither the record nor the answer.
      const name = (await keys.find(row.keyId).catch(() => null))?.name ?? null;
      await pdmux.audit.recordRequest("key.permission.revoke", request, session, auditTarget(row, name));
      return permissionView(row);
    });
};
