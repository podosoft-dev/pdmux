import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";

/**
 * The files dock at the desktop app's smallest window (900×640). With rows ticked the toolbar
 * spends room on the count, the five actions and the clear button; measured before (2026-12-12,
 * Chromium 900×640, headless) the host select was left about 64px, which draws one letter and an
 * ellipsis.
 */
let saved: SavedLayout | null = null;
test.beforeEach(async ({ request }) => {
  saved = await readLayout(request);
});
test.afterEach(async ({ page, request }) => {
  await page.close();
  await writeLayout(request, saved);
});

test("[TC-PDWEB-115] the files dock keeps a usable host select at 900x640 at its narrowest", async ({ page, request }) => {
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [], zoomId: null, sidebarOpen: false, dockOpen: false, filesOpen: true, dockWidth: 260 },
  });
  await page.setViewportSize({ width: 900, height: 640 });
  await page.route(/\/api\/hosts\/[^/]+\/files\?/, (route) =>
    route.fulfill({
      json: {
        path: "",
        home: "/home/e2e",
        dropped: 0,
        truncated: false,
        error: null,
        entries: ["alpha.ts", "beta.ts", "gamma.ts"].map((name) => ({ name, dir: false, symlink: false, size: 120, modified: 1_700_000_000, mode: 0o644 })),
      },
    }),
  );
  await ready(page, "/terminals");
  const host = page.getByTestId("files-host");
  await expect(host).toBeVisible();
  await host.click();
  await page.getByRole("option").first().click();
  const row = page.locator("[data-pdmux-check]").first();
  await expect(row).toBeVisible();
  await row.click({ force: true });
  await expect(page.getByTestId("files-selection")).toBeVisible();

  const width = Math.round((await host.boundingBox())!.width);
  expect(width, `the host select is ${width}px wide`).toBeGreaterThanOrEqual(96);
  const header = page.getByTestId("files-dock").locator("header").first();
  const [h, b] = await Promise.all([header.boundingBox(), host.boundingBox()]);
  expect(b!.x + b!.width, "the select stays inside the toolbar").toBeLessThanOrEqual(h!.x + h!.width);
  if (process.env.PDMUX_SHOT_DIR) await page.screenshot({ path: `${process.env.PDMUX_SHOT_DIR}/files-dock-900x640.png` });
});
