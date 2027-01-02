import assert from "node:assert/strict";

/**
 * "Open in a new window" of a pane, pressed in the real app. What the pages do with a window of their own is
 * the web suite's; only the app shows that one opens, what it finds there, and that it ends with its page.
 */
export async function verifyPageWindow(application, page) {
  await page.goto(`${new URL(page.url()).origin}/terminals`);
  await page.locator('html[data-hydrated="true"]').waitFor();
  const pane = page.locator('[data-pdmux-cell="0"]').first();
  await pane.locator(".xterm-rows").waitFor({ timeout: 60_000 });
  const opening = application.waitForEvent("window", { timeout: 30_000 });
  await pane.getByTestId("pane-actions").locator("button").last().click();
  await page.locator("[data-pdmux-detach]").click();
  const opened = await opening;
  await opened.locator(".xterm-rows").waitFor({ timeout: 60_000 });
  const found = await opened.evaluate(() => ({ path: location.pathname, app: Object.keys(window.pdmuxDesktop).sort(), preferences: Object.keys(window.pdmuxDesktop.preferences) }));
  assert.deepEqual(found, { path: "/terminal", app: ["isDesktop", "platform", "preferences"], preferences: ["read"] }, "[TC-PDDESKTOP-109] a page's window finds the terminal settings and nothing else of the app");
  assert.ok((await opened.evaluate(() => window.pdmuxDesktop.preferences.read())).fontSize > 0, "[TC-PDDESKTOP-109] the main process answers it");
  const windows = application.windows().length;
  for (const path of ["/hosts", "/api/hosts"]) await opened.evaluate(path => void window.open(path, "_blank", "noopener"), path);
  await opened.waitForTimeout(1_000);
  assert.equal(application.windows().length, windows, "[TC-PDDESKTOP-109] nothing else of the app gets a window");
  const closed = opened.waitForEvent("close", { timeout: 30_000 });
  // The document can be gone before the click is answered.
  await opened.evaluate(() => { const link = document.createElement("a"); link.href = "/hosts"; document.body.append(link); link.click(); }).catch(() => undefined);
  await closed;
  await page.waitForURL(url => url.pathname === "/hosts", { timeout: 30_000 });
  await page.getByTestId("hosts-panel").waitFor();
  console.log(JSON.stringify({ stage: "desktop-page-window", result: "passed" }));
}
