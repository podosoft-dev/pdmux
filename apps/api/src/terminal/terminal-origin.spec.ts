import { describe, expect, it } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { AppException } from "../common/app-exception";
import { createTerminalOriginGuard } from "./terminal-origin";

const OWN = "https://pdmux.example.com";
const LIST = `${OWN}, https://mirror.example.com`;
const COOKIE = { cookie: "better-auth.session_token=signed-in" };

/** The guard a deployment with that list has, on Better Auth's own reading of the list. */
function deployment(list: string | undefined) {
  const warnings: string[] = [];
  const auth = betterAuth({
    database: memoryAdapter({}), baseURL: "http://127.0.0.1:5002", secret: "a-test-secret-of-at-least-thirty-two-characters",
    trustedOrigins: (list ?? "").split(",").map((entry) => entry.trim()).filter(Boolean),
  });
  const guard = createTerminalOriginGuard({
    log: { warn: (message) => { warnings.push(message); } },
    list: () => list,
    trusted: async (origin) => (await auth.$context).isTrustedOrigin(origin),
  });
  const opens = async (headers: Record<string, string>): Promise<boolean> => guard(new Headers(headers)).then(
    () => true,
    (error: unknown) => {
      if (error instanceof AppException && error.statusCode === 403) return false;
      throw error;
    },
  );
  return { opens, warnings };
}

describe("which page may open a terminal", () => {
  it("[TC-PDAUTO-225] refuses a page of an address that is not pdmux's, whatever it resembles", async () => {
    const { opens, warnings } = deployment(LIST);
    for (const origin of [
      "https://other.test", "null", "not an address",
      "https://pdmux.example.com.other.test", "https://other.test:443", "https://sub.pdmux.example.com",
      // Cookies do not tell ports apart, so another program on the same machine is another page.
      "https://pdmux.example.com:8443",
    ]) expect([origin, await opens({ ...COOKIE, host: "pdmux.example.com", origin })]).toEqual([origin, false]);
    expect(await opens({ ...COOKIE, host: "pdmux.example.com", origin: "https://other.test" })).toBe(false);
    // Each address once: a browser tries again every few seconds.
    expect(warnings.filter((line) => line.includes('"https://other.test"'))).toHaveLength(1);
  });

  it("[TC-PDAUTO-226] opens for pdmux's own page, its other addresses, and a public address behind a tunnel", async () => {
    const cases: Array<[string, string | undefined, string, string]> = [
      ["its own page", LIST, "pdmux.example.com", OWN],
      ["another address of the list", LIST, "pdmux.example.com", "https://mirror.example.com"],
      ["a tunnel that passes the public name on", LIST, "pdmux.tunnel.test", "https://pdmux.tunnel.test"],
      ["a gateway that renames the host, with the address listed", LIST, "api:5002", OWN],
      ["a port of its own", "http://localhost:5001", "localhost:5001", "http://localhost:5001"],
      ["the address with its port written out", LIST, "pdmux.example.com:443", OWN],
      ["the desktop app's page", "http://127.0.0.1:51001", "127.0.0.1:51001", "http://127.0.0.1:51001"],
      ["a pattern", "https://*.example.com", "api:5002", "https://team.example.com"],
    ];
    for (const [what, list, host, origin] of cases) {
      const { opens, warnings } = deployment(list);
      expect([what, await opens({ ...COOKIE, host, origin }), warnings]).toEqual([what, true, []]);
    }
    expect(await deployment("https://*.example.com").opens({ ...COOKIE, host: "api:5002", origin: "https://other.test" })).toBe(false);
  });

  it("[TC-PDAUTO-226] refuses nothing while the deployment names no address, and says so once", async () => {
    for (const list of [undefined, "", "  "]) {
      const { opens, warnings } = deployment(list);
      for (const origin of ["https://other.test", "https://another.test"]) {
        expect(await opens({ ...COOKIE, host: "api:5002", origin })).toBe(true);
      }
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("CORS_ORIGIN");
    }
  });

  it("[TC-PDAUTO-227] asks nothing of a client that is not a page", async () => {
    const { opens, warnings } = deployment(LIST);
    const clients: Array<[string, Record<string, string>]> = [
      ["a script with an API key", { "x-api-key": "pdk_key" }],
      ["the desktop app's relay: a cookie and no Origin", COOKIE],
      ["the phone app: a bearer token and no cookie", { authorization: "Bearer token" }],
      ["the phone app, if its network library names an Origin", { authorization: "Bearer token", origin: "https://api.internal" }],
    ];
    for (const [what, headers] of clients) expect([what, await opens({ host: "pdmux.example.com", ...headers })]).toEqual([what, true]);
    expect(warnings).toEqual([]);
  });
});
