import { test, type ConsoleMessage, type Page, type Request, type Response } from "@playwright/test";

/** How long a page that threw an uncaught error may still take to hydrate. */
export const PAGE_ERROR_GRACE_MS = 5_000;
/**
 * The error Chromium gives the requests it drops when the host's network
 * changes, for example when a container starts or stops: Linux then adds or
 * removes an interface address, and Chromium cancels every request that is
 * still waiting for a connection.
 */
export const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";
/** The annotation a test gets when a page is loaded again after a network change. */
export const NETWORK_CHANGED_ANNOTATION = "network-changed";
const HYDRATED = 'html[data-hydrated="true"]';
const LISTED = 8;

/** What a page shows when the wait for hydration gives up on it. */
export interface PageSnapshot {
  url: string;
  /** The HTTP status of the document, or 0 when the browser does not report it. */
  status: number;
  title: string;
  text: string;
  /** The status the app's own error page shows, or 0 when it is not shown. */
  appErrorStatus?: number;
}

/** Uncaught errors, console errors, and failed requests seen while a page loads. */
export interface PageTrouble {
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: string[];
}

interface Watch {
  trouble: PageTrouble;
  /** Settles PAGE_ERROR_GRACE_MS after the first uncaught page error. */
  pageErrorExpired: Promise<null>;
  stop(): void;
}

// Runs in the page. A loaded document without SvelteKit's bootstrap script never
// hydrates: it is the static error page (src/error.html), which the server sends
// or which the client renders after hydration fails.
function settled(): "hydrated" | "static" | false {
  if (document.documentElement.dataset.hydrated === "true") return "hydrated";
  if (document.readyState !== "complete") return false;
  const app = Array.from(document.scripts).some((script) => !script.src && script.text.includes("__sveltekit_"));
  return app ? false : "static";
}

// Runs in the page. The app's own error page (src/routes/+error.svelte) hydrates like any page, so the
// marker alone cannot tell it from the page a test asked for; its status can. 0 when it is not shown.
function appErrorStatus(): number {
  const shown = document.querySelector<HTMLElement>('[data-testid="error-page"]');
  return shown ? Number(shown.dataset.status ?? 0) || 0 : 0;
}

// Runs in the page, so it must not refer to anything outside its own body.
function snapshot(): PageSnapshot {
  const [navigation] = performance.getEntriesByType("navigation") as Array<
    PerformanceEntry & { responseStatus?: number }
  >;
  const text = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
  return { url: location.href, status: navigation?.responseStatus ?? 0, title: document.title, text: text.slice(0, 200) };
}

function watch(page: Page): Watch {
  const trouble: PageTrouble = { pageErrors: [], consoleErrors: [], failedRequests: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire = (): void => undefined;
  const pageErrorExpired = new Promise<null>((resolve) => {
    expire = () => resolve(null);
  });
  const onPageError = (error: Error): void => {
    trouble.pageErrors.push(error.message);
    timer ??= setTimeout(expire, PAGE_ERROR_GRACE_MS);
  };
  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() === "error") trouble.consoleErrors.push(message.text());
  };
  const onRequestFailed = (request: Request): void => {
    trouble.failedRequests.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`);
  };
  const onResponse = (response: Response): void => {
    const type = response.request().resourceType();
    const lowest = type === "document" || type === "script" || type === "stylesheet" ? 400 : 500;
    if (response.status() >= lowest) {
      trouble.failedRequests.push(`${response.status()} ${response.request().method()} ${response.url()}`);
    }
  };
  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);
  return {
    trouble,
    pageErrorExpired,
    stop: () => {
      clearTimeout(timer);
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("requestfailed", onRequestFailed);
      page.off("response", onResponse);
    },
  };
}

/**
 * What a static error page means: with an error status the server sent it, and
 * after an uncaught page error the client rendered it because hydration failed.
 * A document with neither may still turn into the app, so the wait goes on.
 */
export function verdict(page: PageSnapshot, trouble: PageTrouble): "error-page" | "page-error" | "wait" {
  if (page.status >= 400) return "error-page";
  return trouble.pageErrors.length > 0 ? "page-error" : "wait";
}

/** Whether the browser dropped requests of the load with NETWORK_CHANGED. */
export function networkChanged(trouble: PageTrouble): boolean {
  return trouble.failedRequests.some((entry) => entry.endsWith(`: ${NETWORK_CHANGED}`));
}

/** The note a test gets when a page is loaded again after a network change. */
export function networkChangeNote(url: string, trouble: PageTrouble, failure: unknown): string {
  const dropped = trouble.failedRequests.filter((entry) => entry.endsWith(`: ${NETWORK_CHANGED}`)).length;
  const first = (failure instanceof Error ? failure.message : String(failure)).split("\n")[0];
  return (
    `${url}: the browser dropped ${dropped} request(s) with ${NETWORK_CHANGED} because the host's network ` +
    `changed, for example a container started or stopped, so the page was loaded once more. The first load ` +
    `failed with: ${first}`
  );
}

function listed(title: string, entries: string[]): string[] {
  if (entries.length === 0) return [];
  const more = entries.length > LISTED ? [`  ... and ${entries.length - LISTED} more`] : [];
  return [`${title}:`, ...entries.slice(0, LISTED).map((entry) => `  ${entry}`), ...more];
}

/** Why a page that will not do counts as failed. */
export type HydrationFailure = "error-page" | "page-error" | "app-error-page";

/** The first sentence of a failure's message. */
function failureLead(reason: HydrationFailure, page: PageSnapshot | null): string {
  if (reason === "error-page") {
    return "The server sent SvelteKit's static error page (src/error.html), which never hydrates. It does so " +
      "when a server hook or the root layout fails; the web server log has the cause.";
  }
  if (reason === "app-error-page") {
    return `The app drew its own error page (src/routes/+error.svelte, "Error ${page?.appErrorStatus ?? "500"}") ` +
      "instead of the page: it hydrated, but a module or the data of the route failed to load in the browser. " +
      "On a dev server, look in its log for `optimized dependencies changed`, which reloads every open page " +
      "while it bundles a dependency it found late; otherwise the cause is in the errors and requests below.";
  }
  return `The page threw an uncaught error and had not hydrated ${PAGE_ERROR_GRACE_MS / 1000} s later. When ` +
    "hydration fails and the root error page cannot load either, SvelteKit renders src/error.html in the " +
    "browser, and the server, which answered the page, has no error of its own: the cause is in the " +
    "browser, below, in the dev server output, and in the test's trace (rerun the file with " +
    "E2E_TRACE=retain-on-failure to record one).";
}

/** The message for a page that will not hydrate, with what it shows and what went wrong. */
export function hydrationFailure(reason: HydrationFailure, page: PageSnapshot | null, trouble: PageTrouble): string {
  const lead = failureLead(reason, page);
  const shown = page
    ? `${page.url} (status ${page.status || "unknown"}) shows "${page.title}": ${page.text || "(no text)"}`
    : "The page could not be read.";
  return [
    lead,
    shown,
    ...listed("Page errors", trouble.pageErrors),
    ...listed("Console errors", trouble.consoleErrors),
    ...listed("Failed requests", trouble.failedRequests),
  ].join("\n");
}

/**
 * A hydrated page may be the app's own error page. A 404 is an answer a test can ask for; 500 and up means the
 * route broke in the browser, and a test that goes on would fail somewhere unrelated, so it fails here.
 */
async function hydratedPage(page: Page, trouble: PageTrouble): Promise<void> {
  const status = await page.evaluate(appErrorStatus).catch(() => 0);
  if (status < 500) return;
  const shown = await page.evaluate(snapshot).catch(() => null);
  throw new Error(hydrationFailure("app-error-page", shown ? { ...shown, appErrorStatus: status } : null, trouble));
}

async function waitForHydration(page: Page, { trouble, pageErrorExpired }: Watch): Promise<void> {
  const settling = page.waitForFunction(settled, undefined, { polling: 100 }).then((handle) => handle.jsonValue());
  // The wait that loses the race goes on until the page closes, then rejects.
  settling.catch(() => undefined);
  const outcome = await Promise.race([settling, pageErrorExpired]);
  if (outcome === "hydrated") return hydratedPage(page, trouble);
  if (outcome === "static") {
    // A navigation in progress replaces the document and takes the snapshot with it.
    const shown = await page.evaluate(snapshot).catch(() => null);
    const reason = shown ? verdict(shown, trouble) : "wait";
    if (reason !== "wait") throw new Error(hydrationFailure(reason, shown, trouble));
    const marker = page.locator(HYDRATED).waitFor();
    marker.catch(() => undefined);
    if ((await Promise.race([marker.then(() => "hydrated" as const), pageErrorExpired])) === "hydrated") return hydratedPage(page, trouble);
  }
  if ((await page.locator(HYDRATED).count()) > 0) return hydratedPage(page, trouble);
  const shown = await page.evaluate(snapshot).catch(() => null);
  throw new Error(hydrationFailure("page-error", shown, trouble));
}

// One load and the wait for its hydration. Returns what went wrong, or null.
async function attempt(
  page: Page,
  open: (() => Promise<unknown>) | null,
): Promise<{ failure: unknown; trouble: PageTrouble } | null> {
  const watching = watch(page);
  try {
    if (open) await open();
    await waitForHydration(page, watching);
    return null;
  } catch (failure) {
    return { failure, trouble: watching.trouble };
  } finally {
    watching.stop();
  }
}

function note(description: string): void {
  console.warn(`[${NETWORK_CHANGED_ANNOTATION}] ${description}`);
  try {
    test.info().annotations.push({ type: NETWORK_CHANGED_ANNOTATION, description });
  } catch {
    // Called outside a test, where there is no report to annotate.
  }
}

// A load that failed while the browser dropped requests for a network change gets
// one more load. Any other failure, and a second failure, is the test's error.
async function settle(page: Page, open: (() => Promise<unknown>) | null, again: () => Promise<unknown>): Promise<void> {
  const first = await attempt(page, open);
  if (!first) return;
  if (!networkChanged(first.trouble)) throw first.failure;
  note(networkChangeNote(page.url(), first.trouble, first.failure));
  const second = await attempt(page, again);
  if (second) throw second.failure;
}

/**
 * Waits until SvelteKit has attached the current document's event handlers. The
 * root layout adds this marker from onMount, so no fixed timing assumption is
 * needed even while the development server compiles a route for the first time.
 * Call it after `page.reload()` too: the reloaded document is visible, and
 * clickable, before its handlers exist, so an early click does nothing.
 *
 * A page that cannot hydrate fails right away instead of at the test timeout:
 * SvelteKit's static error page, a page that throws an uncaught error and has
 * not hydrated PAGE_ERROR_GRACE_MS later, or the app's own error page with a
 * status of 500 or more (a 404 is a page a test may ask for). The error names what the page shows
 * and the page errors, console errors, and failed requests seen since the call.
 *
 * When the load failed because the browser dropped requests with
 * NETWORK_CHANGED, the page is reloaded once and the test gets a
 * NETWORK_CHANGED_ANNOTATION annotation that says so.
 */
export async function hydrated(page: Page): Promise<void> {
  await settle(page, null, () => page.reload());
}

/** Opens `path` and waits for hydration before a test drives the page, as `hydrated` does. */
export async function ready(page: Page, path: string): Promise<void> {
  const open = (): Promise<unknown> => page.goto(path);
  await settle(page, open, open);
}
