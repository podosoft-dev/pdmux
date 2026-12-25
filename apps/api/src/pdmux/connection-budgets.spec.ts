import { describe, expect, it } from "bun:test";
import { MemoryCacheStore, RATE_LIMIT_ROUTES } from "@podosoft/podokit-runtime";
import "reflect-metadata";

import type { ApiKeyVerifier } from "../api-key/api-key-verifier";
import { configureServices } from "../app.extensions";
import { AppException } from "../common/app-exception";
import { REQUEST_GUARDS, RESOLVED_SESSIONS, RequestGuardRegistry, ResolvedSessions, ServiceRegistry } from "../core/services";
import { RateLimitIdentity, SessionUsers } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";

const secret = "connection-budget-test-secret-of-32-characters";

/** The limiter as the application starts it, with the budgets that `configureServices` registers. */
function limiter() {
  const services = new ServiceRegistry();
  services.register(RESOLVED_SESSIONS, new ResolvedSessions());
  services.register(REQUEST_GUARDS, new RequestGuardRegistry());
  const built = new RateLimiter(
    { keyPrefix: "pdmux:test:rate-limit", ttlSeconds: 60, limit: 300, authTtlSeconds: 60, authLimit: 20, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
    new RateLimitIdentity({ isValid: () => false } as unknown as ApiKeyVerifier, services, secret, new SessionUsers()),
    new CacheRateLimitStorage(new MemoryCacheStore()),
  );
  services.register(RATE_LIMIT_ROUTES, built.routes);
  configureServices(services);
  /** The status a GET of this path gets from the limiter. */
  return async (path: string): Promise<number> => {
    try {
      await built.enforce({
        request: new Request(`http://localhost${path}`),
        clientAddress: "192.0.2.10",
        setHeader: () => undefined,
      } as unknown as Parameters<RateLimiter["enforce"]>[0]);
      return 200;
    } catch (error) {
      if (error instanceof AppException) return error.statusCode;
      throw error;
    }
  };
}

async function spend(get: (path: string) => Promise<number>, path: string, times: number): Promise<number[]> {
  const answers: number[] = [];
  for (let sent = 0; sent < times; sent += 1) answers.push(await get(path));
  return answers;
}

const EVENTS = "/fleet/events";
const TERMINAL = "/terminal/ws?hostId=h1";

describe("[TC-PDWEB-613] a screen that spent its reads can still connect", () => {
  it("accepts the event stream and a terminal after the general budget is gone", async () => {
    const get = limiter();
    expect((await spend(get, "/hosts", 300)).every((status) => status === 200)).toBe(true);
    expect(await get("/hosts")).toBe(429);
    expect(await get("/shares/sessions")).toBe(429);

    expect(await get(EVENTS)).toBe(200);
    expect(await get(TERMINAL)).toBe(200);
  });

  it("holds each connection to 120 a minute, apart from the other and from the reads", async () => {
    const get = limiter();
    expect((await spend(get, EVENTS, 120)).every((status) => status === 200)).toBe(true);
    expect(await get(EVENTS)).toBe(429);

    expect((await spend(get, TERMINAL, 120)).every((status) => status === 200)).toBe(true);
    expect(await get(TERMINAL)).toBe(429);

    expect(await get("/hosts")).toBe(200);
  });
});
