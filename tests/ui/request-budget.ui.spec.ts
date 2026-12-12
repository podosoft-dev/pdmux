import { expect, test } from "@playwright/test";
import { ready } from "../helpers/hydration";

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";

// admin storageState (project default)
test.beforeEach(async ({ page }) => {
  await page.context().addCookies([{ name: "locale", value: "en", url: base }]);
});

test("the first render does not embed the message catalogs", async ({ page }) => {
  const response = await page.request.get("/admin");
  expect(response.ok()).toBeTruthy();
  const html = await response.text();
  expect(html).toContain("Overview");
  // A catalog key name only appears in serialized catalog data, never in markup.
  expect(html).not.toContain("namePlaceholder");
});

test("client navigation keeps the server checks without resending messages", async ({ page }) => {
  // Read each page-data body on its way to the page. Chromium reports a
  // __data.json fetch as aborted (net::ERR_ABORTED) once SvelteKit has consumed
  // its body, and then keeps no body for response.text() to return.
  const pending = new Map<string, (body: string) => void>();
  await page.route(
    (url) => url.pathname.endsWith("/__data.json"),
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      pending.get(new URL(route.request().url()).pathname)?.(body);
      await route.fulfill({ response, body });
    },
  );
  await ready(page, "/admin");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  const sidebar = page.locator('[data-sidebar="sidebar"]');
  const stops: Array<[link: string, path: string, heading: string]> = [
    ["Users", "/admin/users", "Users"],
    ["Sessions", "/admin/sessions", "Sessions"],
    ["Settings", "/admin/settings", "Settings"],
    ["Overview", "/admin", "Overview"],
  ];
  for (const [link, path, heading] of stops) {
    const data = new Promise<string>((resolve) => pending.set(`${path}/__data.json`, resolve));
    await sidebar.getByRole("link", { name: link, exact: true }).click();
    const body = await data;
    expect(body).not.toContain('"messages"');
    expect(body.length).toBeLessThan(20_000);
    await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
  }

  await expect(page.getByTestId("admin-back-to-app")).toBeVisible();
});

// With the rate-limit module, every server-rendered page reads the session,
// the site settings, and the account capabilities from the API's "runtime"
// budget (RATE_LIMIT_RUNTIME_MAX per user per window). Requests the web app
// only proxies to /api cost none of it. A change that adds a lookup per page
// shrinks how many pages a person can open per minute, so it shows here.
test("a page load costs three runtime lookups and an /api request none", { tag: "@exclusive" }, async ({ page }) => {
  const remaining = async (): Promise<number | null> => {
    const response = await page.request.get("/api/auth/get-session");
    const value = response.headers()["ratelimit-remaining"];
    return value === undefined ? null : Number(value);
  };
  const first = await remaining();
  test.skip(first === null, "the rate-limit module is not installed, so the API reports no budget");

  const before = (await remaining())!;
  expect((await page.request.get("/admin", { headers: { accept: "text/html" } })).ok()).toBeTruthy();
  const afterPage = (await remaining())!;
  // One lookup of the measurement itself.
  expect(before - afterPage - 1).toBe(3);

  // Any signed-in read the web app only proxies. Not /list-sessions: it needs a fresh
  // sign-in, and a run that reuses an older one (`--no-deps`) gets 403 SESSION_NOT_FRESH.
  expect((await page.request.get("/api/auth/list-accounts")).ok()).toBeTruthy();
  const afterApi = (await remaining())!;
  expect(afterPage - afterApi - 1).toBe(0);
});
