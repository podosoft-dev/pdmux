import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const RUN = "/workflows/runs/0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c01";

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("part")).toBeVisible();
}

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-438] a paused workflow says so, why, which run did it and what waits, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, `part=paused&lang=${lang}`);
      const strip = page.getByTestId("paused-page");
      // The character that turns the text round is drawn as its code, and the line break is one.
      await expect(strip.getByTestId("workflow-pause-reason")).toContainText("the release[U+202E] is half out\nexit code 1");
      await expect(strip.getByTestId("workflow-pause-held")).toContainText("12");
      await expect(strip.getByTestId("workflow-pause-run")).toHaveAttribute("href", RUN);
      // As long as a reason gets, the strip leaves the canvas under it most of the screen.
      expect((await strip.boundingBox())!.height).toBeLessThan(size.height / 3);
      // What is below the cut is announced by a fade, which goes once it is read to the end.
      const reason = strip.getByTestId("workflow-pause-reason");
      const more = await reason.evaluate((box) => box.scrollHeight - box.clientHeight > 1);
      expect(more).toBe(size.name === "phone");
      const faded = (): Promise<boolean> => reason.evaluate((box) => getComputedStyle(box).maskImage.includes("gradient"));
      await expect.poll(faded).toBe(more);
      const row = page.getByTestId("paused-row");
      await expect(row.getByRole("link")).toHaveAttribute("href", RUN);
      await expect(row.getByTestId("workflow-row-pause-reason")).toContainText("Ship it");
      await expect(row.getByTestId("workflow-row-held")).toContainText("12");
      await expect(page.getByTestId("quiet-row").getByTestId("workflow-row-pause-reason")).not.toBeEmpty();
      await expect(page.getByTestId("on-row")).toHaveText("Deploy");
      // A person switched this one off: what waits, and no word of a pause.
      await expect(page.getByTestId("held-page").getByTestId("workflow-pause-held")).toContainText("12");
      await expect(page.getByTestId("held-page").getByRole("link")).toHaveCount(0);
      expect(await clipped(page)).toEqual([]);
      await shot(page, `paused-${size.name}-${lang}`);
      await reason.evaluate((box) => box.scrollTo(0, box.scrollHeight));
      await expect.poll(faded).toBe(false);
      await strip.getByTestId("workflow-pause-enable").click();
      await expect(page.getByTestId("started")).toHaveText("1");
    });

    test(`[TC-PDWEB-438] the settings have a box for each of the four ends, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, `part=pause-settings&lang=${lang}`);
      const value = async (): Promise<unknown> => JSON.parse((await page.getByTestId("value").textContent()) ?? "null");
      await expect(page.getByRole("checkbox")).toHaveCount(4);
      await expect(page.getByTestId("workflow-settings-pause-on-failed")).toBeChecked();
      await page.getByTestId("workflow-settings-pause-on-handed-over").click();
      await expect.poll(value).toEqual(["failed", "handed-over"]);
      expect(await clipped(page)).toEqual([]);
      await shot(page, `pause-settings-${size.name}-${lang}`);
      // None left is no setting at all, not an empty list, which the server refuses.
      await page.getByTestId("workflow-settings-pause-on-failed").click();
      await page.getByTestId("workflow-settings-pause-on-handed-over").click();
      await expect.poll(value).toBeNull();
    });
  }
}

test.describe("on a touch screen", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("[TC-PDWEB-438] what is pressed is 44 px high, in the dark theme too", async ({ page }) => {
    await open(page, "part=paused&lang=ko&dark");
    for (const target of [page.getByTestId("workflow-pause-enable"), page.getByTestId("workflow-pause-run").first(), page.getByTestId("paused-row").getByRole("link")]) {
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await shot(page, "paused-dark-phone-ko");
    await open(page, "part=pause-settings&lang=ko&dark");
    expect((await page.locator("label").first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await shot(page, "pause-settings-dark-phone-ko");
  });
});
