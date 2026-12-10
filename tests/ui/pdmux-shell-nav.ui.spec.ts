import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { mockHost } from "../helpers/fleet";
import { openSidebar } from "../helpers/shell";
import { mockAppearance } from "../helpers/appearance";

/**
 * The shell's primary menu (2026-12-10 redesign): the product and its inbox at the top of the
 * host column, a menu of icon + word entries, the host list under a label, and the signed-in
 * person pinned at the bottom. A reviewer could not find the workflow list from the main
 * screen; these hold the ways in visible, the icons beside their words, and the column's
 * parts out of each other's way.
 *
 * ⚠ The `@exclusive` tests turn the server-wide `workflowsEnabled` flag and put back what
 * they found.
 */

const ENTRIES = ["dashboard", "terminals", "workflows", "sessions", "hosts", "settings"] as const;

type Rect = { x: number; y: number; width: number; height: number; right: number; bottom: number };

async function entryIds(page: Page): Promise<string[]> {
  return page.locator("[data-testid='shell-nav'] li > *").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid") ?? ""));
}

/** The control shows its icon beside its word: decorative to a screen reader, named by the word. */
async function expectIconBeside(control: Locator, word: string): Promise<void> {
  const icon = control.locator("svg").first();
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute("aria-hidden", "true");
  await expect(control).toContainText(word);
}

async function flag(request: APIRequestContext, on: boolean): Promise<void> {
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: on } })).ok()).toBe(true);
}

async function flagWas(request: APIRequestContext): Promise<boolean> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  return capabilities.appFlags?.workflowsEnabled ?? false;
}

test("[TC-PDWEB-060] the primary menu is on screen and each entry leads where it says", async ({ page }) => {
  await ready(page, "/terminals");
  await openSidebar(page);
  const nav = page.getByRole("navigation", { name: "Main menu" });
  await expect(nav).toBeVisible();
  expect(await entryIds(page)).toEqual(ENTRIES.map((id) => `shell-nav-${id}`));
  for (const [id, word] of [["dashboard", "Dashboard"], ["terminals", "Terminals"], ["workflows", "Workflows"], ["sessions", "Sessions"], ["hosts", "Hosts"], ["settings", "Settings"]] as const) {
    await expectIconBeside(page.getByTestId(`shell-nav-${id}`), word);
  }
  // The grid is `/terminals` (2026-12-10), so the menu marks its own entry, not the dashboard.
  await expect(page.getByTestId("shell-nav-terminals")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("[data-testid='shell-nav'] [aria-current='page']")).toHaveCount(1);

  // Sessions and Settings open their dialogs over the terminals; nothing navigates.
  await page.getByTestId("shell-nav-sessions").click();
  await expect(page.getByTestId("session-manager-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("session-manager-dialog")).toHaveCount(0);
  await page.getByTestId("shell-nav-settings").click();
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-dialog")).toHaveCount(0);

  // Hosts is a link (it can open in a tab); the shell turns it into the settings dialog's tab.
  await expect(page.getByTestId("shell-nav-hosts")).toHaveAttribute("href", "/hosts");
  await page.getByTestId("shell-nav-hosts").click();
  await expect(page.getByTestId("settings-content-hosts")).toBeVisible();
  await page.getByTestId("settings-close").click();

  // Workflows is the list, and the menu says where you are.
  await page.getByTestId("shell-nav-workflows").click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page.getByTestId("workflows-title")).toBeVisible();
  await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("shell-nav-dashboard")).not.toHaveAttribute("aria-current", "page");

  // The product mark leads home.
  await page.getByTestId("shell-brand-home").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("shell-nav-dashboard")).toHaveAttribute("aria-current", "page");
});

test("[TC-PDWEB-060] the Workflows entry counts what the inbox counts, and the inbox leads to the list", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(60_000);
  const was = await flagWas(request);
  try {
    // Switched off, the server still has the list (it is built and edited there), so the
    // entry stays; only the inbox and its number go.
    await flag(request, false);
    await ready(page, "/terminals");
    await openSidebar(page);
    await expect(page.getByTestId("shell-nav-workflows")).toBeVisible();
    await expect(page.getByTestId("workflow-inbox")).toHaveCount(0);
    await expect(page.getByTestId("shell-nav-count")).toHaveCount(0);

    await flag(request, true);
    const now = new Date().toISOString();
    const approvals = [1, 2, 3].map((n) => ({
      stepId: `00000000-0000-4000-8000-00000000000${n}`,
      runId: `00000000-0000-4000-8000-00000000010${n}`,
      workflowId: "00000000-0000-4000-8000-000000000200",
      workflowName: `Nav count ${n}`,
      nodeId: "ask",
      kind: "step",
      title: `Question ${n}`,
      message: "",
      options: [{ id: "ok", label: "OK" }],
      ownerName: "e2e",
      createdAt: now,
      deadlineAt: null,
    }));
    await page.route("**/api/workflows/approvals", (route) =>
      route.request().method() === "GET" ? route.fulfill({ json: { approvals } }) : route.fallback(),
    );
    await ready(page, "/terminals");
    const inbox = page.getByTestId("workflow-inbox");
    await expect(inbox).toHaveAttribute("data-count", "3");
    await expect(page.getByTestId("workflow-inbox-count")).toHaveText("3");
    // The figure is drawn and the words are spoken; the element holds both.
    await expect(page.getByTestId("shell-nav-count").locator("[aria-hidden='true']")).toHaveText("3");
    await expect(page.getByTestId("shell-nav-count")).toContainText("3 approvals waiting");

    // The inbox sits at the column's top-left now, so its panel opens from its start edge
    // and stays inside the window.
    await inbox.click();
    const panel = page.getByTestId("workflow-inbox-panel");
    await expect(panel.getByTestId("workflow-approval")).toHaveCount(3);
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    const open = page.getByTestId("workflow-inbox-open-list");
    await expectIconBeside(open, "Open workflows");
    await open.click();
    await expect(page).toHaveURL(/\/workflows$/);
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("aria-current", "page");
  } finally {
    await request.put("/api/account/settings", { data: { workflowsEnabled: was } });
  }
});

test("[TC-PDWEB-061] page titles, workflow tabs, trigger kinds and run states show an icon beside their words", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  const was = await flagWas(request);
  const name = `icons-${Date.now()}`;
  let id = "";
  try {
    await flag(request, true);
    const created = await request.post("/api/workflows", {
      data: { definition: { schema: "pdmux.workflow/v1", name, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
    });
    expect(created.status(), await created.text()).toBe(201);
    id = ((await created.json()) as { id: string }).id;
    const started = await request.post(`/api/workflows/${id}/runs`, { data: { inputs: {} } });
    expect(started.status(), await started.text()).toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 })
      .toBe("succeeded");

    // The page title: the icon is decoration, the heading's name is its words alone.
    await ready(page, "/workflows");
    const heading = page.getByRole("heading", { level: 1, name: "Workflows", exact: true });
    await expect(heading).toBeVisible();
    await expect(heading.locator("svg[data-label-icon='page']")).toHaveAttribute("aria-hidden", "true");
    for (const word of ["Workflows", "Status"]) {
      await expectIconBeside(page.getByRole("tab", { name: word, exact: true }), word);
    }

    const row = page.getByRole("row").filter({ hasText: name });
    await expectIconBeside(row.getByTestId("workflow-row-trigger"), "Manual");
    const status = row.getByTestId("workflow-run-status");
    await expect(status).toHaveAttribute("data-status", "succeeded");
    await expectIconBeside(status, "Succeeded");
    await expect(status).toHaveText("Succeeded");

    // The editor: its title and its three tabs.
    await ready(page, `/workflows/${id}`);
    await expect(page.getByTestId("workflow-editor-title").locator("svg[data-label-icon='page']")).toHaveAttribute("aria-hidden", "true");
    for (const word of ["Editor", "Runs", "Settings"]) {
      await expectIconBeside(page.getByRole("tab", { name: word, exact: true }), word);
    }

    // A page drawn by `PageHeading` elsewhere: the account page.
    await ready(page, "/account");
    const account = page.getByRole("heading", { level: 1, name: "Account", exact: true });
    await expect(account.locator("svg[data-label-icon='page']")).toHaveAttribute("aria-hidden", "true");
  } finally {
    if (id) await request.delete(`/api/workflows/${id}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: was } });
  }
});

/** What the column holds, measured where a person sees it. */
async function column(page: Page): Promise<Record<string, Rect | null> & { cards: Rect[]; userRowHit: boolean; lastName: string }> {
  return page.evaluate(() => {
    const rect = (el: Element | null): Rect | null => {
      if (!el) return null;
      const box = el.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    const sidebar = document.querySelector("[data-pdmux-sidebar]")!;
    const user = document.querySelector("[data-testid='shell-sidebar-user']");
    const userBox = user?.getBoundingClientRect();
    const hit = userBox ? document.elementFromPoint(userBox.x + userBox.width / 2, userBox.y + userBox.height / 2) : null;
    const cards = [...sidebar.querySelectorAll("[data-pdmux-host]")];
    return {
      sidebar: rect(sidebar),
      head: rect(document.querySelector("[data-testid='shell-sidebar-head']")),
      brand: rect(document.querySelector("[data-testid='shell-brand']")),
      nav: rect(document.querySelector("[data-testid='shell-nav']")),
      label: rect(document.querySelector("[data-testid='shell-hosts-label']")),
      add: rect(document.querySelector("[data-pdmux-add-host]")),
      foot: rect(document.querySelector("[data-pdmux-sidebar-foot]")),
      user: rect(user),
      cards: cards.map((card) => rect(card)!),
      userRowHit: Boolean(hit && user?.contains(hit)),
      lastName: cards.at(-1)?.querySelector("[data-pdmux-name]")?.textContent ?? "",
    };
  }) as Promise<Record<string, Rect | null> & { cards: Rect[]; userRowHit: boolean; lastName: string }>;
}

for (const size of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
  test(`[TC-PDWEB-062] the column's head, menu, hosts and user row keep apart at ${size.width}, with a fleet that overflows`, async ({ page, baseURL }) => {
    await page.setViewportSize(size);
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    // The account's shared appearance record would replace the cookie's language (helpers/appearance.ts).
    await mockAppearance(page, null);
    // Fourteen hosts: more than either window holds, so the footer has rows under it.
    const fleet = Array.from({ length: 14 }, (_, index) => mockHost(`nav-fleet-${String(index).padStart(2, "0")}`, { sortOrder: index }));
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: fleet }) : route.fallback()));
    await ready(page, "/terminals");
    await openSidebar(page);
    await expect(page.locator("[data-pdmux-sidebar] [data-pdmux-host]")).toHaveCount(14);
    await page.locator("[data-pdmux-sidebar]").screenshot({ path: test.info().outputPath(`column-${size.width}-top.png`) });

    const top = await column(page);
    const sidebar = top.sidebar!;
    // Head → label → first row, in that order and not on top of one another.
    expect(top.head!.y).toBeGreaterThanOrEqual(sidebar.y);
    expect(top.brand!.bottom).toBeLessThanOrEqual(top.nav!.y + 0.5);
    expect(top.nav!.bottom).toBeLessThanOrEqual(top.label!.y + 0.5);
    expect(top.label!.bottom).toBeLessThanOrEqual(top.cards[0]!.y + 0.5);
    for (const part of [top.head!, top.nav!, top.label!, top.foot!, top.user!]) {
      expect(part.x).toBeGreaterThanOrEqual(sidebar.x - 0.5);
      expect(part.right).toBeLessThanOrEqual(sidebar.right + 0.5);
    }
    const entries = await page.locator("[data-testid='shell-nav'] li > *").evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect()).map((box) => ({ x: box.x, right: box.right, y: box.y, bottom: box.bottom, height: box.height })),
    );
    expect(entries).toHaveLength(ENTRIES.length);
    // Two columns since 2026-12-10 (TC-PDWEB-069), so "apart" is no entry overlapping another.
    for (const [index, entry] of entries.entries()) {
      expect(entry.height).toBeGreaterThanOrEqual(32);
      for (const other of entries.slice(index + 1)) {
        const across = Math.min(entry.right, other.right) - Math.max(entry.x, other.x);
        const down = Math.min(entry.bottom, other.bottom) - Math.max(entry.y, other.y);
        expect(across > 0.5 && down > 0.5, "two menu entries overlap").toBe(false);
      }
    }
    // The user row is pinned to the bottom and is what a click there reaches.
    expect(Math.abs(top.foot!.bottom - sidebar.bottom)).toBeLessThanOrEqual(1);
    expect(top.user!.y).toBeGreaterThanOrEqual(top.foot!.y);
    expect(top.user!.bottom).toBeLessThanOrEqual(top.foot!.bottom + 0.5);
    expect(top.userRowHit, "rows scrolling under the footer cover the user row").toBe(true);

    // Scrolled to the end: still pinned, and the last row and the add row end above it.
    // The head, the menu and the footer stay put: shadcn's content region is what scrolls.
    await page.locator("[data-pdmux-sidebar] [data-sidebar='content']").evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await page.waitForTimeout(150);
    await page.locator("[data-pdmux-sidebar]").screenshot({ path: test.info().outputPath(`column-${size.width}-end.png`) });
    const end = await column(page);
    expect(end.lastName).toBe("nav-fleet-13");
    expect(Math.abs(end.foot!.bottom - end.sidebar!.bottom)).toBeLessThanOrEqual(1);
    expect(end.cards.at(-1)!.bottom, "the footer covers the last host").toBeLessThanOrEqual(end.foot!.y + 0.5);
    // "Add host" is the hosts label's own `+`, not a row after the last host.
    expect(top.add!.y, "the add action left the hosts label").toBeGreaterThanOrEqual(top.label!.y - 0.5);
    expect(top.add!.bottom).toBeLessThanOrEqual(top.label!.bottom + 0.5);
    expect(end.userRowHit).toBe(true);
  });
}
