import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The new-workflow dialog asks an issue template for its connection, repository and labels
 * before it makes it, in the same dialog: Back returns to the list and keeps nothing, an
 * answer the definition would refuse stands at its field and makes nothing, and the
 * definition made holds only the labels written.
 */

const made: string[] = [];
let flagWas = false;

async function setFlag(request: APIRequestContext, on: boolean): Promise<void> {
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: on } })).ok()).toBe(true);
}

type Listed = { connections: Array<{ kind: string; name: string }> };

/** The real connection list, cut to the rows `keep` names: the dialog then sees exactly those. */
async function onlyConnections(page: Page, keep: (row: { kind: string; name: string }) => boolean): Promise<void> {
  await page.route("**/api/http-connections", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Listed;
    await route.fulfill({ response, json: { ...body, connections: body.connections.filter(keep) } });
  });
}

async function makeConnection(request: APIRequestContext, name: string): Promise<string> {
  const created = await request.post("/api/http-connections", {
    data: { name, baseUrl: "https://tracker.example.com", methods: ["GET", "POST", "PUT"], headers: [], internal: false, kind: "jira", deployment: "cloud" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return ((await created.json()) as { id: string }).id;
}

async function openQuestions(page: Page, id: string): Promise<void> {
  await ready(page, "/workflows");
  await page.getByTestId("workflow-new").click();
  await page.locator(`[data-testid="workflow-template"][data-template="${id}"]`).click();
  await expect(page.getByTestId("workflow-template-questions")).toHaveAttribute("data-template", id);
}

/** The workflow the dialog made, by the editor's address; it is deleted after the file. */
async function madeDefinition(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}/);
  const id = /\/workflows\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  made.push(id);
  const response = await page.request.get(`/api/workflows/${id}`);
  expect(response.ok()).toBe(true);
  return JSON.stringify(await response.json());
}

test.describe("the new-workflow dialog's questions", { tag: "@exclusive" }, () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
    flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
    await setFlag(request, true);
  });

  test.afterAll(async ({ request }) => {
    for (const id of made) await request.delete(`/api/workflows/${id}`);
    await setFlag(request, flagWas);
  });

  test("[TC-PDWEB-348] an issue template opens its questions in the same dialog, and Back returns to the list keeping nothing", async ({ page }) => {
    await openQuestions(page, "githubIssues");
    const gallery = page.getByTestId("workflow-gallery");
    await expect(gallery).toHaveAttribute("data-step", "questions");
    await expect(page.getByTestId("workflow-template")).toHaveCount(0);
    // The first field has the focus.
    await expect(page.locator("[data-template-field]").first()).toBeFocused();
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await page.getByTestId("template-progress").click();
    await expect(page.getByTestId("template-progress-labels")).toBeVisible();

    await page.getByTestId("template-back").click();
    await expect(gallery).toHaveAttribute("data-step", "list");
    await expect(page.locator('[data-testid="workflow-template"][data-template="githubIssues"]')).toBeFocused();
    await page.locator('[data-testid="workflow-template"][data-template="githubIssues"]').click();
    await expect(page.locator('[data-template-field="project"]')).toHaveValue("");
    await expect(page.getByTestId("template-progress-labels")).toHaveCount(0);
    // A template that asks nothing is still made on the click.
    await page.getByTestId("template-back").click();
    await page.locator('[data-testid="workflow-template"][data-template="blank"]').click();
    expect(await madeDefinition(page)).not.toContain("issue.find");
  });

  test("[TC-PDWEB-349] a missing or malformed repository stands at its field and makes nothing; the answers make the definition", async ({ page }) => {
    await openQuestions(page, "githubIssues");
    await page.getByTestId("template-create").click();
    const problem = page.locator('[data-testid="template-problem"][data-field="project"]');
    await expect(problem).toBeVisible();
    await expect(page.locator('[data-template-field="project"]')).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator('[data-template-field="project"]')).toBeFocused();
    await expect(page).toHaveURL(/\/workflows$/);
    await page.locator('[data-template-field="project"]').fill("octo");
    await page.getByTestId("template-create").click();
    await expect(problem).toBeVisible();
    await expect(page).toHaveURL(/\/workflows$/);

    await page.locator('[data-template-field="project"]').fill("octo/app");
    await expect(problem).toHaveCount(0);
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.getByTestId("template-progress").click();
    await page.locator('[data-template-field="started"]').fill("doing");
    await page.getByTestId("template-create").click();
    const definition = await madeDefinition(page);
    expect(definition).toContain('"project":"octo/app"');
    expect(definition).toContain('"labels":["queue"]');
    expect(definition).toContain('"addLabels":["doing"]');
    expect(definition).not.toMatch(/"addLabels":\["queue"\]|"removeLabels":\["queue"\]/);
  });

  test("[TC-PDWEB-350] with no connection of the kind it says so and still makes the workflow; with one, it is chosen already", async ({ page, request }) => {
    // Whatever Jira connections this stack holds, the dialog sees none here, then only the one made below.
    await onlyConnections(page, () => false);
    await openQuestions(page, "jiraIssues");
    await expect(page.getByTestId("template-connection-none")).toBeVisible();
    await page.locator('[data-template-field="project"]').fill("OPS");
    await page.getByTestId("template-create").click();
    const definition = await madeDefinition(page);
    expect(definition).toContain('"connection":"jira"');
    expect(definition).not.toContain('"labels"');

    const connectionId = await makeConnection(request, "tracker-e2e");
    await page.unrouteAll();
    await onlyConnections(page, (row) => row.name === "tracker-e2e");
    try {
      await openQuestions(page, "jiraIssues");
      await expect(page.getByTestId("template-connection")).toHaveText("tracker-e2e");
      await expect(page.getByTestId("template-connection")).toBeFocused();
    } finally {
      await request.delete(`/api/http-connections/${connectionId}`);
    }
  });

  test("[TC-PDWEB-351] Enter in a field creates, Escape closes, and on a phone the dialog scrolls with 44px targets", async ({ page, browser }) => {
    await openQuestions(page, "issueEndToEnd");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-gallery")).toHaveCount(0);
    await openQuestions(page, "issueEndToEnd");
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await page.locator('[data-template-field="project"]').press("Enter");
    expect(await madeDefinition(page)).toContain('"repo":"github.com/octo/app"');

    const phone = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
    try {
      const small = await phone.newPage();
      await openQuestions(small, "githubIssues");
      await small.getByTestId("template-progress").click();
      const sizes = await small.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
        const body = document.querySelector('[data-testid="template-questions-body"]') as HTMLElement;
        return { create: box('[data-testid="template-create"]'), back: box('[data-testid="template-back"]'), field: box('[data-template-field="project"]'), scrolls: body.scrollHeight > body.clientHeight };
      });
      expect(sizes).toEqual({ create: expect.any(Number), back: expect.any(Number), field: expect.any(Number), scrolls: true });
      for (const height of [sizes.create, sizes.back, sizes.field]) expect(height).toBeGreaterThanOrEqual(44);
      await small.getByTestId("template-create").scrollIntoViewIfNeeded();
      await expect(small.getByTestId("template-create")).toBeInViewport();
    } finally {
      await phone.close();
    }
  });

  test("[TC-PDWEB-362] with two connections one must be chosen; a list that is refused says so and still makes the workflow", async ({ page, request }) => {
    const ids = [await makeConnection(request, "tracker-e2e-a"), await makeConnection(request, "tracker-e2e-b")];
    try {
      await onlyConnections(page, (row) => row.name.startsWith("tracker-e2e-"));
      await openQuestions(page, "jiraIssues");
      await expect(page.getByTestId("template-connection")).toBeFocused();
      await page.locator('[data-template-field="project"]').fill("OPS");
      await page.getByTestId("template-create").click();
      await expect(page.locator('[data-testid="template-problem"][data-field="connection"]')).toBeVisible();
      await expect(page.getByTestId("template-connection")).toHaveAttribute("aria-invalid", "true");
      await expect(page).toHaveURL(/\/workflows$/);
      await page.getByTestId("template-connection").click();
      await page.getByRole("option", { name: "tracker-e2e-b" }).click();
      await expect(page.locator('[data-testid="template-problem"][data-field="connection"]')).toHaveCount(0);
      await page.getByTestId("template-create").click();
      expect(await madeDefinition(page)).toContain('"connection":"tracker-e2e-b"');
    } finally {
      for (const id of ids) await request.delete(`/api/http-connections/${id}`);
    }

    // Not measured against a real refusal: any failed read is the same branch of the dialog.
    await page.unrouteAll();
    await page.route("**/api/http-connections", (route) => route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "Forbidden" } } }));
    await openQuestions(page, "jiraIssues");
    await expect(page.getByTestId("template-connection-unread")).toBeVisible();
    await page.locator('[data-template-field="project"]').fill("OPS");
    await page.getByTestId("template-create").click();
    expect(await madeDefinition(page)).toContain('"connection":"jira"');
  });

  test("[TC-PDWEB-363] a double click on Create makes one workflow", async ({ page, request }) => {
    const count = async (): Promise<number> => ((await (await request.get("/api/workflows")).json()) as { workflows: unknown[] }).workflows.length;
    const before = await count();
    await openQuestions(page, "issueEndToEnd");
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await page.getByTestId("template-create").dblclick();
    await madeDefinition(page);
    await page.waitForTimeout(1_000);
    expect(await count()).toBe(before + 1);
  });

  test("[TC-PDWEB-364] on a phone the title and both buttons stay put, side by side, and only the questions scroll; with the keyboard open the field and Create are reachable", async ({ browser }) => {
    for (const [width, height] of [[320, 568], [390, 844], [320, 300]] as const) {
      const phone = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
      try {
        const small = await phone.newPage();
        await openQuestions(small, "githubIssues");
        await small.getByTestId("template-progress").click();
        const create = small.getByTestId("template-create");
        const back = small.getByTestId("template-back");
        const title = small.getByTestId("workflow-gallery").getByRole("heading");
        for (const shown of [create, back, title]) await expect(shown).toBeInViewport({ ratio: 1 });
        const [c, b] = [await create.boundingBox(), await back.boundingBox()];
        expect([width, Math.round(c?.y ?? 0)]).toEqual([width, Math.round(b?.y ?? -1)]);
        const before = await create.boundingBox();
        await small.getByTestId("template-questions-body").evaluate((body) => body.scrollTo(0, body.scrollHeight));
        expect(await create.boundingBox()).toEqual(before);
        await expect(title).toBeInViewport({ ratio: 1 });
        // The keyboard's place: a field at the bottom of the questions takes the focus.
        await small.locator('[data-template-field="blocked"]').focus();
        await expect(small.locator('[data-template-field="blocked"]')).toBeInViewport({ ratio: 1 });
        await expect(create).toBeInViewport({ ratio: 1 });
      } finally {
        await phone.close();
      }
    }
  });
});
