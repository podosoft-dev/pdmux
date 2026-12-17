import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { expectViewportBound } from "../helpers/geometry";
import { behind, fleet } from "../helpers/host-hooks";

/**
 * The host screen's Hooks block on a touch phone (issue #65). It lives in a `.mobile.spec.ts`
 * file because only the phone projects have a coarse pointer: in a `ui` file this case was
 * skipped in every project.
 */

test("[TC-PDWEB-170] on a touch phone the copy control is 44px and the block stays inside the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fleet(page, [behind]);
  await ready(page, `/hosts/${String(behind.id)}`);
  // One command, and so one copy control, per program that has one: Claude's edited files and Codex's missing hooks.
  const copies = page.getByTestId("host-hooks-copy");
  await expect(copies).toHaveCount(2);
  for (const copy of await copies.all()) {
    await expect(copy).toBeVisible();
    const size = await copy.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { width: rect.width, height: rect.height, coarse: matchMedia("(pointer: coarse)").matches };
    });
    // A fine pointer here would make the 44px unmeasured: fail, do not skip.
    expect(size.coarse, "this project has a coarse pointer").toBe(true);
    expect(size.width).toBeGreaterThanOrEqual(44);
    expect(size.height).toBeGreaterThanOrEqual(44);
  }
  await expectViewportBound(page);
});
