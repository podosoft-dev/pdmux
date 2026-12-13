import { expect, test } from "../helpers/pdmux-test";
import { writeLayout } from "../helpers/pdmux-layout";
import { mockAppearance } from "../helpers/appearance";
import { expectControlsInside } from "../helpers/geometry";
import { PRINTED, filesHost, mockResolve, printPaths, removeFixture, textPoint } from "../helpers/file-links";

/**
 * A path a phone's terminal printed opens with a tap, in a viewer that takes the whole screen and
 * whose controls a finger can hit (44px). A tap has no hover to rest on, so the tap itself asks
 * the host and opens what it answers (contract §5). See `helpers/file-links.ts` for the mock.
 */
const shots = process.env.PDMUX_SHOT_DIR;

test("[TC-PDFILE-052] a tap on a printed path opens the full-screen viewer with 44px controls", async ({ page, request }) => {
  const host = await filesHost(request);
  test.skip(!host, "no online host with files — start an agent");
  if (!host) return;
  test.slow();
  const theme = (process.env.PDMUX_SHOT_THEME as "light" | "dark" | undefined) ?? "light";
  await mockAppearance(page, { theme, locale: "en" });
  await page.setViewportSize({ width: 390, height: 664 });
  await mockResolve(page);
  const { saved, surface } = await printPaths(page, request, host, true);
  try {
    const viewer = page.getByTestId("file-viewer");
    const point = await textPoint(surface, "src/app.ts");
    await page.touchscreen.tap(point.x, point.y);
    await expect(viewer).toBeVisible();
    await expect(viewer).toContainText("export const line96 = 96;");
    await expect(viewer.locator("[data-pdmux-blob-mark='96']")).toBeVisible();

    const box = (await viewer.boundingBox())!;
    const size = page.viewportSize()!;
    expect([Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)], "the viewer is the whole screen").toEqual([0, 0, size.width, size.height]);
    const head = page.getByTestId("file-viewer-head");
    for (const id of ["file-viewer-show-in-files", "file-viewer-download", "file-viewer-close"]) {
      const control = (await page.getByTestId(id).boundingBox())!;
      expect(Math.round(control.height), `${id} is a finger's height`).toBeGreaterThanOrEqual(44);
      expect(Math.round(control.width), `${id} is a finger's width`).toBeGreaterThanOrEqual(44);
    }
    await expectControlsInside(head, "viewer head at 390");
    if (shots) await page.screenshot({ path: `${shots}/viewer-code-390-${theme}.png` });

    // The narrowest phone: nothing runs off the side.
    await page.setViewportSize({ width: 320, height: 568 });
    await expect.poll(async () => Math.round((await viewer.boundingBox())!.width)).toBe(320);
    await expectControlsInside(head, "viewer head at 320");
    const overflow = await viewer.evaluate((el) => ({ viewer: el.scrollWidth - el.clientWidth, head: (el.querySelector("[data-testid='file-viewer-head']") as HTMLElement).scrollWidth - (el.querySelector("[data-testid='file-viewer-head']") as HTMLElement).clientWidth }));
    expect(overflow, "no sideways overflow at 320").toEqual({ viewer: 0, head: 0 });
    if (shots) await page.screenshot({ path: `${shots}/viewer-code-320-${theme}.png` });

    await page.getByTestId("file-viewer-close").tap();
    await expect(viewer).toBeHidden();

    // A tap beside the paths opens nothing.
    const beside = await textPoint(surface, PRINTED.missing);
    await page.touchscreen.tap(beside.x, beside.y);
    await page.waitForTimeout(800);
    await expect(viewer).toBeHidden();
  } finally {
    await writeLayout(request, saved);
    await removeFixture(page, host.id);
  }
});
