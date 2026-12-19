import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";

/**
 * The editor's two conditions of `issue.find` that its tracker's own search may not take: the labels an issue must not have
 * and "only members' issues". They sit beside the labels and the author, are kept by a save, and a Jira connection is not
 * offered the second.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive. The workflow is never started, so no
 * tracker is asked.
 */

const CATALOGS = { en: english.workflows, ko: korean.workflows } as const;
type Language = keyof typeof CATALOGS;

async function makeConnection(request: APIRequestContext, name: string, kind: "github" | "jira"): Promise<string> {
  const data = kind === "github"
    ? { name, baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], internal: false, kind }
    : { name, baseUrl: "https://tracker.example.com", methods: ["GET", "POST", "PUT"], headers: [], internal: false, kind, deployment: "cloud" };
  const created = await request.post("/api/http-connections", { data });
  expect(created.ok(), await created.text()).toBe(true);
  return ((await created.json()) as { id: string }).id;
}

const field = (page: Page, name: string): Locator => page.locator(`[data-testid="workflow-field"][data-field="${name}"]`);

async function speak(page: Page, language: Language, baseURL: string | undefined): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: language, url: baseURL }]);
  await mockAppearance(page, { theme: "light", locale: language });
}

async function editing(page: Page, request: APIRequestContext, baseURL: string | undefined, width: 1280 | 390): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const stamp = `${width}-${Date.now().toString(36)}`;
  const [github, jira] = [`gh-${stamp}`, `jira-${stamp}`];
  const connections: string[] = [];
  let workflowId = "";
  const stored = async (): Promise<Record<string, unknown> | undefined> => {
    const view = (await (await request.get(`/api/workflows/${workflowId}`)).json()) as { workflow?: { definition?: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
    return view.workflow?.definition?.nodes.find((node) => node.id === "find")?.config;
  };
  const open = async (language: Language): Promise<void> => {
    await speak(page, language, baseURL);
    await ready(page, `/workflows/${workflowId}`);
    await page.locator('[data-testid="workflow-node"][data-node-type="issue.find"]').click();
    await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  };
  const save = async (): Promise<void> => {
    await page.getByTestId("workflow-node-panel-apply").click();
    await expect(page.getByTestId("workflow-node-panel")).toBeHidden();
    const sent = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes(`/api/workflows/${workflowId}`));
    await page.getByTestId("workflow-save").click();
    expect((await sent).ok()).toBe(true);
  };
  const connect = async (name: string): Promise<void> => {
    await page.getByTestId("workflow-field-connection").click();
    await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
    await expect(page.getByTestId("workflow-field-connection")).toContainText(name);
  };
  const withoutLabels = field(page, "withoutLabels").locator("input");
  const members = field(page, "fromMembers").getByRole("switch");
  const config = { connection: github, project: "octo/repo", labels: ["ready"] };
  try {
    connections.push(await makeConnection(request, github, "github"), await makeConnection(request, jira, "jira"));
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", {
      data: {
        definition: {
          schema: "pdmux.workflow/v1", name: `conditions-${stamp}`, inputs: [],
          nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "find", type: "issue.find", config, position: { x: 0, y: 110 } }],
          edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
        },
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    workflowId = ((await created.json()) as { id: string }).id;

    await open("ko");
    const copy = CATALOGS.ko;
    await expect(field(page, "withoutLabels").locator("label")).toHaveText(copy.fields.withoutLabels);
    await expect(field(page, "fromMembers").locator("label")).toHaveText(copy.fields.fromMembers);
    await expect(members).not.toBeChecked();

    // A label that is asked for cannot be left out too, and the field says why.
    await withoutLabels.fill("hold, READY");
    await withoutLabels.press("Tab");
    await expect(field(page, "withoutLabels").getByTestId("workflow-field-problem")).toHaveText(copy.issues.ISSUE_LABELS_CONTRADICT);
    await withoutLabels.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`conditions-problem-${width}-ko.png`) });
    await withoutLabels.fill("hold, On Hold");
    await withoutLabels.press("Tab");
    await expect(field(page, "withoutLabels").getByTestId("workflow-field-problem")).toHaveCount(0);
    await members.click();
    await expect(members).toBeChecked();
    await field(page, "fromMembers").scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`conditions-github-${width}-ko.png`) });

    // Measured: each sits under the field it belongs to, starts on the same line and stays inside the panel and the screen.
    const boxes = await Promise.all(["labels", "withoutLabels", "author", "fromMembers"].map(async (name) => (await field(page, name).boundingBox())!));
    const panel = (await page.getByTestId("workflow-node-panel").boundingBox())!;
    for (const [index, box] of boxes.entries()) {
      expect(Math.abs(box.x - boxes[0]!.x)).toBeLessThanOrEqual(1);
      expect(box.x + box.width).toBeLessThanOrEqual(Math.min(panel.x + panel.width, width) + 1);
      if (index > 0) expect(box.y).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height);
    }
    for (const name of ["withoutLabels", "fromMembers"]) {
      const fits = await field(page, name).evaluate((element) => [element, ...element.querySelectorAll("p, label")].every((each) => each.scrollWidth <= each.clientWidth + 1));
      expect(fits, `${name} runs out of its box`).toBe(true);
    }
    if (width === 390) expect((await withoutLabels.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await save();
    await expect.poll(stored).toEqual({ ...config, withoutLabels: ["hold", "On Hold"], fromMembers: true });

    // Opened again, in the other language: both are as they were saved.
    await open("en");
    await expect(field(page, "withoutLabels").locator("label")).toHaveText(CATALOGS.en.fields.withoutLabels);
    await expect(field(page, "fromMembers").locator("label")).toHaveText(CATALOGS.en.fields.fromMembers);
    await expect(withoutLabels).toHaveValue("hold, On Hold");
    await expect(members).toBeChecked();
    await field(page, "fromMembers").scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`conditions-github-${width}-en.png`) });

    // Jira does not know who is a member: the switch goes, with what it was set to, and the labels stay.
    await connect(jira);
    await expect(field(page, "fromMembers")).toHaveCount(0);
    await expect(withoutLabels).toHaveValue("hold, On Hold");
    await field(page, "author").scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`conditions-jira-${width}-en.png`) });
    await connect(github);
    await expect(members).not.toBeChecked();
    await connect(jira);
    await save();
    await expect.poll(stored).toEqual({ ...config, connection: jira, withoutLabels: ["hold", "On Hold"] });
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    for (const id of connections) await request.delete(`/api/http-connections/${id}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

test.describe("at 1280", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("[TC-PDAUTO-442] the labels to leave out and the members' switch are kept by a save, and Jira is not offered the switch", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(120_000);
    await editing(page, request, baseURL, 1280);
  });
});

const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;

test.describe("on a phone, at 390", () => {
  test.use({ ...iphone, viewport: { width: 390, height: 844 } });

  test("[TC-PDAUTO-442] on a phone the two conditions are read, set and saved the same way", { tag: "@exclusive" }, async ({ page, request, baseURL }) => {
    test.setTimeout(120_000);
    await editing(page, request, baseURL, 390);
  });
});
