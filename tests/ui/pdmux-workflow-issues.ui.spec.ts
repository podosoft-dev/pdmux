import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import { text, type Language } from "../helpers/catalogue";
import { ready } from "../helpers/pdmux-hydration";
import { fetchRoute } from "../helpers/pdmux-route";
import { FAILED, forget, forTeam, FORTY, FULL, FULL_MOVES, ISSUES_BLOCK, pageOf, readNow } from "../../apps/web/test/workflow-issues-answers";
import type { IssueMove, IssueRecord } from "../../apps/web/src/lib/workflows/workflow-issues-contract";

/**
 * The issues tab of a workflow's page (`?tab=issues`) and an issue on a run's page.
 *
 * The workflow, its run and the page are real. The three routes of `/workflows/:id/issues` are answered here, from the
 * typed answers the unit tests use, by a fake that searches, filters, pages and refuses as the server does. The
 * definition's `issues` block (the stages' names) is put into the page's own data on its way: a definition is saved without it.
 *
 * ⚠ EXCLUSIVE: the server-wide `workflowsEnabled` flag is turned on and put back. No tracker is asked: the workflow with the
 * issue step is never started, and the run that is started only waits for an answer.
 */
const SHOTS = process.env.PDMUX_SHOTS ?? "";
const issuesPath = /\/api\/workflows\/[^/]+\/issues(?:\/(moves|forget))?(?:\?|$)/;
const at = (key: string, values: Record<string, string | number> = {}, language: Language = "en"): string => text(language, `workflows.issueMemory.${key}`, values);

interface Fake {
  issues: IssueRecord[];
  moves: IssueMove[];
  /** What every read answers instead, while it is set. */
  broken: { status: number; code: string } | null;
  asked: URLSearchParams[];
  /** How often a read was refused. */
  refused: number;
  forgets: unknown[];
}

const fake = (issues: readonly IssueRecord[], moves: readonly IssueMove[] = FULL_MOVES): Fake => ({ issues: readNow([...issues]), moves: readNow([...moves]), broken: null, asked: [], refused: 0, forgets: [] });

async function serve(page: Page, server: Fake): Promise<void> {
  await page.route(issuesPath, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const refuse = (status: number, code: string): Promise<void> => route.fulfill({ status, json: { error: { code, message: code } } });
    if (server.broken && request.method() === "GET") {
      server.refused += 1;
      return refuse(server.broken.status, server.broken.code);
    }
    if (url.pathname.endsWith("/moves")) return route.fulfill({ json: { moves: url.searchParams.get("subject") === FULL.subject.key ? server.moves : [] } });
    if (url.pathname.endsWith("/forget")) {
      const body = request.postDataJSON() as { subject: string; names?: string[] };
      server.forgets.push(body);
      const answer = forget(server.issues, body);
      return answer.status === 200 ? route.fulfill({ json: answer.body }) : refuse(answer.status, answer.code);
    }
    server.asked.push(url.searchParams);
    return route.fulfill({ json: pageOf(server.issues, url.searchParams) });
  });
}

/**
 * Puts the stages into the definition the document carries, and, for a team's reader, the mark a shared workflow has.
 * The block is inherited, not a key of its own, so the editor's check does not judge it.
 */
async function withStages(page: Page, team = false): Promise<void> {
  await page.route(
    (url) => /^\/workflows\/[^?]+$/.test(url.pathname),
    async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await fetchRoute(route);
      const body = await response.text();
      const staged = body.replaceAll('definition:{schema:"pdmux.workflow/v1"', `definition:{__proto__:{issues:${JSON.stringify(ISSUES_BLOCK)}},schema:"pdmux.workflow/v1"`);
      expect(staged === body, "the document carries the definition").toBe(false);
      await route.fulfill({ response, body: team ? staged.replace("workflow:{id:", 'workflow:{sharing:{origin:"team"},id:') : staged });
    },
  );
}

const step = (id: string, type: string, y: number, config: Record<string, unknown> = {}): Record<string, unknown> => ({ id, type, config, position: { x: 0, y } });

/** A workflow of each kind, and the switch, the workflows and the connection put back afterwards. */
async function withWorkflow(page: Page, request: APIRequestContext, kind: "issues" | "question", body: (id: string) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  const stamp = Date.now().toString(36);
  let connection = "";
  let workflow = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    if (kind === "issues") {
      const made = await request.post("/api/http-connections", { data: { name: `issues-${stamp}`, baseUrl: "https://tracker.example.com", methods: ["GET", "POST", "PUT"], headers: [], internal: false, kind: "jira", deployment: "cloud" } });
      expect(made.ok(), await made.text()).toBe(true);
      connection = ((await made.json()) as { id: string }).id;
    }
    const nodes = kind === "issues"
      ? [step("start", "trigger.manual", 0), step("find", "issue.find", 110, { connection: `issues-${stamp}`, project: "OPS" })]
      : [step("start", "trigger.manual", 0), step("ask", "approval", 110, { title: "Go on?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] })];
    const edge = { id: "e1", from: "start", to: kind === "issues" ? "find" : "ask", when: "success" };
    const created = await request.post("/api/workflows", { data: { definition: { schema: "pdmux.workflow/v1", name: "Issue intake", inputs: [], nodes, edges: [edge] } } });
    expect(created.status(), await created.text()).toBe(201);
    workflow = ((await created.json()) as { id: string }).id;
    await body(workflow);
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    if (workflow) await request.delete(`/api/workflows/${workflow}`);
    if (connection) await request.delete(`/api/http-connections/${connection}`);
    if (!flagWas) await request.put("/api/account/settings", { data: { workflowsEnabled: false } });
  }
}

async function speak(page: Page, language: Language, baseURL: string | undefined, theme: "light" | "dark" = "light"): Promise<void> {
  await page.context().addCookies([{ name: "locale", value: language, url: baseURL }]);
  await mockAppearance(page, { theme, locale: language });
}

const opener = (page: Page, key: string): Locator => page.locator(`[data-issue-open="${key}"]`);
/**
 * Drawn anew in the browser, for a picture: the server draws the page without the stages `withStages` adds, and the icons of
 * a table with another column would be patched from those.
 */
async function redrawn(page: Page, path: string): Promise<void> {
  await ready(page, path);
  await page.getByTestId("workflow-tab-runs").click();
  await expect(page.getByTestId("workflow-issues")).toHaveCount(0);
  await page.goBack();
}
const shoot = async (page: Page, name: string): Promise<void> => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
/** How far the list or the open issue is wider than its place: a scroll box hides it from the document's own width. */
const sideways = (page: Page): Promise<number> =>
  page.evaluate(() => Math.max(...[document.documentElement, ...document.querySelectorAll("[data-testid='workflow-issues-list'], [data-testid='workflow-issue-panel']")].map((box) => box.scrollWidth - box.clientWidth)));
/** How far the table is wider than its box, which scrolls by itself. */
const past = (page: Page): Promise<number> => page.getByTestId("workflow-issues-list").locator("table").evaluate((element) => element.scrollWidth - element.parentElement!.clientWidth);
/** How far the page around the list and the issue can be scrolled: those two scroll, the page never. */
const pageScrolls = (page: Page): Promise<number> =>
  page.getByTestId("workflow-issues").evaluate((element) => {
    let most = 0;
    for (let box: Element | null = element; box; box = box.parentElement) most = Math.max(most, box.scrollHeight - box.clientHeight);
    return most;
  });

test.describe("the issues tab", { tag: "@exclusive" }, () => {
  test.setTimeout(240_000);

  test("[TC-PDWEB-561] the list and each issue have an address; the issue opens beside the list, and Back returns through them", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake(FORTY);
      await serve(page, server);
      await withStages(page);
      await speak(page, "en", baseURL);
      await ready(page, `/workflows/${id}`);
      expect(server.asked, "nothing is read before the tab is opened").toHaveLength(0);
      await page.getByTestId("workflow-tab-issues").click();
      await expect(opener(page, "OPS-12")).toBeVisible();
      await expect(page).toHaveURL(/\?tab=issues$/);
      await expect(page.locator("[data-issue-open]")).toHaveCount(40);
      await expect(page.getByTestId("workflow-issues-range")).toHaveText(at("range", { from: 1, to: 40, total: 40 }));
      // The key leads to the tracker; one whose address is no web address is plain text.
      await expect(page.getByTestId("workflow-issue-key").first()).toHaveAttribute("href", "https://tracker.example.com/browse/OPS-12");
      expect(await page.locator('[data-issue-key="OPS-31"]').evaluate((element) => element.tagName)).toBe("SPAN");

      // A press on the row, not on its link.
      await page.locator("tr", { has: opener(page, "OPS-12") }).getByTestId("workflow-issue-row-stage").click();
      await expect(page).toHaveURL(/\?tab=issues&issue=OPS-12$/);
      await expect(page.getByTestId("workflow-issue-value")).toHaveCount(12);
      await expect(page.getByTestId("workflow-issue-move")).toHaveCount(20);
      await expect(page.getByTestId("workflow-issue-stage")).toContainText(at("seen", { age: "2h ago" }));
      const boxes = { list: await page.getByTestId("workflow-issues-list").boundingBox(), panel: await page.getByTestId("workflow-issue-panel").boundingBox() };
      expect(boxes.panel!.x).toBeGreaterThanOrEqual(boxes.list!.x + boxes.list!.width);
      expect(boxes.list!.width, "the list keeps more than half").toBeGreaterThan(560);
      expect(await sideways(page)).toBe(0);
      expect(await pageScrolls(page)).toBe(0);
      // The narrowest page that has the two side by side: the issue's name keeps its room.
      await page.setViewportSize({ width: 900, height: 700 });
      const name = await page.locator("td", { has: page.locator('[data-issue-key="OPS-12"]') }).first().boundingBox();
      expect(name!.width).toBeGreaterThan(150);
      expect(await sideways(page)).toBe(0);
      await page.setViewportSize({ width: 1440, height: 900 });

      await opener(page, "OPS-13").click();
      await expect(page.getByTestId("workflow-issue-detail")).toHaveAttribute("data-issue", "OPS-13");
      await page.goBack();
      await expect(page.getByTestId("workflow-issue-detail")).toHaveAttribute("data-issue", "OPS-12");
      await page.goBack();
      await expect(page.getByTestId("workflow-issue-panel")).toHaveCount(0);
      await expect(opener(page, "OPS-12")).toBeVisible();
      await page.goBack();
      await expect(page.getByTestId("workflow-canvas-frame")).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/workflows/${id}$`));

      // The address alone opens the issue, also when the first page of the list does not hold it.
      server.issues = [...Array.from({ length: 60 }, (_, n): IssueRecord => ({ ...server.issues[1]!, subject: { key: `ZED-${n}`, url: null } })), ...server.issues];
      await ready(page, `/workflows/${id}?tab=issues&issue=OPS-12`);
      await expect(page.getByTestId("workflow-issue-value")).toHaveCount(12);
      await page.getByTestId("workflow-issue-close").click();
      await expect(page).toHaveURL(/\?tab=issues$/);
    });
  });

  test("[TC-PDWEB-561] the search, the stage and the pages are the server's, and the rows say how many there are", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake(Array.from({ length: 120 }, (_, n): IssueRecord => ({ ...FORTY[(n % 4) + 6]!, subject: { key: `OPS-${n + 1}`, url: null } })));
      await serve(page, server);
      await withStages(page);
      await speak(page, "en", baseURL);
      await ready(page, `/workflows/${id}?tab=issues`);
      const range = page.getByTestId("workflow-issues-range");
      await expect(range).toHaveText(at("range", { from: 1, to: 50, total: 120 }));
      await expect(page.getByTestId("workflow-issues-newer")).toBeDisabled();
      await page.getByTestId("workflow-issues-older").click();
      await expect(range).toHaveText(at("range", { from: 51, to: 100, total: 120 }));
      await page.getByTestId("workflow-issues-older").click();
      await expect(range).toHaveText(at("range", { from: 101, to: 120, total: 120 }));
      await expect(page.getByTestId("workflow-issues-older")).toBeDisabled();
      await page.getByTestId("workflow-issues-newer").click();
      await expect(range).toHaveText(at("range", { from: 51, to: 100, total: 120 }));
      // OPS-120 is on the third page: the server finds it, and the answer begins at its first page.
      await page.getByTestId("workflow-issues-search").fill("ops-12");
      await page.getByTestId("workflow-issues-search-submit").click();
      await expect(range).toHaveText(at("range", { from: 1, to: 2, total: 2 }));
      expect(Object.fromEntries(server.asked.at(-1)!)).toEqual({ search: "ops-12", limit: "50" });
      await page.getByTestId("workflow-issues-search").fill("");
      await page.getByTestId("workflow-issues-search-submit").click();
      await expect(range).toHaveText(at("range", { from: 1, to: 50, total: 120 }));
      // Asked from a later page, also when the answer is as long as the one before it.
      await page.getByTestId("workflow-issues-older").click();
      await expect(range).toHaveText(at("range", { from: 51, to: 100, total: 120 }));
      await page.getByTestId("workflow-issues-search").fill("OPS-");
      await page.getByTestId("workflow-issues-search-submit").click();
      await expect(range).toHaveText(at("range", { from: 1, to: 50, total: 120 }));
      await page.getByTestId("workflow-issues-stage").click();
      await page.getByRole("option", { name: "In review", exact: true }).click();
      await expect.poll(() => server.asked.at(-1)!.get("stage")).toBe("review");
      await page.getByTestId("workflow-issues-search").fill("nothing-like-it");
      await page.getByTestId("workflow-issues-search-submit").click();
      await expect(page.getByTestId("workflow-issues-list")).toContainText(at("noMatch"));
    });
  });

  test("[TC-PDWEB-561] the owner forgets one value or everything after a question; a refusal is said in the dialog, above its buttons", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake(FORTY);
      await serve(page, server);
      await withStages(page);
      await speak(page, "en", baseURL);
      await ready(page, `/workflows/${id}?tab=issues&issue=OPS-12`);
      await page.locator('[data-testid="workflow-issue-value"][data-name="judged"]').getByTestId("workflow-issue-forget-one").click();
      const dialog = page.getByTestId("workflow-issue-forget");
      await expect(dialog).toContainText(at("forget.oneWarning", { name: "judged" }));
      expect(server.forgets, "nothing is sent before the answer").toHaveLength(0);
      await page.getByTestId("workflow-issue-forget-confirm").click();
      await expect(page.getByTestId("workflow-issue-value")).toHaveCount(11);
      await expect(dialog).toBeHidden();
      expect(server.forgets).toEqual([{ subject: "OPS-12", names: ["judged"] }]);

      // A run holds OPS-12: everything about it is not forgotten now.
      await page.getByTestId("workflow-issue-forget-all").click();
      await page.getByTestId("workflow-issue-forget-confirm").click();
      const failure = page.getByTestId("workflow-issue-forget-failure");
      await expect(failure).toHaveText(text("en", "workflows.errors.ISSUE_CLAIM_OPEN"));
      const above = { failure: await failure.boundingBox(), confirm: await page.getByTestId("workflow-issue-forget-confirm").boundingBox() };
      expect(above.failure!.y + above.failure!.height).toBeLessThanOrEqual(above.confirm!.y);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(page.getByTestId("workflow-issue-value")).toHaveCount(11);

      // Nothing is left of OPS-31: it goes from the list and its panel closes.
      await opener(page, FAILED.subject.key).click();
      await expect(page.getByTestId("workflow-issue-give-back")).toContainText(at("giveBack.left"));
      await page.getByTestId("workflow-issue-forget-all").click();
      await expect(dialog).toContainText(at("forget.allWarning"));
      await page.getByTestId("workflow-issue-forget-confirm").click();
      await expect(page.getByTestId("workflow-issue-panel")).toHaveCount(0);
      await expect(opener(page, FAILED.subject.key)).toHaveCount(0);
      await expect(page.getByTestId("workflow-issues-range")).toHaveText(at("range", { from: 1, to: 39, total: 39 }));
    });
  });

  test("[TC-PDWEB-561] an older server, a failure, no issue yet and a reader through a share are four different things", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake([]);
      await serve(page, server);
      await withStages(page, true);
      await speak(page, "en", baseURL);
      const list = page.getByTestId("workflow-issues-list");
      await ready(page, `/workflows/${id}?tab=issues`);
      await expect(list).toContainText(at("empty"));
      server.broken = { status: 404, code: "NOT_FOUND" };
      await ready(page, `/workflows/${id}?tab=issues&issue=OPS-12`);
      await expect(page.getByTestId("workflow-issues-unsupported")).toHaveText(at("unsupported"));
      await expect(page.getByTestId("workflow-issue-panel")).toHaveCount(0);
      await expect(list).not.toContainText(at("empty"));
      server.broken = { status: 500, code: "INTERNAL_ERROR" };
      await ready(page, `/workflows/${id}?tab=issues`);
      await expect(page.getByTestId("workflow-issues-failed")).toBeVisible();
      await expect(list).not.toContainText(at("empty"));
      const before = server.refused;
      await page.getByTestId("workflow-issues-failed").getByRole("button").click();
      await expect.poll(() => server.refused, "trying again asks again").toBeGreaterThan(before);
      server.broken = null;
      server.issues = readNow([...FORTY]);
      server.moves = readNow(forTeam(FULL_MOVES));
      // Any change of a workflow reads the list again as well, so the button may be gone by now; this one stays.
      await page.getByTestId("workflow-issues-refresh").click();
      await expect(page.getByTestId("workflow-issues-failed")).toHaveCount(0);
      // A member reads the same, without a way to forget and without the tracker's accounts.
      await opener(page, "OPS-12").click();
      await expect(page.getByTestId("workflow-issue-move")).toHaveCount(20);
      await expect(page.getByTestId("workflow-issue-value")).toHaveCount(12);
      await expect(page.getByTestId("workflow-issue-forget-one")).toHaveCount(0);
      await expect(page.getByTestId("workflow-issue-forget-all")).toHaveCount(0);
      await expect(page.getByTestId("workflow-issue-move-assignee")).toHaveCount(0);
    });
  });

  test("[TC-PDWEB-561] on a phone an issue takes the list's place, Back returns to its row, and everything fits 320px in both languages", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake(FORTY);
      await serve(page, server);
      await withStages(page);
      for (const language of ["en", "ko"] as const) {
        await speak(page, language, baseURL);
        await ready(page, `/workflows/${id}?tab=issues`);
        await expect(opener(page, "OPS-40")).toBeAttached();
        expect(await sideways(page), language).toBe(0);
        // Four tabs in one row, none cut and none under another.
        const tabs = await page.locator("[data-testid^='workflow-tab-']").evaluateAll((all) => all.map((tab) => ({ left: tab.getBoundingClientRect().left, right: tab.getBoundingClientRect().right })));
        expect(tabs).toHaveLength(4);
        expect(tabs.at(-1)!.right, `${language}: the same room right of them as left`).toBeLessThanOrEqual(320 - tabs[0]!.left);
        for (const [n, tab] of tabs.entries()) if (n > 0) expect(tab.left).toBeGreaterThanOrEqual(tabs[n - 1]!.right);
        expect(await past(page), language).toBeLessThanOrEqual(0);
        // A search field can fit its row while clipping the example inside it.
        const overflow = await page.getByTestId("workflow-issues-search").evaluate(async (input: HTMLInputElement) => {
          await document.fonts.ready;
          const hint = getComputedStyle(input, "::placeholder");
          const field = getComputedStyle(input);
          const context = document.createElement("canvas").getContext("2d")!;
          context.font = `${hint.fontWeight} ${hint.fontSize} ${hint.fontFamily}`;
          const space = input.clientWidth - parseFloat(field.paddingLeft) - parseFloat(field.paddingRight);
          return context.measureText(input.placeholder).width - space;
        });
        expect(overflow, `${language}: the whole issue key example fits`).toBeLessThanOrEqual(0);
        await shoot(page, `phone-list-${language}`);
        await opener(page, "OPS-40").click();
        await expect(page.getByTestId("workflow-issues-list")).toBeHidden();
        await expect(page.getByTestId("workflow-issue-detail")).toHaveAttribute("data-issue", "OPS-40");
        expect(await sideways(page), language).toBe(0);
        expect(await pageScrolls(page), language).toBe(0);
        await page.goBack();
        await expect(page.getByTestId("workflow-issue-panel")).toHaveCount(0);
        await expect(opener(page, "OPS-40")).toBeFocused();
        await expect(opener(page, "OPS-40")).toBeInViewport();
        server.issues = [];
        await page.getByTestId("workflow-issues-refresh").click();
        await expect(page.getByTestId("workflow-issues-list")).toContainText(at("empty", {}, language));
        expect(await past(page), `${language}: the sentence of the empty list`).toBeLessThanOrEqual(0);
        await shoot(page, `phone-empty-${language}`);
        server.issues = readNow([...FORTY]);
      }
    });
  });

  test("[TC-PDWEB-563] a run's page says in which stage its issue was seen and when, and lists this run's moves only", async ({ page, request, baseURL }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await withWorkflow(page, request, "question", async (id) => {
      let runId = "";
      await expect
        .poll(async () => {
          const started = await request.post(`/api/workflows/${id}/runs`, { data: { inputs: {}, subject: "OPS-12", subjectUrl: "https://tracker.example.com/browse/OPS-12" } });
          if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
          return started.status();
        }, { timeout: 10_000 })
        .toBe(202);
      try {
        const mine = FULL_MOVES.slice(-5).map((move) => ({ ...move, runId: move.runId === null ? null : runId }));
        const server = fake(FORTY, [...FULL_MOVES.slice(0, -5), ...mine]);
        await serve(page, server);
        await withStages(page);
        for (const [language, theme, width] of [["en", "light", 1440], ["ko", "dark", 1440], ["ko", "light", 390]] as const) {
          await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
          await speak(page, language, baseURL, theme);
          await ready(page, `/workflows/runs/${runId}`);
          const card = page.getByTestId("workflow-run-issue");
          await expect(card.getByTestId("workflow-run-issue-stage")).toContainText("Working");
          await expect(card.getByTestId("workflow-run-issue-stage")).toContainText(at("seen", { age: text(language, "overview.home.approvalAge", { age: text(language, "pdmux.pane.activity.hours", { n: 2 }) }) }, language));
          await expect(card.getByTestId("workflow-issue-move")).toHaveCount(4);
          await card.scrollIntoViewIfNeeded();
          await shoot(page, `run-${language}-${theme}-${width}`);
        }
        // A server without the route says nothing at all here: the card is not drawn empty.
        server.broken = { status: 404, code: "NOT_FOUND" };
        await ready(page, `/workflows/runs/${runId}`);
        await expect(page.getByTestId("workflow-run-timeline")).toBeVisible();
        await expect(page.getByTestId("workflow-run-issue")).toHaveCount(0);
      } finally {
        await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
      }
    });
  });

  test("pictures of the issues tab", async ({ page, request, baseURL }) => {
    test.skip(!SHOTS, "only with PDMUX_SHOTS");
    test.setTimeout(900_000);
    await withWorkflow(page, request, "issues", async (id) => {
      const server = fake(FORTY);
      await serve(page, server);
      await withStages(page);
      const sizes = [[1440, 900], [834, 1112], [390, 844], [320, 568]] as const;
      for (const [language, theme] of [["en", "light"], ["ko", "light"], ["ko", "dark"]] as const) {
        await speak(page, language, baseURL, theme);
        for (const [width, height] of language === "en" ? [...sizes, [1024, 768] as const, [900, 700] as const] : sizes) {
          const name = (what: string): string => `${what}-${language}-${theme}-${width}`;
          await page.setViewportSize({ width, height });
          server.issues = readNow([...FORTY]);
          await redrawn(page, `/workflows/${id}?tab=issues`);
          await expect(opener(page, "OPS-12")).toBeVisible();
          await shoot(page, name("list"));
          await redrawn(page, `/workflows/${id}?tab=issues&issue=OPS-12`);
          await expect(page.getByTestId("workflow-issue-move")).toHaveCount(20);
          await shoot(page, name("issue"));
          await page.getByTestId("workflow-issue-record").evaluate((element) => element.scrollIntoView({ block: "start" }));
          await shoot(page, name("moves"));
          await page.getByTestId("workflow-issue-forget-all").click();
          await expect(page.getByTestId("workflow-issue-forget-confirm")).toBeVisible();
          await page.waitForTimeout(300);
          await shoot(page, name("confirm"));
          await page.getByTestId("workflow-issue-forget-confirm").click();
          await expect(page.getByTestId("workflow-issue-forget-failure")).toBeVisible();
          await shoot(page, name("refused"));
          await page.keyboard.press("Escape");
          await redrawn(page, `/workflows/${id}?tab=issues&issue=${FAILED.subject.key}`);
          await expect(page.getByTestId("workflow-issue-give-back")).toBeVisible();
          await shoot(page, name("failed"));
          server.issues = [];
          await redrawn(page, `/workflows/${id}?tab=issues`);
          await expect(page.getByTestId("workflow-issues-list")).toContainText(at("empty", {}, language));
          await shoot(page, name("empty"));
        }
      }
    });
  });

  test("pictures of a share reader's issue", async ({ page, request, baseURL }) => {
    test.skip(!SHOTS, "only with PDMUX_SHOTS");
    await withWorkflow(page, request, "issues", async (id) => {
      await serve(page, fake(FORTY, forTeam(FULL_MOVES)));
      await withStages(page, true);
      for (const [language, width, height] of [["en", 1440, 900], ["ko", 390, 844]] as const) {
        await page.setViewportSize({ width, height });
        await speak(page, language, baseURL);
        await redrawn(page, `/workflows/${id}?tab=issues&issue=OPS-12`);
        await expect(page.getByTestId("workflow-issue-move")).toHaveCount(20);
        await shoot(page, `share-${language}-light-${width}`);
      }
    });
  });
});
