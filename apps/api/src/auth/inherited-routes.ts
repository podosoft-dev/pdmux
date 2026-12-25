import { AppException } from "../common/app-exception";
import type { RequestGuardRegistry } from "../core/services";
import { decodedPath } from "./person-only-routes";

/**
 * What pdmux changes, for every caller, about routes PodoKit registers:
 *
 * - An uploaded image is shown and never run: nothing in the answer loads or runs a script, whatever was
 *   uploaded and whenever.
 * - The cache's routes (`/cache/:key`) are not served. Nothing in pdmux uses them, and other parts of the
 *   server keep their own values in that cache.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT (`site-assets/site-assets.routes.ts`, `redis/redis.module.ts`: managed files).
 * The tests stay.
 */
const UPLOADED_IMAGES = /^\/+(?:site\/+favicon|profile-images\/+[^/]+)\/*$/i;
const CACHE = /^\/+cache(?:\/|$)/i;

/** An SVG keeps the style written in it when somebody opens it by itself. */
export const IMAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function registerInheritedRoutes(guards: RequestGuardRegistry): void {
  guards.register(({ request, setHeader }) => {
    const path = decodedPath(request.url);
    // The answer of any address there is no route for.
    if (CACHE.test(path)) throw new AppException("NOT_FOUND", "NOT_FOUND", 404);
    if (UPLOADED_IMAGES.test(path)) {
      setHeader("content-security-policy", IMAGE_POLICY);
      setHeader("x-content-type-options", "nosniff");
    }
  });
}
