import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { envAuthConfig } from "@podosoft/podokit-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { organization } from "better-auth/plugins";
import { buildAuth } from "./auth";
import { mobileAuth } from "./mobile-auth";
import { reachesTeamShares, SESSION_CLIENT_FIELD, signedInThroughApp } from "./session-client";

/** The phone's sign-in names the app on the session it makes, on the real router over an in-memory database. */

const ORIGIN = "http://localhost:5002";
const PASSWORD = "Podokit3e-Str0ng!pw";
const STATE = "s".repeat(43);
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const PHONE_AGENT = "PDMux/1 CFNetwork/1568.300.101 Darwin/24.3.0";

async function stack() {
  const db: Record<string, Array<Record<string, unknown>>> = {};
  const options = {
    baseURL: ORIGIN,
    secret: "mobile-session-test-secret-0123456789abcdef",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    plugins: [mobileAuth(), organization()],
  };
  for (const table of Object.values(getAuthTables(options))) db[table.modelName] = [];
  const auth = betterAuth(options);
  await auth.api.signUpEmail({ body: { email: "phone@example.com", password: PASSWORD, name: "P" } });
  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
    auth.handler(new Request(`${ORIGIN}/api/auth${path}`, {
      method,
      headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const cookieOf = (response: Response): string => response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  const web = cookieOf(await call("POST", "/sign-in/email", {}, { email: "phone@example.com", password: PASSWORD }));
  const authorized = (await (await call("POST", "/mobile/authorize", { cookie: web }, { client_id: "pdmux-ios", state: STATE, code_challenge: CHALLENGE })).json()) as { code: string };
  // The phone app's URLSession sends iOS's default user agent (`migrations/1797400500000-MarkPhoneSessions.ts`).
  const exchanged = await call("POST", "/mobile/token", { "user-agent": PHONE_AGENT }, { client_id: "pdmux-ios", state: STATE, code: authorized.code, code_verifier: VERIFIER });
  expect(exchanged.status).toBe(200);
  const phone = cookieOf(exchanged);
  const sessionOf = async (cookie: string): Promise<{ user: { id: string }; session: Record<string, unknown> }> =>
    (await (await call("GET", "/get-session", { cookie })).json()) as { user: { id: string }; session: Record<string, unknown> };
  return { db, call, web, phone, sessionOf };
}

describe("the session the phone's sign-in makes", () => {
  test("[TC-PDTEAM-073] is marked by the server as the app's, and team sharing does not reach it; the web's is not marked", async () => {
    const { db, web, phone, sessionOf } = await stack();
    const onPhone = await sessionOf(phone);
    const onWeb = await sessionOf(web);
    expect(onPhone.session[SESSION_CLIENT_FIELD]).toBe("pdmux-ios");
    expect(onWeb.session[SESSION_CLIENT_FIELD] ?? null).toBeNull();
    expect(signedInThroughApp(onPhone)).toBe(true);
    expect(reachesTeamShares(onPhone)).toBe(false);
    expect(reachesTeamShares(onWeb)).toBe(true);
    // Stored on the row, not read from the request.
    expect(db.session?.filter((row) => row[SESSION_CLIENT_FIELD] === "pdmux-ios")).toHaveLength(1);
    // Better Auth keeps the exchange's user agent on the session: what marks the phone sessions made before the mark.
    expect(db.session?.filter((row) => row.userAgent === PHONE_AGENT).map((row) => row[SESSION_CLIENT_FIELD])).toEqual(["pdmux-ios"]);
  });

  test("[TC-PDTEAM-073] no client sets or clears the mark: the web cannot claim it and the phone cannot drop it", async () => {
    const { call, web, phone, sessionOf } = await stack();
    await call("POST", "/update-session", { cookie: web }, { [SESSION_CLIENT_FIELD]: "pdmux-ios" });
    await call("POST", "/update-session", { cookie: phone }, { [SESSION_CLIENT_FIELD]: null });
    expect((await sessionOf(web)).session[SESSION_CLIENT_FIELD] ?? null).toBeNull();
    expect((await sessionOf(phone)).session[SESSION_CLIENT_FIELD]).toBe("pdmux-ios");
  });

  test("[TC-PDTEAM-073] the auth the server builds has the column, so its migration adds it", () => {
    const tables = getAuthTables(buildAuth(envAuthConfig()).options);
    expect(tables.session?.fields[SESSION_CLIENT_FIELD]).toMatchObject({ type: "string", required: false, input: false });
  });
});
