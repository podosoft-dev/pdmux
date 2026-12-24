import { expect, test } from "../helpers/pdmux-test";
import { writeLayout } from "../helpers/pdmux-layout";
import { mockAppearance } from "../helpers/appearance";
import { text } from "../helpers/catalogue";
import { expectControlsInside } from "../helpers/geometry";
import { PRINTED, breakFile, clickLink, closeViewer, filesHost, fixtureDir, mockResolve, printPaths, printPathsDetached, removeFixture, shell, textPoint, underlined } from "../helpers/file-links";

/**
 * A path a terminal printed opens the file in the viewer (the file-links contract, §5 and §6).
 *
 * The shell of this worker's own session writes real files under the host's home and prints their
 * paths; the content routes read them for real. Which printed path is a file is answered by a mock
 * of the resolve route unless `PDMUX_FILE_LINKS_REAL=1` (see `helpers/file-links.ts`).
 *
 * Screenshots go to `PDMUX_SHOT_DIR` when it is set.
 */
const shots = process.env.PDMUX_SHOT_DIR;
const shot = async (page: import("@playwright/test").Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
};

test.describe.configure({ mode: "serial" });

test("[TC-PDFILE-050] a printed path opens the file at its line, and the keyboard goes back to the terminal", async ({ page, request }) => {
  const host = await filesHost(request);
  test.skip(!host, "no online host with files — start an agent");
  if (!host) return;
  test.slow();
  const theme = (process.env.PDMUX_SHOT_THEME as "light" | "dark" | undefined) ?? "light";
  await mockAppearance(page, { theme, locale: "en" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const asked = await mockResolve(page);
  const { saved, surface } = await printPaths(page, request, host);
  try {
    // The host's own shell says who the agent runs as: root reads a file whatever its mode, so the locked
    // file below would open.
    await shell(page, surface, "echo agent-uid=$(id -u)");
    test.skip(/agent-uid=0\b/.test(await surface.innerText()), "the host's agent runs as root, which can read a locked file: run it as another user");
    const viewer = page.getByTestId("file-viewer");

    // A relative path with a line: the code at that line, marked and scrolled into the middle.
    await clickLink(page, surface, "src/app.ts");
    await expect(viewer).toBeVisible();
    await expect(page.getByTestId("file-viewer-name")).toHaveText("app.ts");
    await expect(page.getByTestId("file-viewer-line")).toHaveText(text("en", "dash.files.viewer.line", { line: 96 }));
    const mark = viewer.locator("[data-pdmux-blob-mark='96']");
    await expect(mark).toBeVisible();
    await expect(viewer).toContainText("export const line96 = 96;");
    const body = page.getByTestId("file-viewer-body");
    const [markBox, bodyBox] = await Promise.all([mark.boundingBox(), viewer.locator(".pdmux-blob").boundingBox()]);
    expect(markBox!.y, "the marked line is inside the visible code").toBeGreaterThan(bodyBox!.y);
    expect(markBox!.y + markBox!.height).toBeLessThan(bodyBox!.y + bodyBox!.height);
    // Scrolled so the line sits near the middle, not merely somewhere on screen.
    const middle = bodyBox!.y + bodyBox!.height / 2;
    expect(Math.abs(markBox!.y + markBox!.height / 2 - middle), "the marked line is centred").toBeLessThan(24);

    // Size and head, 1440x900 (Chromium headless, dpr 1): min(960, 100vw-48) x min(80vh, 900).
    const box = (await viewer.boundingBox())!;
    expect(Math.round(box.width)).toBe(960);
    expect(Math.round(box.height)).toBe(720);
    const head = (await page.getByTestId("file-viewer-head").boundingBox())!;
    expect(head.height, "the head is one line").toBeLessThanOrEqual(45);
    await expectControlsInside(page.getByTestId("file-viewer-head"), "viewer head");
    expect(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the body does not overflow sideways").toBe(true);
    await shot(page, `viewer-code-1440-${theme}`);

    // Escape closes it and the keyboard is the terminal's again.
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");

    // An absolute path to Markdown opens rendered.
    await clickLink(page, surface, PRINTED.markdown);
    await expect(viewer.getByRole("heading", { name: "Linked notes" })).toBeVisible();
    await shot(page, `viewer-markdown-1440-${theme}`);
    // A second link while it is open replaces what it shows (it never stacks): close first,
    // because the scrim takes the pointer.
    await page.keyboard.press("Escape");

    // A Korean name.
    await clickLink(page, surface, PRINTED.korean);
    await expect(viewer).toContainText("plain-text-body");
    await page.keyboard.press("Escape");

    // An image, shown by the browser from the file's URL.
    await clickLink(page, surface, PRINTED.image);
    const image = viewer.getByTestId("file-preview-image");
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(24);
    await shot(page, `viewer-image-1440-${theme}`);
    await page.keyboard.press("Escape");

    // A file that became unreadable after its link was confirmed says so and offers to try again;
    // once the shell has made it readable again, Try again shows it.
    const restoreMs = 4_000;
    const lockedAt = await breakFile(page, surface, asked, PRINTED.locked, "lock", restoreMs);
    await expect(page.getByTestId("file-viewer-failed")).toBeVisible();
    await expect(page.getByTestId("file-viewer-retry")).toBeVisible();
    await shot(page, `viewer-failed-1440-${theme}`);
    await page.waitForTimeout(Math.max(0, lockedAt + restoreMs - Date.now()));
    asked.broken.delete(PRINTED.locked);
    // The shell restores the file on its own clock and one click reads it once, so a person presses Try again
    // until the file shows. Bounded: a file that is never restored still fails here.
    await expect(async () => {
      const retry = page.getByTestId("file-viewer-retry");
      if (await retry.isVisible()) await retry.click({ timeout: 1_000 });
      await expect(viewer).toContainText("secret", { timeout: 1_500 });
    }).toPass({ timeout: 10_000, intervals: [250] });
    await expect(page.getByTestId("file-viewer-failed")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // A file removed after its link was confirmed.
    await breakFile(page, surface, asked, PRINTED.gone, "remove");
    await expect(page.getByTestId("file-viewer-gone")).toBeVisible();
    await page.keyboard.press("Escape");

    // A path that is not a file is never a link: resting on it draws nothing, a click opens nothing.
    const missing = await textPoint(surface, PRINTED.missing);
    await page.mouse.move(missing.x, missing.y, { steps: 3 });
    await page.waitForTimeout(800);
    expect(await underlined(surface, PRINTED.missing)).toBe(false);
    await page.mouse.click(missing.x, missing.y);
    await page.waitForTimeout(800);
    await expect(viewer).toBeHidden();
    if (!process.env.PDMUX_FILE_LINKS_REAL) {
      expect(asked.flat()).toContain(PRINTED.missing);
      // The engine's id, never the session's name (`$N` for tmux, a guid for a native session).
      expect(asked.sessions.length).toBeGreaterThan(0);
      for (const session of asked.sessions) expect(session).toMatch(/^\$\d+$|^[0-9a-f-]{36}$/);
    }

    // "Open in Files" hands over to the files dock, which shows the file where it lives.
    await clickLink(page, surface, "src/app.ts");
    await page.getByTestId("file-viewer-show-in-files").click();
    await expect(viewer).toBeHidden();
    const dock = page.getByTestId("files-dock");
    await expect(dock).toBeVisible();
    await expect(dock).toContainText(`${fixtureDir()}`);
    await expect(dock).toContainText("export const line1 = 1;");
  } finally {
    await closeViewer(page);
    await writeLayout(request, saved);
    await removeFixture(page, host.id);
  }
});

test("[TC-PDFILE-056] a relative path with a line and the absolute path on the next row are two links, and each opens its own file", async ({ page, request }) => {
  const host = await filesHost(request);
  test.skip(!host, "no online host with files — start an agent");
  if (!host) return;
  test.slow();
  await mockAppearance(page, { theme: "light", locale: "en" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockResolve(page);
  const { saved, surface } = await printPaths(page, request, host);
  try {
    const viewer = page.getByTestId("file-viewer");
    // ⚠ Each printed row is its own link: the pointer on the first lights only the first.
    const point = await textPoint(surface, "src/app.ts");
    await page.mouse.move(point.x - 30, point.y);
    await page.mouse.move(point.x, point.y, { steps: 3 });
    await expect.poll(() => underlined(surface, "src/app.ts"), { timeout: 10_000 }).toBe(true);
    expect(await underlined(surface, PRINTED.markdown), "the second row is not part of the first row's link").toBe(false);
    await page.mouse.click(point.x, point.y);
    await expect(viewer).toBeVisible();
    await expect(page.getByTestId("file-viewer-name")).toHaveText("app.ts");
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await clickLink(page, surface, PRINTED.markdown);
    await expect(page.getByTestId("file-viewer-name")).toHaveText("README.md");
  } finally {
    await closeViewer(page);
    await writeLayout(request, saved);
    await removeFixture(page, host.id);
  }
});

test("[TC-PDFILE-051] the viewer in Korean, light and dark", async ({ page, request, baseURL }) => {
  const host = await filesHost(request);
  // The Korean sentences are asserted on every run; the screenshots are taken only when a folder is given.
  test.skip(!host, "needs a host with an agent");
  if (!host) return;
  test.slow();
  await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "" }]);
  const theme = (process.env.PDMUX_SHOT_THEME as "light" | "dark" | undefined) ?? "dark";
  await mockAppearance(page, { theme, locale: "ko" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const mock = await mockResolve(page);
  const { saved, surface } = await printPaths(page, request, host);
  try {
    await clickLink(page, surface, "src/app.ts");
    await expect(page.getByTestId("file-viewer-line")).toHaveText(text("ko", "dash.files.viewer.line", { line: 96 }));
    await shot(page, `viewer-code-1440-ko-${theme}`);
    await page.keyboard.press("Escape");
    await breakFile(page, surface, mock, PRINTED.locked, "lock");
    await expect(page.getByTestId("file-viewer-failed")).toContainText(text("ko", "dash.files.viewer.failed"));
    await shot(page, `viewer-failed-1440-ko-${theme}`);
  } finally {
    await closeViewer(page);
    await writeLayout(request, saved);
    await removeFixture(page, host.id);
  }
});

test("[TC-PDFILE-054] the detached terminal window opens a link in its own viewer, with no files dock to hand over to", async ({ page, request }) => {
  const host = await filesHost(request);
  test.skip(!host, "no online host with files — start an agent");
  if (!host) return;
  test.slow();
  const theme = (process.env.PDMUX_SHOT_THEME as "light" | "dark" | undefined) ?? "light";
  await mockAppearance(page, { theme, locale: "en" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const asked = await mockResolve(page);
  const surface = await printPathsDetached(page, host);
  try {
    const viewer = page.getByTestId("file-viewer");
    await clickLink(page, surface, "src/app.ts");
    await expect(viewer).toBeVisible();
    await expect(viewer).toContainText("export const line96 = 96;");
    await expect(viewer.locator("[data-pdmux-blob-mark='96']")).toBeVisible();
    // This window has no files dock, so the viewer offers no way to it; download and close remain.
    await expect(page.getByTestId("file-viewer-show-in-files")).toHaveCount(0);
    await expect(page.getByTestId("file-viewer-download")).toBeVisible();
    await expectControlsInside(page.getByTestId("file-viewer-head"), "detached viewer head");
    if (shots) await page.screenshot({ path: `${shots}/viewer-detached-1440-${theme}.png` });
    if (!process.env.PDMUX_FILE_LINKS_REAL) for (const session of asked.sessions) expect(session).toMatch(/^\$\d+$|^[0-9a-f-]{36}$/);

    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");
  } finally {
    await closeViewer(page);
    await removeFixture(page, host.id);
  }
});
