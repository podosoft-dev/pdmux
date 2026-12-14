import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import {
  NETWORK_CHANGED_ANNOTATION,
  hydrated as hydratedPage,
  networkChanged,
  networkChangeNote,
  ready as readyPage,
  type PageTrouble,
} from "./hydration";

// The constants a spec of this app may need from the managed helper, so that it imports this file only.
export { NETWORK_CHANGED_ANNOTATION, PAGE_ERROR_GRACE_MS } from "./hydration";

/**
 * Click until the interaction's client-rendered result is visible.
 *
 * The hydration marker prevents the common pre-hydration race. A retry still matters
 * for product dialogs reached through client navigation, where the trigger can be
 * replaced while the next route finishes rendering.
 */
export async function clickUntil(page: Page, trigger: string, revealed: Locator): Promise<void> {
  await expect(async () => {
    await page.locator(trigger).click();
    await expect(revealed).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
}

/** How many entries of each kind a failure lists. */
const LISTED = 8;

/** What the page shows when the wait is over: its address, status, title and text. */
interface Shown {
  url: string;
  status: number;
  title: string;
  text: string;
  /** The status the app's own error page shows, or 0 when it is not shown. */
  appErrorStatus: number;
}

// Runs in the page, so it must not refer to anything outside its own body. The app's own error page
// (src/routes/+error.svelte) hydrates like any page, so the hydration marker cannot tell it from the page a
// test asked for; its `data-status` can.
function shown(): Shown {
  const [navigation] = performance.getEntriesByType("navigation") as Array<PerformanceEntry & { responseStatus?: number }>;
  const error = document.querySelector<HTMLElement>('[data-testid="error-page"]');
  return {
    url: location.href,
    status: navigation?.responseStatus ?? 0,
    title: document.title,
    text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
    appErrorStatus: error ? Number(error.dataset.status ?? 0) || 0 : 0,
  };
}

/**
 * Uncaught errors, console errors and failed requests from the moment a load began, recorded the way the managed
 * helper records them, so that its `networkChanged` reads them.
 */
function watch(page: Page): { trouble: PageTrouble; stop: () => void } {
  const trouble: PageTrouble = { pageErrors: [], consoleErrors: [], failedRequests: [] };
  const onError = (error: Error): void => void trouble.pageErrors.push(error.message);
  const onConsole = (message: { type(): string; text(): string }): void => {
    if (message.type() === "error") trouble.consoleErrors.push(message.text());
  };
  const onFailed = (request: Request): void =>
    void trouble.failedRequests.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`);
  page.on("pageerror", onError);
  page.on("console", onConsole);
  page.on("requestfailed", onFailed);
  return {
    trouble,
    stop: () => {
      page.off("pageerror", onError);
      page.off("console", onConsole);
      page.off("requestfailed", onFailed);
    },
  };
}

/** The message for the app's own error page shown where a page was asked for. */
export function appErrorPageFailure(page: Shown, trouble: PageTrouble): string {
  const listed = (title: string, entries: string[]): string[] =>
    entries.length === 0
      ? []
      : [`${title}:`, ...entries.slice(0, LISTED).map((entry) => `  ${entry}`), ...(entries.length > LISTED ? [`  … and ${entries.length - LISTED} more`] : [])];
  return [
    `The app drew its own error page (src/routes/+error.svelte, "Error ${page.appErrorStatus}") instead of the page: it ` +
      "hydrated, but a module or the data of the route failed to load in the browser. On a dev server, look in its " +
      "log for `optimized dependencies changed`, which reloads every open page while it bundles a dependency it " +
      "found late; otherwise the cause is in the errors and requests below.",
    `${page.url} (status ${page.status || "unknown"}) shows "${page.title}": ${page.text || "(no text)"}`,
    ...listed("Page errors", trouble.pageErrors),
    ...listed("Console errors", trouble.consoleErrors),
    ...listed("Failed requests", trouble.failedRequests),
  ].join("\n");
}

/** A load that ended on the app's own error page: what to say, and what the browser saw meanwhile. */
export interface AppErrorLoad {
  url: string;
  message: string;
  trouble: PageTrouble;
}

/** One load and its wait, by the managed helper, then this app's check. Null when the page is the one asked for. */
async function attempt(page: Page, load: () => Promise<void>): Promise<AppErrorLoad | null> {
  const watching = watch(page);
  try {
    await load();
    const now = await page.evaluate(shown).catch(() => null);
    if (!now || now.appErrorStatus < 500) return null;
    return { url: now.url, message: appErrorPageFailure(now, watching.trouble), trouble: watching.trouble };
  } finally {
    watching.stop();
  }
}

/**
 * The managed helper's rule for a load the browser spoiled with a network change, kept for this app's check: a load
 * that ended on the app's error page while the browser dropped requests with NETWORK_CHANGED gets one more load and
 * the NETWORK_CHANGED_ANNOTATION note; any other, and a second, ends the test with its message.
 */
export async function onceMoreAfterNetworkChange(
  first: () => Promise<AppErrorLoad | null>,
  again: () => Promise<AppErrorLoad | null>,
  note: (description: string) => void,
): Promise<void> {
  const failed = await first();
  if (!failed) return;
  if (!networkChanged(failed.trouble)) throw new Error(failed.message);
  note(networkChangeNote(failed.url, failed.trouble, new Error(failed.message)));
  const second = await again();
  if (second) throw new Error(second.message);
}

function note(description: string): void {
  console.warn(`[${NETWORK_CHANGED_ANNOTATION}] ${description}`);
  try {
    test.info().annotations.push({ type: NETWORK_CHANGED_ANNOTATION, description });
  } catch {
    // Called outside a test, where there is no report to annotate.
  }
}

/**
 * PodoKit's `ready` (tests/helpers/hydration.ts, which this app does not edit) and one more check: the app's own
 * error page with a status of 500 or more fails at once instead of passing for the page that was asked for. A 404
 * passes: it is a page a test may ask for. Everything else, the static error page, a page that never hydrates, the
 * second load for a network change, is the managed helper's, and this check keeps the same second load.
 */
export async function ready(page: Page, path: string): Promise<void> {
  const load = (): Promise<AppErrorLoad | null> => attempt(page, () => readyPage(page, path));
  await onceMoreAfterNetworkChange(load, load, note);
}

/** PodoKit's `hydrated` and the same check as `ready`. */
export async function hydrated(page: Page): Promise<void> {
  await onceMoreAfterNetworkChange(
    () => attempt(page, () => hydratedPage(page)),
    () => attempt(page, async () => {
      await page.reload();
      await hydratedPage(page);
    }),
    note,
  );
}
