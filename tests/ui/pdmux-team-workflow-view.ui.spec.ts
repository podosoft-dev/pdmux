import type { Browser, Page } from "@playwright/test";
import { expect, test } from "../helpers/disposable-users";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A workflow a teammate shares with me opens as the owner's to read: the editor and the run page offer only what the
 * share's level lets the API do. A member's own scope lets them manage its fleet (a personal scope always does), and
 * that once gave them the whole editor on a teammate's workflow, with every action the server then refused.
 */
const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";
const headers = { origin: base };

async function pageFor(browser: Browser, email: string, options: { phone?: boolean } = {}): Promise<Page> {
  const context = await browser.newContext({
    baseURL: base,
    storageState: { cookies: [], origins: [] },
    ...(options.phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }),
  });
  await context.addCookies([{ name: "locale", value: "en", url: base }]);
  const signIn = await context.request.post("/api/auth/sign-in/email", { data: { email, password: PASSWORD }, headers });
  expect(signIn.ok(), await signIn.text()).toBeTruthy();
  return context.newPage();
}

async function post(page: Page, path: string, data: object): Promise<{ id: string }> {
  const res = await page.request.post(path, { data, headers });
  expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as { id: string };
}

async function settle(page: Page, data: Record<string, boolean>, check: (caps: Record<string, unknown>) => boolean): Promise<void> {
  const res = await page.request.put("/api/account/settings", { data, headers });
  expect(res.ok(), await res.text()).toBeTruthy();
  await expect.poll(async () => check(await (await page.request.get("/api/account/capabilities")).json()), { timeout: 8000 }).toBe(true);
}

const flags = (caps: Record<string, unknown>): Record<string, boolean> => (caps.appFlags as Record<string, boolean> | undefined) ?? {};

/** A run that waits five minutes: long enough to look at its page and cancel it. */
const workflow = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "wait", type: "delay", name: "Wait a while", config: { ms: 300_000 }, position: { x: 0, y: 110 } },
  ],
  edges: [{ id: "e1", from: "start", to: "wait", when: "success" }],
});

/** What the editor's header and canvas offer, by test id: present (and drawn) or not. */
async function offered(page: Page): Promise<Record<string, boolean>> {
  const ids = ["workflow-add-node", "workflow-trace", "workflow-test-run", "workflow-start-run", "workflow-save", "workflow-more", "workflow-readonly", "workflow-share"];
  const out: Record<string, boolean> = {};
  for (const id of ids) out[id] = await page.getByTestId(id).first().isVisible();
  return out;
}

/** The "…" menu's items, by test id, after opening it; the menu is closed again. */
async function menuItems(page: Page): Promise<string[]> {
  await page.getByTestId("workflow-more").click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const items = await menu.locator("[data-testid]").evaluateAll((elements) =>
    elements.filter((element) => (element as HTMLElement).offsetParent !== null).map((element) => element.getAttribute("data-testid") ?? ""),
  );
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  return items;
}

async function runStatus(page: Page, runId: string): Promise<string> {
  return ((await (await page.request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status;
}

// admin storageState (project default). Toggles the teams setting, team sharing and workflows.
test("[TC-PDTEAM-191] [TC-PDTEAM-192] a teammate's workflow opens read only, offering only what the share's level allows, on a desk and a phone", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
  test.slow();
  const caps = (await (await page.request.get("/api/account/capabilities")).json()) as Record<string, unknown>;
  test.skip(!caps?.organization, "organizations not enabled");
  const stamp = Date.now();
  const lead = { email: `view-lead-${stamp}@example.com`, name: `Lead ${stamp}` };
  const mate = { email: `view-mate-${stamp}@example.com`, name: `Mate ${stamp}` };
  const leadId = await disposableUsers.create({ ...lead, password: PASSWORD });
  const mateId = await disposableUsers.create({ ...mate, password: PASSWORD });
  const pages: Page[] = [];
  let organizationId: string | undefined;
  let lead_: Page | undefined;
  let flowId = "";

  try {
    await settle(page, { teams: true, teamSharing: true, workflowsEnabled: true }, (c) => c.teams === true && flags(c).teamSharing === true && flags(c).workflowsEnabled === true);
    await expect.poll(async () => (await page.request.get("/api/shares/mine")).status(), { timeout: 8000 }).toBe(200);
    organizationId = (await post(page, "/api/auth/organization/create", { name: `View ${stamp}`, slug: `view-${stamp}` })).id;
    for (const userId of [leadId, mateId]) await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
    const opsName = `Ops ${stamp}`;
    const opsId = (await post(page, "/api/auth/organization/create-team", { name: opsName, organizationId })).id;
    for (const userId of [leadId, mateId]) await post(page, "/api/account/team-member", { teamId: opsId, userId });

    lead_ = await pageFor(browser, lead.email);
    const desk = await pageFor(browser, mate.email);
    const phone = await pageFor(browser, mate.email, { phone: true });
    pages.push(lead_, desk, phone);
    flowId = (await post(lead_, "/api/workflows", { definition: workflow(`Shared view ${stamp}`) })).id;
    // Turned on, so a member at `run` may start it.
    expect((await lead_.request.patch(`/api/workflows/${flowId}`, { data: { enabled: true }, headers })).ok()).toBe(true);
    const share = await post(lead_, "/api/shares", { resourceType: "workflow", workflowId: flowId, teamId: opsId, level: "view" });

    // At view, on a desk: read only, with the team it came through; nothing to add, trace, try, save or open in a menu.
    await ready(desk, `/workflows/${flowId}`);
    await expect(desk.getByTestId("workflow-readonly")).toBeVisible();
    await expect(desk.getByTestId("workflow-share")).toHaveText(`${opsName} · View`);
    expect(await offered(desk)).toEqual({
      "workflow-add-node": false, "workflow-trace": false, "workflow-test-run": false, "workflow-start-run": false,
      "workflow-save": false, "workflow-more": false, "workflow-readonly": true, "workflow-share": true,
    });
    // A step opens to read, its fields locked.
    await desk.locator('[data-testid="workflow-node"][data-node-id="wait"]').click();
    await expect(desk.getByTestId("workflow-node-name")).toBeDisabled();
    await desk.screenshot({ path: test.info().outputPath("view-desk.png") });

    // At view, on a phone: the same, and no "…" menu either.
    await ready(phone, `/workflows/${flowId}`);
    await expect(phone.getByTestId("workflow-readonly")).toBeVisible();
    expect(await offered(phone)).toMatchObject({ "workflow-add-node": false, "workflow-save": false, "workflow-more": false, "workflow-start-run": false });
    await phone.screenshot({ path: test.info().outputPath("view-phone.png") });

    // Only the owner can edit blocks or open the JSON editor.
    await ready(lead_, `/workflows/${flowId}`);
    expect(await offered(lead_)).toEqual({
      "workflow-add-node": true, "workflow-trace": true, "workflow-test-run": true, "workflow-start-run": false,
      "workflow-save": true, "workflow-more": true, "workflow-readonly": false, "workflow-share": false,
    });
    expect(await menuItems(lead_)).toEqual(["workflow-blocks", "workflow-json-open"]);

    // At run: Run is added, and nothing else.
    const raised = await lead_.request.patch(`/api/shares/${share.id}`, { data: { level: "run" }, headers });
    expect(raised.ok(), await raised.text()).toBe(true);
    await ready(desk, `/workflows/${flowId}`);
    await expect(desk.getByTestId("workflow-share")).toHaveText(`${opsName} · Run`);
    expect(await offered(desk)).toEqual({
      "workflow-add-node": false, "workflow-trace": false, "workflow-test-run": false, "workflow-start-run": true,
      "workflow-save": false, "workflow-more": false, "workflow-readonly": true, "workflow-share": true,
    });
    await desk.screenshot({ path: test.info().outputPath("run-desk.png") });
    // On a phone the header has no room for Run: it is the "…" menu's one item.
    await ready(phone, `/workflows/${flowId}`);
    expect(await offered(phone)).toMatchObject({ "workflow-add-node": false, "workflow-save": false, "workflow-more": true, "workflow-start-run": false });
    expect(await menuItems(phone)).toEqual(["workflow-start-run-menu"]);
    const more = await phone.getByTestId("workflow-more").boundingBox();
    expect(more && more.width >= 44 && more.height >= 44, `the menu button is ${JSON.stringify(more)}`).toBe(true);
    await phone.screenshot({ path: test.info().outputPath("run-phone.png") });

    // The member starts a run from the editor, as the API lets them at run.
    await desk.getByTestId("workflow-start-run").click();
    await desk.getByTestId("workflow-run-submit").click();
    await expect(desk.getByTestId("workflow-run-dialog")).toHaveCount(0);
    let mine = "";
    await expect.poll(async () => {
      const listed = (await (await desk.request.get(`/api/workflows/runs?workflowId=${flowId}`)).json()) as { runs: Array<{ id: string }> };
      mine = listed.runs[0]?.id ?? "";
      return mine;
    }, { timeout: 15_000 }).not.toBe("");
    const owners = ((await (await lead_.request.post(`/api/workflows/${flowId}/runs`, { data: { inputs: {} }, headers })).json()) as { run: { id: string } }).run.id;
    for (const runId of [mine, owners]) await expect.poll(() => runStatus(lead_!, runId), { timeout: 15_000 }).toBe("running");

    // The owner's run: nothing to pause or cancel for the member, on a desk or a phone.
    for (const reader of [desk, phone]) {
      await ready(reader, `/workflows/runs/${owners}`);
      await expect(reader.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "running");
      for (const id of ["workflow-run-cancel", "workflow-run-pause", "workflow-run-resume"]) await expect(reader.getByTestId(id)).toHaveCount(0);
    }
    // The run the member started: Cancel, and no Pause.
    await ready(phone, `/workflows/runs/${mine}`);
    await expect(phone.getByTestId("workflow-run-cancel")).toBeVisible();
    await expect(phone.getByTestId("workflow-run-pause")).toHaveCount(0);
    await phone.screenshot({ path: test.info().outputPath("own-run-phone.png") });
    await ready(desk, `/workflows/runs/${mine}`);
    await expect(desk.getByTestId("workflow-run-pause")).toHaveCount(0);
    await desk.getByTestId("workflow-run-cancel").click();
    await desk.getByTestId("workflow-run-cancel-confirm-confirm").click();
    await expect(desk.getByTestId("workflow-run-page")).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });
    // The owner still pauses and cancels their own.
    await ready(lead_, `/workflows/runs/${owners}`);
    await expect(lead_.getByTestId("workflow-run-pause")).toBeVisible();
    await expect(lead_.getByTestId("workflow-run-cancel")).toBeVisible();
  } finally {
    if (lead_ && flowId) {
      const listed = (await (await lead_.request.get(`/api/workflows/runs?workflowId=${flowId}`)).json()) as { runs?: Array<{ id: string; status: string; revision: number }> };
      for (const run of listed.runs ?? []) if (["running", "waiting", "paused", "queued"].includes(run.status)) await lead_.request.post(`/api/workflows/runs/${run.id}/cancel`, { data: { revision: run.revision }, headers });
      await lead_.request.delete(`/api/workflows/${flowId}`, { headers });
    }
    for (const opened of pages) await opened.context().close();
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: flags(caps).teamSharing === true, workflowsEnabled: flags(caps).workflowsEnabled === true }, headers });
  }
});
