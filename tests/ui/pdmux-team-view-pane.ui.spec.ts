import type { Browser, Page } from "@playwright/test";
import { agentDownstreamSchema, agentUpstreamSchema } from "@pdmux/protocol";
import { WebSocket } from "ws";
import { expect, test } from "../helpers/disposable-users";
import { ready } from "../helpers/pdmux-hydration";

/**
 * A terminal a team shares with me to view, in its own window, when its session goes away. The host is an
 * agent this test speaks for: it reports one tmux session, attaches the pane at another screen's size, then
 * ends it (tmux prints "[exited]"), and on the next open answers that the session is gone, as a 0.1.52 agent
 * does for a viewer.
 */
const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const PASSWORD = "Podokit3e-Str0ng!pw";
const headers = { origin: base };
const TMUX_ID = "$4";
const NAME = "pdx-gap";

async function pageFor(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: base, storageState: { cookies: [], origins: [] }, viewport: { width: 1280, height: 800 } });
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
  // The share routes read the switch through a cache of their own (3 s).
  if (data.teamSharing !== undefined) await expect.poll(async () => (await page.request.get("/api/shares/mine")).status(), { timeout: 8000 }).toBe(data.teamSharing ? 200 : 404);
}

/** The host's agent: `answer` says what the next pane open gets. */
async function agent(page: Page, hostId: string): Promise<{ socket: WebSocket; answer: "attach" | "gone"; end(): void }> {
  const minted = await page.request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "team-view-pane-test" }, headers });
  expect(minted.ok(), await minted.text()).toBeTruthy();
  const { token } = (await minted.json()) as { token: string };
  const url = new URL("/agent/ws", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, { headers: { "x-api-key": token } });
  const send = (value: unknown): void => socket.send(JSON.stringify(agentUpstreamSchema.parse(value)));
  const terminal = (frame: Record<string, unknown>): void => send({ type: "terminal", frame });
  let welcomed = false;
  const opened: string[] = [];
  const host = {
    socket,
    answer: "attach" as "attach" | "gone",
    end: (): void => { for (const termId of opened.splice(0)) { terminal({ type: "output", termId, data: "\r\n[exited]\r\n" }); terminal({ type: "exit", termId, code: 0 }); } },
  };
  socket.on("open", () => send({ type: "hello", hello: { protocolVersion: 1, agentVersion: "0.1.52", hostname: "view-pane-agent", os: "linux", arch: "amd64", capabilities: [], terminal: { nativeSessions: true, screenProtocol: 1 } } }));
  socket.on("message", (raw) => {
    const parsed = agentDownstreamSchema.safeParse(JSON.parse(raw.toString()) as unknown);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "welcome") {
      welcomed = true;
      send({ type: "heartbeat", heartbeat: { ts: Math.floor(Date.now() / 1000), sessions: [{ name: NAME, backend: "tmux", tmuxId: TMUX_ID, attached: 1, windows: 1 }] } });
    }
    if (frame.type === "ping") send({ type: "pong", ts: Math.floor(Date.now() / 1000) });
    if (frame.type !== "terminal" || frame.frame.type !== "open") return;
    const termId = frame.frame.termId;
    if (host.answer === "gone") { terminal({ type: "error", termId, message: "SESSION_NOT_FOUND" }); return; }
    opened.push(termId);
    terminal({ type: "ready", termId, pid: 1, backend: "tmux", tmuxId: TMUX_ID });
    // Another screen owns the size, and it is not this window's.
    terminal({ type: "size", termId, cols: 60, rows: 12, owner: false });
    terminal({ type: "output", termId, data: `[${NAME}] watching\r\n` });
  });
  await expect.poll(() => welcomed, { timeout: 10_000 }).toBe(true);
  return host;
}

const VIEWER_GONE = "It is shared with you to view, so it cannot be opened again here.";
const OWNER_GONE = 'Use "Open a new session with the same name" above';

// admin storageState (project default). Toggles the teams setting and the team sharing switch.
test("[TC-PDTEAM-196] [TC-PDTEAM-197] [TC-PDTEAM-198] a view pane in its own window: read only, no fit, and a gone session ends it with the viewer's words and no reconnecting line", { tag: "@exclusive" }, async ({ page, browser, disposableUsers }) => {
  test.slow();
  const caps = await (await page.request.get("/api/account/capabilities")).json();
  test.skip(!caps?.organization, "organizations not enabled");
  const stamp = Date.now();
  const owner = { email: `view-owner-${stamp}@example.com`, name: `Owner ${stamp}` };
  const viewer = { email: `view-viewer-${stamp}@example.com`, name: `Viewer ${stamp}` };
  const ownerId = await disposableUsers.create({ ...owner, password: PASSWORD });
  const viewerId = await disposableUsers.create({ ...viewer, password: PASSWORD });
  const pages: Page[] = [];
  let host: Awaited<ReturnType<typeof agent>> | null = null;
  let organizationId: string | undefined;
  try {
    await settle(page, { teams: true, teamSharing: true }, (c) => c.teams === true && sharingOn(c));
    organizationId = (await post(page, "/api/auth/organization/create", { name: `View ${stamp}`, slug: `view-${stamp}` })).id;
    for (const userId of [ownerId, viewerId]) await post(page, "/api/account/org-member", { organizationId, userId, role: "member" });
    const teamId = (await post(page, "/api/auth/organization/create-team", { name: `Watch ${stamp}`, organizationId })).id;
    for (const userId of [ownerId, viewerId]) await post(page, "/api/account/team-member", { teamId, userId });
    const ownerPage = await pageFor(browser, owner.email);
    const viewerPage = await pageFor(browser, viewer.email);
    pages.push(ownerPage, viewerPage);
    const hostId = (await post(ownerPage, "/api/hosts", { label: `view-pane-${stamp}` })).id;
    await post(ownerPage, "/api/shares", { resourceType: "host", hostId, teamId, level: "view" });
    host = await agent(ownerPage, hostId);
    const window = `/terminal?host=${hostId}&kind=attach&session=${NAME}&tmuxId=${encodeURIComponent(TMUX_ID)}`;

    // Open: the window knows it is a view pane, and offers no size it cannot take.
    await ready(viewerPage, window);
    const pane = viewerPage.locator("[data-pdmux-pane]");
    await expect(pane).toContainText(`[${NAME}] watching`);
    await expect(pane.locator("[data-pdmux-read-only-mark]")).toBeVisible();
    await expect(pane.locator("[data-pdmux-size-take]")).toHaveCount(0);

    // The session is killed under the open pane: it ends, and nothing says it is reconnecting.
    host.end();
    await expect(pane).toContainText("[exited]");
    await viewerPage.waitForTimeout(2_000);
    await expect(pane.locator("[data-pdmux-transport]")).toHaveCount(0);
    await expect(pane.locator("[data-pdmux-size-take]")).toHaveCount(0);

    // Opened again after the kill: the agent says the session is gone. A viewer's words, and no reconnecting line.
    host.answer = "gone";
    await ready(viewerPage, window);
    await expect(pane).toContainText(VIEWER_GONE);
    await expect(pane).not.toContainText(OWNER_GONE);
    await viewerPage.waitForTimeout(2_000);
    await expect(pane.locator("[data-pdmux-transport]")).toHaveCount(0);

    // Control: the owner's window keeps today's words.
    await ready(ownerPage, window);
    const own = ownerPage.locator("[data-pdmux-pane]");
    await expect(own).toContainText(OWNER_GONE);
    await expect(own.locator("[data-pdmux-read-only-mark]")).toHaveCount(0);
  } finally {
    host?.socket.close();
    for (const opened of pages) await opened.context().close();
    if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
    await page.request.put("/api/account/settings", { data: { teams: caps.teams === true, teamSharing: caps.appFlags?.teamSharing === true }, headers });
  }
});
