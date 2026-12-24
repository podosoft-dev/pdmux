import { readFile } from "node:fs/promises";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openSidebar } from "../helpers/shell";
import { inAnyLanguage, text } from "../helpers/catalogue";

/**
 * The workflow list: reached from the shell menu, a new workflow comes from the template
 * gallery, and every row action does what it says — against the API, not only on screen.
 *
 * The workflow is the blank template (a manual trigger and nothing else), so its run
 * touches no host and no terminal.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test
 * turns it on and puts back what it found.
 */

type WorkflowDetail = { id: string; name: string; enabled: boolean; definition: Record<string, unknown> };

async function detail(request: APIRequestContext, id: string): Promise<WorkflowDetail | null> {
  const response = await request.get(`/api/workflows/${id}`);
  if (response.status() === 404) return null;
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { workflow: WorkflowDetail }).workflow;
}

test("[TC-PDFLOW-013] the list makes a workflow from a template, and runs, switches, exports, duplicates and deletes it", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const made: string[] = [];
  const name = `list-${Date.now()}`;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);

    // The entry is the column's menu.
    await ready(page, "/terminals");
    await openSidebar(page);
    await page.getByTestId("shell-nav-workflows").click();
    await expect(page).toHaveURL(/\/workflows$/);
    await expect(page.getByTestId("workflows-title")).toBeVisible();
    await expect(page.getByTestId("workflows-disabled")).toHaveCount(0);

    // The blank template opens in the editor.
    await page.getByTestId("workflow-new").click();
    const gallery = page.getByTestId("workflow-gallery");
    await expect(gallery.getByTestId("workflow-template")).toHaveCount(11);
    expect(await gallery.getByTestId("workflow-template").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-template")))).toEqual([
      "blank",
      "issueEndToEnd",
      "issueDelivery",
      "release",
      "githubIssues",
      "jiraIssues",
      "issueToSession",
      "alertInvestigation",
      "chooseHost",
      "scheduledCheck",
      "approveThenCommand",
    ]);
    await gallery.locator('[data-template="blank"]').click();
    await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}$/);
    const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    made.push(id);
    await expect(page.getByTestId("workflow-node")).toHaveCount(1);

    // A unique name, so this run's row is found among others.
    const created = await detail(request, id);
    expect(created).not.toBeNull();
    const renamed = await request.put(`/api/workflows/${id}`, { data: { definition: { ...created!.definition, name } } });
    expect(renamed.ok(), await renamed.text()).toBe(true);

    await ready(page, "/workflows");
    const row = page.locator("tr").filter({ has: page.locator(`[data-testid="workflow-row-name"][data-workflow-id="${id}"]`) });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Manual start");
    // One count column, the period's: nothing ended yet, and no zeros are counted.
    await expect(row.getByTestId("workflow-row-24h")).toHaveCount(0);
    await expect(row.getByTestId("workflow-row-7d")).toHaveText(text("en", "workflows.outcomes.noEnded"));

    // The table is laid out, inside the page.
    const layout = await page.evaluate(() => {
      const table = document.querySelector('[data-testid="workflows-table"]')!.getBoundingClientRect();
      return { width: table.width, height: table.height, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth };
    });
    expect(layout.width).toBeGreaterThan(400);
    expect(layout.height).toBeGreaterThan(80);
    expect(layout.scroll).toBeLessThanOrEqual(layout.client);

    // The switch turns it off and on again, on the server.
    const enabled = row.getByTestId("workflow-row-enabled");
    await expect(enabled).toHaveAttribute("aria-checked", "true");
    await enabled.click();
    await expect.poll(async () => (await detail(request, id))?.enabled).toBe(false);
    await expect(enabled).toHaveAttribute("aria-checked", "false");
    await enabled.click();
    await expect.poll(async () => (await detail(request, id))?.enabled).toBe(true);

    // Run: the dialog starts one, and the row shows it.
    await row.getByTestId("workflow-row-actions").click();
    await page.getByTestId("workflow-action-run").click();
    await page.getByTestId("workflow-run-submit").click();
    await expect(page.getByTestId("workflow-run-dialog")).toBeHidden();
    await expect
      .poll(async () => {
        const runs = (await (await request.get(`/api/workflows/runs?workflowId=${id}`)).json()) as { runs: { status: string }[] };
        return runs.runs[0]?.status ?? "none";
      }, { timeout: 30_000 })
      .toBe("succeeded");
    await ready(page, "/workflows");
    await expect(row.getByTestId("workflow-run-status")).toHaveAttribute("data-status", "succeeded");
    await expect(row.getByTestId("workflow-row-7d")).toContainText(text("en", "workflows.outcomes.item", { count: 1, status: text("en", "workflows.status.succeeded") }));
    await expect(row.getByTestId("workflow-row-7d")).not.toContainText(text("en", "workflows.status.failed"));

    // Export downloads the definition.
    await row.getByTestId("workflow-row-actions").click();
    const downloading = page.waitForEvent("download");
    await page.getByTestId("workflow-action-export").click();
    const download = await downloading;
    const exported = JSON.parse(await readFile((await download.path())!, "utf8")) as { name: string; nodes: unknown[] };
    expect(exported.name).toBe(name);
    expect(exported.nodes).toHaveLength(1);

    // Duplicate makes a second workflow with the same graph.
    await row.getByTestId("workflow-row-actions").click();
    await page.getByTestId("workflow-action-duplicate").click();
    const copy = page.getByTestId("workflow-row-name").filter({ hasText: `${name} (copy)` });
    await expect(copy).toHaveCount(1);
    const copyId = (await copy.getAttribute("data-workflow-id")) ?? "";
    made.push(copyId);
    expect((await detail(request, copyId))?.definition.nodes).toEqual(created!.definition.nodes);

    // Delete asks for the name first.
    await row.getByTestId("workflow-row-actions").click();
    await page.getByTestId("workflow-action-delete").click();
    const confirm = page.getByTestId("workflow-delete-confirm");
    await expect(confirm).toBeDisabled();
    await page.getByTestId("workflow-delete-input").fill(name);
    await confirm.click();
    await expect(row).toHaveCount(0);
    expect(await detail(request, id)).toBeNull();
  } finally {
    for (const id of made) await request.delete(`/api/workflows/${id}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});

test.describe("[TC-PDWEB-088] the workflows stay listed beside the editor and a run", () => {
  const summary = (id: string, name: string, enabled: boolean, status: string | null) => ({
    id,
    name,
    description: null,
    enabled,
    triggerType: "trigger.manual",
    currentVersion: 1,
    ownerId: "o",
    ownerName: "e2e",
    lastRun: status ? { id: `${id}-run`, status, createdAt: new Date().toISOString() } : null,
    updatedAt: new Date().toISOString(),
  });

  test("a 232px column of names and last-run states, the open one selected; gone below 1200px", async ({ page, request }) => {
    // Unique and as long as a real name: a millisecond stamp made the name 22 characters.
    const name = `e-col-${Date.now().toString(36).slice(-5)}`;
    const created = await request.post("/api/workflows", {
      data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
    });
    expect(created.status(), await created.text()).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    try {
      const list = [
        summary(id, name, true, null),
        summary("00000000-0000-4000-8000-00000000f001", "a-waiting", true, "needs-attention"),
        summary("00000000-0000-4000-8000-00000000f002", "b-running", true, "running"),
        summary("00000000-0000-4000-8000-00000000f003", "c-done", true, "succeeded"),
        summary("00000000-0000-4000-8000-00000000f004", "d-off", false, "failed"),
      ];
      await page.route("**/api/workflows", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { workflows: list } }) : route.fallback()));
      await page.setViewportSize({ width: 1440, height: 900 });
      await ready(page, `/workflows/${id}`);
      // The column folds with the account's saved list setting, which another spec may have left
      // folded: open it from the header first.
      const toggle = page.getByTestId("workflow-list-toggle");
      await expect(async () => {
        if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "true", { timeout: 1000 });
      }).toPass({ timeout: 10_000 });
      const column = page.getByTestId("workflow-list-column");
      await expect(column.locator("[data-pdmux-workflow]")).toHaveCount(5);
      await page.screenshot({ path: test.info().outputPath("editor-column.png") });
      const probe = await page.evaluate(() => {
        const column = document.querySelector("[data-testid='workflow-list-column']")!;
        const editor = document.querySelector("[data-testid='workflow-editor-page']")!;
        const rows = [...column.querySelectorAll<HTMLElement>("[data-pdmux-workflow]")];
        return {
          width: Math.round(column.getBoundingClientRect().width),
          gap: Math.round(editor.getBoundingClientRect().left - column.getBoundingClientRect().right),
          selected: rows.filter((row) => row.dataset.selected === "true").map((row) => row.textContent?.trim().split(/\s/)[0]),
          states: rows.map((row) => row.querySelector("[data-pdmux-workflow-state]")?.getAttribute("data-pdmux-workflow-state")),
          heights: [...new Set(rows.map((row) => Math.round(row.getBoundingClientRect().height)))],
          cut: rows.some((row) => {
            const name = row.querySelector<HTMLElement>("span")!;
            return name.scrollWidth > name.clientWidth + 0.5;
          }),
        };
      });
      expect(probe.width).toBe(232);
      expect(probe.gap).toBe(0);
      expect(probe.selected).toEqual([name]);
      expect(probe.states).toEqual(["needs-attention", "running", "succeeded", "off", "never"]);
      // A workflow that never ran says so in words, not a bare "Never" (2026-12 review, c).
      await expect(column.locator("[data-pdmux-workflow-state='never']")).toHaveText(inAnyLanguage((language) => text(language, "workflows.listColumn.noRuns"), { exact: true }));
      expect(probe.heights).toEqual([30]);
      expect(probe.cut).toBe(false);

      // A row leads to that workflow; the column stays.
      await page.setViewportSize({ width: 1100, height: 800 });
      await expect(column).toBeHidden();
    } finally {
      await request.delete(`/api/workflows/${id}`);
    }
  });
});
