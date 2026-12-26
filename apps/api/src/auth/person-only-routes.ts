import { AppException } from "../common/app-exception";
import type { RequestGuardRegistry } from "../core/services";
import { isReadMethod, presentedApiKey } from "./api-key-policy";
import { API_KEY_SURFACE_REFUSED } from "./key-surface";

/**
 * What only a signed-in person does, and a personal API key of no tier:
 *
 * - Choosing who is in an organization, who is in its teams and who manages them. The rest of an
 *   organization is closed to keys already (`key-boundary.ts`).
 * - Changing how people sign in: the mail server, the sign-in providers, sign-up approval. Reading that
 *   stays open. The switches and the site settings are open in part (`key-limits.ts`).
 * - Changing the site's icon, a file every visitor is served.
 * - Changing their own profile picture. It is part of the person's sign-in record, which the sign-in
 *   library changes for a signed-in person only: a key was answered 500.
 * - Linking a Telegram account, and pressing a notification's button. The linked account and the button
 *   answer approvals as that person. A button pressed in Telegram is no request here and works as ever.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The routes are PodoKit's (`team-routes.ts`,
 * `auth.module.ts`, `admin.module.ts`, `profile-image/`, `notify/notifier.module.ts`: managed files) and they ask who the caller is, not whether a key asks.
 * Once they refuse a key themselves, delete this file and its registration; the tests stay.
 */
const ORGANIZATION_PEOPLE = /^\/+account\/+(?:org-member|team-(?:candidates|member|manager))\/*$/i;
/** Refused as another organization than the key's own always was there: `organization`, whichever it names. */
const ORGANIZATION_MEMBER = /org-member\/*$/i;
const SIGN_IN_SETTINGS = /^\/+account\/+auth-config\/*$/i;
const PROFILE_PICTURE = /^\/+account\/+profile-image\/*$/i;
const SITE_ICON = /^\/+site\/+favicon\/*$/i;
/** Everything there that changes something, so a route added to it is refused until somebody decides. */
const NOTIFICATIONS = /^\/+notify(?:\/|$)/i;

export function refusesKey(request: Request): boolean {
  if (presentedApiKey(request.headers) === null) return false;
  const path = decodedPath(request.url);
  return ORGANIZATION_PEOPLE.test(path) || (!isReadMethod(request.method) && (NOTIFICATIONS.test(path) || SIGN_IN_SETTINGS.test(path) || SITE_ICON.test(path) || PROFILE_PICTURE.test(path)));
}

/** The router reads a path decoded and forgives extra slashes; this must not read it more strictly. */
export function decodedPath(url: string): string {
  const path = new URL(url).pathname;
  try { return decodeURIComponent(path); } catch { return path; }
}

export function registerPersonOnlyRoutes(guards: RequestGuardRegistry): void {
  guards.register(({ request }) => {
    if (refusesKey(request)) {
      throw new AppException(API_KEY_SURFACE_REFUSED, "Only a signed-in person can do this, not an API key.", 403, {
        reason: ORGANIZATION_MEMBER.test(decodedPath(request.url)) ? "organization" : "surface",
      });
    }
  });
}
