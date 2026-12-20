import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

const at = "2026-12-16T03:00:00Z";
const LONG = "Deploy the customer portal to production after the nightly build has passed on every host of the fleet";
const REASONS = [
  { code: "OWNER_LIMIT", limit: 5, open: 5 },
  { code: "WORKFLOW_LIMIT", limit: 2, open: 2 },
  { code: "WORKFLOWS_OFF" },
  { code: "DRAINING" },
] as const;
const run = (id: string, extra: Record<string, unknown> = {}) => ({
  id, workflowId: "w1", workflowName: LONG, version: 3, revision: 4, status: "queued", trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", startedByName: "Owner",
  createdAt: at, startedAt: null, finishedAt: null, inputs: {}, steps: [], definition: null, changes: [], held: false, ...extra,
});
const judge = { id: "s-judge", nodeId: "judge", nodeType: "agent.judge", status: "needs-attention", attempt: 0, branch: null, code: "EXEC_RESULT_MISSING", message: "The answer never came", hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, finishedAt: null,
  output: { votes: [{ choice: "ready", reason: "Every step has a test." }], costUsd: 0.008, unanswered: { question: 2, costUsd: null, durationMs: null } } };
const lang = (name: string) => (name.startsWith("ko") ? ko : en);

async function runPage(page: Page, query: string, view: Record<string, unknown>): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: view, definition: null, programs: [], connections: [], hosts: [], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path === "/api/workflows") return route.fulfill({ json: { workflows: [] } });
    return route.fulfill({ json: { run: view } });
  });
  await page.goto(`/?part=run-page&${query}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
}

const sentence = (name: string, reason: (typeof REASONS)[number]): string => {
  const copy = lang(name).workflows.queueReason;
  if (reason.code === "WORKFLOWS_OFF") return copy.workflowsOff;
  if (reason.code === "DRAINING") return copy.draining;
  return (reason.code === "OWNER_LIMIT" ? copy.ownerLimit : copy.workflowLimit).replace("{limit}", String(reason.limit)).replace("{open}", String(reason.open));
};

for (const size of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const) {
  for (const l of ["en", "ko"] as const) {
    for (const reason of REASONS) {
      test(`[TC-PDAUTO-278] a queued run page says why it waits (${reason.code}), ${size.name} ${l}`, async ({ page }) => {
        await page.setViewportSize(size);
        await runPage(page, `lang=${l}`, run("run-1", { queueReason: reason, steps: [judge] }));
        const said = page.getByTestId("workflow-run-queue-reason");
        await expect(said).toHaveText(sentence(l, reason));
        await expect(said).not.toContainText(reason.code);
        const box = (await said.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
        expect(box.height).toBeGreaterThan(12);
        expect(await said.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        expect(await clipped(page, '[data-testid="workflow-run-queue-reason"]')).toEqual([]);
        await shot(page, `queue-reason-run-${reason.code.toLowerCase()}-${size.name}-${l}`);
      });
    }
  }

  test(`[TC-PDAUTO-278] the judge's unanswered question and a queued reason do not collide, ${size.name}`, async ({ page }) => {
    await page.setViewportSize(size);
    await runPage(page, "lang=en", run("run-1", { status: "needs-attention", startedAt: at, steps: [judge] }));
    // The card above says that no answer came; which question it was is in the step, opened from its own line.
    await page.getByTestId("workflow-timeline-entry").click();
    const line = page.getByTestId("workflow-timeline-open").getByText(en.workflows.runView.judge.unanswered.replace("{question}", "2"));
    await expect(line).toBeVisible();
    const box = (await line.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
    // Said once, as a sentence: the raw key is not also listed among the output.
    await expect(page.getByText(/"question":2/)).toHaveCount(0);
    expect(await clipped(page, '[data-testid="workflow-judge-votes"]')).toEqual([]);
    await shot(page, `unanswered-run-${size.name}`);
  });

  test(`[TC-PDAUTO-278] the run list gives each queued run its sentence under its status, ${size.name}`, async ({ page }) => {
    await page.setViewportSize(size);
    const runs = [...REASONS.map((reason, n) => run(`q${n}`, { queueReason: reason })), run("plain", { status: "running", startedAt: at })];
    await page.route("**/api/**", (route) => route.fulfill({ json: { runs, quietHidden: 0 } }));
    await page.goto("/?part=runs&lang=en");
    const said = page.getByTestId("workflow-run-queue-reason");
    await expect(said).toHaveCount(REASONS.length);
    for (const [n, reason] of REASONS.entries()) await expect(said.nth(n)).toHaveText(sentence("en", reason));
    for (let n = 0; n < REASONS.length; n++) {
      const box = (await said.nth(n).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
      expect(box.height).toBeGreaterThan(12);
    }
    expect(await clipped(page, '[data-testid="workflow-run-queue-reason"]')).toEqual([]);
    await shot(page, `queue-reason-list-${size.name}`);
  });
}
