import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { ADMIN, anonState } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

// A person's preferred language is stored on their account (PUT /api/account/locale),
// so it follows them to any browser: after signing in, pages render in it and the
// `locale` cookie moves to it. Each test signs up its own account, so no shared
// session changes language.
test.use({ storageState: anonState });

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const origin = { origin: base };
const PW = "Podokit3e-Str0ng!pw";

// The expected words come from the app's own catalogs and locale list, so the
// spec holds for any site default language and for edited translations.
type Json = Record<string, unknown>;
type Words = { account: { title: string; language: string; languageSiteDefault: string } };
const I18N = join(__dirname, "../../apps/web/src/lib/i18n");

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, "utf8")) as Json;
}

const LOCALES = readdirSync(join(I18N, "locales"))
  .filter((file) => file.endsWith(".json"))
  .map((file) => readJson(join(I18N, "locales", file)) as { code: string; name: string; enabled: boolean })
  .filter((definition) => definition.enabled);

const KOREAN = LOCALES.find((definition) => definition.code === "ko")?.name ?? "한국어";

/** The enabled locale `value` names, else English (resolveLocale in messages.ts). */
function resolveLocale(value: string | null | undefined): string {
  const wanted = value?.toLowerCase();
  return LOCALES.find((definition) => definition.code.toLowerCase() === wanted)?.code ?? "en";
}

function merge(target: Json, source: Json): Json {
  const result: Json = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const previous = result[key];
    const nested = (item: unknown): item is Json => typeof item === "object" && item !== null && !Array.isArray(item);
    result[key] = nested(previous) && nested(value) ? merge(previous, value) : value;
  }
  return result;
}

/** The messages a page in `selected` shows on a site whose default is `site` (loadMessages). */
function words(selected: string, site: string): Words {
  const chain = ["en", site, selected].filter((code, index, all) => all.lastIndexOf(code) === index);
  const modules = readdirSync(join(I18N, "catalogs")).sort((left, right) =>
    Number(left === "app") - Number(right === "app") || left.localeCompare(right));
  let messages: Json = {};
  for (const code of chain) {
    for (const module of modules) {
      const file = join(I18N, "catalogs", module, `${code}.json`);
      if (existsSync(file)) messages = merge(messages, readJson(file));
    }
  }
  return messages as Words;
}

/** The site default language as pages resolve it. */
async function siteLocale(page: Page): Promise<string> {
  const settings = (await (await page.request.get("/api/site/settings")).json()) as { locale?: string | null };
  return resolveLocale(settings.locale);
}

async function signUp(playwright: PlaywrightWorkerArgs["playwright"], email: string): Promise<void> {
  const api = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  try {
    expect((await api.post("/api/auth/sign-up/email", { data: { email, password: PW, name: "Language" } })).ok()).toBeTruthy();
  } finally {
    await api.dispose();
  }
}

async function signIn(page: Page, email: string, button: string): Promise<void> {
  await ready(page, `/login?redirect=${encodeURIComponent("/account")}`);
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(PW);
  await page.getByRole("button", { name: button, exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/account");
}

async function localeCookie(page: Page): Promise<string | undefined> {
  return (await page.context().cookies(base)).find((cookie) => cookie.name === "locale")?.value;
}

async function signInAgainFlow(page: Page, playwright: PlaywrightWorkerArgs["playwright"]): Promise<void> {
  test.skip(resolveLocale("ko") !== "ko", "needs the Korean locale enabled");
  const site = await siteLocale(page);
  const english = words("en", site);
  const korean = words("ko", site);
  const email = `lang-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  await signUp(playwright, email);
  await signIn(page, email, "Sign in");
  await expect(page.getByRole("heading", { name: english.account.title })).toBeVisible();

  await page.getByRole("combobox", { name: english.account.language }).click();
  await page.getByRole("option", { name: KOREAN }).click();
  await expect(page.getByRole("heading", { name: korean.account.title })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "ko" });

  // Signed out, with an English cookie (another browser): the login page is English,
  // and the first page after signing in is Korean without a reload.
  expect((await page.request.post("/api/auth/sign-out", { headers: origin, data: {} })).ok()).toBeTruthy();
  await page.context().addCookies([{ name: "locale", value: "en", url: base }]);
  await signIn(page, email, "Sign in");
  await expect(page.getByRole("heading", { name: korean.account.title })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await localeCookie(page)).toBe("ko");

  // "Site default" clears the preference and the cookie, and the page then shows
  // the site's default language (English when the site names none).
  await page.getByRole("combobox", { name: korean.account.language }).click();
  await page.getByRole("option", { name: korean.account.languageSiteDefault }).click();
  await expect.poll(() => localeCookie(page)).toBeUndefined();
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: null });
  await expect(page.locator("html")).toHaveAttribute("lang", site);
  await expect(page.getByRole("heading", { name: words(site, site).account.title })).toBeVisible();
}

test("the account language applies on the first page after signing in again @smoke", async ({ page, playwright }) => {
  await signInAgainFlow(page, playwright);
});

// The same flow on a site whose default language is Korean: "Site default" then
// shows Korean, not English. Exclusive: it changes the site language for everyone.
test("the account language flow holds on a site whose default language is Korean", { tag: "@exclusive" }, async ({ page, playwright }) => {
  const admin = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  const previous = await (await admin.get("/api/site/settings")).json() as { locale?: string | null };
  try {
    expect((await admin.post("/api/auth/sign-in/email", { data: { email: ADMIN.email, password: ADMIN.password } })).ok()).toBeTruthy();
    expect((await admin.put("/api/site/settings", { data: { locale: "ko" } })).ok()).toBeTruthy();
    await signInAgainFlow(page, playwright);
  } finally {
    await admin.put("/api/site/settings", { data: { locale: previous.locale ?? "" } });
    await admin.dispose();
  }
});

test("the language switch saves the signed-in person's language", async ({ page, playwright }) => {
  test.skip(resolveLocale("ko") !== "ko", "needs the Korean locale enabled");
  const email = `switch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  await signUp(playwright, email);
  await signIn(page, email, "Sign in");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: null });

  // The suite's `locale=en` cookie keeps this page English whatever the site default is.
  await page.getByRole("button", { name: "Language", exact: true }).click();
  await page.getByRole("menuitem", { name: KOREAN }).click();
  const korean = words("ko", await siteLocale(page));
  await expect(page.getByRole("heading", { name: korean.account.title })).toBeVisible();
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "ko" });
  // The account page's own choice shows it.
  await expect(page.getByRole("combobox", { name: korean.account.language })).toHaveText(KOREAN);
});

test("the account language API refuses what is not a language tag and needs a session", async ({ page, playwright }) => {
  const email = `tag-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  await signUp(playwright, email);
  await signIn(page, email, "Sign in");
  const refused = await page.request.put("/api/account/locale", { headers: origin, data: { locale: "not a tag" } });
  expect(refused.status()).toBe(400);
  const anonymous = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  try {
    expect((await anonymous.get("/api/account/locale")).status()).toBe(401);
    expect((await anonymous.put("/api/account/locale", { data: { locale: "ko" } })).status()).toBe(401);
  } finally {
    await anonymous.dispose();
  }
});
