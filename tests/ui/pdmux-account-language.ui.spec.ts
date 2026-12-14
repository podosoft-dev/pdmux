import { expect, test, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { anonState } from "../helpers/accounts";
import { mockAppearance } from "../helpers/appearance";
import { ready } from "../helpers/pdmux-hydration";
import { openSettings, openSidebar } from "../helpers/shell";

/**
 * The language a person picks in pdmux's settings dialog is their account's (2026-12-10
 * review: "the language setting should switch the language after signing in"). PodoKit's
 * `account-language.ui.spec.ts` covers the account page and the header switch; this is the
 * dialog pdmux owns, and the first page pdmux shows after a sign-in.
 *
 * Each test signs up its own account, as PodoKit's spec does, so no shared session or
 * person's account changes language.
 */
test.use({ storageState: anonState });

const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const origin = { origin: base };
const PW = "Pdmux-Lang-Str0ng!pw";

async function signUp(playwright: PlaywrightWorkerArgs["playwright"], email: string): Promise<void> {
  const api = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: origin });
  try {
    expect((await api.post("/api/auth/sign-up/email", { data: { email, password: PW, name: "Language" } })).ok()).toBeTruthy();
  } finally {
    await api.dispose();
  }
}

async function signIn(page: Page, email: string): Promise<void> {
  await ready(page, `/login?redirect=${encodeURIComponent("/terminals")}`);
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(PW);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/terminals");
}

test("[TC-PDNOTIFY-008] the settings dialog saves the language to the account, and the first page after signing in is in it", async ({ page, playwright }) => {
  const email = `pdmux-lang-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  // The language chosen here would also go to the account's shared appearance record, which the
  // API cannot remove; the record stays in this page.
  await mockAppearance(page, null);
  await signUp(playwright, email);
  await signIn(page, email);
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: null });

  await openSettings(page, "general");
  await page.getByTestId("settings-language").click();
  // The General tab applies at once (2026-12 redesign): no Save.
  await page.getByRole("option", { name: "한국어" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "ko" });

  // Signed out, with another browser's English cookie: the login page is English, and
  // the first page after signing in is Korean without a reload.
  expect((await page.request.post("/api/auth/sign-out", { headers: origin, data: {} })).ok()).toBeTruthy();
  await page.context().addCookies([{ name: "locale", value: "en", url: base }]);
  await signIn(page, email);
  await expect(page.locator("html")).toHaveAttribute("lang", "ko");
  await openSidebar(page);
  await expect(page.getByTestId("shell-nav-terminals")).toContainText("터미널");
  expect((await page.context().cookies(base)).find((cookie) => cookie.name === "locale")?.value).toBe("ko");

  // Back in English from the same dialog: the account follows again.
  await openSettings(page, "general");
  await page.getByTestId("settings-language").click();
  await page.getByRole("option", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await (await page.request.get("/api/account/locale")).json()).toEqual({ locale: "en" });
});
