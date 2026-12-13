import { error, type RequestEvent } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import { building } from "$app/env";
import { routes } from "$app/manifest";
import { serverApiClient } from "#lib/server/api.js";
import { appHandle } from "#lib/server/app-hooks.js";
import { refuseCrossSiteForm } from "#lib/server/csrf.js";
import { matchLocale, resolveLocale, resolvePageLocale } from "#lib/i18n/messages.js";
import { applySearchIndexingHeaders } from "#lib/server/search-indexing.js";
import { isPublicPath } from "#lib/server/guards.js";
import { needsRuntimeContext } from "#lib/server/runtime-context.js";
import type { SiteSettings } from "#lib/site.svelte.js";
import { ApiError } from "@podosoft/podokit-api-client";

function isTemporaryServiceFailure(cause: unknown): boolean {
  if (!(cause instanceof ApiError)) return true;
  return cause.statusCode === 408 || cause.statusCode === 429 || cause.statusCode >= 500;
}

/** The API's Retry-After in seconds, or 1 when it sent none. */
function retryAfter(value: string | number | null | undefined): number {
  const seconds = typeof value === "number" ? value : Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 1;
}

/**
 * The API limited this visitor's lookups: the rate-limit module (per user, or
 * per address when anonymous) or Better Auth's own limiter (per address). That
 * is not an outage: answer 429 with the wait the API gave, so a client that
 * sends too much backs off and nobody reads "the service is down".
 */
function rateLimitedResponse(event: RequestEvent, seconds: number): Response {
  const headers = { "retry-after": String(seconds), "cache-control": "no-store" };
  const accept = event.request.headers.get("accept") ?? "";
  if (event.isDataRequest || (accept.includes("application/json") && !accept.includes("text/html"))) {
    return Response.json({ message: "Too many requests" }, { status: 429, headers });
  }
  const message = `Too many requests. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  return new Response(fallbackPage(429, message), {
    status: 429,
    headers: { ...headers, "content-type": "text/html; charset=utf-8" },
  });
}

// The app's own fallback page (src/error.html), which SvelteKit serves when a
// hook fails, as the 503 below does through error(). SvelteKit cannot add a
// Retry-After header to that response, so the 429 fills the same file the way
// SvelteKit does: the status and the HTML-escaped message. The glob, unlike a
// plain import, still builds when an app has removed the file.
const ERROR_PAGE = Object.values(
  import.meta.glob<string>("./error.html", { query: "?raw", import: "default", eager: true }),
)[0];

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function fallbackPage(status: number, message: string, page = ERROR_PAGE): string {
  const escaped = escapeHtml(message);
  if (!page) return `<!doctype html><title>${status}</title><h1>${escaped}</h1>`;
  return page.replaceAll("%sveltekit.status%", String(status)).replaceAll("%sveltekit.error.message%", escaped);
}

// An anonymous visitor with no site settings, for responses that render no
// layout. The locale still follows the visitor's cookie.
function setEmptyRuntimeContext(event: RequestEvent): void {
  event.locals.site = null;
  event.locals.siteUnavailable = false;
  event.locals.user = null;
  event.locals.session = null;
  event.locals.authUnavailable = false;
  event.locals.locale = resolveLocale(event.cookies.get("locale"));
}

/** Loads the session and site settings. Returns the Retry-After seconds when the API limited a lookup on a protected path. */
async function loadRuntimeContext(event: RequestEvent): Promise<number | null> {
  // Public site settings (branding, locale/timezone defaults, maintenance, …)
  // and the session are independent, so both requests run at once. The
  // settings are loaded once here and reused by the layout load. The async
  // wrappers turn a synchronous client failure into a settled rejection.
  const api = serverApiClient(event);
  let sessionRetryAfter: string | null = null;
  const [siteResult, sessionResult] = await Promise.allSettled([
    (async () => api.get<SiteSettings>("/site/settings"))(),
    (async () =>
      api.auth.getSession({
        fetchOptions: {
          onError: ({ response }: { response: Response }) => {
            // PodoKit's limiter sends Retry-After; Better Auth's own sends X-Retry-After.
            sessionRetryAfter = response.headers.get("retry-after") ?? response.headers.get("x-retry-after");
          },
        },
      }))(),
  ]);
  // A lookup the API limited, and a lookup that failed for any other reason:
  // only the first alone is answered with 429.
  let limitedFor: number | null = null;
  let outage = false;

  event.locals.siteUnavailable = false;
  let site: SiteSettings | null = null;
  if (siteResult.status === "fulfilled") {
    site = siteResult.value;
  } else {
    // A request-level 4xx proves that the backend is reachable. In particular,
    // the require-2FA guard returns 403 until enrolment and must remain able to
    // redirect the user to /setup-2fa instead of being masked as an outage.
    event.locals.siteUnavailable = isTemporaryServiceFailure(siteResult.reason);
    if (siteResult.reason instanceof ApiError && siteResult.reason.statusCode === 429) {
      limitedFor = retryAfter(siteResult.reason.retryAfterSeconds);
    } else if (event.locals.siteUnavailable) {
      outage = true;
    }
  }
  event.locals.site = site;

  event.locals.user = null;
  event.locals.session = null;
  event.locals.authUnavailable = false;
  if (sessionResult.status === "fulfilled") {
    const { data, error } = sessionResult.value;
    // Better Auth returns HTTP authentication failures as data/error. A 401 is
    // a confirmed anonymous session; every other error means that the session
    // could not be checked and must not be treated as a logout.
    if (error && error.status !== 401) {
      event.locals.authUnavailable = true;
      if (error.status === 429) limitedFor = Math.max(limitedFor ?? 0, retryAfter(sessionRetryAfter));
      else outage = true;
    } else {
      event.locals.user = (data?.user as App.Locals["user"]) ?? null;
      event.locals.session = data?.session
        ? { id: data.session.id, impersonatedBy: (data.session as { impersonatedBy?: string | null }).impersonatedBy ?? null }
        : null;
    }
  } else {
    // Transport failures do not invalidate the browser's session cookie. A
    // protected loader will fail closed with 503 until the backend recovers.
    event.locals.authUnavailable = true;
    outage = true;
  }
  // A signed-in person's preferred language wins; otherwise the locale cookie,
  // the admin-configured site locale, then the app default.
  const cookie = event.cookies.get("locale");
  const preference = matchLocale(event.locals.user?.locale);
  event.locals.locale = resolvePageLocale({ preference, cookie, site: site?.locale });
  // The cookie follows the preference, so the first page after signing in (any
  // sign-in method) and pages rendered without a session lookup agree with it.
  if (preference && cookie !== preference) {
    event.cookies.set("locale", preference, {
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
      sameSite: "lax",
      // The language switch rewrites it from the browser.
      httpOnly: false,
      secure: event.url.protocol === "https:",
    });
  }
  if (
    (event.locals.authUnavailable || event.locals.siteUnavailable) &&
    !isPublicPath(event.url.pathname)
  ) {
    if (limitedFor !== null && !outage) return limitedFor;
    error(503, "Service temporarily unavailable");
  }
  return null;
}

export const handle: Handle = async ({ event, resolve }) => {
  // The cross-site form check, which vite.config.ts moves here from SvelteKit so
  // that /api serves clients without an Origin header (see csrf.ts), comes first.
  const refused = refuseCrossSiteForm(event);
  if (refused) return refused;
  // Listed asset endpoints, missing subresources, the API proxy, and
  // prerendering skip the two API lookups. Pages, their data, form actions,
  // remote functions, and the 404 page get the complete runtime context.
  const route = routes.find(({ id }) => id === event.route.id);
  if (needsRuntimeContext(event, { building, route })) {
    const limitedFor = await loadRuntimeContext(event);
    if (limitedFor !== null) return rateLimitedResponse(event, limitedFor);
  } else {
    setEmptyRuntimeContext(event);
  }
  // The application's own hook from the app-owned app-hooks.ts runs next, with
  // the runtime context loaded. Its page transform runs before the language one.
  const response = await appHandle({
    event,
    resolve: (appEvent, options) =>
      resolve(appEvent, {
        ...options,
        transformPageChunk: async ({ html, done }) => {
          const transformed = options?.transformPageChunk
            ? ((await options.transformPageChunk({ html, done })) ?? "")
            : html;
          return transformed.replace(/(<html\b[^>]*?\slang=)(["'])[^"']*\2/i, `$1"${event.locals.locale}"`);
        },
      }),
  });
  return applySearchIndexingHeaders(response, event.url.pathname);
};
