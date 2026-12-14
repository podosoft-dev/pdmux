import type { RateLimitRoute } from "@podosoft/podokit-runtime";

/** Every route the claims plugin serves. `claims.http.spec.ts` keeps this list and the plugin equal. */
export const CLAIMS_HTTP_ROUTES = [
  "GET /claims",
  "PUT /claims",
  "POST /claims/check",
  "POST /claims/:claimId/release",
] as const;

export const CLAIMS_DOCUMENTED_HTTP_ROUTES = CLAIMS_HTTP_ROUTES.map((route) => route.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, "{$1}"));

/**
 * The claims routes' own request budget, every method. A CLI sets and checks its claim as it
 * works, and a loop that does so should spend this, not the general budget the dashboard
 * polls with. 120 a minute per caller is two a second, far more than a session's plan
 * changes; a refused caller reads the `Retry-After` of the 429.
 */
export const CLAIMS_BUDGET: RateLimitRoute = {
  pathPrefix: "/claims",
  profile: { name: "claims", limit: 120, ttlSeconds: 60 },
};
