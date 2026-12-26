import { clientAddressOf } from "../core/client-address";
import type { RateLimiter } from "../rate-limit/rate-limit.module";
import type { ToolBudget } from "./record-tools";

/**
 * The limits of REST routes for the tools of one MCP request. The limiter is handed the call as the route would get it from
 * the same caller, so it names the caller and counts as it does there: one counter for both doors.
 *
 * ⚠ WHO IS COUNTED IS THE LIMITER'S TO SAY. It names a personal API key by the caller's address, not by the key.
 */
export function routeBudget(limiter: Pick<RateLimiter, "enforce">, asked: Request): ToolBudget {
  return async (route, params) => {
    const path = route.pathPrefix.replace(/:(\w+)/g, (_all, name: string) => encodeURIComponent(params[name] || "-"));
    const headers = new Headers(asked.headers);
    // A REST caller presents the key in `x-api-key`.
    const key = headers.get("authorization")?.replace(/^Bearer /, "").trim();
    if (key) headers.set("x-api-key", key);
    headers.delete("authorization");
    const clientAddress = clientAddressOf(asked.headers);
    await limiter.enforce({
      request: new Request(new URL(path, asked.url), { method: route.method ?? "GET", headers }),
      ...(clientAddress ? { clientAddress } : {}),
      setHeader: () => undefined,
    });
  };
}
