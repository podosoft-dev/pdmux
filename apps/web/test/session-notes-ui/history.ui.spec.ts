import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { API, CART, DOCS, HIDDEN, LONG, NIGHTLY, PAT, announce, ended, left, read, serve } from "./server";

const recent = "/?part=page&view=history";
const rows = (page: Page) => page.locator("[data-pdmux-note-text]");
const letters = () => [
  left("01:21", API, CART, "Check the build"),
  left("01:23", CART, API, "Checked", read("01:24")),
  left("01:25", DOCS, API, "Documentation"),
  left("01:26", PAT, NIGHTLY, "Earlier", { deliverable: false }),
];

test("[TC-PDCOORD-216] newest notes across pairs, older pages and live changes", async ({ page }) => {
  const data = Array.from({ length: 51 }, (_, i) => left("01:" + String(i).padStart(2, "0"), API, CART, "Step " + i));
  const server = await serve(page, data);
  await page.goto(recent);
  await expect(rows(page)).toHaveCount(50);
  await expect(rows(page).first()).toHaveText("Step 50");
  await page.getByTestId("history-more").click();
  await expect(rows(page).last()).toHaveText("Step 0");
  server.notes.push(left("01:55", PAT, API, "Update"));
  await announce(page);
  await expect(rows(page)).toHaveCount(52);
  await expect(rows(page).first()).toHaveText("Update");
  expect(server.writes).toEqual([]);
});

test("[TC-PDCOORD-217] combine both ends, search and read state, clear, and recover from an error", async ({ page }) => {
  const server = await serve(page, letters(), { broken: true });
  await page.goto(recent);
  await expect(page.getByTestId("history-retry")).toBeVisible();
  server.broken = false;
  await page.getByTestId("history-retry").click();
  await expect(rows(page)).toHaveCount(4);
  await page.getByTestId("history-unread").click();
  await expect(rows(page)).toHaveText(["Documentation", "Check the build"]);
  await page.getByTestId("history-read").click();
  await expect(rows(page)).toHaveText(["Checked"]);
  await page.getByTestId("history-all").click();
  await page.getByTestId("history-filters").click();
  for (const [control, option] of [["fromHost", "build-02"], ["fromSession", "web-cart"], ["toHost", "build-01"], ["toSession", "checkout-api"]] as const) {
    await page.getByTestId("history-" + control).click();
    await page.getByRole("option", { name: new RegExp(option) }).first().click();
  }
  await expect(rows(page)).toHaveText(["Checked"]);
  await page.getByTestId("history-search").fill("Documentation");
  await expect(page.getByTestId("history-empty")).toBeVisible();
  await page.getByTestId("history-reset").click();
  await expect(rows(page)).toHaveCount(4);
  expect(server.writes).toEqual([]);
});

test("[TC-PDCOORD-219] only a running visible session opens, even if its id was reused since the list loaded", async ({ page }) => {
  const server = await serve(page, [left("00:10", HIDDEN, API, "Please look"), left("00:09", PAT, NIGHTLY, "Night")]);
  await page.goto(recent + "&pane=1");
  const jump = page.getByTestId("history-open-session");
  await expect(jump).toHaveCount(1);
  await jump.click();
  await expect(page.locator("html")).toHaveAttribute("data-revealed", "0");
  await page.evaluate(() => document.documentElement.removeAttribute("data-revealed"));
  server.notes[0]!.to = ended(API, "00:30");
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute("data-revealed", "0");
  expect(server.writes).toEqual([]);
});

for (const [lang, width] of [["ko", 320], ["en", 390], ["ko", 1440], ["en", 1280]] as const) {
  test.describe(`viewport ${width}`, () => {
    test.use({ hasTouch: width < 500 });
    test(`[TC-PDCOORD-220] history fits ${lang} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 820 });
      await serve(page, [...letters(), left("02:00", LONG, API, "status: " + "a".repeat(130))]);
      await page.goto(recent + "&lang=" + lang + (width === 390 ? "&dark" : ""));
      await expect(rows(page)).toHaveCount(5);
      await page.getByTestId("history-filters").click();
      await expect(page.getByTestId("history-toSession")).toBeVisible();
      const bad = await page.locator('[data-testid="part"], [data-testid="part"] :is(button, li, p, ul, header)').evaluateAll((els) =>
        els.filter((el) => el.clientWidth && (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1)).map((el) => el.outerHTML.slice(0, 100)));
      expect(bad).toEqual([]);
      if (width < 500) {
        const small = await page.locator('[data-testid="part"] :is(button, a, input)').evaluateAll((els) =>
          els.filter((el) => el.clientWidth && (el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44)).map((el) => el.getAttribute("data-testid")));
        expect(small).toEqual([]);
      }
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `history-${width}.png`) });
    });
  });
}

const SENTENCE = "Could not read the notes.";
const sentence = (page: Page) => page.getByText(SENTENCE);
const colour = (found: Locator) =>
  found.evaluate((node) => getComputedStyle(node).color);

test("[TC-PDCOORD-238] a failed read is said in the danger colour, light and dark", async ({ page }) => {
  await serve(page, [], { broken: true });
  const seen: string[] = [];
  for (const theme of ["", "&dark"]) {
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 820 });
      await page.goto(recent + theme);
      await expect(sentence(page)).toBeVisible();
      // The theme's own danger colour, read off an element that has nothing but its class.
      const danger = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("span"));
        probe.className = "text-status-danger";
        const found = getComputedStyle(probe).color;
        probe.remove();
        return found;
      });
      expect(await colour(sentence(page))).toBe(danger);
      expect(danger).not.toBe(await colour(page.locator("body")));
      if (width === 1440) seen.push(danger);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `history-failed-${width}${theme.slice(1)}.png`) });
    }
  }
  expect(seen[0]).not.toBe(seen[1]);
});

test("[TC-PDCOORD-239] the retry button keeps the colour of a button and reads again", async ({ page }) => {
  const server = await serve(page, letters(), { broken: true });
  await page.goto(recent);
  const retry = page.getByTestId("history-retry");
  await expect(retry).toBeVisible();
  expect(await colour(retry)).toBe(await colour(page.getByTestId("history-filters")));
  expect(await colour(retry)).not.toBe(await colour(sentence(page)));
  server.broken = false;
  await retry.click();
  await expect(rows(page)).toHaveCount(4);
  await expect(sentence(page)).toHaveCount(0);
  await expect(retry).toHaveCount(0);
});

test("[TC-PDCOORD-240] a failed reread keeps the list, under the same danger colour", async ({ page }) => {
  const server = await serve(page, letters());
  await page.goto(recent);
  await expect(rows(page)).toHaveCount(4);
  server.broken = true;
  await announce(page);
  await expect(sentence(page)).toBeVisible();
  await expect(rows(page)).toHaveCount(4);
  const said = await colour(sentence(page));
  expect((await sentence(page).boundingBox())!.y).toBeLessThan((await rows(page).first().boundingBox())!.y);
  server.notes = [];
  await page.reload();
  await expect(sentence(page)).toBeVisible();
  expect(said).toBe(await colour(sentence(page)));
});
