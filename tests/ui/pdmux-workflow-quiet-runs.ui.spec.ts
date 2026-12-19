import { devices, type APIRequestContext, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import { openStepLine } from "../helpers/workflow-step";

/**
 * Runs that only checked (`docs/WORKFLOWS.md` §3.13): the runs tab leaves them out and says how many, one control
 * shows them, a list with nothing else says none are shown, the home card and a workflow's row say the same, and the
 * organization's setting for how long they are kept saves.
 *
 * Volume, not one: a schedule that finds nothing makes hundreds, so the fixture is 300 check-only runs and three a
 * person started. A list that looks right with four rows says nothing about one that has to hide three hundred.
 *
 * A webhook's run waits for a person unless a fleet administrator saved the workflow with `requireStartApproval: false`, so
 * the fixture says so: without it the 130 deliveries would be 130 runs waiting to start, and none would ever check.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on, and one test writes the organization's
 * setting. Both are put back to what they were.
 *
 * `FAR_SHOTS=1` also draws the screens (1440 and 390, light and dark, English and Korean) into the test's output folder.
 */

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

/** The webhook route lets 60 deliveries through a minute for one token, so the volume is what a few minutes can send. */
const QUIET = 130;
const SHOTS = process.env.FAR_SHOTS === "1";

const look = { id: "look", type: "condition", config: { left: "{{ trigger.body }}", op: "exists" }, position: { x: 0, y: 128 } };

const checking = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1", name, inputs: [], requireStartApproval: false,
  nodes: [{ id: "start", type: "trigger.webhook", config: {}, position: { x: 0, y: 0 } }, look],
  edges: [{ id: "e1", from: "start", to: "look", when: "success" }],
});

const telling = (name: string): Record<string, unknown> => ({
  schema: "pdmux.workflow/v1", name, inputs: [], requireStartApproval: false,
  nodes: [
    { id: "start", type: "trigger.webhook", config: {}, position: { x: 0, y: 0 } },
    { id: "tell", type: "notify", name: "Tell the team", config: { title: "Build is waiting", message: "Waiting again. Held since the last one: {{ notify.held }}", key: "build-waiting", minIntervalMinutes: 1 }, position: { x: 0, y: 128 } },
  ],
  edges: [{ id: "e1", from: "start", to: "tell", when: "success" }],
});

async function create(request: APIRequestContext, definition: Record<string, unknown>): Promise<{ id: string; token: string }> {
  const created = await request.post("/api/workflows", { data: { definition } });
  expect(created.status(), await created.text()).toBe(201);
  const id = ((await created.json()) as { id: string }).id;
  const hook = await request.post(`/api/workflows/${id}/webhook`);
  expect(hook.ok(), await hook.text()).toBe(true);
  return { id, token: ((await hook.json()) as { token: string }).token };
}

// A server reads the workflows switch again only every 3 seconds.
const SWITCH_LAG_MS = 5_000;
let delivery = 0;
async function fire(request: APIRequestContext, token: string, times: number): Promise<void> {
  const stamp = Date.now().toString(36);
  const switchedBy = Date.now() + SWITCH_LAG_MS;
  for (let done = 0; done < times; done += 1) {
    delivery += 1;
    for (let attempt = 0; ; attempt += 1) {
      const sent = await request.post(`/api/workflows/hooks/${token}`, { headers: { "x-pdmux-delivery": `quiet-${stamp}-${delivery}` }, data: { n: delivery } });
      if (sent.status() < 300) break;
      if (sent.status() === 403 && (await sent.text()).includes("WORKFLOWS_DISABLED") && Date.now() < switchedBy) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        attempt -= 1;
        continue;
      }
      // The route's own limit (60 a minute for a token): wait the window out, and give up after a few.
      expect(sent.status(), await sent.text()).toBe(429);
      expect(attempt, "the webhook limit did not lift").toBeLessThan(3);
      await new Promise((resolve) => setTimeout(resolve, 61_000));
    }
  }
}

type Page50 = { runs: Array<{ id: string; status: string; checkOnly?: true }>; quietHidden: number };
const runs = async (request: APIRequestContext, query: string): Promise<Page50> => (await (await request.get(`/api/workflows/runs?${query}`)).json()) as Page50;

async function rects(page: Page, selectors: Record<string, string>): Promise<Record<string, Rect | null>> {
  return page.evaluate((all) => {
    const out: Record<string, Rect | null> = {};
    for (const [key, selector] of Object.entries(all)) {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      out[key] = box && box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height } : null;
    }
    return out;
  }, selectors);
}

const apart = (a: Rect, b: Rect): boolean => a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;

async function withFlag(request: APIRequestContext, body: () => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    await body();
  } finally {
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: false });
}

async function looks(page: Page, theme: "light" | "dark", locale: "en" | "ko"): Promise<void> {
  await mockAppearance(page, { theme, locale });
  await page.context().addCookies([{ name: "locale", value: locale, url: new URL(page.url() === "about:blank" ? "http://pdmux.localhost" : page.url()).origin }]).catch(() => {});
  await page.addInitScript((mode) => localStorage.setItem("mode-watcher-mode", mode), theme);
}

test("[TC-PDWEB-284] the runs tab hides 300 runs that only checked and shows the three a person started, says how many, and shows them on one switch", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(900_000);
  const made: string[] = [];
  await withFlag(request, async () => {
    try {
      const busy = await create(request, checking(`quiet-${Date.now().toString(36)}`));
      const only = await create(request, checking(`quiet-only-${Date.now().toString(36)}`));
      const tell = await create(request, telling(`quiet-tell-${Date.now().toString(36)}`));
      made.push(busy.id, only.id, tell.id);

      await fire(request, busy.token, QUIET);
      for (let n = 0; n < 3; n += 1) expect((await request.post(`/api/workflows/${busy.id}/runs`, { data: { inputs: {} } })).status()).toBe(202);
      await fire(request, only.token, 5);
      // The five are classed when they end, a moment after the delivery: wait for that before asking what the list hides.
      await expect.poll(async () => (await runs(request, `workflowId=${only.id}`)).quietHidden, { timeout: 60_000 }).toBe(5);
      await fire(request, tell.token, 1);
      await expect.poll(async () => (await runs(request, `workflowId=${tell.id}&checkOnly=show`)).runs.length, { timeout: 60_000 }).toBe(1);
      await fire(request, tell.token, 3);

      // The server's own answer first: what the list shows, and what it says it left out.
      await expect.poll(async () => (await runs(request, `workflowId=${busy.id}`)).quietHidden, { timeout: 240_000, message: "the check-only runs were not told apart when they ended" }).toBe(QUIET);
      const shown = await runs(request, `workflowId=${busy.id}`);
      expect(shown.runs).toHaveLength(3);
      expect(shown.runs.every((run) => run.checkOnly === undefined)).toBe(true);
      expect((await runs(request, `workflowId=${busy.id}&checkOnly=show&limit=200`)).runs.filter((run) => run.checkOnly).length).toBe(QUIET);
      expect((await runs(request, `workflowId=${only.id}`))).toMatchObject({ runs: [], quietHidden: 5 });

      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
        await looks(page, "light", "en");
        await ready(page, `/workflows/${busy.id}?tab=runs`);
        const control = page.getByTestId("workflow-runs-quiet");
        await expect(control).toBeVisible();
        await expect(page.getByTestId("workflow-runs-quiet-count")).toContainText(`${QUIET} hidden`);
        await expect(page.getByTestId("workflow-run-link")).toHaveCount(3);
        await shoot(page, `runs-hidden-${width}`);
        if (SHOTS) {
          // Pictures only: the other looks of the same tab, then back to the first for the checks below.
          for (const [theme, locale] of [["light", "ko"], ["dark", "en"], ["dark", "ko"]] as const) {
            await looks(page, theme, locale);
            await ready(page, `/workflows/${busy.id}?tab=runs`);
            await expect(page.getByTestId("workflow-runs-quiet-count")).toBeVisible();
            await shoot(page, `runs-hidden-${width}-${theme}-${locale}`);
          }
          await looks(page, "light", "en");
          await ready(page, `/workflows/${busy.id}?tab=runs`);
          // The list loads after the page: wait for what the checks below measure, as the first look did.
          await expect(page.getByTestId("workflow-runs-quiet-count")).toContainText(`${QUIET} hidden`);
        }

        // Geometry of the control's row: inside the page, nothing sideways, the three parts apart.
        const box = await rects(page, { row: '[data-testid="workflow-runs-quiet"]', swtch: '[data-testid="workflow-runs-quiet-switch"]', count: '[data-testid="workflow-runs-quiet-count"]', label: '[data-testid="workflow-runs-quiet"] label', refresh: '[data-testid="workflow-runs"] > div > button' });
        for (const key of ["row", "swtch", "count", "label"] as const) expect(box[key], `${key} has a box at ${width}`).not.toBeNull();
        expect(box.row!.right, "the row is inside the viewport").toBeLessThanOrEqual(width + 0.5);
        expect(box.row!.left).toBeGreaterThanOrEqual(0);
        expect(apart(box.swtch!, box.label!) && apart(box.label!, box.count!) && apart(box.swtch!, box.count!), "switch, label and count do not overlap").toBe(true);
        if (box.refresh) expect(apart(box.row!, box.refresh), "the control does not sit on the refresh button").toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "no sideways scroll").toBe(true);

        await page.getByTestId("workflow-runs-quiet-switch").click();
        await expect.poll(() => page.getByTestId("workflow-run-link").count()).toBeGreaterThan(3);
        await expect(page.getByTestId("workflow-runs-quiet-count")).toHaveCount(0);
        await expect(page.getByTestId("workflow-run-quiet-word").first()).toBeVisible();
        await shoot(page, `runs-shown-${width}`);
        await page.getByTestId("workflow-runs-quiet-switch").click();
        await expect(page.getByTestId("workflow-run-link")).toHaveCount(3);
      }

      // A list with nothing but hidden runs does not say there are no runs.
      await ready(page, `/workflows/${only.id}?tab=runs`);
      await expect(page.getByTestId("workflow-runs")).toContainText("No runs are shown. 5 that only checked are hidden.");
      await expect(page.getByTestId("workflow-runs")).not.toContainText("No runs yet.");
      await shoot(page, "runs-all-hidden-390");

      // The workflow's row says when it last checked, and the home card says how many it hid.
      await ready(page, "/workflows");
      // Narrow: the "last run" column is not drawn, so the line sits under the workflow's name.
      await expect(page.getByTestId("workflow-row-last-checked-narrow").first()).toBeVisible();
      await expect(page.getByTestId("workflow-row-last-checked").first()).toBeHidden();
      await shoot(page, "list-390");
      // The phone's home has no recent-runs card (it is the PC layout's), so the home card is looked at where it is drawn.
      await page.setViewportSize({ width: 1440, height: 900 });
      await ready(page, "/");
      await expect(page.getByTestId("overview-workflows-quiet-count")).toBeVisible();
      await shoot(page, "home-1440");
      expect(await page.getByTestId("overview-run").count()).toBeLessThanOrEqual(5);

      if (SHOTS) {
        const heldRuns = (await runs(request, `workflowId=${tell.id}&checkOnly=show`)).runs;
        await expect.poll(async () => (await runs(request, `workflowId=${tell.id}&checkOnly=show`)).runs.length, { timeout: 60_000 }).toBe(4);
        // Past the minute, so the next one is sent and says how many were held.
        await page.waitForTimeout(62_000);
        await fire(request, tell.token, 1);
        await expect.poll(async () => (await runs(request, `workflowId=${tell.id}&checkOnly=show`)).runs.length, { timeout: 60_000 }).toBe(5);
        const all = (await runs(request, `workflowId=${tell.id}&checkOnly=show`)).runs;
        const heldRun = all.find((run) => run.checkOnly)!;
        const sentRun = all.filter((run) => !run.checkOnly)[0]!;
        expect(heldRuns.length).toBe(4);
        for (const width of [1440, 390]) for (const theme of ["light", "dark"] as const) for (const locale of ["en", "ko"] as const) {
          await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
          await looks(page, theme, locale);
          for (const [name, id] of [["held", heldRun.id], ["sent", sentRun.id]] as const) {
            await ready(page, `/workflows/runs/${id}`);
            await openStepLine(page, "tell");
            await expect(page.getByTestId("workflow-step-notice-hold")).toBeVisible();
            await shoot(page, `notice-${name}-${width}-${theme}-${locale}`);
          }
          for (const [name, path] of [["runs", `/workflows/${busy.id}?tab=runs`], ["allhidden", `/workflows/${only.id}?tab=runs`], ["home", "/"], ["list", "/workflows"]] as const) {
            await ready(page, path);
            // Each screen loads its data after the page: wait for what the picture is meant to show.
            if (name === "runs" || name === "allhidden") await expect(page.getByTestId("workflow-runs-quiet-count")).toBeVisible();
            if (name === "home" && width > 600) await expect(page.getByTestId("overview-workflows-quiet-count")).toBeVisible();
            if (name === "list") await expect(page.getByTestId(width > 600 ? "workflow-row-last-checked" : "workflow-row-last-checked-narrow").first()).toBeVisible();
            await shoot(page, `${name}-${width}-${theme}-${locale}`);
          }
        }
      }
    } finally {
      for (const id of made) await request.delete(`/api/workflows/${id}`);
    }
  });
});

test("[TC-PDWEB-285] the setting for how long runs that only checked are kept saves, shows after a reload, and says what it removes", { tag: "@exclusive" }, async ({ page, request }) => {
  const read = async (): Promise<number | undefined> => ((await (await request.get("/api/fleet/settings")).json()) as { workflowQuietRunRetentionDays?: number }).workflowQuietRunRetentionDays;
  const was = await read();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockAppearance(page, { theme: "light", locale: "en" });
    await ready(page, "/settings");
    const field = page.locator("[data-testid='fleet-field-workflowQuietRunRetentionDays']");
    await expect(field).toBeVisible();
    await expect(field).toHaveValue(String(was ?? 1));
    const save = page.locator("[data-testid='settings-save']");
    await field.fill("0");
    await expect(page.locator("[data-testid='fleet-error-workflowQuietRunRetentionDays']")).toBeVisible();
    await expect(save).toBeDisabled();
    await field.fill("31");
    await expect(page.locator("[data-testid='fleet-error-workflowQuietRunRetentionDays']")).toBeVisible();
    const target = was === 9 ? 8 : 9;
    await field.fill(String(target));
    const sent = page.waitForRequest((req) => req.url().includes("/api/fleet/settings") && req.method() === "PUT");
    await save.click();
    // Only the setting that was typed over.
    expect((await sent).postDataJSON()).toEqual({ workflowQuietRunRetentionDays: target });
    await expect.poll(read).toBe(target);
    await ready(page, "/settings");
    await expect(page.locator("[data-testid='fleet-field-workflowQuietRunRetentionDays']")).toHaveValue(String(target));
    const box = await rects(page, { field: "[data-testid='fleet-field-workflowQuietRunRetentionDays']", group: "[data-testid='fleet-group-history']" });
    expect(box.field).not.toBeNull();
    expect(box.field!.right).toBeLessThanOrEqual(box.group!.right + 0.5);
    // The field is below the first screenful of its tab: bring it into view so the picture shows what the test is about.
    await page.locator("[data-testid='fleet-field-workflowQuietRunRetentionDays']").scrollIntoViewIfNeeded();
    if (SHOTS) await page.screenshot({ path: test.info().outputPath("setting-1440.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await ready(page, "/settings");
    await page.locator("[data-testid='fleet-field-workflowQuietRunRetentionDays']").scrollIntoViewIfNeeded();
    if (SHOTS) await page.screenshot({ path: test.info().outputPath("setting-390.png") });
  } finally {
    if (was !== undefined) await request.put("/api/fleet/settings", { data: { workflowQuietRunRetentionDays: was } });
  }
});

/** A switch's 44px hit area is drawn by a pseudo-element, so the test asks what is under a finger 9px above and below the drawn switch. */
async function fingerHits(page: Page, testId: string): Promise<{ above: boolean; below: boolean; height: number }> {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`)!;
    const box = el.getBoundingClientRect();
    const at = (y: number): boolean => document.elementFromPoint(box.left + box.width / 2, y) === el;
    return { above: at(box.top - 9), below: at(box.bottom + 9), height: box.height };
  }, testId);
}

test.describe("on a touch screen", () => {
  const { defaultBrowserType: _engine, ...tablet } = devices["iPad (gen 7)"];
  void _engine;
  test.use({ ...tablet });

  async function oneQuietWorkflow(request: APIRequestContext, body: (id: string) => Promise<void>): Promise<void> {
    await withFlag(request, async () => {
      const mine = await create(request, checking(`quiet-touch-${Date.now().toString(36)}`));
      try {
        await fire(request, mine.token, 2);
        await expect.poll(async () => (await runs(request, `workflowId=${mine.id}`)).quietHidden, { timeout: 60_000 }).toBe(2);
        await body(mine.id);
      } finally {
        await request.delete(`/api/workflows/${mine.id}`);
      }
    });
  }

  test("[TC-PDWEB-315] both switches for runs that only checked have a finger-sized hit area on a touch screen", { tag: "@exclusive" }, async ({ page, request }) => {
    await oneQuietWorkflow(request, async (id) => {
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "the context is a touch screen").toBe(true);
      await ready(page, `/workflows/${id}?tab=runs`);
      const runsSwitch = await fingerHits(page, "workflow-runs-quiet-switch");
      expect(runsSwitch.above && runsSwitch.below, `the runs tab's switch is ${runsSwitch.height}px with no hit area around it`).toBe(true);
      await page.setViewportSize({ width: 390, height: 844 });
      await ready(page, `/workflows/${id}?tab=runs`);
      const phone = await fingerHits(page, "workflow-runs-quiet-switch");
      expect(phone.above && phone.below, "the same on a phone").toBe(true);
      await page.setViewportSize({ width: 820, height: 1180 });
      await ready(page, "/");
      await expect(page.getByTestId("overview-workflows-quiet-switch")).toBeVisible();
      const home = await fingerHits(page, "overview-workflows-quiet-switch");
      expect(home.above && home.below, `the home card's switch is ${home.height}px with no hit area around it`).toBe(true);
    });
  });

  test("[TC-PDWEB-316] a narrow workflow list says when a quiet workflow last checked, under its name", { tag: "@exclusive" }, async ({ page, request }) => {
    await oneQuietWorkflow(request, async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await ready(page, "/workflows");
      const line = page.getByTestId("workflow-row-last-checked-narrow").first();
      await expect(line).toBeVisible();
      const name = (await page.getByTestId("workflow-row-name").first().boundingBox())!;
      const said = (await line.boundingBox())!;
      expect(said.y, "the line is under the name").toBeGreaterThanOrEqual(name.y + name.height - 1);
      expect(Math.abs(said.x - name.x), "and starts where the name starts").toBeLessThanOrEqual(1);
      expect(said.x + said.width, "and stays inside the screen").toBeLessThanOrEqual(390);
    });
  });
});
