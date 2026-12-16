import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const GROUPS = { groups: [
  { name: "release", holders: [], waiting: [], workflows: [{ id: "me", name: "Issue", mode: "shared" }, { id: "deploy", name: "Deploy the customer portal to production", mode: "exclusive" }] },
  { name: "database-of-the-staging-cluster-and-its-replicas", holders: [], waiting: [], workflows: [{ id: "migrate", name: "Migrate", mode: "exclusive" }] },
] };

async function open(page: Page, query: string): Promise<void> {
  await page.route("**/workflows/groups", (route) => route.fulfill({ json: GROUPS }));
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("part")).toBeVisible();
}

/** Nothing sticks out of the page, and no text but a name that says so with an ellipsis is cut. */
async function clipped(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wide = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
    const cut = [...document.querySelectorAll<HTMLElement>("main *")].filter((element) => {
      if (element.closest(".sr-only") || element.children.length > 0 || !element.textContent?.trim()) return false;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.right > innerWidth + 0.5 || box.height < 1 || (element.scrollWidth > element.clientWidth + 1 && style.overflow !== "visible" && style.textOverflow !== "ellipsis");
    }).map((element) => element.textContent!.trim().slice(0, 40));
    return [...wide, ...cut];
  });
}

async function shot(page: Page, name: string): Promise<void> {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`), fullPage: true });
}

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-436] a waiting run says what is ahead and is not cut, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, `part=run&lang=${lang}`);
      const card = page.getByTestId("run-page");
      await expect(card.getByTestId("workflow-run-group-ahead").getByRole("link")).toHaveCount(3);
      await expect(card.getByTestId("workflow-run-group-ahead").getByRole("link").first()).toHaveAttribute("href", "/workflows/runs/0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c01");
      await expect(card.getByTestId("workflow-run-group-waited")).toContainText("3");
      // A status board card says the same and offers nothing to press.
      await expect(page.getByTestId("board-card").getByRole("button")).toHaveCount(0);
      expect(await clipped(page)).toEqual([]);
      await shot(page, `run-${size.name}-${lang}`);
      await card.getByTestId("workflow-run-start-now").click();
      await expect(page.getByTestId("workflow-run-start-now-confirm")).toBeVisible();
      await expect(page.getByTestId("started")).toHaveText("0");
      await page.waitForTimeout(300);
      await shot(page, `run-ask-${size.name}-${lang}`);
    });

    test(`[TC-PDWEB-437] the concurrency settings are not cut, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, `part=settings&lang=${lang}`);
      await expect(page.getByTestId("workflow-settings-group-peers")).toContainText("Deploy the customer portal to production");
      expect(await clipped(page)).toEqual([]);
      await shot(page, `settings-${size.name}-${lang}`);
    });
  }
}

test("[TC-PDWEB-437] clearing the run limit keeps the group; a used name is picked, and an empty one takes its fields away", async ({ page }) => {
  await open(page, "part=settings");
  const value = async (): Promise<unknown> => JSON.parse((await page.getByTestId("value").textContent()) ?? "null");
  await page.locator("#workflow-max-runs").fill("");
  await expect.poll(value).toEqual({ group: "release", mode: "shared" });
  await page.locator("#workflow-lock-wait").fill("30");
  await page.locator("#workflow-lock-notice").fill("20");
  await page.getByTestId("workflow-settings-group-names").getByRole("button").click();
  await expect.poll(value).toEqual({ group: "database-of-the-staging-cluster-and-its-replicas", mode: "shared", waitMinutes: 30, noticeMinutes: 20 });
  await page.locator("#workflow-max-runs").fill("2");
  await page.locator("#workflow-lock-group").fill("");
  await expect.poll(value).toEqual({ maxRuns: 2 });
  await expect(page.getByTestId("workflow-settings-group-mode")).toHaveCount(0);
});

test.describe("on a touch screen", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("[TC-PDWEB-436] what is pressed is 44 px high, in the dark theme too", async ({ page }) => {
    await open(page, "part=run&lang=ko&dark");
    for (const target of [page.getByTestId("run-page").getByTestId("workflow-run-start-now"), page.getByTestId("run-page").getByRole("link").first()]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await shot(page, "run-dark-phone-ko");
    await open(page, "part=settings&lang=ko&dark&wrong");
    await shot(page, "settings-dark-phone-ko");
  });
});
