import { expect, test, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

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

    test(`[TC-PDTEAM-202] a waiting run says how many are ahead to somebody it is shared with, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      const { aheadCount, aheadAtLeast } = (lang === "ko" ? korean : english).workflows.groupWait;
      for (const [shared, said] of [["4", aheadCount], ["10", aheadAtLeast]] as const) {
        await open(page, `part=run&lang=${lang}&shared=${shared}`);
        // On the run's page and on its status board card; no list with nothing in it, and no link to a run they cannot open.
        for (const part of [page.getByTestId("run-page"), page.getByTestId("board-card")]) {
          await expect(part.getByTestId("workflow-run-group-ahead-count")).toHaveText(said.replace("{count}", shared));
          await expect(part.getByTestId("workflow-run-group-ahead")).toHaveCount(0);
          await expect(part.getByRole("link")).toHaveCount(0);
          const line = (await part.getByTestId("workflow-run-group-ahead-count").boundingBox())!;
          const waited = (await part.getByTestId("workflow-run-group-waited").boundingBox())!;
          expect([line.height > 12, line.y + line.height <= waited.y, line.x === waited.x]).toEqual([true, true, true]);
        }
        expect(await clipped(page)).toEqual([]);
        await shot(page, `run-shared-${shared}-${size.name}-${lang}`);
      }
      await open(page, `part=run&lang=${lang}&shared=0`);
      await expect(page.getByTestId("run-page").getByTestId("workflow-run-group-waited")).toBeVisible();
      await expect(page.getByTestId("workflow-run-group-ahead-count")).toHaveCount(0);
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
