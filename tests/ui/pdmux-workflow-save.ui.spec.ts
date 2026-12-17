import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The editor's save section for `issue.get`: the switch, the settings under it, the session that appears with it,
 * and the sentence that says what authority saving takes.
 *
 * It turns the server-wide workflows switch on and puts it back, so it is exclusive. The workflow is never started, so nothing
 * is written to a host and no tracker is asked.
 */

test("[TC-PDWEB-220] the issue.get panel offers save, shows its settings and the gate sentence, and they fit the panel", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const definition = {
      schema: "pdmux.workflow/v1",
      name: `save-${Date.now()}`,
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 120 } },
        { id: "get", type: "issue.get", config: { connection: "tracker", issue: "acme/app#1", save: { attachments: true } }, position: { x: 0, y: 240 } },
      ],
      edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "get", when: "success" }],
    };
    const created = await request.post("/api/workflows", { data: { definition } });
    expect(created.ok(), await created.text()).toBe(true);
    workflowId = ((await created.json()) as { id: string }).id;

    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, `/workflows/${workflowId}`);
    await page.getByTestId("workflow-node").filter({ hasText: "acme/app#1" }).first().click();

    const section = page.getByTestId("workflow-field-save");
    await expect(section).toBeVisible();
    await expect(page.getByTestId("workflow-save-switch")).toBeChecked();
    await expect(page.getByTestId("workflow-save-gate")).toBeVisible();
    await expect(page.getByTestId("workflow-save-max-file")).toBeVisible();
    await expect(page.getByTestId("workflow-save-max-files")).toBeVisible();

    // Measured: the section is inside the panel, the two number boxes sit side by side and each is a comfortable target.
    const panel = await section.boundingBox();
    const file = await page.getByTestId("workflow-save-max-file").boundingBox();
    const files = await page.getByTestId("workflow-save-max-files").boundingBox();
    expect(panel && panel.width).toBeGreaterThan(200);
    expect(file && files && file.x + file.width <= files.x + 1).toBe(true);
    expect(file && file.height).toBeGreaterThanOrEqual(32);
    expect(file && files && Math.abs(file.y - files.y)).toBeLessThan(2);
    expect(file && panel && file.x >= panel.x && file.x + file.width <= panel.x + panel.width + 1).toBe(true);

    // The settings' labels are drawn as the panel's other field labels are: same size and colour (they were smaller and fainter).
    const look = (selector: string) => page.locator(selector).first().evaluate((element) => { const style = getComputedStyle(element); return `${style.fontSize} ${style.color} ${style.fontWeight}`; });
    const fieldLabel = await look('label[for$="-attachments"]');
    expect(await look('label[for$="-folder"]')).toBe(fieldLabel);
    expect(await look('label[for$="-file"]')).toBe(fieldLabel);
    expect(await look('label[for$="-files"]')).toBe(fieldLabel);

    // Off: the settings go, the sentence about reading only stays, and the session field goes with them.
    await page.getByTestId("workflow-save-switch").click();
    await expect(page.getByTestId("workflow-save-folder")).toHaveCount(0);
    await expect(page.getByTestId("workflow-save-gate")).toBeVisible();
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});

test("[TC-PDWEB-425] [TC-PDWEB-426] a host and removing the files are kept by a save, and switching save off takes the host away", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string; label: string }>;
  const host = hosts[0];
  test.skip(!host, "needs one host");
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  const stored = async (): Promise<Record<string, unknown> | undefined> => {
    const view = (await (await request.get(`/api/workflows/${workflowId}`)).json()) as { workflow?: { definition?: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
    return view.workflow?.definition?.nodes.find((node) => node.id === "get")?.config;
  };
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const definition = {
      schema: "pdmux.workflow/v1",
      name: `save-host-${Date.now()}`,
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "get", type: "issue.get", config: { connection: "tracker", issue: "acme/app#1", hostId: host!.id, save: {} }, position: { x: 0, y: 120 } },
      ],
      edges: [{ id: "e1", from: "start", to: "get", when: "success" }],
    };
    const created = await request.post("/api/workflows", { data: { definition } });
    expect(created.ok(), await created.text()).toBe(true);
    workflowId = ((await created.json()) as { id: string }).id;

    await page.setViewportSize({ width: 1440, height: 900 });
    const open = async (): Promise<void> => {
      await ready(page, `/workflows/${workflowId}`);
      await page.getByTestId("workflow-node").filter({ hasText: "acme/app#1" }).first().click();
      await expect(page.getByTestId("workflow-field-save")).toBeVisible();
    };
    const picker = page.locator('[id="node-get-hostId"]');
    await open();
    await expect(picker).toContainText(host!.label);
    await expect(page.locator('[id="node-get-session"]')).toHaveCount(0);
    await expect(page.getByTestId("workflow-save-keep")).not.toBeChecked();
    await page.getByTestId("workflow-save-keep").click();
    await page.getByTestId("workflow-save").click();
    await expect.poll(stored).toMatchObject({ hostId: host!.id, save: { keep: "untilSucceeded" } });

    await open();
    await expect(picker).toContainText(host!.label);
    await expect(page.getByTestId("workflow-save-keep")).toBeChecked();
    await page.getByTestId("workflow-save-switch").click();
    await expect(picker).toHaveCount(0);
    await expect(page.locator('[id="node-get-session"]')).toHaveCount(0);
    await page.getByTestId("workflow-save").click();
    await expect.poll(stored).toEqual({ connection: "tracker", issue: "acme/app#1" });
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
