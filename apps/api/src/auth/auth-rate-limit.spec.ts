import { describe, expect, test } from "bun:test";
import { envAuthConfig } from "@podosoft/podokit-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { CLIENT_ADDRESS_HEADER } from "../core/client-address";
import { buildAuth } from "./auth";

// Better Auth has its own limiter, on in production: 100 requests per 10 s for
// each client address and path, and stricter rules for sign-in, sign-up and
// password or email changes. The session read behind every page is counted
// once, per user, by the API's runtime budget (the rate-limit module), so it is
// left out of Better Auth's per-address count; people behind one address would
// otherwise share 100 page loads per 10 s.
function limitedAuth() {
  const options = buildAuth(envAuthConfig()).options;
  // An in-memory database: these requests never need the real one.
  const database = memoryAdapter({ user: [], session: [], account: [], verification: [] });
  return betterAuth({
    ...options,
    database,
    databaseHooks: {},
    rateLimit: { ...options.rateLimit, enabled: true, storage: "memory" },
  });
}

function request(path: string, address: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set(CLIENT_ADDRESS_HEADER, address);
  return new Request(`${new URL(path, process.env.BETTER_AUTH_URL ?? "http://localhost:5002")}`, { ...init, headers });
}

describe("Better Auth's own rate limit", () => {
  test("does not count session reads", async () => {
    const auth = limitedAuth();
    const statuses = new Set<number>();
    for (let i = 0; i < 120; i++) {
      statuses.add((await auth.handler(request("/api/auth/get-session", "203.0.113.50"))).status);
    }
    expect(statuses.has(429)).toBe(false);
  });

  test("still limits sign-in attempts from one address", async () => {
    const auth = limitedAuth();
    const attempt = () =>
      auth.handler(request("/api/auth/sign-in/email", "203.0.113.51", {
        method: "POST",
        headers: { "content-type": "application/json", origin: process.env.BETTER_AUTH_URL ?? "http://localhost:5002" },
        body: JSON.stringify({ email: "nobody@example.com", password: "not-the-password" }),
      }));
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await attempt()).status);
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.slice(0, 3)).not.toContain(429);
  });
});
