import type { RateLimitRoute } from "@podosoft/podokit-runtime";
import { TERMINAL_WS_PATH } from "@pdmux/protocol";

/**
 * The budgets of the two connections a screen holds open: the event stream and the terminal sockets.
 *
 * On the general budget (300 a minute), a screen whose reads had spent it was also refused its
 * connections, and showed a lost server and terminals that kept reconnecting while the server was
 * well. Each has 120 a minute per caller: a page opens one stream and one socket per host, and both
 * back off when they fail. They stay limited, because every attempt is authorized again.
 */
export const CONNECTION_BUDGETS: readonly RateLimitRoute[] = [
  { pathPrefix: "/fleet/events", profile: { name: "fleet-events", limit: 120, ttlSeconds: 60 } },
  { pathPrefix: TERMINAL_WS_PATH, profile: { name: "terminal-connections", limit: 120, ttlSeconds: 60 } },
];
