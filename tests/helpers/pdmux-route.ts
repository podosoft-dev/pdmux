import type { APIResponse, Route } from "@playwright/test";

type FetchOptions = Parameters<Route["fetch"]>[0];
type ContinueOptions = Parameters<Route["continue"]>[0];

/** The longest a reduced line may be. */
const LINE = 300;

/**
 * One line for a route call that failed, with no request header in it.
 *
 * ⚠ PLAYWRIGHT'S MESSAGE FOR A FAILED `route.fetch()` HOLDS EVERY REQUEST HEADER, THE SESSION COOKIE AMONG THEM.
 * Its call log lists them under the first line, and a handler still waiting when the test ends ("Test ended") or the
 * page closes throws that message to the reporter, which writes it into the run's log (2026-12-14, a revert copy of
 * the grants spec). The first line is Playwright's own sentence; a header-shaped tail is taken out all the same.
 */
export function routeFailure(call: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const first = (message.split("\n", 1)[0] ?? "").replace(/^"+|"+$/g, "").replace(/^route\.\w+:\s*/, "");
  const clean = first.replace(/\b(set-cookie|cookie|authorization|x-api-key)\b.*$/i, "[a request header, removed]");
  return `${call} failed: ${clean}`.slice(0, LINE);
}

/** Playwright's sentences for a call that outlived its test: the test ended, its page is gone, or the answer with it. */
const OVER = /^(?:(?:route|apiResponse)\.\w+:\s*)?(?:Test ended\.?|Target page, context or browser has been closed|Response has been disposed)\s*$/;

/**
 * Throws the failure as one line, except for a call that outlived its test. A page still polls when the last
 * assertion has passed, so its handler can be waiting at that moment; nobody needs that answer, and throwing made a
 * passed test fail (2026-12-15, one exclusive spec of 156). Such a handler stays pending: there is nothing left to
 * answer, and whatever the test had to say it said in its assertions.
 */
async function failed(call: string, error: unknown): Promise<never> {
  const message = error instanceof Error ? error.message : String(error);
  if (OVER.test(message.split("\n", 1)[0] ?? "")) return new Promise<never>(() => {});
  throw new Error(routeFailure(call, error));
}

/** `route.fetch()`, whose failure is one line with no request header in it (`routeFailure`). */
export async function fetchRoute(route: Route, options?: FetchOptions): Promise<APIResponse> {
  try {
    return await route.fetch(options);
  } catch (error) {
    return failed("route.fetch", error);
  }
}

/** `route.continue()`, whose failure is one line with no request header in it (`routeFailure`). */
export async function continueRoute(route: Route, options?: ContinueOptions): Promise<void> {
  try {
    await route.continue(options);
  } catch (error) {
    return failed("route.continue", error);
  }
}

/** The answer's JSON. Reading it is a call of its own, so it can outlive the test as `route.fetch()` can. */
export async function answerJson<T>(response: APIResponse): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch (error) {
    return failed("response.json", error);
  }
}

/**
 * A run's answer, for a handler that changes the run in it; or null, with the answer passed on as it is. A page can
 * read its run once more while the test deletes it, and that answer (a 404) holds no run to change.
 */
export async function runInAnswer<T extends { run: unknown }>(route: Route, response: APIResponse): Promise<T | null> {
  const body = await answerJson<Partial<T>>(response);
  if (body.run) return body as T;
  await route.fulfill({ response });
  return null;
}
