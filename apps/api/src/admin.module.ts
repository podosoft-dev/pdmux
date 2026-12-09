import {
  AppException,
  PROFILE_IMAGE_REQUIRED,
  PROFILE_IMAGE_TOO_LARGE,
} from "@podosoft/podokit-contracts";
import { OBJECT_STORAGE } from "@podosoft/podokit-runtime";
import { Elysia, t } from "elysia";
import { accountSessionRoutes } from "./account-sessions/account-sessions.routes";
import { adminSessionRoutes } from "./admin-sessions/admin-sessions.routes";
import {
  createOwnSessionRevoker,
  createSessionRevoker,
  type RevokeSessionApi,
  type RevokeUserSessionApi,
} from "./admin-sessions/admin-sessions.revoker";
import { AdminSessionsService } from "./admin-sessions/admin-sessions.service";
import { adminUserRoutes } from "./admin-users/admin-users.routes";
import { AdminUsersService } from "./admin-users/admin-users.service";
import { AUTH } from "./auth/auth.module";
import { authConfigStore } from "./auth/auth-config-store";
import { getAuth } from "./auth/auth-provider";
import { publishConfigChanged } from "./auth/config-events";
import {
  ACCESS_POLICY,
  DATABASE,
  LOGGER,
  type AppPlugin,
  type PodokitModule,
  type ServiceKey,
} from "./core/services";
import { ProfileImageService } from "./profile-image/profile-image.service";
import { PROFILE_IMAGE_POLICY } from "@podosoft/podokit-contracts";
import { siteAssetRoutes } from "./site-assets/site-assets.routes";
import {
  PUBLIC_SITE_KEYS,
  SiteSettingsService,
} from "./site-settings/site-settings.service";
import { validateSiteSetting } from "./site-settings/site-settings.validation";

export const SITE_SETTINGS = Symbol("site-settings") as ServiceKey<SiteSettingsService>;
export const PROFILE_IMAGES = Symbol("profile-images") as ServiceKey<ProfileImageService>;
export const ADMIN_SESSIONS = Symbol("admin-sessions") as ServiceKey<AdminSessionsService>;
export const ADMIN_USERS = Symbol("admin-users") as ServiceKey<AdminUsersService>;

const ICON_TYPES = new Set([
  "image/svg+xml",
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);
const MAX_ICON_BYTES = 1024 * 1024;

function currentImage(user: Record<string, unknown>): string | null {
  return typeof user.image === "string" ? user.image : null;
}

const adminPlugin: AppPlugin = ({ services }) => {
  const auth = services.resolve(AUTH);
  const site = services.resolve(SITE_SETTINGS);
  const profileImages = services.resolve(PROFILE_IMAGES);

  return new Elysia({ name: "podokit.admin" })
    .use(adminSessionRoutes({
      auth,
      sessions: services.resolve(ADMIN_SESSIONS),
      revoke: createSessionRevoker(() => getAuth().api as unknown as RevokeUserSessionApi),
    }))
    .use(accountSessionRoutes({
      auth,
      sessions: services.resolve(ADMIN_SESSIONS),
      revoke: createOwnSessionRevoker(() => getAuth().api as unknown as RevokeSessionApi),
      freshAgeSeconds: async () => (await getAuth().$context).sessionConfig.freshAge,
    }))
    .use(adminUserRoutes({ auth, users: services.resolve(ADMIN_USERS) }))
    .use(siteAssetRoutes(site, profileImages))
    .get("/site/settings", async () => {
      // The favicon fields are site.* rows too, so one read serves the response.
      const all = await site.getAll();
      const response: Record<string, string | boolean | null> = {};
      for (const key of PUBLIC_SITE_KEYS) response[key] = all[key] ?? null;
      response.hasFavicon = all.faviconContentType !== undefined;
      response.faviconVersion = all.faviconUpdatedAt ?? null;
      return response;
    }, {
      detail: { tags: ["site"], summary: "Get public site settings" },
    })
    .put("/site/settings", async ({ request, body }) => {
      await auth.requireAdmin(request);
      const update: Record<string, string> = {};
      for (const [key, value] of Object.entries(body)) {
        update[key] = validateSiteSetting(key, value);
      }
      return site.setMany(update);
    }, {
      body: t.Record(t.String(), t.String()),
      detail: { tags: ["site"], summary: "Update site settings" },
    })
    .post("/site/favicon", async ({ request, body, set }) => {
      await auth.requireAdmin(request);
      const file = body.file;
      if (file.size > MAX_ICON_BYTES) {
        throw new AppException("FAVICON_TOO_LARGE", "Icon must be 1 MB or smaller", 413);
      }
      if (!ICON_TYPES.has(file.type)) {
        throw new AppException("FAVICON_TYPE_INVALID", "Icon must be SVG, PNG, or ICO", 400);
      }
      await site.setFavicon(new Uint8Array(await file.arrayBuffer()), file.type);
      set.status = 201;
      return { version: await site.faviconVersion() };
    }, {
      body: t.Object({ file: t.File() }),
      detail: { tags: ["site"], summary: "Upload the site favicon" },
    })
    .post("/account/profile-image", async ({ request, body, set }) => {
      const session = await auth.requireSession(request);
      const file = body.file;
      if (!file) {
        throw new AppException(PROFILE_IMAGE_REQUIRED, "A profile image file is required.", 400);
      }
      if (file.size > PROFILE_IMAGE_POLICY.maxBytes) {
        throw new AppException(PROFILE_IMAGE_TOO_LARGE, "Profile image must be 2 MB or smaller.", 413);
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      const result = await profileImages.upload(currentImage(session.user), {
        buffer,
        mimetype: file.type,
        size: file.size,
      }, request.headers);
      set.status = 201;
      return result;
    }, {
      body: t.Object({ file: t.File() }),
      detail: { tags: ["account"], summary: "Upload the current user's profile image" },
    })
    .delete("/account/profile-image", async ({ request }) => {
      const session = await auth.requireSession(request);
      return profileImages.remove(currentImage(session.user), request.headers);
    }, {
      detail: { tags: ["account"], summary: "Remove the current user's profile image" },
    });
};

export const adminModule: PodokitModule = {
  name: "admin-dashboard",
  configure: (_env, services): void => {
    const database = services.resolve(DATABASE);
    services.register(ADMIN_SESSIONS, new AdminSessionsService(database.sql, database.provider));
    services.register(ADMIN_USERS, new AdminUsersService(database.sql, database.provider));
    const storage = services.resolve(OBJECT_STORAGE);
    // Closing public sign-up applies on this replica at once and tells the others.
    const site = new SiteSettingsService(services.resolve(DATABASE).sql, storage, Date.now, async () => {
      authConfigStore.invalidate();
      await publishConfigChanged();
    });
    const profileImages = new ProfileImageService(storage, services.resolve(LOGGER));
    services.register(SITE_SETTINGS, site);
    services.register(PROFILE_IMAGES, profileImages, () => profileImages.close());
    services.onStart(() => profileImages.connect());
    const policy = services.resolve(ACCESS_POLICY);
    policy.register("GET", "/site/settings", "public");
    policy.register("GET", "/site/favicon", "public");
    policy.register("GET", "/profile-images/:fileName", "public");
  },
  plugin: adminPlugin,
};
