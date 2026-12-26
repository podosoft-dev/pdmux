import type { APIRequestContext, Page } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseAgentVersion } from "../../apps/desktop/src/staging";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { expect, test } from "../helpers/pdmux-test";

/**
 * The chat panel in the real shell, over two real tmux sessions: typing beside it, the sizes tmux is told, Escape, and
 * what the saved layout keeps. The panel's frame by itself is measured in `apps/web/test/chat-panel-ui`.
 */
test.skip(process.platform === "win32", "tmux sessions need a POSIX host");

interface Fixture {
  /** tmux's own word on a session: its screen, or a format. */
  tmux: (...args: string[]) => string;
}

async function withPanes(request: APIRequestContext, baseURL: string | undefined, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const repository = resolve(__dirname, "../..");
  const version = parseAgentVersion(await readFile(join(repository, "agent/internal/cli/version.go"), "utf8"));
  const binary = process.env.PDMUX_PRESENTATION_AGENT_BINARY ?? join(repository, `apps/web/static/agent/${version}/pdmux-agent-${process.platform}-${process.arch === "arm64" ? "arm64" : "amd64"}`);
  test.skip(!existsSync(binary), "Build the current platform's agent to test a real session");
  try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); } catch { test.skip(true, "tmux is not installed"); }

  const saved = await readLayout(request);
  const directory = await mkdtemp(join(tmpdir(), "pdmux-chat-"));
  const config = join(directory, "agent.json");
  const env = { ...process.env, TMUX: "", TMUX_TMPDIR: directory };
  const sockets = join(directory, `tmux-${process.getuid?.() ?? 0}`);
  const tmux = (...args: string[]): string => execFileSync("tmux", ["-S", join(sockets, "default"), ...args], { env, encoding: "utf8" }).trim();
  let hostId = "";
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(sockets, { mode: 0o700 });
    for (const name of ["chat-one", "chat-two"]) tmux("-f", "/dev/null", "new-session", "-d", "-s", name, "exec /bin/sh");
    const id = (name: string): string => tmux("display-message", "-p", "-t", `=${name}:`, "#{session_id}");
    const created = await request.post("/api/hosts", { data: { label: `chat-${Date.now()}` } });
    expect(created.ok(), await created.text()).toBe(true);
    hostId = ((await created.json()) as { id: string }).id;
    const minted = await request.post(`/api/hosts/${hostId}/tokens`, { data: { name: "chat-test" } });
    expect(minted.ok()).toBe(true);
    const { token } = (await minted.json()) as { token: string };
    await writeFile(config, JSON.stringify({ server: process.env.PDMUX_PRESENTATION_AGENT_ORIGIN ?? baseURL, token, hostname: "chat-fixture", logLevel: "error", hooks: false }), { mode: 0o600 });
    child = spawn(binary, ["run"], { env: { ...env, PDMUX_CONFIG: config, PDMUX_STATE_DIR: join(directory, "state") }, stdio: "ignore" });
    await expect.poll(async () => ((await (await request.get(`/api/hosts/${hostId}`)).json()) as { connected: boolean }).connected, { timeout: 15_000 }).toBe(true);
    const slot = (key: string, name: string) => ({ id: key, hostId, kind: "attach", session: name, backend: "tmux", tmuxId: id(name) });
    await writeLayout(request, {
      name: saved?.name ?? "default",
      isDefault: true,
      payload: { mode: "split2", page: 0, zoomId: null, focusId: "one", slots: [slot("one", "chat-one"), slot("two", "chat-two")], sidebarOpen: true, dockOpen: false, filesOpen: false, chatOpen: false, chatPin: null, dockWidth: 420 },
    });
    await run({ tmux });
  } finally {
    await writeLayout(request, saved).catch(() => undefined);
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((done) => child!.once("exit", done));
      child.kill("SIGTERM");
      await exited;
    }
    try { tmux("kill-server"); } catch { /* It ended with its last session. */ }
    if (hostId) await request.delete(`/api/hosts/${hostId}`);
    await rm(directory, { recursive: true, force: true });
  }
}

const input = (page: Page, slot: string) => page.locator(`[data-pdmux-pane="${slot}"] [data-pdmux-surface] textarea`);
const panel = (page: Page) => page.getByTestId("chat-panel");
const size = (tmux: Fixture["tmux"], name: string): string => tmux("display-message", "-p", "-t", `=${name}:`, "#{window_width}x#{window_height}");
const typed = async (page: Page, tmux: Fixture["tmux"], slot: string, name: string, word: string): Promise<void> => {
  await input(page, slot).focus();
  await page.keyboard.type(`echo ${word}-$((1+1))`);
  await page.keyboard.press("Enter");
  await expect.poll(() => tmux("capture-pane", "-p", "-t", `=${name}:`)).toContain(`${word}-2`);
};
const kept = async (request: APIRequestContext): Promise<Record<string, unknown>> => (await readLayout(request))!.payload;

test("[TC-PDCOORD-260][TC-PDCOORD-262][TC-PDCOORD-269] beside the terminals: they take what is typed, the panel follows the focus, Escape is where it is typed", async ({ page, request, baseURL }) => {
  await withPanes(request, baseURL, async ({ tmux }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    await expect(input(page, "one")).toBeAttached();
    await page.getByTestId("toggle-chat").click();
    await expect(panel(page)).toContainText("chat-one");
    await typed(page, tmux, "one", "chat-one", "first");
    await page.locator('[data-pdmux-pane="two"] [data-pdmux-surface]').click();
    await expect(panel(page)).toContainText("chat-two");
    await typed(page, tmux, "two", "chat-two", "second");
    await page.keyboard.press("Escape");
    await expect(panel(page), "Escape in the terminal is the terminal's").toBeVisible();
    await page.getByTestId("chat-pin").focus();
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await expect(input(page, "two")).toBeFocused();
  });
});

test("[TC-PDCOORD-261][TC-PDCOORD-267] the column covers an open dock and gives it back, and the layout keeps the panel", async ({ page, request, baseURL }) => {
  await withPanes(request, baseURL, async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    const dock = page.locator("[data-pdmux-region='dock']");
    await page.getByTestId("toggle-chat").click();
    await expect.poll(async () => (await kept(request)).chatOpen).toBe(true);
    expect(await kept(request)).toMatchObject({ dockOpen: false, filesOpen: false });
    await page.getByTestId("toggle-chat").click();
    await expect.poll(async () => (await kept(request)).chatOpen).toBe(false);
    expect(await kept(request)).toMatchObject({ dockOpen: false, filesOpen: false });

    await page.getByTestId("toggle-dock").click();
    await page.getByTestId("toggle-chat").click();
    await expect(dock).toHaveAttribute("inert", "");
    await page.getByTestId("chat-pin").click();
    await expect.poll(async () => (await kept(request)).chatPin).not.toBeNull();
    await ready(page, "/terminals");
    await expect(panel(page)).toContainText("chat-one");
    await expect(page.getByTestId("chat-pin")).toHaveAttribute("aria-pressed", "true");
    // The Git button under the chat asks to see Git: the chat closes, and Git is not switched off unseen.
    await page.getByTestId("toggle-dock").click();
    await expect(panel(page)).toHaveCount(0);
    await expect(dock).not.toHaveAttribute("inert", "");
    await expect.poll(async () => (await kept(request)).dockOpen).toBe(true);
  });
});

test("[TC-PDCOORD-267] leaving for another page and back does not change the panel", async ({ page, request, baseURL }) => {
  await withPanes(request, baseURL, async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ready(page, "/terminals");
    await page.getByTestId("toggle-chat").click();
    await expect.poll(async () => (await kept(request)).chatOpen).toBe(true);
    await ready(page, "/hosts");
    await expect(panel(page)).toHaveCount(0);
    await ready(page, "/terminals");
    await expect(panel(page)).toBeVisible();
  });
});

// A phone's sheet is opened from the header's button; its geometry is measured in the component suite.
test("[TC-PDCOORD-264] at 900x640 opening the panel tells tmux no new size", async ({ page, request, baseURL }) => {
  await withPanes(request, baseURL, async ({ tmux }) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await ready(page, "/terminals");
    await expect(input(page, "one")).toBeAttached();
    await typed(page, tmux, "one", "chat-one", "sized");
    const before = size(tmux, "chat-one");
    await page.getByTestId("toggle-chat").click();
    await expect(panel(page)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(size(tmux, "chat-one")).toBe(before);
  });
});
