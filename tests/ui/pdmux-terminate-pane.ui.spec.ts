import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAgentVersion } from "../../apps/desktop/src/staging";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { expect, test } from "../helpers/pdmux-test";
import { openSidebar } from "../helpers/shell";

/**
 * Ending a session that is on the grid. The specs before this one only ended sessions no pane
 * showed, so a pane left behind on an ended session passed them all.
 *
 * A real agent with its own tmux server: what must not happen is a session coming back.
 */
interface NativeSession { id: string; pid: number; name: string }
interface Fixture {
  hostId: string;
  /** tmux session ids by name. */
  tmuxIds: Record<string, string>;
  tmux: (...args: string[]) => string;
  tmuxNames: () => string[];
  natives: () => NativeSession[];
}

test.skip(process.platform === "win32", "tmux sessions need a POSIX host");

async function withHost(request: APIRequestContext, baseURL: string | undefined, tmuxSessions: string[], run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const repository = resolve(__dirname, "../..");
  const version = parseAgentVersion(await readFile(join(repository, "agent/internal/cli/version.go"), "utf8"));
  const binary = process.env.PDMUX_PRESENTATION_AGENT_BINARY ?? join(repository, `apps/web/static/agent/${version}/pdmux-agent-${process.platform}-${process.arch === "arm64" ? "arm64" : "amd64"}`);
  test.skip(!existsSync(binary), "Build the current platform's agent to test a real session");
  try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { test.skip(true, "tmux is not installed"); }

  const saved = await readLayout(request);
  const directory = await mkdtemp(join(tmpdir(), "pdmux-terminate-"));
  const config = join(directory, "agent.json");
  const nativeRoot = join(directory, "state/sessions", createHash("sha256").update(config).digest("hex").slice(0, 24));
  const env = { ...process.env, TMUX: "", TMUX_TMPDIR: directory };
  const socketDirectory = join(directory, `tmux-${process.getuid?.() ?? 0}`);
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-S", join(socketDirectory, "default"), ...args], { env, encoding: "utf8" }).trim();
  const engine = (...args: string[]): string => execFileSync(binary, ["session", ...args, "--root", nativeRoot], { encoding: "utf8" });
  const natives = (): NativeSession[] => (existsSync(join(nativeRoot, "endpoint.json")) ? (JSON.parse(engine("list", "--json")) as NativeSession[]) : []);
  let hostId = "";
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(socketDirectory, { mode: 0o700 });
    for (const name of tmuxSessions) tmux("-f", "/dev/null", "new-session", "-d", "-s", name, "exec /bin/sh");
    const tmuxIds = Object.fromEntries(tmuxSessions.map((name) => [name, tmux("display-message", "-p", "-t", `=${name}:`, "#{session_id}")]));
    const created = await request.post("/api/hosts", { data: { label: `terminate-${Date.now()}` } });
    expect(created.ok(), await created.text()).toBe(true);
    hostId = ((await created.json()) as { id: string }).id;
    const minted = await request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "terminate-test" } });
    expect(minted.ok()).toBe(true);
    const { token } = (await minted.json()) as { token: string };
    await writeFile(config, JSON.stringify({ server: process.env.PDMUX_PRESENTATION_AGENT_ORIGIN ?? baseURL, token, hostname: "terminate-fixture", logLevel: "error", hooks: false }), { mode: 0o600 });
    child = spawn(binary, ["run"], { env: { ...env, PDMUX_CONFIG: config, PDMUX_STATE_DIR: join(directory, "state") }, stdio: "ignore" });
    await expect.poll(async () => ((await (await request.get(`/api/hosts/${hostId}`)).json()) as { connected: boolean }).connected, { timeout: 15_000 }).toBe(true);
    await run({ hostId, tmuxIds, tmux, natives, tmuxNames: () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort() });
  } finally {
    await writeLayout(request, saved).catch(() => undefined);
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((done) => child!.once("exit", done));
      child.kill("SIGTERM");
      await exited;
    }
    if (existsSync(join(nativeRoot, "endpoint.json"))) {
      for (const session of natives()) engine("terminate", session.id);
      await expect.poll(() => { try { engine("stop"); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(true);
    }
    try { tmux("kill-server"); } catch { /* It ended with its last session. */ }
    if (hostId) await request.delete(`/api/hosts/${hostId}`);
    await rm(directory, { recursive: true, force: true });
  }
}

const seed = (request: APIRequestContext, name: string, slots: unknown[], focusId: string): Promise<void> =>
  writeLayout(request, { name, isDefault: true, payload: { mode: "split4", page: 0, zoomId: null, focusId, slots, sidebarOpen: true, dockOpen: false, filesOpen: false } });

const savedIds = async (request: APIRequestContext): Promise<(string | null)[]> =>
  ((await readLayout(request))?.payload.slots as ({ id: string } | null)[]).map((slot) => slot?.id ?? null);

const shownIds = (page: Page): Promise<(string | null)[]> =>
  page.locator("[data-pdmux-pane]").evaluateAll((panes) => panes.map((pane) => pane.getAttribute("data-pdmux-pane")).sort());

async function confirmEnd(page: Page, name: string): Promise<void> {
  const confirm = page.getByTestId("session-terminate-confirm");
  await expect(confirm.getByTestId("session-terminate-target")).toContainText(name);
  await confirm.getByTestId("session-terminate-confirm-confirm").click();
  await expect(confirm).toBeHidden();
}

/**
 * From here on the page is answered the host list the server answers now, as it is between the
 * end of a session and the host's next report. Answers how many reads were served that way.
 */
async function holdHostList(page: Page, sessions: string[]): Promise<() => number> {
  const earlier = (await (await page.request.get("/api/hosts")).json()) as unknown;
  for (const name of sessions) expect(JSON.stringify(earlier)).toContain(`"${name}"`);
  let served = 0;
  await page.route("**/api/hosts", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    served += 1;
    await route.fulfill({ json: earlier });
  });
  return () => served;
}

test("[TC-PDWEB-597] [TC-PDWEB-598] [TC-PDWEB-599] [TC-PDWEB-605] [TC-PDWEB-606] ending a session on the grid empties its pane, drops its row and leaves the others", async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const layoutName = (await readLayout(request))?.name ?? "default";
  await withHost(request, test.info().project.use.baseURL, ["end-tmux", "end-menu", "end-stays"], async ({ hostId, tmuxIds, tmux, tmuxNames, natives }) => {
    const tmuxSlot = (id: string, session: string): object => ({ id, hostId, kind: "attach", backend: "tmux", session, tmuxId: tmuxIds[session] });
    await seed(request, layoutName, [
      { id: "p-native", hostId, kind: "new", backend: "native", session: "end-native", intent: "create" },
      tmuxSlot("p-tmux", "end-tmux"),
      tmuxSlot("p-menu", "end-menu"),
      tmuxSlot("p-stays", "end-stays"),
    ], "p-stays");
    await ready(page, "/terminals");
    await openSidebar(page);
    await expect.poll(() => natives().map((session) => session.name)).toEqual(["end-native"]);
    await expect.poll(() => tmux("list-clients", "-F", "#{session_name}").split("\n").sort()).toEqual(["end-menu", "end-stays", "end-tmux"]);

    const host = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${hostId}']`);
    if ((await host.getAttribute("data-pdmux-collapsed")) === "true") await host.locator("[data-pdmux-fold]").click();
    const rows = page.locator(`[data-pdmux-sessions='${hostId}']`);
    const askInList = async (name: string): Promise<void> => {
      await expect(rows.locator(`[data-pdmux-session='${name}']`)).toBeVisible({ timeout: 15_000 });
      await rows.locator(`[data-pdmux-session='${name}']`).hover();
      await rows.locator(`[data-pdmux-session-menu='${name}']`).click();
      await page.getByTestId("session-menu-terminate").click();
    };
    const stays = page.locator("[data-pdmux-pane='p-stays'] [data-pdmux-surface]");
    await stays.evaluate((surface) => surface.setAttribute("data-probe", "same"));
    const place = await stays.boundingBox();

    // Cancelled, then refused: nothing changes.
    await askInList("end-tmux");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("session-terminate-confirm")).toBeHidden();
    const row = (name: string): ReturnType<Page["locator"]> => rows.locator(`[data-pdmux-session='${name}']`);
    await expect(row("end-tmux")).toBeVisible();
    const refuse = "**/api/terminal/*/sessions/terminate";
    await page.route(refuse, (route) => route.fulfill({ status: 504, json: { success: false, error: { code: "SESSION_TIMEOUT", message: "The session engine did not answer", statusCode: 504, path: "/terminal", timestamp: new Date().toISOString() } } }));
    await askInList("end-tmux");
    await page.getByTestId("session-terminate-confirm-confirm").click();
    await expect(page.locator("[data-sonner-toast]")).toBeVisible();
    await expect(page.getByTestId("session-terminate-confirm")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.unroute(refuse);
    expect(await shownIds(page)).toEqual(["p-menu", "p-native", "p-stays", "p-tmux"]);
    expect(tmux("list-clients", "-F", "#{session_name}").split("\n").sort()).toEqual(["end-menu", "end-stays", "end-tmux"]);
    for (const name of ["end-tmux", "end-native", "end-menu", "end-stays"]) await expect(row(name)).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath("before.png") });

    const served = await holdHostList(page, ["end-tmux", "end-native", "end-menu", "end-stays"]);
    await askInList("end-tmux");
    await confirmEnd(page, "end-tmux");
    await expect.poll(() => shownIds(page)).toEqual(["p-menu", "p-native", "p-stays"]);
    await expect(page.locator(".pdmux-pane-empty[data-pdmux-cell='1']")).toBeVisible();
    await expect.poll(served).toBeGreaterThan(0);
    await expect(row("end-tmux")).toHaveCount(0);
    await expect(row("end-native")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("ended.png") });

    await askInList("end-native");
    await confirmEnd(page, "end-native");
    await expect.poll(() => shownIds(page)).toEqual(["p-menu", "p-stays"]);
    await expect(row("end-native")).toHaveCount(0);

    const menuPane = page.locator("[data-pdmux-pane='p-menu']");
    await menuPane.locator(".pdmux-pane-head").hover();
    await menuPane.locator("[data-pdmux-pane-more]").click();
    await page.locator("[data-pdmux-terminate]").click();
    await confirmEnd(page, "end-menu");
    await expect.poll(() => shownIds(page)).toEqual(["p-stays"]);
    // Every read since the first end listed all four.
    for (const name of ["end-tmux", "end-native", "end-menu"]) await expect(row(name)).toHaveCount(0);
    await expect(row("end-stays")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("after.png") });
    await page.unroute("**/api/hosts");

    // The pane that was not ended is the same surface in the same place, and still types.
    await expect(stays).toHaveAttribute("data-probe", "same");
    expect(await stays.boundingBox()).toEqual(place);
    await stays.click();
    await page.keyboard.type("echo still-$((40+2))");
    await page.keyboard.press("Enter");
    await expect.poll(() => tmux("capture-pane", "-p", "-t", `${tmuxIds["end-stays"]}:`)).toContain("still-42");

    await expect.poll(() => savedIds(request)).toEqual([null, null, null, "p-stays"]);
    await ready(page, "/terminals");
    await expect.poll(() => tmux("list-clients", "-F", "#{session_name}")).toBe("end-stays");
    expect(await shownIds(page)).toEqual(["p-stays"]);
    expect(tmuxNames()).toEqual(["end-stays"]);
    expect(natives()).toEqual([]);
  });
});

test("[TC-PDWEB-598] [TC-PDWEB-605] a phone's session sheet empties the pane of the session it ends and drops its row", async ({ browser, context, request }) => {
  test.setTimeout(90_000);
  const layoutName = (await readLayout(request))?.name ?? "default";
  await withHost(request, test.info().project.use.baseURL, ["end-phone", "end-stays"], async ({ hostId, tmuxIds, tmuxNames }) => {
    await seed(request, layoutName, ["end-phone", "end-stays"].map((session) => ({ id: `p-${session}`, hostId, kind: "attach", backend: "tmux", session, tmuxId: tmuxIds[session] })), "p-end-phone");
    const mobile = await browser.newContext({ ...devices["Pixel 7"], storageState: await context.storageState() });
    try {
      const phone = await mobile.newPage();
      await ready(phone, "/terminals");
      await expect(phone.locator("[data-pdmux-pane='p-end-phone']")).toBeVisible();
      await phone.getByTestId("phone-session-button").click();
      const sheet = phone.getByTestId("phone-session-sheet");
      const trigger = sheet.locator("[data-pdmux-session-menu='end-phone']");
      await expect(trigger).toBeVisible({ timeout: 15_000 });
      await expect(sheet.locator("[data-pdmux-session-menu='end-stays']")).toBeVisible();
      const served = await holdHostList(phone, ["end-phone", "end-stays"]);
      await trigger.click();
      await phone.getByTestId("session-menu-terminate").click();
      await confirmEnd(phone, "end-phone");
      await expect(phone.locator("[data-pdmux-pane='p-end-phone']")).toHaveCount(0);
      await expect.poll(() => savedIds(request)).toEqual([null, "p-end-stays"]);
      await expect.poll(served).toBeGreaterThan(0);
      if (!(await sheet.isVisible())) await phone.getByTestId("phone-session-button").click();
      await expect(sheet.locator("[data-pdmux-session-menu='end-stays']")).toBeVisible();
      await expect(trigger).toHaveCount(0);
      await phone.screenshot({ path: test.info().outputPath("phone-after.png") });
      expect(tmuxNames()).toEqual(["end-stays"]);
    } finally { await mobile.close(); }
  });
});
