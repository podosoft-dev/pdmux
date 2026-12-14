import { expect, test } from "@playwright/test";
import { NETWORK_CHANGED_ANNOTATION, PAGE_ERROR_GRACE_MS, ready } from "../helpers/pdmux-hydration";

// This app's wait for hydration (tests/helpers/pdmux-hydration.ts) is PodoKit's with one more check: the app's
// own error page. PodoKit's own cases for the rest are in hydration.ui.spec.ts, which this app does not edit.
// admin storageState (project default)

async function failure(run: Promise<void>): Promise<string> {
  return run.then(
    () => "hydrated",
    (error: unknown) => String(error),
  );
}

// Only requests the browser dropped for a network change earn a second load.
function reloadedForNetworkChange(): boolean {
  return test.info().annotations.some((annotation) => annotation.type === NETWORK_CHANGED_ANNOTATION);
}

test("[TC-PDWEB-303] ready() fails at once on the app's own error page for a route that broke in the browser", async ({ page }) => {
  // What a dev server's late dependency does to a page that is loading: the route's module does not arrive, and
  // the hydrated app draws its own error page with status 500. PodoKit's wait takes that for a loaded page.
  // ⚠ DEV SERVER ONLY: it serves the route's own file; a built app names its chunks by number.
  let aborted = 0;
  await page.route(
    (url) => /\/src\/routes\/(?:\(|%28)shell(?:\)|%29)\/hosts\/\+page\.svelte/.test(url.pathname),
    (route) => {
      aborted++;
      return route.abort();
    },
  );

  const started = Date.now();
  const message = await failure(ready(page, "/hosts"));

  expect(aborted, "the route's module was never asked for: is this a dev server?").toBeGreaterThan(0);
  expect(message).toContain("The app drew its own error page (src/routes/+error.svelte, \"Error 500\")");
  expect(message).toMatch(/\/hosts \(status 200\) shows/);
  expect(Date.now() - started).toBeLessThan(PAGE_ERROR_GRACE_MS + 10_000);
  expect(reloadedForNetworkChange()).toBe(false);
});

test("[TC-PDWEB-303] ready() lets a 404 through: it is a page a test may ask for", async ({ page }) => {
  await ready(page, "/no-such-page-for-the-hydration-check");
  await expect(page.getByTestId("error-page")).toHaveAttribute("data-status", "404");
});
