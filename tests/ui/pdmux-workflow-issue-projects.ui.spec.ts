import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";

/**
 * The list of repositories of an `issue.find`, saved by the real server and read back from it: what the editor writes is what
 * the API keeps, and what the API refuses the editor does not offer to save.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive. The workflow is never started, so no
 * tracker is asked.
 */
const copy = english.workflows;

interface Made { id: string; stored: () => Promise<Record<string, unknown> | undefined> }

async function make(request: APIRequestContext, connection: string, stamp: string): Promise<Made> {
  const created = await request.post("/api/workflows", {
    data: {
      definition: {
        schema: "pdmux.workflow/v1", name: `projects-${stamp}`, inputs: [],
        nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "find", type: "issue.find", config: { connection, project: "octo/app", labels: ["ready"] }, position: { x: 0, y: 110 } }],
        edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
      },
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  return {
    id,
    stored: async () => {
      const view = (await (await request.get(`/api/workflows/${id}`)).json()) as { workflow?: { definition?: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
      return view.workflow?.definition?.nodes.find((node) => node.id === "find")?.config;
    },
  };
}

async function open(page: Page, id: string): Promise<Locator> {
  await ready(page, `/workflows/${id}`);
  await page.locator('[data-testid="workflow-node"][data-node-type="issue.find"]').click();
  const panel = page.getByTestId("workflow-node-panel");
  await expect(panel).toBeVisible();
  return panel;
}

async function save(page: Page, id: string): Promise<void> {
  await page.getByTestId("workflow-node-panel-apply").click();
  await expect(page.getByTestId("workflow-node-panel")).toBeHidden();
  const sent = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes(`/api/workflows/${id}`));
  await page.getByTestId("workflow-save").click();
  expect((await sent).ok()).toBe(true);
}

test.use({ viewport: { width: 1280, height: 900 } });

test("[TC-PDWEB-575] repositories that are added, changed, switched off and removed are what the server keeps", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
  test.setTimeout(120_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const stamp = Date.now().toString(36);
  const connection = `gh-${stamp}`;
  let connectionId = "";
  let made: Made | null = null;
  try {
    const connected = await request.post("/api/http-connections", { data: { name: connection, baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], internal: false, kind: "github" } });
    expect(connected.ok(), await connected.text()).toBe(true);
    connectionId = ((await connected.json()) as { id: string }).id;
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    made = await make(request, connection, stamp);
    await page.context().addCookies([{ name: "locale", value: "en", url: baseURL }]);
    await mockAppearance(page, { theme: "light", locale: "en" });

    let panel = await open(page, made.id);
    const row = (project: string): Locator => panel.locator(`[data-testid="workflow-project-row"][data-project="${project}"]`);
    await panel.getByTestId("workflow-projects-several").click();
    await row("octo/app").getByTestId("workflow-project-open").click();
    await panel.getByTestId("workflow-project-check").fill("make test");
    for (const name of ["octo/site", "octo/old"]) {
      await panel.getByTestId("workflow-project-add").click();
      await expect(panel.getByTestId("workflow-project-name-box")).toBeFocused();
      await page.keyboard.type(name);
    }
    await row("octo/old").getByRole("switch").click();
    await save(page, made.id);
    await expect.poll(made.stored).toEqual({ connection, labels: ["ready"], projects: [{ project: "octo/app", base: "main", check: "make test" }, { project: "octo/site", base: "main" }, { project: "octo/old", base: "main", enabled: false }] });

    // Loaded again from the server: the same rows, and what is changed now is kept as well.
    panel = await open(page, made.id);
    await expect(panel.getByTestId("workflow-project-row")).toHaveCount(3);
    await expect(row("octo/old").getByRole("switch")).not.toBeChecked();
    await expect(row("octo/app").getByTestId("workflow-project-lands")).toHaveText(copy.issueProjects.landsBase.replace("{branch}", "main"));
    await row("octo/old").getByTestId("workflow-project-open").click();
    await panel.getByTestId("workflow-project-remove").click();
    await row("octo/app").getByTestId("workflow-project-open").click();
    await panel.getByTestId("workflow-project-land").click();
    await page.getByRole("option", { name: copy.issueProjects.landPr, exact: true }).click();
    await panel.getByTestId("workflow-project-base").fill("dev");
    await page.screenshot({ path: test.info().outputPath("projects-1280-en.png") });
    await save(page, made.id);
    const kept = { connection, labels: ["ready"], projects: [{ project: "octo/app", base: "dev", check: "make test", land: "pr" }, { project: "octo/site", base: "main" }] };
    await expect.poll(made.stored).toEqual(kept);

    // The second name of one repository is refused by both: the page offers no save, and the server takes none.
    panel = await open(page, made.id);
    await panel.getByTestId("workflow-project-add").click();
    await page.keyboard.type("OCTO/site");
    await expect(panel.getByTestId("workflow-project-problem")).toHaveText(copy.issues.ISSUE_PROJECT_DUPLICATE);
    await expect(page.getByTestId("workflow-save")).toBeDisabled();
    const { workflow } = (await (await request.get(`/api/workflows/${made.id}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
    const twice = { ...workflow.definition, nodes: workflow.definition.nodes.map((node) => (node.id === "find" ? { ...node, config: { ...kept, projects: [...kept.projects, { project: "OCTO/site", base: "main" }] } } : node)) };
    const refused = await request.put(`/api/workflows/${made.id}`, { data: { definition: twice } });
    expect(refused.status()).toBe(400);
    expect(await refused.text()).toContain("ISSUE_PROJECT_DUPLICATE");
    await expect.poll(made.stored).toEqual(kept);
  } finally {
    if (made) await request.delete(`/api/workflows/${made.id}`);
    if (connectionId) await request.delete(`/api/http-connections/${connectionId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
