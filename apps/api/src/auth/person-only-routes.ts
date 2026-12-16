import { AppException } from "../common/app-exception";
import type { RequestGuardRegistry } from "../core/services";
import { isReadMethod, presentedApiKey } from "./api-key-policy";
import { API_KEY_SURFACE_REFUSED } from "./key-surface";

/**
 * What only a signed-in person does, and a personal API key of no tier:
 *
 * - Choosing who is in an organization's teams and who manages them. The rest of an organization is
 *   closed to keys already (`key-boundary.ts`).
 * - Linking a Telegram account, and pressing a notification's button. The linked account and the button
 *   answer approvals as that person. A button pressed in Telegram is no request here and works as ever.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The routes are PodoKit's (`team-routes.ts`,
 * `notify/notifier.module.ts`: managed files) and they ask who the caller is, not whether a key asks.
 * Once they refuse a key themselves, delete this file and its registration; the tests stay.
 */
const ORGANIZATION_PEOPLE = /^\/+account\/+team-(?:candidates|member|manager)\/*$/i;
/** Everything there that changes something, so a route added to it is refused until somebody decides. */
const NOTIFICATIONS = /^\/+notify(?:\/|$)/i;

export function refusesKey(request: Request): boolean {
  if (presentedApiKey(request.headers) === null) return false;
  const path = decodedPath(request.url);
  return ORGANIZATION_PEOPLE.test(path) || (NOTIFICATIONS.test(path) && !isReadMethod(request.method));
}

/** The router reads a path decoded and forgives extra slashes; this must not read it more strictly. */
function decodedPath(url: string): string {
  const path = new URL(url).pathname;
  try { return decodeURIComponent(path); } catch { return path; }
}

export function registerPersonOnlyRoutes(guards: RequestGuardRegistry): void {
  guards.register(({ request }) => {
    if (refusesKey(request)) {
      throw new AppException(API_KEY_SURFACE_REFUSED, "Only a signed-in person can do this, not an API key.", 403, { reason: "surface" });
    }
  });
}
