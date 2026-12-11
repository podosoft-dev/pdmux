import { readFile } from "node:fs/promises";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { openSidebar } from "../helpers/shell";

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

    // Seven templates; the blank one opens in the editor.
    await page.getByTestId("workflow-new").click();
    const gallery = page.getByTestId("workflow-gallery");
    await expect(gallery.getByTestId("workflow-template")).toHaveCount(7);
    expect(await gallery.getByTestId("workflow-template").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-template")))).toEqual([
      "blank",
      "githubIssues",
      "jiraIssues",
      "issueToSession",
      "alertInvestigation",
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
    await expect(row.getByTestId("workflow-row-24h")).toHaveText("0 succeeded · 0 failed");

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
    await expect(row.getByTestId("workflow-row-24h")).toHaveText("1 succeeded · 0 failed");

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
