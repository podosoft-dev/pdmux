import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openApprovalInbox } from "../helpers/attention";

/**
 * An approval's facts and named approvers, as a person meets them (docs/WORKFLOWS.md §3.7): the
 * facts under the message wherever the approval is answered, one of them "not given" and one cut
 * at 200 characters on an emoji, fitting a 320px screen; and the editor's rows for facts and
 * approvers, with a member who left the organization and the save that offers to remove them.
 *
 * Seeded through the product's own API (a real workflow and run that waits on its approval). Only
 * the member list is faked, in the editor test, to make the signed-in person read as having left:
 * the server refuses to save a non-member, so that state cannot be made for real.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. Each test turns it
 * on and puts back what it found.
 */

type Rect = { left: number; right: number; width: number; height: number };

/** 199 letters and an emoji: the engine's 200-code-point cut ends on the emoji, never inside it. */
const LONG = `${"x".repeat(199)}😀 and more after the cut`;

function definition(name: string, ask: Record<string, unknown>): Record<string, unknown> {
  return {
    schema: "pdmux.workflow/v1",
    name,
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      {
        id: "ask",
        type: "approval",
        config: {
          title: "Ship the release?",
          message: "Read the facts first.",
          options: [{ id: "ship", label: "Ship" }, { id: "hold", label: "Hold" }],
          facts: [
            { label: "Verdict", labels: { ko: "판정" }, value: "pass" },
            // A step after the approval: it has not run when the approval opens, so this names nothing.
            { label: "Shipped in", value: "{{ nodes.start.output.shipped }}" },
            { label: "Long", value: LONG },
          ],
          ...ask,
        },
        position: { x: 0, y: 110 },
      },
      { id: "shipped", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 220 } },
    ],
    edges: [
      { id: "e1", from: "start", to: "ask", when: "success" },
      { id: "e2", from: "ask", to: "shipped", when: "ship" },
    ],
  };
}

async function withWaitingRun(request: APIRequestContext, ask: Record<string, unknown>, body: (ids: { runId: string; workflowId: string }) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  let runId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`approval-facts-${Date.now().toString(36)}`, ask) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    await expect
      .poll(async () => {
        const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
        if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
        return started.status();
      }, { timeout: 10_000 })
      .toBe(202);
    await expect
      .poll(async () => {
        const read = (await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string }> } };
        return read.run.steps.find((step) => step.nodeId === "ask")?.status;
      }, { timeout: 20_000 })
      .toBe("waiting");
    await body({ runId, workflowId });
  } finally {
    if (runId) await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} });
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

async function rect(locator: Locator): Promise<Rect> {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, width: box.width, height: box.height };
  });
}

/** The facts inside `card`: three rows, the right words, nothing wider than the card or the page. */
async function expectFacts(page: Page, card: Locator, name: string): Promise<void> {
  const list = card.getByTestId("workflow-approval-facts");
  await expect(list).toBeVisible({ timeout: 10_000 });
  await expect(list.getByTestId("workflow-approval-fact-label")).toHaveText(["Verdict", "Shipped in", "Long"]);
  const values = list.getByTestId("workflow-approval-fact-value");
  await expect(values.nth(0)).toHaveText("pass");
  await expect(values.nth(1)).toHaveText("Not given");
  await expect(values.nth(1)).toHaveAttribute("data-empty", "true");
  // Cut at 200 code points, on the emoji, not after it and not through it.
  const long = await values.nth(2).innerText();
  expect(Array.from(long.replace(/\s/g, ""))).toHaveLength(200);
  expect(long.trimEnd().endsWith("😀")).toBe(true);
  // Text, never a link or markup.
  expect(await list.locator("a, img, script, iframe").count()).toBe(0);

  await page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  const box = { card: await rect(card), list: await rect(list) };
  expect(box.list.width).toBeGreaterThan(0);
  expect(box.list.left).toBeGreaterThanOrEqual(box.card.left - 0.5);
  expect(box.list.right).toBeLessThanOrEqual(box.card.right + 0.5);
  for (const value of await values.all()) {
    const fits = await value.evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
    expect(fits, "a fact's value runs out of its cell").toBe(true);
  }
  const page320 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(page320, "the page scrolls sideways").toBe(true);
  // The "not given" words are quiet: not the value's colour.
  const colours = await values.evaluateAll((elements) => elements.map((element) => getComputedStyle(element).color));
  expect(colours[1]).not.toBe(colours[0]);
}

const { defaultBrowserType: _engine, ...pixel } = devices["Pixel 7"];

test.describe("on a 320px phone", () => {
  test.use({ ...pixel, viewport: { width: 320, height: 640 } });

  test("[TC-PDWEB-356] Home and the approvals popup list the facts, one not given, the long one cut on its emoji, without overflow", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    await withWaitingRun(request, {}, async ({ runId }) => {
      await ready(page, "/");
      const home = page.locator('[data-pdmux-home-item="approval"]').filter({ has: page.locator(`a[href="/workflows/runs/${runId}"]`) });
      await expectFacts(page, home, "home-320");
      const answer = home.getByTestId("home-approval-option").first();
      expect((await rect(answer)).height, "the answer is not a fingertip target").toBeGreaterThanOrEqual(44);

      await openApprovalInbox(page, 320);
      const card = page.getByTestId("workflow-inbox-panel").locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
      await expectFacts(page, card, "inbox-320");
    });
  });
});

test("[TC-PDWEB-357] the run's page lists the facts under the message", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(600_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, {}, async ({ runId }) => {
    await ready(page, `/workflows/runs/${runId}`);
    const card = page.locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
    await expectFacts(page, card, "run-1440");
    const message = await rect(card.getByTestId("workflow-approval-message"));
    const list = await card.getByTestId("workflow-approval-facts").evaluate((element) => element.getBoundingClientRect().top);
    const messageBottom = await card.getByTestId("workflow-approval-message").evaluate((element) => element.getBoundingClientRect().bottom);
    expect(message.width).toBeGreaterThan(0);
    expect(list).toBeGreaterThanOrEqual(messageBottom - 0.5);
  });

  // Pictures to look at: eight long facts (one not given), and none, on the run page, Home and the approvals popup,
  // at three sizes, light and dark, in Korean, and in English at 390. Each must not scroll sideways.
  const eight = Array.from({ length: 8 }, (_, index) => ({
    label: `Fact ${index + 1} with a label long enough to wrap`,
    labels: { ko: `확인할 내용 ${index + 1}, 줄이 넘어갈 만큼 긴 이름` },
    value: index === 3 ? "{{ nodes.start.output.shipped }}" : LONG,
  }));
  for (const [name, facts] of [["eight", eight], ["none", undefined]] as const) {
    await withWaitingRun(request, { facts }, async ({ runId }) => {
      for (const [width, height] of [[1440, 900], [390, 844], [320, 568]] as const) {
        for (const scheme of ["light", "dark"] as const) {
          for (const locale of width === 390 ? (["ko", "en"] as const) : (["ko"] as const)) {
            await page.setViewportSize({ width, height });
            await page.emulateMedia({ colorScheme: scheme });
            await ready(page, `/workflows/runs/${runId}`);
            await page.context().addCookies([{ name: "locale", value: locale, url: new URL(page.url()).origin }]);
            const shots: Array<[string, () => Promise<void>]> = [
              ["run", () => ready(page, `/workflows/runs/${runId}`)],
              ["home", () => ready(page, "/")],
              ["popup", () => openApprovalInbox(page, width)],
            ];
            for (const [where, open] of shots) {
              await open();
              await page.locator(`[data-run-id="${runId}"], a[href="/workflows/runs/${runId}"]`).first().scrollIntoViewIfNeeded().catch(() => undefined);
              await page.screenshot({ path: test.info().outputPath(`${name}-${where}-${width}-${scheme}-${locale}.png`) });
              const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
              expect(sideways, `${name} ${where} ${width} ${scheme} ${locale} scrolls sideways`).toBe(false);
            }
          }
        }
      }
    });
  }
});

test.describe("editing on a phone", () => {
  test.use(pixel);

  test("[TC-PDWEB-358] the node panel edits facts and approvers, shows a member who left, and the save offers to remove them", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    const session = (await (await request.get("/api/auth/get-session")).json()) as { user: { id: string; name: string } };
    await withWaitingRun(request, { approvers: [session.user.id] }, async ({ workflowId }) => {
      // The member list without the signed-in person: they read as having left.
      await page.route((url) => url.pathname === "/api/auth/organization/list-members", (route) =>
        route.fulfill({ json: { members: [{ id: "member-1", organizationId: "org-1", userId: "someone-else", role: "member", createdAt: "2026-12-15T00:00:00.000Z", user: { id: "someone-else", name: "Someone Else", email: "someone@example.com", image: null } }], total: 1 } }));
      await ready(page, `/workflows/${workflowId}`);
      await page.locator('[data-node-id="ask"]').first().click();
      const panel = page.getByTestId("workflow-node-panel");
      await expect(panel).toBeVisible();

      const rows = panel.getByTestId("workflow-fact-row");
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(0).getByTestId("workflow-fact-label")).toHaveValue("Verdict");
      const add = panel.getByTestId("workflow-fact-add");
      for (let n = 3; n < 8; n++) await add.click();
      await expect(rows).toHaveCount(8);
      await expect(add).toBeDisabled();
      await expect(panel.getByTestId("workflow-facts-full")).toBeVisible();
      await panel.getByTestId("workflow-fact-remove").last().click();
      await expect(add).toBeEnabled();
      // The label in Korean is edited with the answers' other languages.
      await expect(panel.locator('[data-testid="workflow-language"][data-language="ko"] [data-testid="workflow-language-fact"]').first()).toHaveValue("판정");

      const approver = panel.locator(`[data-testid="workflow-approver"][data-user-id="${session.user.id}"]`);
      await expect(approver).toHaveAttribute("data-left", "true");
      await expect(approver.getByTestId("workflow-approver-left")).toHaveText("Left the organization");
      await expect(panel.getByTestId("workflow-approvers-hint")).toContainText("does not notify them");
      for (const target of [approver.getByTestId("workflow-approver-remove"), panel.getByTestId("workflow-fact-remove").first(), panel.getByTestId("workflow-approver-add")]) {
        await target.scrollIntoViewIfNeeded();
        expect((await rect(target)).height, "a control is not a fingertip target").toBeGreaterThanOrEqual(44);
      }
      const fits = await panel.getByTestId("workflow-node-panel-body").evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
      expect(fits, "the panel scrolls sideways").toBe(true);
      await page.screenshot({ path: test.info().outputPath("editor-phone.png") });

      // Drop the empty rows the test added, apply, and save: the save asks to remove the person who left.
      for (let n = 0; n < 4; n++) await panel.getByTestId("workflow-fact-remove").last().click();
      await page.getByTestId("workflow-node-panel").getByRole("button", { name: "Apply" }).click();
      await page.getByRole("button", { name: "Save" }).first().click();
      const confirm = page.getByTestId("workflow-approvers-left");
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "Remove and save" }).click();
      await expect.poll(async () => {
        const read = (await (await request.get(`/api/workflows/${workflowId}`)).json()) as { workflow: { definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> } } };
        const ask = read.workflow.definition.nodes.find((node) => node.id === "ask");
        // The step itself is there, so "no approvers" is an answer and not a wrong place to look.
        return ask ? (ask.config.approvers ?? "none") : "no step";
      }, { timeout: 10_000 }).toBe("none");
    });
  });
});
