import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";

import { apiKeyPermissions, apiKeySessionRecord } from "../auth/api-key-policy";
import { SETTINGS } from "../auth/auth.module";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { PDMUX } from "../pdmux/pdmux.services";
import { keyPermissionsPlugin } from "./key-permissions.http";

/** What the routes refuse by themselves, each with everything else in order: only the state under test is wrong. */

const ID = "11111111-1111-4111-8111-111111111111";
const AT = "http://localhost/account/api-key-permissions";
const row = { id: ID, keyId: "key-1", permission: "runs:override", grantedBy: "boss", grantedAt: new Date(0), expiresAt: new Date(86_400_000), endedAt: null, endedBy: null };

let session: Record<string, unknown>;
let storedAdmin: boolean;
let keysOn: boolean;
let record: Record<string, unknown>;
let find: () => Promise<unknown>;
let calls: string[];
let audited: unknown[];
/** What says that this is the desktop app (`isDesktopRuntime`). */
const DESKTOP = { PDMUX_DESKTOP_RUNTIME: "1", DATABASE_PROVIDER: "sqlite", HOST: "127.0.0.1" };
const before = Object.keys(DESKTOP).map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  session = { user: { id: "boss", role: "admin" }, session: { id: "s-1" } };
  storedAdmin = true;
  keysOn = true;
  record = { id: "key-1", name: "ci runner", referenceId: "boss", enabled: true, expiresAt: null, permissions: apiKeyPermissions("write", []) };
  find = async () => record;
  calls = [];
  audited = [];
});
afterEach(() => {
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function ask(method: "GET" | "POST" | "DELETE", id = ""): Promise<string> {
  const services = new ServiceRegistry();
  services.register(SETTINGS, { flags: async () => ({ apiKey: keysOn }) } as never);
  services.register(PDMUX, {
    database: { assertReady: () => undefined },
    auth: { requireInteractiveSession: async () => session },
    audit: { recordRequest: async (action: string, _request: unknown, _session: unknown, target: unknown) => { audited.push([action, target]); } },
    keyPermissions: {
      isServerAdmin: async () => storedAdmin, isOpen: () => true, list: async () => [row],
      give: async () => { calls.push("give"); return [row]; },
      takeBack: async () => { calls.push("takeBack"); return row; },
    },
  } as never);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) return undefined;
      set.status = error.statusCode;
      return { code: error.code };
    })
    .use(keyPermissionsPlugin({ services } as AppContext, { find, list: async () => [record] } as never));
  const answer = await app.handle(new Request(`${AT}${id && `/${id}`}`, {
    method, headers: { "content-type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify({ keyId: "key-1", permissions: ["runs:override"], days: 7 }) } : {}),
  }));
  const { code } = (await answer.json()) as { code?: string };
  return `${answer.status}${code ? ` ${code}` : ""}`;
}

describe("the routes of extra permissions", () => {
  it("[TC-PDMCP-186] a person who is an administrator in the session and as stored gives one; with either alone nobody does", async () => {
    expect([await ask("POST"), calls]).toEqual(["201", ["give"]]);
    calls = [];
    storedAdmin = false;
    expect(await ask("POST")).toBe("403 ADMIN_REQUIRED");
    storedAdmin = true;
    session = { ...session, user: { id: "boss", role: "user" } };
    expect(await ask("POST")).toBe("403 ADMIN_REQUIRED");
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-186] a session that a key made is a key, also when the sign-in layer did not say so", async () => {
    const identity = { keyId: "key-1", name: "ci runner", userId: "boss", tier: "admin", scopes: [], organizationId: null };
    session = { ...session, session: apiKeySessionRecord(identity as never, new Date(Date.now() + 60_000)) };
    for (const method of ["GET", "POST", "DELETE"] as const) expect(await ask(method, method === "DELETE" ? ID : "")).toBe("403 API_KEY_FORBIDDEN");
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-186] a key that ended or is turned off is given nothing, and none is while keys are off", async () => {
    record = { ...record, enabled: false };
    expect(await ask("POST")).toBe("409 KEY_PERMISSION_KEY_ENDED");
    record = { ...record, enabled: true, expiresAt: new Date(Date.now() - 1_000) };
    expect(await ask("POST")).toBe("409 KEY_PERMISSION_KEY_ENDED");
    record = { ...record, expiresAt: null };
    keysOn = false;
    expect(await ask("POST")).toBe("404 API_KEYS_DISABLED");
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-186] the desktop app has none of it", async () => {
    Object.assign(process.env, DESKTOP);
    for (const method of ["GET", "POST", "DELETE"] as const) expect(await ask(method, method === "DELETE" ? ID : "")).toBe("404 KEY_PERMISSIONS_UNAVAILABLE");
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-189] an id that is none is not looked for", async () => {
    expect([await ask("DELETE", "not-an-id"), calls]).toEqual(["404 KEY_PERMISSION_NOT_FOUND", []]);
  });

  it("[TC-PDMCP-206] taken back while the key's name cannot be read, it is recorded and answered all the same", async () => {
    find = async () => { throw new Error("no key table to read"); };
    expect(await ask("DELETE", ID)).toBe("200");
    expect(audited).toMatchObject([["key.permission.revoke", { id: "key-1", metadata: { key: { id: "key-1", name: null }, permission: { id: ID, name: "runs:override" } } }]]);
  });
});
