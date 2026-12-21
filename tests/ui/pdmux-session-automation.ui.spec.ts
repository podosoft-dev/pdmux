import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { devices, type Locator } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { parseAgentVersion } from "../../apps/desktop/src/staging";

/**
 * Automated input is on by default and switched per session, from the pane, and the
 * pane says who holds the session — down to "somebody typed here, so the holder
 * stopped". Runs its own agent against a disposable host, exactly like the
 * presentation spec, so no shared terminal is typed into.
 *
 * ⚠ EXCLUSIVE: it turns the server-wide `automationEnabled` flag on, and puts back
 * what it found.
 */
test("[TC-PDAUTO-026] a pane allows automated input, shows who holds it, and a person typing stops the holder", { tag: "@exclusive" }, async ({ page, request, browser, context }) => {
  test.setTimeout(120_000);
  const repository = resolve(__dirname, "../..");
  const version = parseAgentVersion(await readFile(join(repository, "agent/internal/cli/version.go"), "utf8"));
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const binary = process.env.PDMUX_AUTOMATION_AGENT_BINARY ?? join(repository, `apps/web/static/agent/${version}/pdmux-agent-${platform}-${arch}${process.platform === "win32" ? ".exe" : ""}`);
  test.skip(!existsSync(binary), "Build the current platform's agent to test a real native PTY");

  const capabilities = await (await request.get("/api/account/capabilities")).json() as { appFlags?: { automationEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.automationEnabled ?? false;
  const saved = await readLayout(request);
  const directory = await mkdtemp(join(tmpdir(), "pdmux-automation-"));
  const config = join(directory, "agent.json");
  const nativeRoot = join(directory, "state/sessions", createHash("sha256").update(config).digest("hex").slice(0, 24));
  let hostId = "";
  let child: ReturnType<typeof spawn> | undefined;
  const sessions = (): { id: string }[] =>
    JSON.parse(execFileSync(binary, ["session", "list", "--root", nativeRoot, "--json"], { encoding: "utf8", windowsHide: true }));

  async function menuOf(pane: Locator): Promise<Locator> {
    await pane.locator("[data-pdmux-pane-more]").click();
    const menu = page.locator('[data-testid="pane-actions-menu"]');
    await expect(menu).toBeVisible();
    return menu;
  }

  /** The badge sits in the header, clear of the caption, and is shorter than the buttons beside it. */
  async function badgeGeometry(pane: Locator): Promise<void> {
    const result = await pane.evaluate(element => {
      const rect = (selector: string) => element.querySelector(selector)?.getBoundingClientRect().toJSON();
      return { header: rect(".pdmux-pane-head"), caption: rect(".pdmux-pane-caption"), actions: rect(".pdmux-pane-acts"), badge: rect("[data-pdmux-automation]") };
    });
    expect(result.badge!.width).toBeGreaterThan(12);
    expect(result.badge!.height).toBeLessThan(result.actions!.height);
    expect(result.badge!.x).toBeGreaterThanOrEqual(result.caption!.right - 1);
    expect(result.badge!.right).toBeLessThanOrEqual(result.actions!.right + 1);
    expect(result.badge!.y).toBeGreaterThanOrEqual(result.header!.y);
    expect(result.badge!.bottom).toBeLessThanOrEqual(result.header!.bottom + 1);
    expect(result.caption!.width).toBeGreaterThan(45);
  }

  /**
   * On a phone the pane draws no head: the header above it names the session and holds the pane's
   * buttons (2026-12 redesign), so the badge is measured there, against the session's name.
   */
  async function phoneBadgeGeometry(head: Locator): Promise<void> {
    const result = await head.evaluate(element => {
      const rect = (selector: string) => element.querySelector(selector)?.getBoundingClientRect().toJSON();
      return { header: element.getBoundingClientRect().toJSON(), caption: rect("[data-testid='phone-session-label']"), actions: rect("[data-testid='phone-pane-actions']"), badge: rect("[data-pdmux-automation]") };
    });
    expect(result.badge!.width).toBeGreaterThan(12);
    expect(result.badge!.height).toBeLessThan(result.actions!.height);
    expect(result.badge!.x).toBeGreaterThanOrEqual(result.caption!.right - 1);
    expect(result.badge!.right).toBeLessThanOrEqual(result.actions!.right + 1);
    expect(result.badge!.y).toBeGreaterThanOrEqual(result.header!.y);
    expect(result.badge!.bottom).toBeLessThanOrEqual(result.header!.bottom + 1);
    expect(result.caption!.width).toBeGreaterThan(45);
  }

  /** A menu taller than the room below its button scrolls inside the window instead of leaving it. */
  async function menuFits(menu: Locator): Promise<void> {
    const box = await menu.evaluate(element => ({ ...element.getBoundingClientRect().toJSON(), viewport: innerHeight }));
    expect(box.y).toBeGreaterThanOrEqual(-1);
    expect(box.bottom).toBeLessThanOrEqual(box.viewport + 1);
  }

  try {
    expect((await request.put("/api/account/settings", { data: { automationEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/hosts", { data: { label: `automation-${Date.now()}` } });
    expect(created.ok(), `Create the disposable host: ${await created.text()}`).toBe(true);
    hostId = (await created.json() as { id: string }).id;
    const minted = await request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "automation-test" } });
    expect(minted.ok()).toBe(true);
    const { token } = await minted.json() as { token: string };
    await writeFile(config, JSON.stringify({ server: process.env.PDMUX_AUTOMATION_AGENT_ORIGIN ?? test.info().project.use.baseURL, token, hostname: "automation-fixture", logLevel: "error" }), { mode: 0o600 });
    child = spawn(binary, ["run"], { env: { ...process.env, TMUX: "", TMUX_TMPDIR: directory, PDMUX_CONFIG: config, PDMUX_STATE_DIR: join(directory, "state") }, stdio: "ignore", windowsHide: true });
    await expect.poll(async () => ((await (await request.get(`/api/hosts/${hostId}`)).json()) as { connected: boolean }).connected).toBe(true);

    const slot = { id: "automation-pane", hostId, kind: "new", session: "automation-test", backend: "native", intent: "create" };
    await writeLayout(request, { name: saved?.name ?? "default", payload: { mode: "tab", slots: [slot], focusId: slot.id, sidebarOpen: false, dockOpen: false, filesOpen: false }, isDefault: true });
    // Short enough that the menu, with its automation rows, is taller than the room under its button.
    await page.setViewportSize({ width: 1280, height: 440 });
    await ready(page, "/terminals");
    const pane = page.locator(`[data-pdmux-pane="${slot.id}"]`);
    await expect.poll(() => sessions().length).toBe(1);
    const target = { backend: "native", sessionId: sessions()[0]!.id };
    const badge = pane.locator("[data-pdmux-automation]");

    // Nobody decided for it: on by the organization's default, with nothing on the pane to say so.
    await expect(pane.locator(".pdmux-pane-head")).toBeVisible();
    await expect(badge).toHaveCount(0);
    let menu = await menuOf(pane);
    await menuFits(menu);
    const toggle = menu.locator("[data-pdmux-automation-switch]");
    await expect(toggle).toHaveAttribute("aria-checked", "true");

    // The badge is already absent after release. Wait for the switch to be saved before
    // asking for a lease, since a successful probe would itself take one.
    async function setAutomation(enabled: boolean): Promise<void> {
      const [response] = await Promise.all([
        page.waitForResponse((reply) => reply.request().method() === "POST" && new URL(reply.url()).pathname === `/api/terminal/${hostId}/sessions/automation`),
        toggle.click(),
      ]);
      expect(response.ok(), await response.text()).toBe(true);
      expect(await response.json()).toMatchObject({ enabled });
    }

    // A person turns it off from the pane menu: the server refuses to hold it.
    await setAutomation(false);
    const refused = await request.post(`/api/terminal/${hostId}/sessions/lease`, { data: target });
    expect(refused.status()).toBe(409);
    expect((await refused.json() as { error: { code: string } }).error.code).toBe("SESSION_AUTOMATION_OFF");

    // And on again from the same place.
    await page.keyboard.press("Escape");
    menu = await menuOf(pane);
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await page.screenshot({ path: test.info().outputPath("off-menu.png") });
    await setAutomation(true);
    await page.keyboard.press("Escape");
    await expect(badge).toHaveCount(0);

    // A workflow or tool holds it.
    const leased = await request.post(`/api/terminal/${hostId}/sessions/lease`, { data: { ...target, ttlSec: 600 } });
    expect(leased.status(), await leased.text()).toBe(201);
    const leaseId = (await leased.json() as { leaseId: string }).leaseId;
    await expect(badge).toHaveAttribute("data-pdmux-automation", "leased");
    await expect(badge).toHaveAttribute("aria-label", /.+/);
    await badgeGeometry(pane);
    await page.screenshot({ path: test.info().outputPath("leased.png") });

    // On a 320px phone too: a hold shows, and without one the name has its whole width.
    const mobile = await browser.newContext({ ...devices["Pixel 7"], viewport: { width: 320, height: 640 }, storageState: await context.storageState() });
    try {
      const phone = await mobile.newPage();
      await ready(phone, "/");
      await phone.getByTestId("shell-tab-terminal").click();
      const phonePane = phone.getByTestId("phone-terminal-head");
      await expect(phone.locator(`[data-pdmux-pane="${slot.id}"]`)).toBeVisible();
      const phoneBadge = phonePane.locator("[data-pdmux-automation]");
      await expect(phoneBadge).toHaveAttribute("data-pdmux-automation", "leased");
      await phoneBadgeGeometry(phonePane);
      await phone.screenshot({ path: test.info().outputPath("phone-leased.png") });
      expect((await request.delete(`/api/terminal/leases/${leaseId}`)).ok()).toBe(true);
      await expect(phoneBadge).toHaveCount(0);
      const freeCaption = await phonePane.getByTestId("phone-session-label").evaluate(element => element.getBoundingClientRect().width);
      expect(freeCaption).toBeGreaterThan(45);
      const phoneMenu = await (async () => { await phonePane.locator("[data-pdmux-pane-more]").click(); return phone.locator('[data-testid="pane-actions-menu"]'); })();
      await expect(phoneMenu.locator("[data-pdmux-automation-switch]")).toHaveAttribute("aria-checked", "true");
      await phone.screenshot({ path: test.info().outputPath("phone-free-menu.png") });
    } finally {
      await mobile.close();
    }
    expect((await request.post(`/api/terminal/${hostId}/sessions/lease`, { data: { ...target, ttlSec: 600 } })).status()).toBe(201);
    await expect(badge).toHaveAttribute("data-pdmux-automation", "leased");

    // A person types into the held session: the holder stops, and the pane says so.
    await pane.locator("[data-pdmux-surface]").click();
    await page.keyboard.type("x");
    await expect(badge).toHaveAttribute("data-pdmux-automation", "intervened", { timeout: 20_000 });
    await badgeGeometry(pane);
    menu = await menuOf(pane);
    await menuFits(menu);
    await expect(menu.locator("[data-pdmux-automation-note]")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("intervened-menu.png") });
    await menu.locator("[data-pdmux-automation-release]").click();
    await expect(badge).toHaveCount(0);
    await page.keyboard.press("Backspace");

    // Turned off from the same menu: nothing can hold it.
    menu = await menuOf(pane);
    await expect(menu.locator("[data-pdmux-automation-switch]")).toHaveAttribute("aria-checked", "true");
    await setAutomation(false);
    await expect(badge).toHaveCount(0);
    const afterRelease = await request.post(`/api/terminal/${hostId}/sessions/lease`, { data: target });
    expect(afterRelease.status()).toBe(409);
    expect(await afterRelease.json()).toMatchObject({ error: { code: "SESSION_AUTOMATION_OFF" } });
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    await writeLayout(request, saved).catch(() => undefined);
    await request.put("/api/account/settings", { data: { automationEnabled: flagWas } }).catch(() => undefined);
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolveExit => child!.once("exit", resolveExit));
      child.kill("SIGTERM");
      await exited;
    }
    if (existsSync(join(nativeRoot, "endpoint.json"))) {
      for (const session of sessions()) execFileSync(binary, ["session", "terminate", session.id, "--root", nativeRoot], { stdio: "ignore", windowsHide: true });
      await expect.poll(() => {
        try { execFileSync(binary, ["session", "stop", "--root", nativeRoot], { stdio: "ignore", windowsHide: true }); return true; }
        catch { return false; }
      }, { timeout: 10_000 }).toBe(true);
    }
    try {
      if (hostId) expect((await request.delete(`/api/hosts/${hostId}`).catch(() => null))?.ok()).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
