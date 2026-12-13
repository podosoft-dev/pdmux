import type { RateLimitRoute } from "@podosoft/podokit-runtime";

/**
 * The request budget of the path resolve route, under any host.
 *
 * The terminal asks it on hover: one request for each line the pointer rests on,
 * and each answer is cached for 15 s. Reading a busy terminal therefore asks it
 * far more often than any other route, and sharing the general budget (300 a
 * minute in production) could leave the dashboard's own polling with 429s after
 * a minute of moving the mouse over output. 240 a minute per caller is a rested
 * line every quarter second, more than a person reads, and keeps a runaway client
 * from asking the host's agent without bound. The app stops asking for at least
 * the `Retry-After` of a 429 (docs/COMPONENTS.md).
 */
export const FILE_RESOLVE_BUDGET: RateLimitRoute = {
  method: "GET",
  pathPrefix: "/hosts/:hostId/files/resolve",
  profile: { name: "file-resolve", limit: 240, ttlSeconds: 60 },
};
