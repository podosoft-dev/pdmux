import { expect, test, type Page } from "@playwright/test";
import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json" with { type: "json" };
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import type { DrainView } from "../../src/lib/workflows/types";
import { clipped, shot } from "./looks";

const OFF: DrainView = { state: "off", since: null, by: null, running: 0, cleanups: 0, waitingForPerson: 0, queued: 0, standing: 0, workflowsOff: false };
const ON = { since: "2026-12-16T03:00:00Z", by: "Bartholomew Featherstonehaugh-Cholmondeley" };
const VIEWS = {
  off: { ...OFF, running: 2 },
  disabled: { ...OFF, workflowsOff: true },
  draining: { ...OFF, ...ON, state: "draining", running: 12, cleanups: 3, waitingForPerson: 4, queued: 1280, standing: 2 },
  ready: { ...OFF, ...ON, state: "ready", waitingForPerson: 4, queued: 7 },
  // Switched off while runs were under way, and after the last one had ended.
  stuck: { ...OFF, ...ON, state: "draining", running: 2, queued: 7, workflowsOff: true },
  stopped: { ...OFF, ...ON, state: "ready", queued: 7, workflowsOff: true },
} satisfies Record<string, DrainView>;
type Copy = (typeof en)["workflows"]["drain"];
/** The chip and the sentence beside it. */
const SAYS: Record<keyof typeof VIEWS, (copy: Copy) => [string, string]> = {
  off: (copy) => [copy.state.off, copy.says.off],
  disabled: (copy) => [copy.state.off, copy.says.workflowsOff],
  draining: (copy) => [copy.state.draining, copy.says.draining],
  ready: (copy) => [copy.state.ready, copy.says.ready],
  stuck: (copy) => [copy.state.stopped, copy.workflowsOff],
  stopped: (copy) => [copy.state.stopped, copy.says.stopped],
};
const copies: Record<"en" | "ko", Copy> = { en: en.workflows.drain, ko: ko.workflows.drain };

/** The server: it answers `state.view`, and keeps what was put. */
async function open(page: Page, query: string, state: { view: DrainView; refuse?: boolean; down?: boolean; puts?: unknown[]; reads?: number }, part = "drain"): Promise<void> {
  await page.route("**/api/workflows/drain", async (route) => {
    const request = route.request();
    if (request.method() === "GET") state.reads = (state.reads ?? 0) + 1;
    if (state.down) return route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE", message: "x" } } });
    if (state.refuse && request.method() === "PUT") return route.fulfill({ status: 403, json: { error: { code: "ADMIN_REQUIRED", message: "x" } } });
    if (request.method() === "PUT") {
      const body = request.postDataJSON() as { draining: boolean };
      state.puts?.push(body);
      state.view = body.draining ? { ...VIEWS.draining, standing: 0, workflowsOff: false } : OFF;
    }
    return route.fulfill({ json: { drain: state.view } });
  });
  await page.goto(`/?part=${part}&${query}`);
}

for (const width of [1440, 768, 390, 320]) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDAUTO-526] each state says what runs, what waits and what it is ready for, ${width} ${lang}`, async ({ page }) => {
      const copy = copies[lang];
      await page.setViewportSize({ width, height: 800 });
      for (const [name, view] of Object.entries(VIEWS) as [keyof typeof VIEWS, DrainView][]) {
        for (const dark of width === 390 || width === 1440 ? ["", "&dark"] : [""]) {
          await page.unrouteAll();
          await open(page, `lang=${lang}${dark}`, { view });
          for (const text of SAYS[name](copy)) await expect(page.getByTestId("workflow-drain-state")).toContainText(text);
          // What is not held back is said where somebody decides to upgrade.
          await expect(page.getByTestId("workflow-drain-not-held")).toHaveCount(view.state === "off" ? 0 : 1);
          await expect(page.getByTestId("workflow-drain-switch")).toHaveAttribute("aria-checked", String(view.state !== "off"));
          const shown = await page.locator("[data-count]").evaluateAll((all) => Object.fromEntries(all.map((one) => [one.getAttribute("data-count"), Number(one.textContent)])));
          expect(shown).toEqual(Object.fromEntries((["running", "cleanups", "waitingForPerson", "queued"] as const).filter((key) => view[key] > 0).map((key) => [key, view[key]])));
          await expect(page.getByTestId("workflow-drain-person")).toHaveCount(view.waitingForPerson > 0 ? 1 : 0);
          await expect(page.getByTestId("workflow-drain-standing")).toHaveCount(name === "draining" ? 1 : 0);
          expect(await clipped(page)).toEqual([]);
          await shot(page, `drain-${name}-${width}-${lang}${dark ? "-dark" : ""}`);
        }
      }
    });
  }
}

test("[TC-PDAUTO-527] the switch sends what it was turned to, the page follows until ready, and a refusal leaves the switch where it was", async ({ page }) => {
  const state: { view: DrainView; refuse?: boolean; puts: unknown[] } = { view: OFF, puts: [] };
  await page.clock.install();
  await open(page, "lang=en", state);
  const toggle = page.getByTestId("workflow-drain-switch");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(state.puts).toEqual([{ draining: true }]);
  await expect(page.getByTestId("workflow-drain-since")).toContainText(ON.by);
  state.view = VIEWS.ready;
  await page.clock.runFor(5_100);
  await expect(page.getByTestId("workflow-drain-state")).toContainText(en.workflows.drain.state.ready);
  // An answer asked for before the switch was turned comes after the turn's own: it is old, and draws nothing.
  let release = (): void => undefined;
  const late = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/workflows/drain", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const then = { ...VIEWS.draining };
    await late;
    return route.fulfill({ json: { drain: then } });
  }, { times: 1 });
  const asked = page.waitForRequest((request) => request.method() === "GET");
  await page.clock.runFor(5_100);
  await asked;
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  const answered = page.waitForResponse((response) => response.request().method() === "GET");
  release();
  await answered;
  await page.clock.runFor(100);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  state.refuse = true;
  await toggle.click();
  await expect(page.getByTestId("workflow-drain-problem")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(state.puts).toEqual([{ draining: true }, { draining: false }, { draining: true }]);
});

for (const width of [1440, 390]) {
  test(`[TC-PDAUTO-527] it stands under the application's switches on the admin settings page, ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    // What the other settings ask for is not there; only the drain answers.
    await page.route("**/api/**", (route) => route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE", message: "x" } } }));
    await open(page, "lang=en", { view: VIEWS.ready }, "admin-settings");
    // The page brings every module's settings, which the test server compiles on the first visit.
    await expect(page.getByRole("tab", { name: admin.settings.appFlags.tab })).toBeVisible({ timeout: 40_000 });
    await expect(page.getByTestId("workflow-drain")).toBeHidden();
    await page.getByRole("tab", { name: admin.settings.appFlags.tab }).click();
    const card = (await page.getByTestId("workflow-drain").boundingBox())!;
    const flags = (await page.locator("[data-app-flag]").last().boundingBox())!;
    expect(card.y).toBeGreaterThan(flags.y + flags.height);
    expect(await clipped(page, '[data-testid="workflow-drain"]')).toEqual([]);
    await shot(page, `drain-page-${width}-en`);
  });
}

test("[TC-PDAUTO-527] on a touch screen the switch and the help are 44px targets", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page, "lang=ko", { view: VIEWS.ready });
  for (const target of [page.getByTestId("workflow-drain-switch"), page.getByTestId("info-hint")]) {
    const box = (await target.boundingBox())!;
    // Where a finger lands: the box, or what reaches out of it.
    const reach = await target.evaluate((element) => Number.parseFloat(getComputedStyle(element, "::after").height) || 0);
    expect(Math.round(Math.max(box.height, reach))).toBeGreaterThanOrEqual(44);
  }
  await page.getByTestId("info-hint").click();
  await expect(page.getByTestId("info-hint-content")).toContainText(ko.workflows.drain.help);
  await shot(page, "drain-help-390-ko-touch");
  await context.close();
});

const ready = (page: Page) => page.getByTestId("workflow-drain-state").getByText(en.workflows.drain.state.ready, { exact: true });

test("[TC-PDWEB-544] \"Try again\" turns the switch that was refused, and readings in between do not take the refusal away", async ({ page }) => {
  const state: { view: DrainView; refuse?: boolean; puts: unknown[]; reads?: number } = { view: OFF, refuse: true, puts: [] };
  await page.clock.install();
  await open(page, "lang=en", state);
  const toggle = page.getByTestId("workflow-drain-switch");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  const problem = page.getByTestId("workflow-drain-problem");
  await expect(problem).toBeVisible();
  const before = state.reads ?? 0;
  await page.clock.runFor(15_100);
  await expect.poll(() => state.reads ?? 0).toBeGreaterThan(before);
  await expect(problem).toBeVisible();
  await shot(page, "drain-refused-1440-en");
  expect(state.puts).toEqual([]);
  state.refuse = false;
  await page.getByTestId("workflow-drain-retry").click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(state.puts).toEqual([{ draining: true }]);
  await expect(problem).toHaveCount(0);
});

for (const [width, lang, dark] of [[1440, "ko", ""], [390, "en", ""], [390, "ko", "&dark"], [320, "ko", ""]] as const) {
  test(`[TC-PDWEB-544] it never says it is ready beside a reading that failed, and says it again when one works, ${width} ${lang}${dark}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = copies[lang];
    const state: { view: DrainView; down?: boolean } = { view: VIEWS.ready };
    await page.clock.install();
    await open(page, `lang=${lang}${dark}`, state);
    const said = page.getByTestId("workflow-drain-state");
    await expect(said).toContainText(copy.says.ready);
    state.down = true;
    await page.clock.runFor(5_100);
    await expect(page.getByTestId("workflow-drain-problem")).toBeVisible();
    await expect(said).not.toContainText(copy.says.ready);
    await expect(said).toContainText(copy.state.unknown);
    await expect(said).toContainText(copy.says.unknown);
    // What was counted then is not how it is now.
    await expect(page.getByTestId("workflow-drain-counts")).toHaveCount(0);
    expect(await clipped(page)).toEqual([]);
    await shot(page, `drain-unread-${width}-${lang}${dark ? "-dark" : ""}`);
    state.down = false;
    await page.getByTestId("workflow-drain-retry").click();
    await expect(said).toContainText(copy.says.ready);
    await expect(page.getByTestId("workflow-drain-problem")).toHaveCount(0);
  });
}

test("[TC-PDWEB-544] it is not ready while workflows are switched off", async ({ page }) => {
  for (const view of [VIEWS.stuck, VIEWS.stopped, { ...VIEWS.stopped, running: 1 }]) {
    await page.unrouteAll();
    await open(page, "lang=en", { view });
    await expect(page.getByTestId("workflow-drain-state")).toContainText(en.workflows.drain.state.stopped);
    await expect(ready(page)).toHaveCount(0);
  }
});

test("[TC-PDWEB-544] a hold that another administrator switched on is seen without loading the page again", async ({ page }) => {
  const state: { view: DrainView } = { view: OFF };
  await page.clock.install();
  await open(page, "lang=en", state);
  const toggle = page.getByTestId("workflow-drain-switch");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  state.view = VIEWS.ready;
  await page.clock.runFor(15_100);
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(ready(page)).toBeVisible();
});
