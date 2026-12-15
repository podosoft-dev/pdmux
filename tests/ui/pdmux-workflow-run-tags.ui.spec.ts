import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { e2eOwnerState } from "../helpers/pdmux-accounts";
import { ready } from "../helpers/pdmux-hydration";
import { readLayout, writeLayout } from "../helpers/pdmux-layout";
import { text } from "../helpers/catalogue";
import { ensureWorkerSession, workerSessionSlot } from "../helpers/worker-session";

/**
 * What a run holding a session shows (docs/WORKFLOWS.md "Run chips and tags"), with a real session
 * on the e2e host, a real workflow and two people: this worker's account has the session open, and
 * another member of the organization (the suite's owner) only sees it in the session list.
 *
 * The chip and the run's tags are derived from the hold, so they must come with it and go with it:
 * a run that ends takes them away, and so does a person who types into the session. Each is read on
 * both screens, and on a phone for the head.
 *
 * ⚠ EXCLUSIVE: it turns the server-wide `workflowsEnabled` and `automationEnabled` flags on and
 * puts back what it found. Only the one session of this worker is allowed to be automated, so the
 * run's pick can only land on it.
 */
interface HostRow {
  id: string;
  online: boolean;
  enabled: boolean;
  terminal?: { nativeSessions: boolean };
  sessions?: { name: string; backend?: string; sessionId?: string; tmuxId?: string }[];
}

const SLOT = "run-tags";
const NAME = "Tag the held session";
const { defaultBrowserType: _engine, ...iphone } = devices["iPhone 13"];
void _engine;

const workflow = (tags: string[] = ["plan", "pass 1 of 2"]): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1",
  name: `${NAME} ${Date.now().toString(36)}`,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "pick", type: "session.pick", config: { want: "shell", leaseTtlSec: 600 }, position: { x: 0, y: 110 } },
    { id: "tag", type: "session.tag", config: { tags }, position: { x: 0, y: 220 } },
    { id: "hold", type: "delay", config: { ms: 300_000 }, position: { x: 0, y: 330 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "tag", when: "success" },
    { id: "e3", from: "tag", to: "hold", when: "success" },
  ],
});

async function startRun(request: APIRequestContext, workflowId: string, subject?: string, dryRun = false): Promise<string> {
  let runId = "";
  await expect
    .poll(async () => {
      const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {}, ...(subject ? { subject } : {}), ...(dryRun ? { dryRun: true } : {}) } });
      if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
      return started.status();
    }, { timeout: 15_000 })
    .toBe(202);
  return runId;
}

test("[TC-PDWEB-263] [TC-PDWEB-310] [TC-PDWEB-311] [TC-PDWEB-336] a run's chip and tags appear on the held session for everyone and go when the run ends, not when a person types", { tag: "@exclusive" }, async ({ page, request, browser, e2eState }) => {
  test.setTimeout(240_000);
  const flags = ((await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean; automationEnabled?: boolean } }).appFlags ?? {};
  const saved = await readLayout(request);
  const hosts = (await (await request.get("/api/hosts")).json()) as HostRow[];
  const host = hosts.find((row) => row.online && row.enabled && row.terminal?.nativeSessions);
  test.skip(!host, "no online host with native sessions");
  let workflowId = "";
  let plainId = "";
  const runs: string[] = [];
  const member = await browser.newContext({ storageState: e2eOwnerState, viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const phone = await browser.newContext({ ...iphone, storageState: e2eState, locale: "en-US" });
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true, automationEnabled: true } })).ok()).toBe(true);
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "tab", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null, sidebarOpen: true } });
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureWorkerSession(page, request, host!);
    await ready(page, "/terminals");

    // Only this worker's session may be driven, so the run's pick has one place to land.
    const listed = ((await (await request.get("/api/hosts")).json()) as HostRow[]).find((row) => row.id === host!.id)!;
    const session = listed.sessions!.find((entry) => entry.name.startsWith("pdmux-e2e-w") && (entry.backend ?? "tmux") === "native")!;
    for (const entry of listed.sessions!) {
      await request.post(`/api/terminal/${host!.id}/sessions/automation`, { data: { backend: entry.backend ?? "tmux", sessionId: entry.sessionId, tmuxId: entry.tmuxId, enabled: entry === session } });
    }

    const created = await request.post("/api/workflows", { data: { definition: workflow() } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    // A second workflow whose tag step sets none: the phone's head holds the chip whole only without tags.
    const plain = await request.post("/api/workflows", { data: { definition: workflow([]) } });
    expect(plain.status(), await plain.text()).toBe(201);
    plainId = ((await plain.json()) as { id: string }).id;

    const pane = page.locator(`[data-pdmux-pane="${SLOT}"]`);
    const memberPage: Page = await member.newPage();
    await ready(memberPage, "/terminals");
    // The list shows a host's sessions once its row is open.
    for (const fold of await memberPage.locator("[data-pdmux-host] [data-pdmux-fold]").all()) if ((await fold.getAttribute("aria-expanded")) === "false") await fold.click();
    const memberRow = memberPage.locator("[data-pdmux-session-run]");
    const paneChips = pane.locator("[data-pdmux-run-chip]");
    await expect(paneChips).toHaveCount(0);
    await expect(memberRow).toHaveCount(0);
    // The list does not jump when a run takes or lets go: this session's row is as high with the run as without.
    const sessionRow = memberPage.locator(`[data-pdmux-item="session"][data-pdmux-session="${session.name}"]`).first();
    await expect(sessionRow).toBeVisible();
    const rowFree = (await sessionRow.boundingBox())!.height;

    // 1. A run holds the session: the chip and its two tags, on the pane and in the other member's list.
    runs.push(await startRun(request, workflowId));
    await expect(paneChips).toHaveCount(3, { timeout: 30_000 });
    await expect(paneChips.nth(0)).toContainText(NAME);
    await expect(paneChips.nth(1)).toHaveText("plan");
    await expect(paneChips.nth(2)).toHaveText("pass 1 of 2");
    await expect(memberRow.first()).toContainText(NAME, { timeout: 30_000 });
    await expect(memberRow.first()).toContainText("pass 1 of 2");
    // The chip says who holds it, so the lock badge is not drawn beside it (its room is the head's "+N").
    await expect(pane.locator("[data-pdmux-automation='leased']")).toHaveCount(0);
    const head = pane.locator(".pdmux-pane-head");
    expect((await head.boundingBox())!.height).toBe(28);
    await expect(head).toHaveAttribute("aria-label", /pass 1 of 2/);
    await page.screenshot({ path: test.info().outputPath("held-desktop.png") });
    await memberPage.screenshot({ path: test.info().outputPath("held-member-list.png") });
    // [TC-PDWEB-310] the held row keeps the list's ordinary height (44px only where touch makes every row 44px).
    expect((await sessionRow.boundingBox())!.height, "the held row is as high as the free one").toBe(rowFree);

    // 2. A person types into the session: the run still holds it, so the chip stays for everyone, and it
    // goes only when the hold does (the run is cancelled).
    await pane.locator("[data-pdmux-surface] .xterm-rows").click();
    await page.keyboard.type("echo a person was here");
    await expect.poll(async () => JSON.stringify(((await (await request.get("/api/hosts")).json()) as HostRow[]).flatMap((row) => row.sessions ?? []).map((entry) => (entry as { automation?: { lease?: { intervenedAt?: string | null } | null } }).automation?.lease?.intervenedAt ?? null)), { timeout: 60_000 }).toMatch(/"20\d\d-/);
    await expect(paneChips).toHaveCount(3);
    await expect(memberRow.first()).toContainText(NAME);
    await request.post(`/api/workflows/runs/${runs[0]}/cancel`, { data: {} });
    await expect(paneChips).toHaveCount(0, { timeout: 60_000 });
    await expect(memberRow).toHaveCount(0, { timeout: 60_000 });

    // 3. A new run holds it again, and a run that ends takes the chip with it.
    await expect.poll(async () => (await (await request.get(`/api/workflows/runs/${runs[0]}`)).json() as { run: { status: string } }).run.status, { timeout: 30_000 }).toBe("cancelled");
    runs.push(await startRun(request, workflowId));
    await expect(paneChips).toHaveCount(3, { timeout: 60_000 });
    await expect(memberRow.first()).toContainText(NAME, { timeout: 30_000 });
    await request.post(`/api/workflows/runs/${runs[1]}/cancel`, { data: {} });
    await expect(paneChips).toHaveCount(0, { timeout: 30_000 });
    await expect(memberRow).toHaveCount(0, { timeout: 30_000 });

    // 4. The phone's head says it too: a 12-character session name and an 8-character subject, and the
    // run chip is drawn WHOLE at 390px (that is what the feature is for). It goes with the hold.
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "split4", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null } });
    runs.push(await startRun(request, plainId, "acme#412"));
    const phonePage = await phone.newPage();
    await ready(phonePage, "/");
    await phonePage.getByTestId("shell-tab-terminal").click();
    const phoneHead = phonePage.getByTestId("phone-terminal-head");
    const phoneChip = phoneHead.locator("[data-pdmux-run-chip]");
    await expect(phoneChip.first(), `hold: ${JSON.stringify(((await (await request.get("/api/hosts")).json()) as HostRow[]).flatMap((row) => row.sessions ?? []).map((entry) => ({ name: entry.name, automation: (entry as { automation?: unknown }).automation })))}`).toBeVisible({ timeout: 60_000 });
    const whole = async (): Promise<{ text: string; cut: boolean; inside: boolean }> =>
      phoneChip.first().evaluate((chip) => {
        const text = chip.querySelector<HTMLElement>(".pdmux-pane-tag-text")!;
        const head = chip.closest("[data-testid='phone-terminal-head']")!.getBoundingClientRect();
        const rect = chip.getBoundingClientRect();
        return { text: text.textContent ?? "", cut: text.scrollWidth > text.clientWidth + 0.5, inside: rect.left >= head.left && rect.right <= head.right };
      });
    expect(await whole()).toEqual({ text: "acme#412", cut: false, inside: true });
    await expect(phoneHead.locator("[data-testid='phone-session-name']")).toHaveText(/^pdmux-e2e-w\d+$/);
    await phonePage.screenshot({ path: test.info().outputPath("held-phone-390.png") });

    // The pane menu's one item opens the run, and a finger can press it: 44px both ways.
    await phonePage.locator("[data-pdmux-pane-more]").first().click();
    const openRun = phonePage.locator("[data-pdmux-open-run]");
    await expect(openRun).toBeVisible();
    const box = (await openRun.boundingBox())!;
    expect(box.height, "the item's height on a coarse pointer").toBeGreaterThanOrEqual(44);
    expect(box.width, "the item's width on a coarse pointer").toBeGreaterThanOrEqual(44);
    // [TC-PDWEB-336] a phone cannot read a tooltip: the menu's status line and the head button's name say the run holds
    // the session, in the run's own sentence, its label isolated for direction.
    const held = text("en", "pdmux.pane.runHeld", { label: "\u2068acme#412\u2069" });
    await expect(phonePage.locator("[data-pdmux-automation-note]")).toHaveText(held);
    expect(await phonePage.getByTestId("phone-session-button").getAttribute("aria-label"), "the head button's name").toContain(held);
    // [TC-PDWEB-311] every item of the menu, not only this one (the items are shadcn's; the app gives each its class).
    const heights = await phonePage.locator("[role='menu'] [role^='menuitem']").evaluateAll((items) => items.map((item) => ({ name: item.getAttribute("data-slot") ?? item.textContent ?? "", height: item.getBoundingClientRect().height })));
    expect(heights.length, "the menu has items").toBeGreaterThan(1);
    expect(heights.filter((item) => item.height < 43.5), "items under 44px on a coarse pointer").toEqual([]);
    await phonePage.screenshot({ path: test.info().outputPath("held-phone-menu.png") });
    await phonePage.keyboard.press("Escape");

    // 320px (a separate case): what is drawn there is the whole chip or none, never half, and the list stays
    // in the head's name. The measured outcome is attached.
    await phonePage.setViewportSize({ width: 320, height: 568 });
    await expect(phoneHead).toBeVisible();
    await phonePage.waitForTimeout(500);
    const drawn320 = await phoneChip.count();
    if (drawn320 > 0) expect((await whole()).cut, "at 320px the chip is whole or not drawn").toBe(false);
    await test.info().attach("phone-320", { body: `chip drawn whole: ${drawn320 > 0}` });
    await expect(phoneHead.locator("[data-testid='phone-session-tags'], [data-pdmux-run-chip]").first()).toBeAttached();
    await phonePage.screenshot({ path: test.info().outputPath("held-phone-320.png") });
    await phonePage.setViewportSize({ width: 390, height: 664 });

    await request.post(`/api/workflows/runs/${runs[2]}/cancel`, { data: {} });
    await expect(phoneChip).toHaveCount(0, { timeout: 30_000 });

    // 5. [TC-PDWEB-311] A dry run holds the session for real, so its chip shows, said to be a dry run in its
    // description and name; its tags are held back, so nobody sees them and no column is written.
    await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { mode: "tab", page: 0, slots: [workerSessionSlot(host!, SLOT)], focusId: SLOT, zoomId: null, sidebarOpen: true } });
    await ready(page, "/terminals");
    runs.push(await startRun(request, workflowId, undefined, true));
    await expect(paneChips).toHaveCount(1, { timeout: 60_000 });
    await expect(paneChips.first()).toHaveAttribute("title", /dry run/i);
    await expect(pane.locator(".pdmux-pane-head")).toHaveAttribute("aria-label", /dry run/i);
    await expect(pane.locator(".pdmux-pane-head")).not.toHaveAttribute("aria-label", /pass 1 of 2/);
    await expect(memberRow.first()).toContainText(NAME, { timeout: 30_000 });
    await expect(memberRow.first()).not.toContainText("pass 1 of 2");
    expect((await sessionRow.boundingBox())!.height, "a dry run's row is as high as a free one").toBe(rowFree);
    await page.screenshot({ path: test.info().outputPath("held-dry-run.png") });
    await request.post(`/api/workflows/runs/${runs[3]}/cancel`, { data: {} });
    await expect(paneChips).toHaveCount(0, { timeout: 30_000 });
  } finally {
    for (const runId of runs) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} }).catch(() => undefined);
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`).catch(() => undefined);
    if (plainId) await request.delete(`/api/workflows/${plainId}`).catch(() => undefined);
    await writeLayout(request, saved).catch(() => undefined);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flags.workflowsEnabled ?? false, automationEnabled: flags.automationEnabled ?? false } }).catch(() => undefined);
    await member.close();
    await phone.close();
  }
});
