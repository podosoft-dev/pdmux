import type { Page } from "@playwright/test";

/**
 * The account's shared theme-and-language record (`/api/desktop/appearance`), kept in the browser
 * for one test. Returns the writes the page made, in order.
 *
 * ⚠ NOT THE REAL RECORD. The API has no way to remove one, and a stored record reaches every later
 * page of the account: on 2026-12-10 a spec that seeded one left the e2e worker account with
 * `locale: "en"`, and from then on the specs that switch to Korean with the `locale` cookie drew
 * English. A spec that sets the language by cookie, or that chooses a theme, calls this first.
 */
export async function mockAppearance(page: Page, initial: { theme: "light" | "dark" | "system"; locale: string } | null): Promise<unknown[]> {
  let record: unknown = initial;
  const writes: unknown[] = [];
  await page.route("**/api/desktop/appearance", async (route) => {
    if (route.request().method() === "PUT") {
      record = route.request().postDataJSON();
      writes.push(record);
      return route.fulfill({ json: record });
    }
    return route.fulfill({ json: record });
  });
  return writes;
}
