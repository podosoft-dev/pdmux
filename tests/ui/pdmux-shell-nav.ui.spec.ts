import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockWorkflowsSwitch } from "../helpers/workflows-switch";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import { QUIET, WAITING } from "../helpers/attention";
import { mockHost } from "../helpers/fleet";

/**
 * The shell's rail (2026-12 redesign, B): the four places of the product down the left edge, the
 * language, settings and the person at its foot. It replaced the column's six-entry menu, which
 * put moving between places and reading the fleet into the same 300px. These hold the ways in on
 * screen, the icons beside their words, and the rail's parts out of each other's way.
 *
 * The shell's view of the server-wide `workflowsEnabled` switch is mocked both ways
 * (`mockWorkflowsSwitch`); other work shares this stack. Only TC-PDWEB-061, which starts a real
 * run and so needs the API's switch, turns it (`@exclusive`) and puts back what it found.
 */

const ENTRIES = ["dashboard", "terminals", "workflows", "hosts"] as const;
/** A host that stopped answering: it needs a person on the home page, so on the rail too. */
const GONE = mockHost("nav-gone", { sortOrder: 2, online: false, connected: false, agentVersion: "1.5.0", agentVersionState: "current", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });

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

test("[TC-PDWEB-060] the rail is on screen and each entry leads where it says", async ({ page }) => {
  // Workflows on, as this page sees it: the server-wide switch is read, never written.
  await mockWorkflowsSwitch(page, true);
  {
  await ready(page, "/terminals");
  const nav = page.getByRole("navigation", { name: "Main menu" });
  await expect(nav).toBeVisible();
  expect(await entryIds(page)).toEqual(ENTRIES.map((id) => `shell-nav-${id}`));
  for (const [id, word] of [["dashboard", "Home"], ["terminals", "Terminals"], ["workflows", "Workflows"], ["hosts", "Hosts"]] as const) {
    await expectIconBeside(page.getByTestId(`shell-nav-${id}`), word);
  }
  await expect(page.getByTestId("shell-nav-terminals")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("[data-testid='shell-nav'] [aria-current='page']")).toHaveCount(1);

  // Settings is the rail's gear: the dialog opens over the terminals; nothing navigates.
  await page.getByTestId("shell-rail-settings").click();
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-dialog")).toHaveCount(0);

  // Hosts is a page of the shell (2026-12 redesign; it was a settings tab).
  await expect(page.getByTestId("shell-nav-hosts")).toHaveAttribute("href", "/hosts");
  await page.getByTestId("shell-nav-hosts").click();
  await expect(page).toHaveURL((url) => url.pathname === "/hosts");
  await expect(page.getByTestId("hosts-panel")).toBeVisible();
  await expect(page.getByTestId("shell-nav-hosts")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("settings-dialog")).toHaveCount(0);

  // Workflows is the list, and the rail says where you are.
  await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("href", "/workflows");
  // The list opens whether the server's switch is on or off (off, it says so: the next test).
  await page.getByTestId("shell-nav-workflows").click();
  await expect(page).toHaveURL(/\/workflows$/);
  await expect(page.getByTestId("workflows-title")).toBeVisible();
  await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("shell-nav-dashboard")).not.toHaveAttribute("aria-current", "page");
  // Where the server's switch is really off the page says so, and tells an administrator where to
  // turn it on. (The mock changes what the shell is told; this page asks the server itself.)
  const capabilities = (await (await page.request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  if (!capabilities.appFlags?.workflowsEnabled) await expect(page.getByTestId("workflows-disabled")).toBeVisible();

  // The product mark leads home.
  await page.getByTestId("shell-brand-home").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("shell-nav-dashboard")).toHaveAttribute("aria-current", "page");
  }
});

test("[TC-PDWEB-060] Home counts what waits for a person, and the inbox leads to the list", async ({ page }) => {
  test.setTimeout(60_000);
  {
    // One host with one session waiting for an answer, one quiet host.
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [WAITING, QUIET] }) : route.fallback()));
    // Switched off, workflows are still a place: the entry stays in the rail (hidden, nothing led
    // to the page that says how to turn them on). There is no inbox, and Home counts the waiting
    // session alone.
    await mockWorkflowsSwitch(page, false);
    await ready(page, "/terminals");
    await expect(page.getByTestId("shell-nav-terminals")).toBeVisible();
    await expect(page.getByTestId("shell-nav-workflows")).toBeVisible();
    await expect(page.getByTestId("shell-nav-workflows")).toHaveAttribute("href", "/workflows");
    await expect(page.getByTestId("workflow-inbox")).toHaveCount(0);
    await expect(page.getByTestId("shell-nav-count").locator("[aria-hidden='true']")).toHaveText("1");

    // The later route wins: from here the page sees the switch on.
    await mockWorkflowsSwitch(page, true);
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
    // Home counts everything that waits for a person: the three approvals and the waiting
    // session. The figure is drawn and the words are spoken.
    await expect(page.getByTestId("shell-nav-dashboard").getByTestId("shell-nav-count")).toHaveCount(1);
    await expect(page.getByTestId("shell-nav-count").locator("[aria-hidden='true']")).toHaveText("4");
    await expect(page.getByTestId("shell-nav-count")).toContainText("4 waiting for you");
    await expect(page.getByTestId("shell-nav-workflows").getByTestId("shell-nav-count")).toHaveCount(0);

    // The inbox is in the terminal toolbar; its panel stays inside the window.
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
  }
});

async function flag(request: APIRequestContext, on: boolean): Promise<void> {
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: on } })).ok()).toBe(true);
}

async function flagWas(request: APIRequestContext): Promise<boolean> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  return capabilities.appFlags?.workflowsEnabled ?? false;
}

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
    // The API reads the workflows switch through a 3-second cache: retry a start it refuses.
    let started = await request.post(`/api/workflows/${id}/runs`, { data: { inputs: {} } });
    await expect
      .poll(async () => {
        if (started.status() === 403) started = await request.post(`/api/workflows/${id}/runs`, { data: { inputs: {} } });
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    const runId = ((await started.json()) as { run: { id: string } }).run.id;
    await expect
      .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 20_000 })
      .toBe("succeeded");

    // The page title: the icon is decoration, the heading's name is its words alone.
    await ready(page, "/workflows");
    const heading = page.getByRole("heading", { level: 1, name: "Workflows", exact: true });
    await expect(heading).toBeVisible();
    // Page titles carry no icon (docs/DESIGN.md); the tabs keep theirs.
    await expect(heading.locator("svg[data-label-icon='page']")).toHaveCount(0);
    // By test id: the Status tab's accessible name also carries the count of runs in flight
    // ("Status 2 running"), which other workflows on a shared stack make non-zero.
    for (const [id, word] of [["workflows-tab-list", "Workflows"], ["workflows-tab-status", "Status"]] as const) {
      await expectIconBeside(page.getByTestId(id), word);
    }

    const row = page.getByRole("row").filter({ hasText: name });
    await expectIconBeside(row.getByTestId("workflow-row-trigger"), "Manual");
    const status = row.getByTestId("workflow-run-status");
    await expect(status).toHaveAttribute("data-status", "succeeded");
    await expectIconBeside(status, "Succeeded");
    await expect(status).toHaveText("Succeeded");

    // The editor: its title and its three tabs.
    await ready(page, `/workflows/${id}`);
    // Page titles carry no icon (docs/DESIGN.md); the tabs keep theirs.
    await expect(page.getByTestId("workflow-editor-title").locator("svg[data-label-icon='page']")).toHaveCount(0);
    for (const word of ["Editor", "Runs", "Settings"]) {
      await expectIconBeside(page.getByRole("tab", { name: word, exact: true }), word);
    }
  } finally {
    if (id) await request.delete(`/api/workflows/${id}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: was } });
  }
});

for (const size of [{ width: 1440, height: 900 }, { width: 900, height: 640 }]) {
  test(`[TC-PDWEB-077] the rail is 56px, its entries and its foot keep apart at ${size.width}x${size.height}`, async ({ page, baseURL }) => {
    await page.setViewportSize(size);
    // Korean words are the wider set on these 11px labels.
    await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "http://localhost:5001" }]);
    await mockAppearance(page, null);
    await ready(page, "/terminals");
    const rail = page.getByTestId("shell-rail");
    await expect(rail).toBeVisible();
    await rail.screenshot({ path: test.info().outputPath(`rail-${size.width}.png`) });
    const probe = await page.evaluate(() => {
      const rect = (el: Element | null): Rect | null => {
        if (!el) return null;
        const box = el.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
      };
      const rail = document.querySelector("[data-testid='shell-rail']")!;
      const entries = [...rail.querySelectorAll("[data-testid='shell-nav'] a")];
      const foot = [...rail.querySelectorAll("[data-testid='shell-rail-foot'] button")];
      return {
        rail: rect(rail)!,
        entries: entries.map((entry) => rect(entry)!),
        labels: entries.map((entry) => {
          const label = entry.querySelector("[data-pdmux-nav-label]") as HTMLElement;
          return { box: rect(label)!, cut: label.scrollWidth > label.clientWidth + 0.5 };
        }),
        foot: foot.map((button) => rect(button)!),
        main: rect(document.querySelector("[data-pdmux-region='terminal']")),
      };
    });
    expect(probe.rail.x).toBe(0);
    expect(probe.rail.width).toBe(56);
    expect(probe.rail.height).toBe(size.height);
    // Nothing of the page starts under the rail (at 900 the list is closed and floats when opened).
    expect(probe.main!.x).toBeGreaterThanOrEqual(56 - 0.5);
    // Workflows is there only when the server has them switched on (TC-PDWEB-060).
    expect([ENTRIES.length - 1, ENTRIES.length]).toContain(probe.entries.length);
    const all = [...probe.entries, ...probe.foot];
    for (const [index, box] of all.entries()) {
      expect(box.x).toBeGreaterThanOrEqual(probe.rail.x);
      expect(box.right).toBeLessThanOrEqual(probe.rail.right + 0.5);
      expect(box.bottom).toBeLessThanOrEqual(size.height + 0.5);
      for (const other of all.slice(index + 1)) {
        const down = Math.min(box.bottom, other.bottom) - Math.max(box.y, other.y);
        expect(down > 0.5, "two rail controls overlap").toBe(false);
      }
    }
    for (const entry of probe.entries) expect(entry.height).toBe(48);
    for (const label of probe.labels) {
      expect(label.cut, "a rail label is cut").toBe(false);
      expect(label.box.x).toBeGreaterThanOrEqual(probe.rail.x);
      expect(label.box.right).toBeLessThanOrEqual(probe.rail.right);
    }
    // The foot is at the bottom: settings, language and the person.
    expect(probe.foot.length).toBeGreaterThanOrEqual(3);
    expect(probe.foot.at(-1)!.bottom).toBeGreaterThan(size.height - 60);
  });
}

test("[TC-PDWEB-087] the rail's Home badge is the home page's needs-you count", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [WAITING, QUIET, GONE] }) : route.fallback()));
  await ready(page, "/");
  const home = page.getByTestId("overview-needs-count");
  // The waiting session only. The gone host is not blocked on anyone (2026-12 review, e): it is in
  // home's hosts section, and in no count. Measured before: both counts said 2.
  await expect(home).toHaveText("1");
  await expect(page.getByTestId("shell-nav-dashboard").getByTestId("shell-nav-count").locator("[aria-hidden='true']")).toHaveText("1");
  await expect(page.locator(`[data-pdmux-home-host='${String(GONE.label)}']`)).toHaveAttribute("data-pdmux-issue", "offline");
});
