import { expect, test } from "@playwright/test";
import { clipped, shot } from "./looks";
import { openNode, word } from "./node-panel.fixture";
import { definition, looking, took, TOOK } from "./pick-rows.fixture";
import { openRun } from "./run-rows.fixture";

/** The switch that lets a pick open a session, at a desk and on a phone, and the run's page of one that did. */
const SIZES = [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }], ["small", { width: 320, height: 850 }]] as const;
const FIELDS = '[data-field="open"], [data-field="maxPerHost"]';

for (const [size, viewport] of SIZES) for (const lang of ["en", "ko"] as const) {
  test(`[TC-PDAUTO-764] turns opening on, says what it needs, and off again (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openNode(page, "session.pick", { look: `lang=${lang}`, config: { want: "shell" } });
    const field = panel.locator('[data-field="open"]');
    const toggle = field.getByRole("switch");
    await expect(toggle).not.toBeChecked();
    await expect(field).toContainText(word(lang, "fields/open"));
    await expect(field).toContainText(word(lang, "fieldRules/open"));
    await toggle.click();
    await expect(toggle).toBeChecked();
    const limit = panel.locator('[data-field="maxPerHost"]');
    await expect(limit).toContainText(word(lang, "issues/PICK_OPEN_NEEDS_LIMIT"));
    await field.scrollIntoViewIfNeeded();
    await shot(page, `pick-open-missing-${size}-${lang}`);
    expect(await clipped(page, FIELDS)).toEqual([]);
    await limit.locator("input").fill("2");
    await expect(limit).not.toContainText(word(lang, "issues/PICK_OPEN_NEEDS_LIMIT"));
    await shot(page, `pick-open-on-${size}-${lang}`);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
  });

  test(`[TC-PDAUTO-790] asks how long a session that a failed run left is kept, while opening is on (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const panel = await openNode(page, "session.pick", { look: `lang=${lang}`, config: { want: "shell", maxPerHost: 2 } });
    const hours = panel.locator('[data-field="closeLeftAfterHours"]');
    const toggle = panel.locator('[data-field="open"]').getByRole("switch");
    await expect(hours).toHaveCount(0);
    await toggle.click();
    await expect(hours).toContainText(word(lang, "fields/closeLeftAfterHours"));
    await expect(hours).toContainText(word(lang, "fieldRules/closeLeftAfterHours"));
    await expect(hours.locator("input")).toHaveValue("");
    await hours.locator("input").fill("48");
    await hours.scrollIntoViewIfNeeded();
    await shot(page, `pick-close-left-${size}-${lang}`);
    expect(await clipped(page, `${FIELDS}, [data-field="closeLeftAfterHours"]`)).toEqual([]);
    await toggle.click();
    await expect(hours).toHaveCount(0);
    await toggle.click();
    await expect(hours.locator("input")).toHaveValue("");
  });

  test(`[TC-PDAUTO-788] the run's page says from when on a session that was left is ended (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const detail = page.getByTestId("workflow-step-result");
    await openRun(page, `lang=${lang}`, took({ ...TOOK, sessionName: "flow-0123456789abcdef", opened: true, sessionEnd: "kept: in-use", sessionEndsAt: "2026-12-17T00:01:30.000Z", skipped: [{ hostId: "h1", hostLabel: "build-1", reason: "sessions-left", sessions: [] }] }), definition());
    if (!(await detail.isVisible())) await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
    await expect(detail).toContainText(word(lang, "runView/pick/sessionEnd/in-use"));
    await expect(detail).toContainText("2026");
    await shot(page, `pick-left-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="workflow-step-result"]')).toEqual([]);
  });

  test(`[TC-PDAUTO-764] the run's page says the run opened the session (${size}, ${lang})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const detail = page.getByTestId("workflow-step-result");
    await openRun(page, `lang=${lang}`, took({ ...TOOK, sessionName: "flow-0123456789abcdef", opened: true, sessionEnd: "kept: typed", skipped: [] }), definition());
    if (!(await detail.isVisible())) await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
    await expect(detail).toContainText(word(lang, "runView/pick/sessionEnd/typed"));
    await shot(page, `pick-opened-${size}-${lang}`);
    expect(await clipped(page, '[data-testid="workflow-step-result"]')).toEqual([]);
    await openRun(page, `lang=${lang}`, looking({ opening: { hostId: "h2", hostLabel: "build-2", name: "flow-1", at: "" }, openFailed: [{ hostId: "h1", code: "SESSION_LIMIT", at: "" }], skipped: [{ hostId: "h1", hostLabel: "build-1", reason: "open-failed", sessions: [] }] }), definition());
    if (!(await detail.isVisible())) await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
    await expect(detail).toContainText("build-2");
    await shot(page, `pick-opening-${size}-${lang}`);
  });
}
