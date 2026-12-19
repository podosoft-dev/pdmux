import { describe, expect, test } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { RequestCredential, RequestIdentity } from "../core/services";
import type { NotifierSettings } from "./notifier-config";
import { notifierRoutes } from "./notifier.module";
import type { NotifyService } from "./notify-service";
import type { TelegramUpdates } from "./notify-telegram";

// Linking a Telegram account and pressing a notification's button decide as the
// person. The routes ask the identity how the request signed in and let only the
// person's own session through: a personal API key of any tier is refused, so is
// a session an administrator opened to act as the person, and so is a request
// whose identity cannot say (one written before `credential`). A button pressed
// in Telegram is no request here; notify-telegram.spec.ts covers it. Real keys of every
// tier, sent every way, are run through the auth module's identity in
// auth/request-credential.spec.ts.

const KEY = "pdk_0123456789abcdefghijklmnopqrstuv";

type Caller = { userId: string | undefined; credential?: RequestCredential | undefined | "missing" };

function caller({ userId, credential }: Caller): RequestIdentity {
  const identity: RequestIdentity = {
    userId: async () => userId,
    isAdmin: async () => false,
    roles: async () => [],
    activeOrganizationId: async () => undefined,
  };
  if (credential !== "missing") identity.credential = async () => credential;
  return identity;
}

const PERSON: Caller = { userId: "user-1", credential: "session" };
const KEYED: Caller = { userId: "user-1", credential: "api-key" };
const ACTING_AS: Caller = { userId: "user-1", credential: "impersonated" };

function setup(who: Caller = PERSON) {
  const done: string[] = [];
  const service = {
    locales: { user: async () => null, site: () => null },
    describeAction: async (token: string) => ({ token }),
    performAction: async (token: string, userId: string) => {
      done.push(`act ${token} ${userId}`);
      return { result: "done" };
    },
  } as unknown as NotifyService;
  const telegram = {
    linkStatus: async () => ({ linked: false }),
    createLinkCode: async (userId: string) => {
      done.push(`code ${userId}`);
      return { code: "c0de" };
    },
    unlink: async (userId: string) => {
      done.push(`unlink ${userId}`);
    },
  } as unknown as TelegramUpdates;
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) return undefined;
      set.status = error.statusCode;
      return { code: error.code, details: error.details };
    })
    .use(notifierRoutes({} as NotifierSettings, caller(who), service, () => {}, undefined, telegram));
  return { app, done };
}

const PERSON_ONLY: Array<[string, string]> = [
  ["POST", "/notify/telegram/link"],
  ["DELETE", "/notify/telegram/link"],
  ["POST", "/notify/actions/action-token-0123456789"],
];

function request(method: string, path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, { method, headers });
}

describe("routes only a person may use", () => {
  test.each(PERSON_ONLY)("%s %s refuses a request the identity says an API key made", async (method, path) => {
    // The route reads no header: a key that arrived as a bearer token is refused the same.
    const sent: Array<Record<string, string>> = [{ "x-api-key": KEY }, { authorization: `Bearer ${KEY}` }, {}];
    for (const headers of sent) {
      const { app, done } = setup(KEYED);
      const response = await app.handle(request(method, path, headers));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "API_KEY_FORBIDDEN", details: { reason: "person-only" } });
      expect(done).toEqual([]);
    }
  });

  test.each(PERSON_ONLY)("%s %s refuses an administrator acting as the person", async (method, path) => {
    const { app, done } = setup(ACTING_AS);
    const response = await app.handle(request(method, path));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "API_KEY_FORBIDDEN", details: { reason: "person-only" } });
    expect(done).toEqual([]);
  });

  test.each(PERSON_ONLY)("%s %s refuses when the identity cannot say how the request signed in", async (method, path) => {
    for (const who of [{ userId: "user-1", credential: "missing" }, { userId: "user-1", credential: undefined }] as Caller[]) {
      const { app, done } = setup(who);
      const response = await app.handle(request(method, path));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "API_KEY_FORBIDDEN", details: { reason: "person-only" } });
      expect(done).toEqual([]);
    }
  });

  test.each(PERSON_ONLY)("%s %s asks nobody to sign in twice: no user is 401", async (method, path) => {
    const { app, done } = setup({ userId: undefined, credential: undefined });
    expect((await app.handle(request(method, path))).status).toBe(401);
    expect(done).toEqual([]);
  });

  test("a signed-in person links, unlinks, and presses as before", async () => {
    const { app, done } = setup();
    const code = await app.handle(request("POST", "/notify/telegram/link"));
    expect(code.status).toBe(201);
    expect(await code.json()).toEqual({ code: "c0de" });
    expect((await app.handle(request("DELETE", "/notify/telegram/link"))).status).toBe(204);
    const pressed = await app.handle(request("POST", "/notify/actions/action-token-0123456789"));
    expect(pressed.status).toBe(200);
    expect(await pressed.json()).toEqual({ result: "done" });
    expect(done).toEqual(["code user-1", "unlink user-1", "act action-token-0123456789 user-1"]);
  });

  test("reading the link status and an action stays open to a key", async () => {
    const { app } = setup(KEYED);
    expect((await app.handle(request("GET", "/notify/telegram/link", { "x-api-key": KEY }))).status).toBe(200);
    expect((await app.handle(request("GET", "/notify/actions/action-token-0123456789", { "x-api-key": KEY }))).status).toBe(200);
  });
});
