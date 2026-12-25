import { AsyncLocalStorage } from "node:async_hooks";
import { SITE_SETTINGS } from "../admin.module";
import { auditPageForKey } from "../audit/audit-for-keys";
import { AUDIT } from "../audit/audit.module";
import type { AuditService } from "../audit/audit.service";
import { AppException } from "../common/app-exception";
import { REQUEST_IDENTITY, type RequestIdentity, type ServiceRegistry } from "../core/services";
import { isDesktopRuntime } from "../desktop/local-auth";
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import type { NotifierSettings } from "../notify/notifier-config";
import { NOTIFIER_SETTINGS } from "../notify/notifier.module";
import { PDMUX } from "../pdmux/pdmux.services";
import { assertKeySiteSettings, settableFlags } from "../settings/person-only-settings";
import type { SettingsService } from "../settings/settings.service";
import type { SiteSettingsService } from "../site-settings/site-settings.service";
import { AUTH, SETTINGS } from "./auth.module";
import type { AuthService } from "./auth.service";
import { API_KEY_SURFACE_REFUSED } from "./key-surface";

/**
 * What an API key gets of four administrator routes that a person has whole. Unlike the routes of
 * `person-only-routes.ts` they stay open to a key, so what it sent or is answered has to be looked at:
 *
 * - `PUT /account/settings`: the switches an MCP tool may change too, and no authentication switch.
 * - `PUT /site/settings`: all but the settings only a person changes.
 * - `PUT /admin/notifier/config`: all but the address of the operator webhook, which is sent every operator alert.
 * - `GET /audit-logs`: without invitation ids and, unless the key has `hosts:credentials`, credential names.
 *
 * The routes are PodoKit's (`auth.module.ts`, `admin.module.ts`, `audit/audit.routes.ts`,
 * `notify/notifier.module.ts`: managed files). Each asks `requireAdmin(request)`, or the notifier's its
 * `RequestIdentity`, and then its service, which is not told who asks. So the routes are given an `AuthService` and a
 * `RequestIdentity` that note the request for the rest of its handling, and services that look at the note.
 *
 * ⚠ ONLY WHAT IS RESOLVED FROM HERE ON GETS THESE: the plugins do. The MCP tools hold the services as they were and
 * apply the same rules themselves.
 * ⚠ WITHOUT A NOTE THE ANSWER IS THE ONE FOR A KEY. A route that asks in another way is refused, not let through.
 * ⚠ SERVER ONLY. The desktop build swaps this file (`tools/desktop-build-profile.mjs`): it has no keys and no such routes.
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The tests stay.
 */
export function registerKeyLimits(services: ServiceRegistry): void {
  if (isDesktopRuntime()) return;
  // A registry without authentication serves none of these routes: their plugins cannot start without it.
  const auth = services.tryResolve(AUTH);
  if (!auth) return;
  services.override(AUTH, noting(auth));
  services.override(SETTINGS, limitedSettings(services.resolve(SETTINGS), auth));
  services.override(SITE_SETTINGS, limitedSiteSettings(services.resolve(SITE_SETTINGS), auth));
  const notifier = services.tryResolve(NOTIFIER_SETTINGS);
  if (notifier) {
    services.override(REQUEST_IDENTITY, notingIdentity(services.resolve(REQUEST_IDENTITY)));
    services.override(NOTIFIER_SETTINGS, limitedNotifier(notifier, auth));
  }
  services.override(AUDIT, limitedAudit(services.resolve(AUDIT), auth, () => services.resolve(PDMUX).keyPermissions));
}

type Keys = Pick<AuthService, "apiKey">;

const asking = new AsyncLocalStorage<Request>();

/** `inner` with some methods in place of its own. */
function withMethods<T extends object>(inner: T, methods: Partial<T>): T {
  return new Proxy(inner, {
    get(target, property) {
      if (Object.hasOwn(methods, property)) return Reflect.get(methods, property) as unknown;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function noting(auth: AuthService): AuthService {
  return withMethods(auth, {
    // ⚠ NOT `async`, and the note comes first: it must be made in the route's own turn to be there when the route goes on.
    requireAdmin: (request: Request) => {
      asking.enterWith(request);
      return auth.requireAdmin(request);
    },
  });
}

function notingIdentity(identity: RequestIdentity): RequestIdentity {
  return withMethods(identity, {
    // ⚠ NOT `async`, as above: the notifier's routes ask this first, in their own turn.
    userId: (request: Request) => {
      asking.enterWith(request);
      return identity.userId(request);
    },
  });
}

async function isPerson(auth: Keys): Promise<boolean> {
  const request = asking.getStore();
  return request !== undefined && (await auth.apiKey(request)) === null;
}

function limitedSettings(settings: SettingsService, auth: Keys): SettingsService {
  return withMethods(settings, {
    setMany: async (update) => {
      const settable = settableFlags();
      const refused = Object.keys(update).filter((name) => !settable.includes(name));
      if (refused.length > 0 && !(await isPerson(auth))) {
        throw new AppException(API_KEY_SURFACE_REFUSED, `Only a signed-in person can change this, not an API key: ${refused.join(", ")}`, 403, { reason: "surface", refused });
      }
      return settings.setMany(update);
    },
  });
}

function limitedSiteSettings(site: SiteSettingsService, auth: Keys): SiteSettingsService {
  return withMethods(site, {
    setMany: async (update) => {
      if (!(await isPerson(auth))) assertKeySiteSettings(update);
      return site.setMany(update);
    },
  });
}

function limitedNotifier(notifier: NotifierSettings, auth: Keys): NotifierSettings {
  return withMethods(notifier, {
    update: async (update) => {
      const url = update.webhook?.url;
      // Left out or empty keeps the stored one; null removes it, and the alerts with it.
      if (url !== undefined && url !== "" && !(await isPerson(auth))) {
        throw new AppException(
          API_KEY_SURFACE_REFUSED,
          "Only a signed-in person can change the address of the operator webhook, not an API key: every operator alert is sent there",
          403,
          { reason: "surface", refused: ["webhook.url"] },
        );
      }
      return notifier.update(update);
    },
  });
}

function limitedAudit(audit: AuditService, auth: Keys, permissions: () => Pick<KeyPermissionsService, "held">): AuditService {
  return withMethods(audit, {
    list: async (query = {}) => {
      if (await isPerson(auth)) return audit.list(query);
      const request = asking.getStore();
      const key = request ? await auth.apiKey(request) : null;
      // Permissions that cannot be read are none.
      const held = key ? await permissions().held(key).catch(() => []) : [];
      return auditPageForKey(audit, query, held.some(({ name }) => name === "hosts:credentials"));
    },
  });
}
