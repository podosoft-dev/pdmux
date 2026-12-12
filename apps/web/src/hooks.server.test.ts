import { ApiError } from "@podosoft/podokit-api-client";
import type { RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackendUnavailableError } from "#lib/server/api.js";
import { handle } from "./hooks.server";

type SessionResult = {
  data: { user: { id: string }; session: { id: string; impersonatedBy?: string | null } } | null;
  error: { status: number } | null;
};

type SessionOptions = { fetchOptions?: { onError?: (context: { response: Response }) => void } };

/** A session lookup the API refused with 429, as the better-auth client reports it. */
function limitedSession(headers: Record<string, string>) {
  return async (options?: SessionOptions): Promise<SessionResult> => {
    options?.fetchOptions?.onError?.({ response: new Response(null, { status: 429, headers }) });
    return { data: null, error: { status: 429 } };
  };
}

const client = vi.hoisted(() => ({
  get: vi.fn<(path: string) => Promise<unknown>>(),
  getSession: vi.fn<(options?: SessionOptions) => Promise<SessionResult>>(),
}));

// Stands in for the application's own hook in the app-owned app-hooks.ts.
const appHook = vi.hoisted(() => ({
  handle: vi.fn<Handle>(({ event, resolve }) => resolve(event)),
}));
vi.mock("#lib/server/app-hooks.js", () => ({ appHandle: appHook.handle }));

// The cross-site form check itself is tested in csrf.test.ts.
const csrf = vi.hoisted(() => ({ refuse: vi.fn<(event: RequestEvent) => Response | null>(() => null) }));
vi.mock("#lib/server/csrf.js", () => ({ refuseCrossSiteForm: csrf.refuse }));

vi.mock("#lib/server/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/server/api.js")>()),
  serverApiClient: () => ({ get: client.get, auth: { getSession: client.getSession } }),
}));

const resolve = vi.fn(async (_event: RequestEvent): Promise<Response> => new Response("ok"));

function requestEvent(pathname: string, cookies: Record<string, string> = {}): RequestEvent {
  return {
    route: { id: pathname },
    url: new URL(`http://localhost${pathname}`),
    cookies: { get: (name: string) => cookies[name], set: vi.fn() },
    locals: {},
  } as unknown as RequestEvent;
}

const signedIn: SessionResult = {
  data: { user: { id: "user-1" }, session: { id: "session-1", impersonatedBy: "admin-1" } },
  error: null,
};

describe("handle", () => {
  beforeEach(() => {
    client.get.mockReset();
    client.getSession.mockReset();
    resolve.mockClear();
    appHook.handle.mockClear();
    csrf.refuse.mockClear();
  });

  it("requests the session without waiting for site settings", async () => {
    let releaseSite: (value: unknown) => void = () => undefined;
    client.get.mockReturnValue(new Promise((settle) => { releaseSite = settle; }));
    client.getSession.mockResolvedValue(signedIn);
    const event = requestEvent("/account");

    const pending = handle({ event, resolve });
    await vi.waitFor(() => expect(client.getSession).toHaveBeenCalledTimes(1));
    releaseSite({ locale: "ko" });
    await pending;

    expect(client.get).toHaveBeenCalledWith("/site/settings");
    expect(event.locals).toMatchObject({
      site: { locale: "ko" },
      siteUnavailable: false,
      authUnavailable: false,
      locale: "ko",
      user: { id: "user-1" },
      session: { id: "session-1", impersonatedBy: "admin-1" },
    });
  });

  it("renders a signed-in person's preferred language and moves the cookie to it", async () => {
    client.get.mockResolvedValue({ locale: "en" });
    client.getSession.mockResolvedValue({
      data: { user: { id: "user-1", locale: "ko" } as unknown as { id: string }, session: { id: "session-1" } },
      error: null,
    });
    const event = requestEvent("/account", { locale: "en" });

    await handle({ event, resolve });

    expect(event.locals.locale).toBe("ko");
    expect(event.cookies.set).toHaveBeenCalledWith(
      "locale",
      "ko",
      expect.objectContaining({ path: "/", httpOnly: false, sameSite: "lax", secure: false }),
    );
  });

  it("follows the cookie, then the site, when the preference is empty or unknown", async () => {
    client.get.mockResolvedValue({ locale: "ko" });
    for (const locale of [null, "xx"]) {
      client.getSession.mockResolvedValue({
        data: { user: { id: "user-1", locale } as unknown as { id: string }, session: { id: "session-1" } },
        error: null,
      });
      const withCookie = requestEvent("/account", { locale: "en" });
      await handle({ event: withCookie, resolve });
      expect(withCookie.locals.locale).toBe("en");
      expect(withCookie.cookies.set).not.toHaveBeenCalled();

      const withoutCookie = requestEvent("/account");
      await handle({ event: withoutCookie, resolve });
      expect(withoutCookie.locals.locale).toBe("ko");
    }
  });

  it("leaves a matching cookie alone", async () => {
    client.get.mockResolvedValue({ locale: "en" });
    client.getSession.mockResolvedValue({
      data: { user: { id: "user-1", locale: "ko" } as unknown as { id: string }, session: { id: "session-1" } },
      error: null,
    });
    const event = requestEvent("/account", { locale: "ko" });
    await handle({ event, resolve });
    expect(event.locals.locale).toBe("ko");
    expect(event.cookies.set).not.toHaveBeenCalled();
  });

  it("treats a site settings client error as a reachable backend", async () => {
    client.get.mockRejectedValue(new ApiError("TWO_FACTOR_REQUIRED", "Two-factor enrolment is required.", 403));
    client.getSession.mockResolvedValue(signedIn);
    const event = requestEvent("/account", { locale: "en" });

    await handle({ event, resolve });

    expect(event.locals).toMatchObject({ site: null, siteUnavailable: false, locale: "en" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("fails closed on protected pages when site settings are unavailable", async () => {
    client.get.mockRejectedValue(new TypeError("fetch failed"));
    client.getSession.mockResolvedValue(signedIn);

    await expect(handle({ event: requestEvent("/account"), resolve })).rejects.toMatchObject({ status: 503 });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("keeps public pages available with fallbacks when the backend fails", async () => {
    client.get.mockRejectedValue(new ApiError("UNAVAILABLE", "Unavailable", 503));
    client.getSession.mockRejectedValue(new TypeError("fetch failed"));
    const event = requestEvent("/login");

    await handle({ event, resolve });

    expect(event.locals).toMatchObject({
      site: null,
      siteUnavailable: true,
      authUnavailable: true,
      user: null,
      session: null,
      locale: "en",
    });
  });

  it("treats an API known to be unreachable as an outage", async () => {
    client.get.mockRejectedValue(new BackendUnavailableError());
    client.getSession.mockRejectedValue(new BackendUnavailableError());

    await expect(handle({ event: requestEvent("/account"), resolve })).rejects.toMatchObject({ status: 503 });
    const event = requestEvent("/");
    await handle({ event, resolve });
    expect(event.locals).toMatchObject({ site: null, siteUnavailable: true, authUnavailable: true, user: null });
  });

  it("confirms an anonymous visitor on a 401 session response", async () => {
    client.get.mockResolvedValue({ locale: null });
    client.getSession.mockResolvedValue({ data: null, error: { status: 401 } });
    const event = requestEvent("/");

    await handle({ event, resolve });

    expect(event.locals).toMatchObject({ authUnavailable: false, user: null, session: null });
  });

  it("fails closed on protected pages when the session cannot be checked", async () => {
    client.get.mockResolvedValue({ locale: null });
    client.getSession.mockResolvedValue({ data: null, error: { status: 500 } });

    await expect(handle({ event: requestEvent("/account"), resolve })).rejects.toMatchObject({ status: 503 });
  });

  // The rate-limit module sends Retry-After, Better Auth's own limiter
  // X-Retry-After, and a limiter may send neither.
  it.each([
    [{ "retry-after": "17" }, "17"],
    [{ "x-retry-after": "7" }, "7"],
    [{}, "1"],
  ])("answers a rate-limited session lookup (%o) with 429, not an outage", async (headers, wait) => {
    client.get.mockResolvedValue({ locale: null });
    client.getSession.mockImplementation(limitedSession(headers));
    const event = requestEvent("/account");
    Object.assign(event, { request: new Request("http://localhost/account", { headers: { accept: "text/html" } }) });

    const response = await handle({ event, resolve });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(wait);
    expect(response.headers.get("content-type")).toContain("text/html");
    // The app's fallback page (src/error.html), like the other hook failures.
    const html = await response.text();
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).toContain("429");
    expect(html).toContain(`Too many requests. Try again in ${wait} ${wait === "1" ? "second" : "seconds"}.`);
    expect(html).not.toContain("%sveltekit.");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("answers rate-limited site settings on page data with a 429 JSON error", async () => {
    client.get.mockRejectedValue(new ApiError("RATE_LIMIT_EXCEEDED", "Too many requests.", 429, undefined, 9));
    client.getSession.mockResolvedValue(signedIn);
    const event = requestEvent("/account");
    Object.assign(event, { isDataRequest: true, request: new Request("http://localhost/account/__data.json") });

    const response = await handle({ event, resolve });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("9");
    expect(await response.json()).toMatchObject({ message: "Too many requests" });
  });

  it("keeps rendering a public page while the lookups are limited", async () => {
    client.get.mockResolvedValue({ locale: null });
    client.getSession.mockImplementation(limitedSession({ "retry-after": "5" }));
    const event = requestEvent("/login");

    const response = await handle({ event, resolve });

    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("skips runtime lookups for API proxy requests", async () => {
    await handle({ event: requestEvent("/api/site/settings"), resolve });

    expect(client.get).not.toHaveBeenCalled();
    expect(client.getSession).not.toHaveBeenCalled();
  });

  it("answers the health route without runtime lookups", async () => {
    client.get.mockRejectedValue(new BackendUnavailableError());
    client.getSession.mockRejectedValue(new BackendUnavailableError());

    await handle({ event: requestEvent("/healthz"), resolve });

    expect(client.get).not.toHaveBeenCalled();
    expect(client.getSession).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("runs the application hook with the loaded runtime context", async () => {
    client.get.mockResolvedValue({ locale: null });
    client.getSession.mockResolvedValue(signedIn);
    let seenUser: unknown;
    appHook.handle.mockImplementationOnce(({ event, resolve: next }) => {
      seenUser = event.locals.user;
      event.locals.user = { id: "local", email: "local@localhost", name: "Local", role: "admin" };
      return next(event);
    });
    const event = requestEvent("/account");

    const response = await handle({ event, resolve });

    expect(seenUser).toEqual({ id: "user-1" });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0]?.[0].locals.user).toMatchObject({ id: "local", role: "admin" });
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("refuses a cross-site form submission before any API lookup or the application hook", async () => {
    csrf.refuse.mockReturnValueOnce(new Response("Cross-site POST form submissions are forbidden", { status: 403 }));
    const event = requestEvent("/account");

    const response = await handle({ event, resolve });

    expect(response.status).toBe(403);
    expect(csrf.refuse).toHaveBeenCalledWith(event);
    expect(client.get).not.toHaveBeenCalled();
    expect(client.getSession).not.toHaveBeenCalled();
    expect(appHook.handle).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("lets the application hook answer a request itself", async () => {
    appHook.handle.mockImplementationOnce(() => new Response("teapot", { status: 418 }));

    const response = await handle({ event: requestEvent("/api/site/settings"), resolve });

    expect(response.status).toBe(418);
    expect(resolve).not.toHaveBeenCalled();
  });
});
