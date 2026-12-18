import { randomUUID } from "node:crypto";
import type { Browser, Page } from "@playwright/test";
import { agentDownstreamSchema, agentUpstreamSchema } from "@pdmux/protocol";
import { WebSocket } from "ws";
import { expect, test } from "../helpers/disposable-users";
import { ready } from "../helpers/pdmux-hydration";

/**
 * Team sharing in the lists: the host list, the terminal target picker and the workflow list show
 * mine, the organization's and a team's entries together, filter them, mark what is shared, and leave
 * out what a shared entry's level does not allow.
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

const sharingOn = (caps: Record<string, unknown>): boolean => (caps.appFlags as Record<string, boolean> | undefined)?.teamSharing === true;

async function settle(page: Page, data: Record<string, boolean>, check: (caps: Record<string, unknown>) => boolean): Promise<void> {
  const res = await page.request.put("/api/account/settings", { data, headers });
  expect(res.ok(), await res.text()).toBeTruthy();
  await expect.poll(async () => check(await (await page.request.get("/api/account/capabilities")).json()), { timeout: 8000 }).toBe(true);
}

/**
 * Waits until the share routes see the switch as `on`. They read it through a cache of their own
 * (`apps/api/src/fleet/team-sharing-enabled.ts`, 3 s) that the capabilities do not share, so a share
 * made right after `settle` could still get 404 `TEAM_SHARING_DISABLED`; the lists read it there too.
 */
async function shareRoutes(page: Page, on: boolean): Promise<void> {
  await expect.poll(async () => (await page.request.get("/api/shares/mine")).status(), { timeout: 8000 }).toBe(on ? 200 : 404);
}

const workflow = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "wait", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 110 } },
  ],
  edges: [{ id: "e1", from: "start", to: "wait", when: "success" }],
});

/**
 * Connects as the host's agent and reports one native session in a heartbeat: a session share counts
 * only while the host's latest heartbeat lists the session. The caller closes the socket.
 */
async function reportSession(page: Page, hostId: string, sessionId: string): Promise<WebSocket> {
  const minted = await page.request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "team-lists-test" }, headers });
  expect(minted.ok(), await minted.text()).toBeTruthy();
  const { token } = (await minted.json()) as { token: string };
  const url = new URL("/agent/ws", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { "x-api-key": token } });
  const send = (value: unknown): void => socket.send(JSON.stringify(agentUpstreamSchema.parse(value)));
  let welcomed = false;
  socket.on("open", () => send({ type: "hello", hello: { protocolVersion: 1, agentVersion: "0.12.3", hostname: "test-agent", os: "linux", arch: "amd64", capabilities: [] } }));
  socket.on("message", (raw) => {
    const parsed = agentDownstreamSchema.safeParse(JSON.parse(raw.toString()) as unknown);
    if (!parsed.success) return;
    if (parsed.data.type === "welcome") {
      welcomed = true;
      send({ type: "heartbeat", heartbeat: { ts: Math.floor(Date.now() / 1000), sessions: [{ name: "shared", backend: "native", sessionId, attached: 0, windows: 1 }] } });
    }
    if (parsed.data.type === "ping") send({ type: "pong", ts: Math.floor(Date.now() / 1000) });
  });
  await expect.poll(() => welcomed, { timeout: 10_000 }).toBe(true);
  return socket;
}

const hostRow = (page: Page, label: string) => page.locator("tr", { has: page.getByTestId(`host-open-${label}`) });

// admin storageState (project default). Toggles the teams setting and the team sharing switch.
test("[TC-PDTEAM-135] [TC-PDTEAM-136] [TC-PDTEAM-137] [TC-PDTEAM-138] [TC-PDTEAM-139] [TC-PDTEAM-140] [TC-PDTEAM-141] [TC-PDTEAM-142] [TC-PDTEAM-143] [TC-PDTEAM-144] [TC-PDTEAM-154] lists show, filter and mark team shares", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
  test.slow();
  const caps = await (await page.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const stamp = Date.now();
  const lead = { email: `list-lead-${stamp}@example.com`, name: `Lead ${stamp}` };
  const mate = { email: `list-mate-${stamp}@example.com`, name: `Mate ${stamp}` };
  const loner = { email: `list-loner-${stamp}@example.com`, name: `Loner ${stamp}` };
  const leadId = await disposableUsers.create({ ...lead, password: PASSWORD });
  const mateId = await disposableUsers.create({ ...mate, password: PASSWORD });
  const lonerId = await disposableUsers.create({ ...loner, password: PASSWORD });
  const pages: Page[] = [];
  const agents: WebSocket[] = [];
  let organizationId: string | undefined;

  try {
    await settle(page, { teams: true, teamSharing: true }, (c) => c.teams === true && sharingOn(c));
    await shareRoutes(page, true);
    organizationId = (await post(page, "/api/auth/organization/create", { name: `Lists ${stamp}`, slug: `lists-${stamp}` })).id;
    for (const userId of [leadId, mateId, lonerId]) await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
    const opsName = `Ops ${stamp}`;
    // 30 rockets: cut to 24 code points in a list cell, never inside an emoji.
    const longName = `${"🚀".repeat(30)} Platform ${stamp}`;
    const opsId = (await post(page, "/api/auth/organization/create-team", { name: opsName, organizationId })).id;
    const longId = (await post(page, "/api/auth/organization/create-team", { name: longName, organizationId })).id;
    for (const teamId of [opsId, longId]) for (const userId of [leadId, mateId]) await post(page, "/api/account/team-member", { teamId, userId });

    const leadPage = await pageFor(browser, lead.email);
    const matePage = await pageFor(browser, mate.email);
    const lonerPage = await pageFor(browser, loner.email);
    pages.push(leadPage, matePage, lonerPage);
    const viewHost = `view-host-${stamp}`;
    const operateHost = `op-host-${stamp}`;
    const sessionHost = `session-host-${stamp}`;
    const mateHost = `mate-host-${stamp}`;
    const viewHostId = (await post(leadPage, "/api/hosts", { label: viewHost })).id;
    const operateHostId = (await post(leadPage, "/api/hosts", { label: operateHost })).id;
    const sessionHostId = (await post(leadPage, "/api/hosts", { label: sessionHost })).id;
    await post(matePage, "/api/hosts", { label: mateHost });
    await post(lonerPage, "/api/hosts", { label: `loner-host-${stamp}` });
    const flowName = `Shared flow ${stamp}`;
    const flowId = (await post(leadPage, "/api/workflows", { definition: workflow(flowName) })).id;

    await post(leadPage, "/api/shares", { resourceType: "host", hostId: viewHostId, teamId: opsId, level: "view" });
    await post(leadPage, "/api/shares", { resourceType: "host", hostId: operateHostId, teamId: longId, level: "operate", confirmOperate: true });
    // Shared through both teams: listed once, at the higher level.
    await post(leadPage, "/api/shares", { resourceType: "host", hostId: operateHostId, teamId: opsId, level: "view" });
    await post(leadPage, "/api/shares", { resourceType: "workflow", workflowId: flowId, teamId: opsId, level: "run" });
    const sessionKey = randomUUID();
    agents.push(await reportSession(leadPage, sessionHostId, sessionKey));
    await post(leadPage, "/api/shares", { resourceType: "session", hostId: sessionHostId, sessionKey, teamId: opsId, level: "view" });

    // The member's host list: all, mine and team, each shared row with its team and level.
    await ready(matePage, "/hosts");
    const filter = matePage.getByTestId("hosts-origin");
    await expect(filter).toBeVisible();
    await expect(filter.getByTestId("hosts-origin-organization")).toHaveCount(0);
    await expect(hostRow(matePage, viewHost)).toHaveCount(1);
    await expect(hostRow(matePage, operateHost)).toHaveCount(1);
    await expect(matePage.getByTestId(`host-share-${viewHost}`)).toHaveText(`${opsName} · View`);
    const longBadge = matePage.getByTestId(`host-share-${operateHost}`);
    await expect(longBadge).toHaveText(`${"🚀".repeat(24)}… · Operate`);
    await expect(matePage.getByTestId(`host-share-${mateHost}`)).toHaveCount(0);
    // Somebody else's host: no tick-box and no owner's menu.
    await expect(matePage.getByTestId(`host-menu-${viewHost}`)).toHaveCount(0);
    await expect(matePage.getByTestId(`host-select-${viewHost}`)).toHaveCount(0);

    await filter.getByTestId("hosts-origin-team").click();
    await expect(hostRow(matePage, mateHost)).toHaveCount(0);
    await expect(hostRow(matePage, viewHost)).toHaveCount(1);
    // An action has no time limit of its own and would wait out the whole test (90 s on a fresh stack
    // went to this click and said nothing else): ten seconds, so a failure names what it waited for.
    await matePage.getByTestId("hosts-origin-team-select").click({ timeout: 10_000 });
    await matePage.getByRole("option", { name: "🚀".repeat(24) + "…" }).click({ timeout: 10_000 });
    await expect(hostRow(matePage, viewHost)).toHaveCount(0);
    await expect(hostRow(matePage, operateHost)).toHaveCount(1);
    await filter.getByTestId("hosts-origin-mine").click();
    await expect(hostRow(matePage, mateHost)).toHaveCount(1);
    await expect(hostRow(matePage, operateHost)).toHaveCount(0);
    await filter.getByTestId("hosts-origin-all").click();

    // The owner sees the shared host once, as theirs, with the shared mark.
    await ready(leadPage, "/hosts");
    await expect(hostRow(leadPage, viewHost)).toHaveCount(1);
    await expect(leadPage.getByTestId(`host-share-${viewHost}`)).toHaveText("Shared");
    await expect(leadPage.getByTestId(`host-share-${operateHost}`)).toHaveText("Shared with 2 teams");

    // A host shared with me, at any level, is not mine to connect a coding CLI to: its page has no such
    // section (the key, the MCP add command, the host guidance). Its owner's page has it.
    await ready(matePage, `/hosts/${viewHostId}`);
    await expect(matePage.getByTestId("host-header")).toBeVisible();
    await expect(matePage.getByTestId("host-connection")).toHaveCount(0);
    await ready(leadPage, `/hosts/${viewHostId}`);
    await expect(leadPage.getByTestId("host-connection")).toBeVisible();
    await ready(matePage, "/hosts");

    // The badge leads to that team's sharing tab.
    await matePage.getByTestId(`host-share-${viewHost}`).click();
    await expect(matePage).toHaveURL(new RegExp(`/teams/${opsId}\\?tab=sharing$`));

    // The terminal picker: shared hosts carry their team, a session shared on its own is one more host
    // that offers only its session.
    await ready(matePage, "/terminals");
    await matePage.getByTestId("add-terminal").click();
    const picker = matePage.locator("[data-pdmux-popover='target-picker']");
    await expect(picker).toBeVisible();
    await expect(picker.locator(`[data-pdmux-host="${viewHostId}"]`)).toContainText(`${opsName} · View`);
    const sessionChip = picker.locator(`[data-pdmux-host="${sessionHostId}"]`);
    await expect(sessionChip).toHaveAttribute("data-pdmux-shared", "true");
    await sessionChip.click();
    await expect(picker.locator("[data-pdmux-backend='native']")).toHaveCount(1);
    await expect(picker.locator("[data-pdmux-action='new']")).toHaveCount(0);
    await expect(picker.locator("[data-pdmux-action='shell']")).toHaveCount(0);
    await picker.getByTestId("picker-origin-mine").click();
    await expect(picker.locator(`[data-pdmux-host="${sessionHostId}"]`)).toHaveCount(0);
    await picker.locator("[data-pdmux-action='cancel']").click();

    // The workflow list: a shared workflow with its team and level, and none of the owner's actions.
    await ready(matePage, "/workflows");
    const flowRow = matePage.locator("tr", { has: matePage.locator(`[data-workflow-id="${flowId}"]`) });
    await expect(flowRow.getByTestId("workflow-row-share")).toHaveText(`${opsName} · Run`);
    await flowRow.getByTestId("workflow-row-actions").click();
    await expect(matePage.getByTestId("workflow-action-run")).toBeVisible();
    await expect(matePage.getByTestId("workflow-action-open")).toBeVisible();
    for (const action of ["edit", "duplicate", "export", "delete"]) await expect(matePage.getByTestId(`workflow-action-${action}`)).toHaveCount(0);
    await matePage.keyboard.press("Escape");

    // A phone: the same filter and marks, 44px to press, and the long name inside the screen.
    const phone = await pageFor(browser, mate.email, { phone: true });
    pages.push(phone);
    await ready(phone, "/hosts");
    for (const kind of ["all", "mine", "team"]) {
      const box = await phone.getByTestId(`hosts-origin-${kind}`).boundingBox();
      expect(box?.height ?? 0, `${kind} chip height`).toBeGreaterThanOrEqual(44);
    }
    const badge = phone.getByTestId(`host-share-${operateHost}`);
    await expect(badge).toBeVisible();
    const tap = await badge.evaluate((element) => Number.parseFloat(getComputedStyle(element, "::after").height));
    expect(tap, "badge tap height").toBeGreaterThanOrEqual(44);
    const right = await badge.evaluate((element) => element.getBoundingClientRect().right);
    expect(right).toBeLessThanOrEqual(390);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    // A person in no team: no filter, no marks.
    await ready(lonerPage, "/hosts");
    await expect(lonerPage.getByTestId(`host-open-loner-host-${stamp}`)).toBeVisible();
    await expect(lonerPage.getByTestId("hosts-origin")).toHaveCount(0);
    await expect(lonerPage.locator("[data-pdmux-share]")).toHaveCount(0);

    // The switch off: the list as before, no filter, no marks, no shared host.
    await settle(page, { teamSharing: false }, (c) => !sharingOn(c));
    await shareRoutes(page, false);
    await ready(matePage, "/hosts");
    await expect(hostRow(matePage, mateHost)).toHaveCount(1);
    await expect(matePage.getByTestId("hosts-origin")).toHaveCount(0);
    await expect(matePage.locator("[data-pdmux-share]")).toHaveCount(0);
    await expect(hostRow(matePage, viewHost)).toHaveCount(0);
    await ready(matePage, "/workflows");
    await expect(matePage.getByTestId("workflows-origin")).toHaveCount(0);
  } finally {
    for (const agent of agents) agent.close();
    for (const opened of pages) await opened.context().close();
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: caps.appFlags?.teamSharing === true }, headers });
  }
});
