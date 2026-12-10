import { expect, test, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { anonState } from "../helpers/accounts";
import { ready } from "../helpers/hydration";

// A person's preferred language is stored on their account (PUT /api/account/locale),
// so it follows them to any browser: after signing in, pages render in it and the
// `locale` cookie moves to it. Each test signs up its own account, so no shared
// session changes language.
test.use({ storageState: anonState });

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const origin = { origin: base };
const PW = "Podokit3e-Str0ng!pw";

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

test("the account language applies on the first page after signing in again @smoke", async ({ page, playwright }) => {
  const email = `lang-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  await signUp(playwright, email);
  await signIn(page, email, "Sign in");
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();

  await page.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "한국어" }).click();
  await expect(page.getByRole("heading", { name: "계정" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "ko" });

  // Signed out, with an English cookie (another browser): the login page is English,
  // and the first page after signing in is Korean without a reload.
  expect((await page.request.post("/api/auth/sign-out", { headers: origin, data: {} })).ok()).toBeTruthy();
  await page.context().addCookies([{ name: "locale", value: "en", url: base }]);
  await signIn(page, email, "Sign in");
  await expect(page.getByRole("heading", { name: "계정" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await localeCookie(page)).toBe("ko");

  // "Site default" clears the preference and the cookie; this site has no default
  // language, so the page reloads in English once both are gone.
  await page.getByRole("combobox", { name: "언어" }).click();
  await page.getByRole("option", { name: "사이트 기본값" }).click();
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: null });
  expect(await localeCookie(page)).toBeUndefined();
});

test("the language switch saves the signed-in person's language", async ({ page, playwright }) => {
  const email = `switch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  await signUp(playwright, email);
  await signIn(page, email, "Sign in");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: null });

  await page.getByRole("button", { name: "Language", exact: true }).click();
  await page.getByRole("menuitem", { name: /한국어/ }).click();
  await expect(page.getByRole("heading", { name: "계정" })).toBeVisible();
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "ko" });
  // The account page's own choice shows it.
  await expect(page.getByRole("combobox", { name: "언어" })).toHaveText("한국어");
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
