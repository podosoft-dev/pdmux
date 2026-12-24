import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./pdmux-test";
import { filesHost, readyToType, shell, type HostRow } from "./file-links";
import { ready } from "./pdmux-hydration";
import { readLayout, writeLayout } from "./pdmux-layout";
import { showPhoneView } from "./shell";
import { ensureWorkerSession, workerSessionSlot } from "./worker-session";

/**
 * Whether the test host itself holds a git repository where the fleet settings tell its agent to look
 * (`E2E_GIT_ROOT` at setup): the root, or a folder in it, as the agent looks.
 *
 * ⚠ THE HOST'S SHELL IS ASKED, NOT THE PRODUCT. What the agent collected and what the API lists are what
 * the git specs test: asked of them, a repository the product lost would read as a host without one.
 */
async function hostHasRepository(page: Page, request: APIRequestContext, host: HostRow): Promise<boolean> {
  const settings = await request.get("/api/fleet/settings");
  expect(settings.ok(), await settings.text()).toBe(true);
  const roots = ((await settings.json()) as { gitRoots?: string[] }).gitRoots ?? [];
  const saved = await readLayout(request);
  const slot = workerSessionSlot(host, "git-host");
  try {
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [slot], focusId: slot.id, zoomId: null } });
    await ensureWorkerSession(page, request, host, true);
    await ready(page, "/terminals");
    await showPhoneView(page, "terminal");
    const surface = page.locator(`[data-pdmux-pane='${slot.id}'] [data-pdmux-surface]`);
    await readyToType(page, surface, true);
    // `~` is the agent's user's home, as in the setting. The echoed line holds `repos=$n`, never a digit.
    const folders = roots.flatMap((root) => {
      const path = root === "~" || root.startsWith("~/") ? `"$HOME"${quoted(root.slice(1))}` : quoted(root);
      return [`${path}/.git`, `${path}/*/.git`];
    });
    await shell(page, surface, `clear; n=0; for g in ${folders.join(" ")}; do [ -e "$g" ] && n=$((n+1)); done; echo repos=$n`);
    const found = /repos=(\d+)/.exec(await surface.innerText());
    expect(found, "the host's shell said how many repositories it has").not.toBeNull();
    return Number(found![1]) > 0;
  } finally {
    await writeLayout(request, saved);
  }
}

const quoted = (path: string): string => (path === "" ? "" : `'${path.replaceAll("'", `'\\''`)}'`);

/**
 * Show the phone's git view with its commit list. Skips, with the reason, on a host that has no repository;
 * a host that has one and a view that shows none is a failure.
 */
export async function showPhoneCommits(page: Page, request: APIRequestContext): Promise<void> {
  await showPhoneView(page, "git");
  const list = page.locator(".pdmux-graph-list");
  const shown = await list.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
  if (shown) return;
  const host = await filesHost(request);
  test.skip(!host, "no online host: start an agent to exercise the git view");
  const has = await hostHasRepository(page, request, host!);
  test.skip(!has, "the test host has no git repository under its git roots: set E2E_GIT_ROOT (tests/README.md)");
  expect(shown, "the host has a git repository and the git view shows no commits").toBe(true);
}
