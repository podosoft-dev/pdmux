import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * The canvas editor, driven the way a person drives it: nodes from the palette, a node
 * put on a connection, a connection drawn between two handles, the Delete key, the
 * settings sheet's generated form, the parser's problems on the node and under the field,
 * and Save making the next version. Nothing runs, so no host is touched.
 */

type Definition = { name: string; nodes: { id: string; type: string; config: Record<string, unknown> }[]; edges: { id: string; from: string; to: string; when: string }[] };
type Detail = { id: string; currentVersion: number; definition: Definition };

async function detail(request: APIRequestContext, id: string): Promise<Detail> {
  const response = await request.get(`/api/workflows/${id}`);
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { workflow: Detail }).workflow;
}

function node(page: Page, type: string): Locator {
  return page.locator(`[data-testid="workflow-node"][data-node-type="${type}"]`);
}

async function addNode(page: Page, type: string): Promise<void> {
  await page.getByTestId("workflow-add-node").click();
  const menu = page.getByTestId("workflow-add-node-menu");
  await expect(menu.getByTestId("workflow-palette-item").first()).toBeVisible();
  // Each description truncates inside the menu; an `auto` grid track once widened it to 442px in a 288px menu.
  const width = await menu.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);
  await menu.locator(`[data-testid="workflow-palette-item"][data-node-type="${type}"]`).click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
}

async function closePanel(page: Page): Promise<void> {
  await page.getByTestId("workflow-node-panel-apply").click();
  await expect(page.getByTestId("workflow-node-panel")).toBeHidden();
}

async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("[TC-PDFLOW-014] the canvas editor builds a graph, shows the parser's problems and saves a new version", async ({ page, request }) => {
  test.setTimeout(90_000);
  const name = `editor-${Date.now()}`;
  const created = await request.post("/api/workflows", {
    data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(1);
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 1");

    // The canvas fills the room under the toolbar instead of collapsing to nothing.
    const frame = (await page.getByTestId("workflow-canvas-frame").boundingBox())!;
    expect(frame.width).toBeGreaterThan(600);
    expect(frame.height).toBeGreaterThan(300);
    const card = (await node(page, "trigger.manual").boundingBox())!;
    expect(card.width).toBeGreaterThan(100);
    expect(card.height).toBeGreaterThan(30);

    // A node added while another is selected follows it.
    await node(page, "trigger.manual").click();
    await expect(page.getByTestId("workflow-trigger-type")).toBeVisible();
    await closePanel(page);
    await addNode(page, "session.pick");
    await closePanel(page);
    await addNode(page, "agent.start");

    // The sheet is a real panel, and the parser's problem sits under its field.
    const sheet = (await page.getByTestId("workflow-node-panel").boundingBox())!;
    expect(sheet.width).toBeGreaterThan(300);
    expect(sheet.height).toBeGreaterThan(400);
    const program = page.locator('[data-testid="workflow-field"][data-field="program"]');
    await expect(program).toHaveAttribute("data-invalid", "true");
    await expect(program.getByTestId("workflow-field-problem")).toHaveText("Required.");
    await expect(node(page, "agent.start")).toHaveAttribute("data-problems", "1");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();

    // Program offers the organization's programs; effort offers the chosen one's levels; model is free text.
    await program.getByTestId("workflow-field-program").click();
    const options = page.getByTestId("workflow-program-option");
    await expect(options.first()).toBeVisible();
    const offered = await options.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-program") ?? ""));
    for (const id of ["claude", "codex", "opencode", "gemini"]) expect(offered).toContain(id);
    const chosen = "claude";
    await page.locator('[data-testid="workflow-program-option"][data-program="claude"]').click();
    await expect(program).toHaveAttribute("data-invalid", "false");
    await page.getByTestId("workflow-field-effort").click();
    await page.getByRole("option", { name: "high", exact: true }).click();
    await expect(page.getByTestId("workflow-field-effort")).toHaveText("high");
    await page.locator('[data-testid="workflow-field"][data-field="model"] input').fill("opus");
    await closePanel(page);
    await expect(node(page, "agent.start")).toHaveAttribute("data-problems", "0");
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
    await expect(page.locator('[data-testid="workflow-edge"]')).toHaveCount(2);

    // "+" on the first connection puts a node between its two ends.
    await page.locator('[data-testid="workflow-edge"][data-edge-id="e1"] [data-testid="workflow-edge-insert"]').click();
    await page.locator('[data-testid="workflow-edge-insert-menu"] [data-testid="workflow-palette-item"][data-node-type="delay"]').click();
    await closePanel(page);
    await expect(page.getByTestId("workflow-node")).toHaveCount(4);
    await expect(page.locator('[data-testid="workflow-edge"]')).toHaveCount(3);

    // The Delete key removes it; the pick it fed is then unreachable, and says so.
    await node(page, "delay").click();
    await closePanel(page);
    await page.keyboard.press("Delete");
    await expect(node(page, "delay")).toHaveCount(0);
    await expect(node(page, "session.pick")).not.toHaveAttribute("data-problems", "0");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();

    // Drawing a connection from the trigger's handle to the pick's puts it back.
    const from = await centre(node(page, "trigger.manual").locator(".svelte-flow__handle.source"));
    const to = await centre(node(page, "session.pick").locator(".svelte-flow__handle.target"));
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);

    // The JSON view shows the same draft.
    await page.getByTestId("workflow-more").click();
    await page.getByTestId("workflow-json-open").click();
    await expect(page.getByTestId("workflow-json-text")).toHaveValue(/"agent\.start"/);
    await page.keyboard.press("Escape");

    // Save makes version 2, holding exactly what the canvas shows.
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    await expect(page.getByTestId("workflow-test-run")).toBeDisabled();
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
    const saved = await detail(request, id);
    expect(saved.currentVersion).toBe(2);
    expect(saved.definition.nodes.map((entry) => entry.type).sort()).toEqual(["agent.start", "session.pick", "trigger.manual"]);
    const types = new Map(saved.definition.nodes.map((entry) => [entry.id, entry.type] as const));
    expect(saved.definition.edges.map((edge) => `${types.get(edge.from)}>${types.get(edge.to)}`).sort()).toEqual(["session.pick>agent.start", "trigger.manual>session.pick"]);
    expect(saved.definition.nodes.find((entry) => entry.type === "agent.start")?.config).toMatchObject({ program: chosen, model: "opus" });
    await expect(page.getByTestId("workflow-test-run")).toBeEnabled();
    // No part of the editor pushed the page sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // Leaving with unsaved work asks; staying keeps the draft, leaving drops it.
    await page.getByTestId("workflow-tab-settings").click();
    await page.getByTestId("workflow-settings-name").fill(`${name} renamed`);
    await expect(page.getByTestId("workflow-dirty")).toBeVisible();
    await page.getByTestId("workflow-back").click();
    const leave = page.getByTestId("workflow-leave");
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "Cancel" }).click();
    await expect(page).toHaveURL(new RegExp(`/workflows/${id}\\?tab=settings$`));
    await expect(page.getByTestId("workflow-settings-name")).toHaveValue(`${name} renamed`);
    await page.getByTestId("workflow-back").click();
    await page.getByTestId("workflow-leave-confirm").click();
    await expect(page).toHaveURL(/\/workflows$/);
    expect((await detail(request, id)).definition.name).toBe(name);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});

/** Open the sheet of the one node of `type`. */
async function openNode(page: Page, type: string): Promise<void> {
  await node(page, type).click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
}

async function choose(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function createWorkflow(request: APIRequestContext, name: string, nodes: unknown[], edges: unknown[]): Promise<string> {
  const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes, edges } } });
  expect(created.ok(), await created.text()).toBe(true);
  return ((await created.json()) as { id: string }).id;
}

test.describe("schedules in the browser's time zone", () => {
  // A person in Seoul: every time on screen is KST, every stored schedule is UTC.
  test.use({ timezoneId: "Asia/Seoul" });

  test("[TC-PDFLOW-025] a schedule is built from a repeat and a time, and reads as a sentence with its next runs", async ({ page, request }) => {
    const id = await createWorkflow(request, `schedule-${Date.now()}`, [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], []);
    try {
      await ready(page, `/workflows/${id}`);
      await openNode(page, "trigger.manual");
      await choose(page, page.getByTestId("workflow-trigger-type"), "Schedule");
      const schedule = page.getByTestId("workflow-schedule");
      await expect(schedule).toBeVisible();
      // No cron and no time-zone field: the builder writes both.
      await expect(page.locator('[data-testid="workflow-field"][data-field="timezone"]')).toHaveCount(0);
      await expect(page.getByTestId("workflow-schedule-cron")).toHaveCount(0);

      await choose(page, page.getByTestId("workflow-schedule-kind"), "Weekdays (Mon–Fri)");
      await page.getByTestId("workflow-schedule-time").fill("09:30");
      await expect(page.getByTestId("workflow-schedule-sentence")).toHaveText("Weekdays at 9:30 AM");
      const next = page.getByTestId("workflow-schedule-next").locator("li");
      await expect(next).toHaveCount(3);
      for (const text of await next.allTextContents()) expect(text).toMatch(/^(Mon|Tue|Wed|Thu|Fri), .* 9:30 AM$/);

      await choose(page, page.getByTestId("workflow-schedule-kind"), "Every few minutes");
      await choose(page, page.getByTestId("workflow-schedule-every"), "20 min");
      await expect(page.getByTestId("workflow-schedule-sentence")).toHaveText("Every 20 minutes");

      await choose(page, page.getByTestId("workflow-schedule-kind"), "On a day of the month");
      await choose(page, page.getByTestId("workflow-schedule-day"), "15");
      await page.getByTestId("workflow-schedule-time").fill("18:00");
      await expect(page.getByTestId("workflow-schedule-sentence")).toHaveText("Monthly on day 15 at 6:00 PM");

      // The geometry of the builder inside the sheet: nothing spills sideways.
      const body = page.getByTestId("workflow-node-panel-body");
      expect(await body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      const box = (await schedule.boundingBox())!;
      expect(box.width).toBeGreaterThan(250);

      // The card says the same sentence; nothing on it is cron.
      await closePanel(page);
      await expect(node(page, "trigger.schedule")).toContainText("Monthly on day 15 at 6:00 PM");
      await expect(node(page, "trigger.schedule")).not.toContainText("*");

      // Anything else goes in the advanced field, and still reads as words.
      await openNode(page, "trigger.schedule");
      await choose(page, page.getByTestId("workflow-schedule-kind"), "Advanced (cron)");
      await page.getByTestId("workflow-schedule-cron").fill("0,30 9 * * 1,3");
      await page.getByTestId("workflow-schedule-cron").blur();
      await expect(page.getByTestId("workflow-schedule-sentence")).toHaveText("Mon, Wed, 9:00 AM, 9:30 AM");
      await closePanel(page);
      await page.getByTestId("workflow-save").click();
      await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
      // Seoul's 9:00 and 9:30 on Monday and Wednesday are midnight and 00:30 UTC on the same days.
      expect((await detail(request, id)).definition.nodes[0]!.config).toEqual({ cron: "*/30 0 * * 1,3", timezone: "UTC" });
    } finally {
      await request.delete(`/api/workflows/${id}`);
    }
  });

  test("[TC-PDFLOW-026] a time set in KST is stored in UTC, crossing the day, and no UTC is shown", async ({ page, request }) => {
    // 23:00 UTC on Sunday is 08:00 KST on Monday.
    const id = await createWorkflow(request, `zone-${Date.now()}`, [{ id: "start", type: "trigger.schedule", config: { cron: "0 23 * * 0", timezone: "UTC" }, position: { x: 0, y: 0 } }], []);
    try {
      await ready(page, `/workflows/${id}`);
      await expect(node(page, "trigger.schedule")).toContainText("Every Mon at 8:00 AM");
      await openNode(page, "trigger.schedule");
      await expect(page.getByTestId("workflow-schedule-kind")).toHaveText("On chosen weekdays");
      await expect(page.getByTestId("workflow-schedule-time")).toHaveValue("08:00");
      await expect(page.getByTestId("workflow-schedule-zone")).toContainText("Asia/Seoul");
      await expect(page.getByTestId("workflow-node-panel")).not.toContainText("UTC");
      // Add Wednesday at 07:00 KST: Tuesday and Sunday 22:00 UTC.
      await page.getByTestId("workflow-schedule-days").getByRole("button", { name: "Wed", exact: true }).click();
      await page.getByTestId("workflow-schedule-time").fill("07:00");
      await expect(page.getByTestId("workflow-schedule-sentence")).toHaveText("Every Mon, Wed at 7:00 AM");
      await closePanel(page);
      await page.getByTestId("workflow-save").click();
      await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
      expect((await detail(request, id)).definition.nodes[0]!.config).toEqual({ cron: "0 22 * * 0,2", timezone: "UTC" });
      // The runs tab prints its times in KST without a zone label as well.
      await expect(page.locator("body")).not.toContainText("UTC");
    } finally {
      await request.delete(`/api/workflows/${id}`);
    }
  });
});

test("[TC-PDFLOW-027] AI programs are added, changed and removed in settings, and offered to agent.start", async ({ page, request }) => {
  test.setTimeout(90_000);
  const programId = `e2e-${Date.now().toString(36)}`;
  const flowId = await createWorkflow(
    request,
    `programs-${Date.now()}`,
    [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 150 } },
      { id: "run", type: "agent.start", config: { session: "pick", program: "claude" }, position: { x: 0, y: 300 } },
    ],
    [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "run", when: "success" },
    ],
  );
  try {
    await ready(page, "/workflows?preferences=aiPrograms");
    const panel = page.getByTestId("ai-programs");
    await expect(panel).toBeVisible();
    // Built-ins are listed and read-only: no delete, only a way to change how they start.
    for (const id of ["claude", "codex", "opencode", "gemini"]) await expect(page.getByTestId(`ai-program-source-${id}`)).toHaveText("Built-in");
    await expect(page.getByTestId("ai-program-delete-claude")).toHaveCount(0);

    // Add one: the form refuses what the server would.
    await page.getByTestId("ai-program-add").click();
    const dialog = page.getByTestId("ai-program-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator("#ai-program-id").fill(programId);
    await dialog.locator("#ai-program-label").fill("Lab CLI");
    await dialog.locator("#ai-program-command").fill("lab cli");
    await dialog.locator("#ai-program-modelArgs").fill("--model");
    await page.getByTestId("ai-program-save").click();
    await expect(dialog.getByTestId("ai-program-problem")).toHaveCount(2);
    await dialog.locator("#ai-program-command").fill("lab-cli");
    await dialog.locator("#ai-program-modelArgs").fill("--model {}");
    await dialog.locator("#ai-program-readyPattern").fill("^> $");
    await page.getByTestId("ai-program-save").click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId(`ai-program-source-${programId}`)).toHaveText("Custom");
    await expect(page.getByTestId(`ai-program-row-${programId}`)).toContainText("Lab CLI");

    // Change it.
    await page.getByTestId(`ai-program-edit-${programId}`).click();
    await expect(dialog.locator("#ai-program-id")).toBeDisabled();
    await dialog.locator("#ai-program-label").fill("Lab CLI 2");
    await page.getByTestId("ai-program-save").click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId(`ai-program-row-${programId}`)).toContainText("Lab CLI 2");
    const listed = (await (await request.get("/api/ai-programs")).json()) as { catalog: { id: string; model: boolean; effort: boolean }[] };
    expect(listed.catalog.find((entry) => entry.id === programId)).toMatchObject({ model: true, effort: false });

    // The workflow editor offers it.
    await ready(page, `/workflows/${flowId}`);
    await openNode(page, "agent.start");
    await page.getByTestId("workflow-field-program").click();
    await page.locator(`[data-testid="workflow-program-option"][data-program="${programId}"]`).click();
    await expect(page.getByTestId("workflow-field-program")).toContainText("Lab CLI 2");
    await expect(page.getByTestId("workflow-field-model")).toHaveAttribute("placeholder", "Empty: Lab CLI 2's default model");
    await expect(page.getByTestId("workflow-field-effort")).toBeDisabled();
    await closePanel(page);
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");

    // Remove it: the node that names it is then refused before save.
    await ready(page, "/workflows?preferences=aiPrograms");
    await page.getByTestId(`ai-program-delete-${programId}`).click();
    await page.getByTestId("ai-program-delete-confirm").click();
    await expect(page.getByTestId(`ai-program-row-${programId}`)).toHaveCount(0);
    await ready(page, `/workflows/${flowId}`);
    await expect(node(page, "agent.start")).toHaveAttribute("data-problems", "1");
    await openNode(page, "agent.start");
    const field = page.locator('[data-testid="workflow-field"][data-field="program"]');
    await expect(field.getByTestId("workflow-field-problem")).toHaveText("No AI program with this id is defined.");
    await page.getByTestId("workflow-field-program").click();
    await page.locator('[data-testid="workflow-program-option"][data-program="claude"]').click();
    await closePanel(page);
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
  } finally {
    const listed = (await (await request.get("/api/ai-programs")).json()) as { programs: { id: string; spec: { id: string } }[] };
    for (const entry of listed.programs.filter((candidate) => candidate.spec.id === programId)) await request.delete(`/api/ai-programs/${entry.id}`);
    await request.delete(`/api/workflows/${flowId}`);
  }
});

test("[TC-PDFLOW-028][TC-PDAUTO-290][TC-PDAUTO-292] empty model and effort mean the program's defaults, empty permission is Ask first, Follow CLI settings is offered next, and what a program lacks is refused", async ({ page, request }) => {
  const id = await createWorkflow(
    request,
    `defaults-${Date.now()}`,
    [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 150 } },
      { id: "run", type: "agent.start", config: { session: "pick", program: "codex" }, position: { x: 0, y: 300 } },
    ],
    [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "run", when: "success" },
    ],
  );
  try {
    await ready(page, `/workflows/${id}`);
    await openNode(page, "agent.start");
    // Empty says whose default it is.
    await expect(page.getByTestId("workflow-field-model")).toHaveValue("");
    await expect(page.getByTestId("workflow-field-model")).toHaveAttribute("placeholder", "Empty: Codex's default model");
    await expect(page.getByTestId("workflow-model-hint")).toContainText("no model flag is sent");
    await expect(page.getByTestId("workflow-field-effort")).toHaveText("Program default");
    await expect(page.getByTestId("workflow-field-permission")).toHaveText("Ask first");

    // Follow CLI settings comes right after Ask first and says no permission flag goes with it.
    await page.getByTestId("workflow-field-permission").click();
    const modes = await page.getByRole("option").allTextContents();
    expect(modes.map((text) => text.trim())).toEqual(["Ask first", "Follow CLI settings", "Accept edits", "Ask before nothing (bypass)"]);
    await page.getByRole("option", { name: "Follow CLI settings", exact: true }).click();
    await expect(page.getByTestId("workflow-permission-hint")).toHaveText(/^Starts the program with no permission flag/);

    // Effort offers the program's own levels.
    await page.getByTestId("workflow-field-effort").click();
    const levels = await page.getByRole("option").allTextContents();
    expect(levels.map((text) => text.trim())).toEqual(["Program default", "minimal", "low", "medium", "high", "xhigh"]);
    await page.getByRole("option", { name: "high", exact: true }).click();
    await choose(page, page.getByTestId("workflow-field-permission"), "Accept edits");

    // opencode has no effort flag: the level it carried is refused under the field and Save is off.
    await page.getByTestId("workflow-field-program").click();
    await page.locator('[data-testid="workflow-program-option"][data-program="opencode"]').click();
    const effort = page.locator('[data-testid="workflow-field"][data-field="effort"]');
    await expect(effort).toHaveAttribute("data-invalid", "true");
    await expect(effort.getByTestId("workflow-field-problem")).toContainText("no effort setting");
    await expect(page.locator('[data-testid="workflow-field"][data-field="permissionMode"]')).toHaveAttribute("data-invalid", "true");
    await expect(page.getByTestId("workflow-save")).toBeDisabled();
    await choose(page, page.getByTestId("workflow-field-effort"), "Program default");
    await choose(page, page.getByTestId("workflow-field-permission"), "Ask first");
    await expect(effort).toHaveAttribute("data-invalid", "false");
    await expect(page.getByTestId("workflow-effort-hint")).toHaveText("opencode has no effort setting.");
    await closePanel(page);
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    // Defaults are saved as absent fields, which is what makes the agent send no flag.
    const saved = (await detail(request, id)).definition.nodes.find((entry) => entry.id === "run")!.config;
    expect(saved).toEqual({ session: "pick", program: "opencode" });

    // The server refuses what the editor refuses.
    const current = (await detail(request, id)).definition;
    const nodes = current.nodes.map((entry) => (entry.id === "run" ? { ...entry, config: { ...entry.config, effort: "high" } } : entry));
    const refused = await request.put(`/api/workflows/${id}`, { data: { definition: { ...current, nodes } } });
    expect(refused.status()).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("PROGRAM_EFFORT_UNSUPPORTED");
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});

test("[TC-PDFLOW-029] an event start is chosen with its filters and reads as a sentence on the canvas", async ({ page, request }) => {
  const id = await createWorkflow(
    request,
    `event-${Date.now()}`,
    [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 150 } },
    ],
    [{ id: "e1", from: "start", to: "wait", when: "success" }],
  );
  try {
    await ready(page, `/workflows/${id}`);
    await openNode(page, "trigger.manual");
    await choose(page, page.getByTestId("workflow-trigger-type"), "Event");
    await expect(node(page, "trigger.event")).toHaveCount(1);
    const event = page.locator('[data-testid="workflow-field"][data-field="event"]');
    await expect(event.getByTestId("workflow-field-select")).toHaveText("A session waits for input");
    // A session event can name the program; "any" is the empty filter.
    await expect(page.getByTestId("workflow-field-program")).toHaveText(/Any program/);
    await page.getByTestId("workflow-field-program").click();
    await page.locator('[data-testid="workflow-program-option"][data-program="claude"]').click();
    await choose(page, page.locator('[data-testid="workflow-field"][data-field="minSeverity"]').getByTestId("workflow-field-select"), "Warning or worse");
    await closePanel(page);
    await expect(node(page, "trigger.event").getByTestId("workflow-node-detail")).toHaveText("When a session waits for input · claude · Warning or worse");

    // A host event names no program: the filter goes with the event, so nothing hidden is left to refuse.
    await openNode(page, "trigger.event");
    await choose(page, event.getByTestId("workflow-field-select"), "A host went offline");
    await expect(page.locator('[data-testid="workflow-field"][data-field="program"]')).toHaveCount(0);
    await closePanel(page);
    await expect(node(page, "trigger.event").getByTestId("workflow-node-detail")).toHaveText("When a host goes offline · Warning or worse");
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    const saved = (await detail(request, id)).definition;
    expect(saved.nodes.find((entry) => entry.id === "start")).toMatchObject({ type: "trigger.event", config: { event: "host.offline", minSeverity: "warning" } });

    // The server refuses what the editor cannot produce.
    const nodes = saved.nodes.map((entry) => (entry.id === "start" ? { ...entry, config: { ...entry.config, program: "claude" } } : entry));
    const refused = await request.put(`/api/workflows/${id}`, { data: { definition: { ...saved, nodes } } });
    expect(refused.status()).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("EVENT_PROGRAM_UNSUPPORTED");
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});

test("[TC-PDFLOW-030] a connection is defined in settings without showing its secret, and an HTTP request picks it", async ({ page, request }) => {
  test.setTimeout(90_000);
  const name = `e2e-${Date.now().toString(36)}`;
  const secret = `Bearer e2e-${Date.now()}`;
  const id = await createWorkflow(
    request,
    `http-${Date.now()}`,
    [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }],
    [],
  );
  try {
    await ready(page, "/workflows?preferences=httpConnections");
    await expect(page.getByTestId("http-connections")).toBeVisible();
    await page.getByTestId("http-connection-add").click();
    const dialog = page.getByTestId("http-connection-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator("#http-connection-name").fill(name);
    await dialog.locator("#http-connection-url").fill("http://tracker.example/api");
    await dialog.getByLabel("Value of Authorization").fill(secret);
    // Plain http carries the key in the clear: refused until it is https or marked internal.
    await page.getByTestId("http-connection-save").click();
    await expect(dialog.getByTestId("http-connection-problem")).toHaveText(/Use https, or mark the connection internal/);
    await dialog.locator("#http-connection-url").fill("https://tracker.example/api");
    await page.getByTestId("http-connection-save").click();
    await expect(dialog).toBeHidden();
    const row = page.getByTestId(`http-connection-row-${name}`);
    await expect(row).toBeVisible();
    await expect(page.getByTestId("http-connections")).toContainText("Authorization");
    await expect(page.getByTestId("http-connections")).not.toContainText(secret);

    // Editing shows the header by name only; leaving it empty keeps it.
    await page.getByTestId(`http-connection-edit-${name}`).click();
    await expect(dialog.locator("#http-connection-name")).toBeDisabled();
    const value = dialog.getByLabel("Value of Authorization");
    await expect(value).toHaveValue("");
    await expect(value).toHaveAttribute("placeholder", "Saved — type to replace");
    await page.getByTestId("http-connection-method-DELETE").click();
    // The value is never read back, so the list cannot show it was kept: the edit must send the name without one.
    const edited = page.waitForRequest((sent) => sent.method() === "PUT" && sent.url().includes("/api/http-connections/"));
    await page.getByTestId("http-connection-save").click();
    expect(((await edited).postDataJSON() as { headers: Record<string, unknown>[] }).headers).toEqual([{ name: "Authorization" }]);
    await expect(dialog).toBeHidden();
    const listed = await (await request.get("/api/http-connections")).text();
    expect(listed).not.toContain(secret);
    expect((JSON.parse(listed) as { connections: { name: string; headerNames: string[]; methods: string[] }[] }).connections.find((entry) => entry.name === name)).toMatchObject({ headerNames: ["Authorization"], methods: ["GET", "POST", "DELETE"] });

    // A new request node needs a connection and a path; it picks the connection, and the canvas says where it goes.
    await ready(page, `/workflows/${id}`);
    await node(page, "trigger.manual").click();
    await closePanel(page);
    await addNode(page, "http.request");
    await expect(node(page, "http.request")).toHaveAttribute("data-problems", "2");
    await page.getByTestId("workflow-field-connection").click();
    await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
    await expect(page.getByTestId("workflow-connection-target")).toHaveText("Goes to https://tracker.example/api · GET, POST, DELETE");
    await choose(page, page.locator('[data-testid="workflow-field"][data-field="method"]').getByTestId("workflow-field-select"), "POST");
    await page.locator('[data-testid="workflow-field"][data-field="path"] input').fill("/issues");
    // A half-typed body is kept as typed, and only valid JSON reaches the definition.
    const body = page.getByTestId("workflow-field-json");
    await body.fill('{"title": "{{ trigger.body.title }}"');
    await expect(page.getByTestId("workflow-json-invalid")).toBeVisible();
    await body.fill('{"title": "{{ trigger.body.title }}", "labels": ["pdmux"]}');
    await expect(page.getByTestId("workflow-json-invalid")).toHaveCount(0);
    // GET sends no body: the parser says so under the body.
    await choose(page, page.locator('[data-testid="workflow-field"][data-field="method"]').getByTestId("workflow-field-select"), "GET");
    await expect(page.locator('[data-testid="workflow-field"][data-field="body"]')).toHaveAttribute("data-invalid", "true");
    await choose(page, page.locator('[data-testid="workflow-field"][data-field="method"]').getByTestId("workflow-field-select"), "POST");
    await closePanel(page);
    await expect(node(page, "http.request").getByTestId("workflow-node-detail")).toHaveText(`POST ${name}/issues`);
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    expect((await detail(request, id)).definition.nodes.find((entry) => entry.type === "http.request")!.config).toEqual({
      method: "POST",
      connection: name,
      path: "/issues",
      body: { title: "{{ trigger.body.title }}", labels: ["pdmux"] },
    });
  } finally {
    const listed = (await (await request.get("/api/http-connections")).json()) as { connections: { id: string; name: string }[] };
    for (const entry of listed.connections.filter((candidate) => candidate.name === name)) await request.delete(`/api/http-connections/${entry.id}`);
    await request.delete(`/api/workflows/${id}`);
  }
});

/** Nothing in the dialog runs past its right edge, and the kind select is as wide as the name field. */
async function dialogFits(dialog: Locator): Promise<void> {
  const geometry = await dialog.evaluate((element) => {
    const form = element.querySelector("form")!;
    const name = element.querySelector("#http-connection-name")!.getBoundingClientRect();
    const kind = element.querySelector("#http-connection-kind")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { scroll: form.scrollWidth, client: form.clientWidth, name: [name.left, name.width], kind: [kind.left, kind.width], right: box.right, viewport: window.innerWidth };
  });
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.client + 1);
  expect(Math.abs(geometry.kind[0]! - geometry.name[0]!)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.kind[1]! - geometry.name[1]!)).toBeLessThanOrEqual(1);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
}

test("[TC-PDFLOW-037] a GitHub or Jira connection is chosen by kind, and an issue step offers only those", async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const tracker = `gh-${stamp}`;
  const plain = `api-${stamp}`;
  const madePlain = await request.post("/api/http-connections", { data: { name: plain, baseUrl: "https://tracker.example", methods: ["GET"], headers: [] } });
  expect(madePlain.ok(), await madePlain.text()).toBe(true);
  const id = await createWorkflow(request, `issues-${stamp}`, [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], []);
  try {
    await ready(page, "/workflows?preferences=httpConnections");
    await page.getByTestId("http-connection-add").click();
    const dialog = page.getByTestId("http-connection-dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator("#http-connection-name").fill(tracker);
    await expect(dialog.getByTestId("http-connection-field-deployment")).toHaveCount(0);

    // Jira: its usual address, every method its steps use, Cloud or Data Center, and how to write the key.
    await choose(page, page.getByTestId("http-connection-kind"), "Jira");
    await expect(dialog.locator("#http-connection-url")).toHaveValue("https://your-site.atlassian.net");
    for (const method of ["GET", "POST", "PUT"]) await expect(page.getByTestId(`http-connection-method-${method}`)).toBeChecked();
    await expect(dialog.getByTestId("http-connection-field-deployment")).toBeVisible();
    await expect(dialog.getByTestId("http-connection-field-siteUrl")).toBeVisible();
    await expect(dialog.getByTestId("http-connection-auth-hint")).toContainText("Basic");
    await choose(page, page.getByTestId("http-connection-deployment"), "Jira Data Center");
    await expect(dialog.getByTestId("http-connection-auth-hint")).toContainText("personal access token");
    await dialogFits(dialog);
    await page.screenshot({ path: testInfo.outputPath("tracker-jira-1280.png") });

    // GitHub: the address the person never typed follows the kind; Jira's own settings go away.
    await choose(page, page.getByTestId("http-connection-kind"), "GitHub");
    await expect(dialog.locator("#http-connection-url")).toHaveValue("https://api.github.com");
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) await expect(page.getByTestId(`http-connection-method-${method}`)).toBeChecked();
    // Jira's PUT went with Jira: the person never chose it.
    await expect(page.getByTestId("http-connection-method-PUT")).not.toBeChecked();
    await expect(dialog.getByTestId("http-connection-field-deployment")).toHaveCount(0);
    await expect(dialog.getByTestId("http-connection-field-siteUrl")).toHaveCount(0);
    await dialog.getByLabel("Value of Authorization").fill(`Bearer e2e-${stamp}`);
    const created = page.waitForRequest((sent) => sent.method() === "POST" && sent.url().endsWith("/api/http-connections"));
    await page.getByTestId("http-connection-save").click();
    expect((await created).postDataJSON()).toMatchObject({ kind: "github", deployment: null, siteUrl: null });
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId(`http-connection-kind-${tracker}`)).toHaveText("GitHub");
    await expect(page.getByTestId(`http-connection-kind-${plain}`)).toHaveCount(0);

    // A phone: the same dialog, one column, nothing past the edge.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId(`http-connection-edit-${tracker}`).click();
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("http-connection-kind")).toHaveText("GitHub");
    await dialogFits(dialog);
    await page.screenshot({ path: testInfo.outputPath("tracker-github-390.png") });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 800 });

    // The step offers the tracker and not the plain API, and asks for something to change.
    await ready(page, `/workflows/${id}`);
    await node(page, "trigger.manual").click();
    await closePanel(page);
    await addNode(page, "issue.update");
    await page.getByTestId("workflow-field-connection").click();
    await expect(page.getByRole("option", { name: new RegExp(`^${tracker}`) })).toBeVisible();
    await expect(page.getByRole("option", { name: new RegExp(`^${plain}`) })).toHaveCount(0);
    await page.getByRole("option", { name: new RegExp(`^${tracker}`) }).click();
    await page.locator('[data-testid="workflow-field"][data-field="issue"] input').fill("octo/repo#1");
    await expect(node(page, "issue.update")).not.toHaveAttribute("data-problems", "0");
    const added = page.locator('[data-testid="workflow-field"][data-field="addLabels"] input');
    await added.fill("pdmux-done");
    await added.press("Tab");
    await page.locator('[data-testid="workflow-field"][data-field="status"] input').fill("closed");
    await page.screenshot({ path: testInfo.outputPath("issue-update-sheet-1280.png") });
    await closePanel(page);
    await expect(node(page, "issue.update").getByTestId("workflow-node-detail")).toHaveText("+pdmux-done → closed");
    await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    expect((await detail(request, id)).definition.nodes.find((entry) => entry.type === "issue.update")!.config).toEqual({
      connection: tracker,
      issue: "octo/repo#1",
      addLabels: ["pdmux-done"],
      status: "closed",
    });
  } finally {
    const listed = (await (await request.get("/api/http-connections")).json()) as { connections: { id: string; name: string }[] };
    for (const entry of listed.connections.filter((candidate) => candidate.name === tracker || candidate.name === plain)) await request.delete(`/api/http-connections/${entry.id}`);
    await request.delete(`/api/workflows/${id}`);
  }
});

/**
 * The shape of the issue workflow a person found unreadable (2026-12-12): sixteen steps on
 * the main path, a detour while the AI asks something, and eight ways into one "blocked"
 * step. Its cards start in columns of five, the way a script once placed them.
 */
function issueWorkflow(): { nodes: unknown[]; edges: unknown[] } {
  const key = "{{ nodes.find.output.key }}";
  const steps: Array<[string, string, Record<string, unknown>]> = [
    ["trigger", "trigger.manual", {}],
    ["find", "issue.find", { connection: "github", project: "octo/repo", labels: ["pdmux-auto"] }],
    ["claim", "issue.update", { connection: "github", issue: key, addLabels: ["pdmux-working"] }],
    ["gate", "approval", { title: "Start?", options: [{ id: "start", label: "Start" }, { id: "skip", label: "Skip" }] }],
    ["skip", "issue.update", { connection: "github", issue: key, addLabels: ["pdmux-blocked"] }],
    ["pick", "session.pick", { want: "shell", program: "claude" }],
    ["prep", "host.exec", { command: "true" }],
    ["start", "agent.start", { program: "claude" }],
    ["prompt", "agent.prompt", { text: "Fix it" }],
    ["wait", "agent.wait", {}],
    ["asked", "approval", { title: "The AI asks", options: [{ id: "continue", label: "Continue" }, { id: "stop", label: "Stop" }] }],
    ["ask_screen", "session.screen", {}],
    ["verify", "host.exec", { command: "true" }],
    ["screen", "session.screen", {}],
    ["review", "approval", { title: "Push?", options: [{ id: "push", label: "Push" }, { id: "discard", label: "Discard" }] }],
    ["push", "host.exec", { command: "true" }],
    ["done", "issue.update", { connection: "github", issue: key, addLabels: ["pdmux-done"] }],
    ["blocked", "issue.update", { connection: "github", issue: key, addLabels: ["pdmux-blocked"] }],
    ["checkfail", "issue.update", { connection: "github", issue: key, addLabels: ["pdmux-blocked"] }],
    ["quit", "agent.prompt", { text: "/exit" }],
    ["release", "lease.release", {}],
  ];
  const nodes = steps.map(([id, type, config], index) => ({ id, type, config, position: { x: Math.floor(index / 5) * 264, y: (index % 5) * 104 } }));
  const links: Array<[string, string, string]> = [
    ["trigger", "find", "success"], ["find", "claim", "found"], ["claim", "gate", "success"], ["gate", "skip", "skip"], ["gate", "pick", "start"],
    ["pick", "prep", "success"], ["prep", "start", "success"], ["start", "prompt", "success"], ["prompt", "wait", "success"],
    ["wait", "verify", "idle"], ["wait", "asked", "waiting"], ["wait", "ask_screen", "waiting"], ["asked", "verify", "continue"],
    ["verify", "screen", "success"], ["verify", "checkfail", "failure"], ["screen", "review", "success"], ["review", "push", "push"],
    ["push", "done", "success"], ["review", "blocked", "discard"], ["asked", "blocked", "stop"], ["push", "blocked", "failure"],
    ["wait", "blocked", "failure"], ["prep", "blocked", "failure"], ["start", "blocked", "failure"], ["prompt", "blocked", "failure"],
    ["screen", "blocked", "failure"], ["done", "quit", "success"], ["blocked", "quit", "success"], ["checkfail", "quit", "success"], ["quit", "release", "success"],
  ];
  return { nodes, edges: links.map(([from, to, when], index) => ({ id: `e${index + 1}`, from, to, when })) };
}

/** Where every card is on screen, and every point of every line that passes through a card other than its own two. */
type EdgeLabelBox = { id: string; source: string; target: string; when: string; x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

async function canvasGeometry(page: Page): Promise<{ cards: Record<string, { x: number; y: number; width: number; height: number }>; crossings: string[]; curves: number; labels: EdgeLabelBox[]; lines: Record<string, Point[]> }> {
  return page.evaluate(() => {
    const cards: Record<string, { x: number; y: number; width: number; height: number }> = {};
    for (const element of document.querySelectorAll<HTMLElement>(".svelte-flow__node")) {
      const box = element.getBoundingClientRect();
      cards[element.dataset.id ?? ""] = { x: box.x, y: box.y, width: box.width, height: box.height };
    }
    const crossings: string[] = [];
    const lines: Record<string, { x: number; y: number }[]> = {};
    for (const edge of document.querySelectorAll<SVGGElement>(".svelte-flow__edge")) {
      const path = edge.querySelector<SVGPathElement>("path.svelte-flow__edge-path");
      const id = edge.dataset.id ?? "";
      const label = document.querySelector<HTMLElement>(`[data-testid="workflow-edge"][data-edge-id="${id}"]`);
      const matrix = path?.getScreenCTM();
      if (!path || !matrix) continue;
      const length = path.getTotalLength();
      const points: { x: number; y: number }[] = [];
      for (let at = 0; at <= length + 2; at += 2) {
        const raw = path.getPointAtLength(Math.min(at, length));
        const point = new DOMPoint(raw.x, raw.y).matrixTransform(matrix);
        points.push({ x: point.x, y: point.y });
      }
      lines[id] = points;
      const source = label?.dataset.source ?? "";
      const target = label?.dataset.target ?? "";
      for (let at = 0; at <= length; at += 4) {
        const point = new DOMPoint(path.getPointAtLength(at).x, path.getPointAtLength(at).y).matrixTransform(matrix);
        for (const [cardId, box] of Object.entries(cards)) {
          if (cardId === source || cardId === target) continue;
          if (point.x > box.x + 2 && point.x < box.x + box.width - 2 && point.y > box.y + 2 && point.y < box.y + box.height - 2) {
            crossings.push(`${source}->${target} through ${cardId}`);
            break;
          }
        }
      }
    }
    const curves = document.querySelectorAll('[data-testid="workflow-edge"][data-route="curve"]').length;
    const labels = [...document.querySelectorAll<HTMLElement>('[data-testid="workflow-edge"]')].map((element) => {
      const box = element.getBoundingClientRect();
      return { id: element.dataset.edgeId ?? "", source: element.dataset.source ?? "", target: element.dataset.target ?? "", when: element.dataset.when ?? "", x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, height: box.height };
    });
    return { cards, crossings: [...new Set(crossings)], curves, labels, lines };
  });
}

test("[TC-PDFLOW-039] tidying up stands the main path in one column, steps branches out to the right, and runs no line through a card", async ({ page, request }, testInfo) => {
  test.setTimeout(90_000);
  const { nodes, edges } = issueWorkflow();
  const id = await createWorkflow(request, `layout-${Date.now().toString(36)}`, nodes, edges);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-node")).toHaveCount(21);
    await page.screenshot({ path: testInfo.outputPath("layout-before-1280.png") });

    await page.getByTestId("workflow-tidy").click();
    await expect(page.getByTestId("workflow-save")).toBeEnabled();
    // The fit after a tidy-up animates for 200 ms.
    await page.waitForTimeout(600);
    await page.screenshot({ path: testInfo.outputPath("layout-after-1280.png") });
    const { cards, crossings, curves, labels, lines } = await canvasGeometry(page);

    const main = ["trigger", "find", "claim", "gate", "pick", "prep", "start", "prompt", "wait", "verify", "screen", "review", "push", "done", "quit", "release"];
    const column = cards.trigger!.x;
    for (const [index, nodeId] of main.entries()) {
      expect(Math.abs(cards[nodeId]!.x - column), `${nodeId} is not in the main path's column`).toBeLessThanOrEqual(1);
      if (index > 0) expect(cards[nodeId]!.y, `${nodeId} is not below ${main[index - 1]}`).toBeGreaterThan(cards[main[index - 1]!]!.y);
    }
    for (const side of ["skip", "asked", "ask_screen", "checkfail", "blocked"]) {
      expect(cards[side]!.x, `${side} is not to the right of the main path`).toBeGreaterThan(column + cards.trigger!.width);
    }
    // The card eight branches end in sits next to the main path, not across the canvas.
    expect(cards.blocked!.x - column).toBeLessThan(cards.trigger!.width * 1.5);
    expect(crossings, "a line runs through a card").toEqual([]);
    expect(curves, "a line fell back to a curve").toBe(0);
    // A label names its own line, and a person can tell which: it is on its own line, it sits on no stretch
    // that a line from another card also uses, it is nearer to its own line than to any other, and it is not
    // on a card. Where along its line it sits is the layout's choice (the nearest stretch only that line uses,
    // which can be the last one into the target), so the old rule "before its own turn" is not asserted.
    // Lines from the same card share the run out of it, so a label is not checked against them in the loop below;
    // the loop after it does: among the branches of one card that leave on the same side, a label sits past the turn
    // of every branch that turns nearer. "Continue" once sat exactly where "Stop" turned down and read as Stop's label.
    const nearest = (points: Point[], at: Point): number => Math.min(...points.map((point) => Math.hypot(point.x - at.x, point.y - at.y)));
    const inside = (point: Point, label: EdgeLabelBox): boolean => Math.abs(point.x - label.x) < label.width / 2 - 1 && Math.abs(point.y - label.y) < label.height / 2 - 1;
    const across = labels.filter((label) => label.when !== "success" && Math.abs(label.x - (cards[label.source]!.x + cards[label.source]!.width / 2)) > 2);
    expect(across.length, "no branch label on a run across").toBeGreaterThanOrEqual(5);
    const centre = (nodeId: string): number => cards[nodeId]!.x + cards[nodeId]!.width / 2;
    for (const label of across) {
      const side = Math.sign(centre(label.target) - centre(label.source));
      const own = Math.abs(centre(label.target) - centre(label.source));
      const along = (label.x - centre(label.source)) * side;
      expect(along, `${label.source}'s ${label.when} label is not on its way to ${label.target}`).toBeGreaterThan(0);
      // It may sit on the last stretch into its target (along == own), not past it.
      expect(along, `${label.source}'s ${label.when} label is past ${label.target}`).toBeLessThanOrEqual(own + 1);
      // Every branch of the card counts, whatever row its label is on: the lines of one card no longer share one
      // row, and a label on a vertical stretch has no row of the run at all.
      for (const other of across) {
        if (other === label || other.source !== label.source) continue;
        const turn = (centre(other.target) - centre(label.source)) * side;
        if (turn > 0 && turn < own) expect(along, `${label.source}'s ${label.when} label sits where its ${other.when} line turns`).toBeGreaterThan(turn + 8);
      }
    }
    for (const label of labels) {
      const name = `${label.source}'s ${label.when} label to ${label.target}`;
      const own = lines[label.id];
      expect(own, `${name} has no line`).toBeTruthy();
      const ownDistance = nearest(own!, label);
      expect(ownDistance, `${name} is not on its own line`).toBeLessThanOrEqual(1.5);
      for (const [otherId, points] of Object.entries(lines)) {
        if (otherId === label.id || labels.find((other) => other.id === otherId)?.source === label.source) continue;
        expect(nearest(points, label), `${name} is nearer to the line ${otherId} than to its own`).toBeGreaterThan(ownDistance);
        expect(points.some((point) => inside(point, label)), `${name} sits on a stretch the line ${otherId} also uses`).toBe(false);
      }
      for (const [cardId, card] of Object.entries(cards)) {
        const overlaps = Math.abs(card.x + card.width / 2 - label.x) < (card.width + label.width) / 2 && Math.abs(card.y + card.height / 2 - label.y) < (card.height + label.height) / 2;
        expect(overlaps, `${name} is on the card ${cardId}`).toBe(false);
      }
    }
      // Failures are dashed; the main path is not.
    const dashes = await page.evaluate(() => [...document.querySelectorAll<SVGGElement>(".svelte-flow__edge")].map((edge) => ({
      when: document.querySelector<HTMLElement>(`[data-testid="workflow-edge"][data-edge-id="${edge.dataset.id}"]`)?.dataset.when ?? "",
      dash: getComputedStyle(edge.querySelector("path.svelte-flow__edge-path")!).strokeDasharray,
    })));
    expect(dashes.filter((entry) => entry.when === "failure").every((entry) => entry.dash !== "none")).toBe(true);
    expect(dashes.filter((entry) => entry.when !== "failure").every((entry) => entry.dash === "none")).toBe(true);

    // Opened again, it is drawn at a size a person can read, from its top, not shrunk to fit.
    await page.getByTestId("workflow-save").click();
    await expect(page.getByTestId("workflow-version")).toHaveText("Version 2");
    const readable = async (name: string): Promise<void> => {
      await ready(page, `/workflows/${id}`);
      await page.waitForTimeout(600);
      await page.screenshot({ path: testInfo.outputPath(name) });
      const frame = (await page.getByTestId("workflow-canvas").boundingBox())!;
      const opened = await canvasGeometry(page);
      expect(opened.cards.trigger!.width, "the first view is too small to read").toBeGreaterThanOrEqual(224 * 0.75 - 1);
      expect(opened.cards.trigger!.y - frame.y, "the first view does not start at the top").toBeLessThan(48);
      expect(opened.cards.trigger!.x, "the main path is off the left edge").toBeGreaterThanOrEqual(frame.x);
      expect(opened.crossings).toEqual([]);
    };
    await readable("layout-opened-1280.png");

    // A phone: the same, the main path from the left edge; the fit button still shows all of it.
    await page.setViewportSize({ width: 390, height: 844 });
    await readable("layout-opened-390.png");
    await page.getByTestId("workflow-fit").click();
    await page.waitForTimeout(600);
    await page.screenshot({ path: testInfo.outputPath("layout-fit-390.png") });
    expect((await canvasGeometry(page)).crossings).toEqual([]);
  } finally {
    await request.delete(`/api/workflows/${id}`);
  }
});
