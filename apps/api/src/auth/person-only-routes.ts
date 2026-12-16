import { AppException } from "../common/app-exception";
import type { RequestGuardRegistry } from "../core/services";
import { presentedApiKey } from "./api-key-policy";
import { API_KEY_SURFACE_REFUSED } from "./key-surface";

/**
 * What only a signed-in person does, and a personal API key of no tier: choosing who is in an
 * organization's teams and who manages them. The rest of an organization is closed to keys already
 * (`key-boundary.ts`).
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The routes are PodoKit's (`team-routes.ts`,
 * a managed file) and they ask who the caller is, not whether a key asks.
 * Once they refuse a key themselves, delete this file and its registration; the tests stay.
 */
const ORGANIZATION_PEOPLE = /^\/+account\/+team-(?:candidates|member|manager)\/*$/i;

export function refusesKey(request: Request): boolean {
  if (presentedApiKey(request.headers) === null) return false;
  return ORGANIZATION_PEOPLE.test(decodedPath(request.url));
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
