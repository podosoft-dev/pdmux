import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { ready } from "../helpers/pdmux-hydration";
import { FULL, FULL_MOVES, ISSUES_BLOCK, pageOf } from "../../apps/web/test/workflow-issues-answers";

/** The trace request and the empty ledger go to the server. Only the populated ledger is simulated. */
function definition(): Record<string, unknown> {
  return {
    schema: "pdmux.workflow/v1",
    name: `Issue trace ${Date.now()}`,
    inputs: [],
    issues: ISSUES_BLOCK,
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "tell", type: "notify", config: { title: "{{ subject.key }}" } },
    ],
    edges: [{ id: "e", from: "start", to: "tell", when: "success" }],
  };
}

async function checkHistory(page: Page, issue: Locator, width: number): Promise<void> {
  const stage = issue.getByTestId("workflow-trace-issue-stage");
  await expect(stage).toContainText("Working");
  await expect(stage.locator("time")).toHaveAttribute("datetime", FULL.stage!.seenAt);
  const show = issue.getByTestId("workflow-trace-issue-moves");
  await show.click();
  const lines = issue.getByTestId("workflow-issue-move");
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText("Waiting");
  await expect(lines.first()).toContainText("Working");
  await expect(lines.last()).toContainText("In review");
  await show.scrollIntoViewIfNeeded();
  const bounds = await issue.evaluate((card) => {
    const panel = card.closest("aside")!;
    const stage = card.querySelector('[data-testid="workflow-trace-issue-stage"]')!.getBoundingClientRect();
    const action = card.querySelector('[data-testid="workflow-trace-issue-moves"]')!.getBoundingClientRect();
    const first = card.querySelector('[data-testid="workflow-issue-move"]')!.getBoundingClientRect();
    return {
      width: card.clientWidth, overflow: Math.max(card.scrollWidth - card.clientWidth, panel.scrollWidth - panel.clientWidth),
      height: action.height, separated: stage.bottom <= action.top && action.bottom <= first.top,
    };
  });
  expect(bounds.width).toBeGreaterThan(180);
  expect(bounds.overflow).toBeLessThanOrEqual(1);
  expect(bounds.height).toBeGreaterThanOrEqual(width < 900 ? 44 : 28);
  expect(bounds.separated).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`trace-history-${width}.png`) });
}

for (const width of [390, 1440]) {
  test.describe(`trace issue at ${width}px`, () => {
    test.use({ hasTouch: width < 900, isMobile: width < 900, viewport: { width, height: width < 900 ? 844 : 900 } });
    // The workflows switch applies to the entire stack.
    test("[TC-PDWEB-570] a trace reads only its own issue's saved stage and moves on request", { tag: "@exclusive" }, async ({ page, request }) => {
      const capabilities = await request.get("/api/account/capabilities");
      expect(capabilities.ok()).toBe(true);
      const was = ((await capabilities.json()) as { appFlags?: { workflowsEnabled?: boolean } }).appFlags?.workflowsEnabled ?? false;
      let id = "";
      try {
        expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
        const created = await request.post("/api/workflows", { data: { definition: definition() } });
        expect(created.status(), await created.text()).toBe(201);
        id = ((await created.json()) as { id: string }).id;
        await mockAppearance(page, { theme: "system", locale: width < 900 ? "ko" : "en" });
        await page.emulateMedia({ colorScheme: width < 900 ? "dark" : "light" });
        await ready(page, `/workflows/${id}`);
        if (width < 900) await page.getByTestId("workflow-more").click();
        await page.getByTestId(width < 900 ? "workflow-trace-menu" : "workflow-trace").click();
        const subject = page.getByTestId("workflow-trace-subject-text");
        const trace = page.getByTestId("workflow-trace-run-button");
        const issue = page.getByTestId("workflow-trace-issue");
        const path = `/api/workflows/${id}`;
        const calls: string[] = [];
        page.on("request", (request) => {
          const url = new URL(request.url());
          if (url.pathname.startsWith(`${path}/issues`) || url.pathname.startsWith("/api/issue-trackers") ||
            (url.pathname.startsWith(path) && request.method() !== "GET")) calls.push(`${request.method()} ${url.pathname}`);
        });

        await subject.fill("OPS-1");
        await subject.fill("OPS-100");
        await expect(issue).toHaveCount(0);
        expect(calls).toEqual([]);
        await trace.click();
        await expect(page.getByTestId("workflow-trace-path")).toBeVisible();
        await expect(issue.getByTestId("workflow-trace-issue-stage")).toBeVisible();
        await expect(issue.locator("time")).toHaveCount(0);
        const reads = [`GET ${path}/issues`, `GET ${path}/issues/moves`, `POST ${path}/trace`];
        expect([...calls].sort()).toEqual(reads);

        await page.route((url) => url.pathname === `${path}/issues` || url.pathname === `${path}/issues/moves`, (route) => {
          const url = new URL(route.request().url());
          const moves = url.searchParams.get("subject") === FULL.subject.key ? FULL_MOVES.slice(0, 2) : [];
          return route.fulfill({ json: url.pathname.endsWith("/moves") ? { moves } : pageOf([FULL], url.searchParams) });
        });
        await subject.fill(FULL.subject.key);
        await expect(issue).toHaveCount(0);
        await trace.click();
        await checkHistory(page, issue, width);
        await expect(page.getByTestId("workflow-trace-path")).toBeVisible();
        await subject.fill("OPS-13");
        await expect(issue).toHaveCount(0);
        await expect(page.getByTestId("workflow-trace-path")).toHaveCount(0);
        expect([...calls].sort()).toEqual([...reads, ...reads].sort());
      } finally {
        if (id) await request.delete(`/api/workflows/${id}`);
        expect((await request.put("/api/account/settings", { data: { workflowsEnabled: was } })).ok()).toBe(true);
      }
    });
  });
}
