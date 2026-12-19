import { devices, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { openApprovalInbox } from "../helpers/attention";
import { openStepLine } from "../helpers/workflow-step";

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

  test("[TC-PDWEB-377] a long label is shown whole and Korean breaks between words, with no sideways scroll", { tag: "@exclusive" }, async ({ page, request }) => {
    test.setTimeout(90_000);
    const korean = "배포 전에 확인한 내용이 길게 이어지는 사실 값입니다 배포 전에 확인한 내용이 길게 이어지는 사실 값입니다";
    const facts = [{ label: "A label long enough to wrap", labels: { ko: "확인할 내용, 줄이 넘어갈 만큼 긴 이름" }, value: `${korean} https://example.com/a/long/address/with/no/space/to/break/at/0123456789` }];
    await withWaitingRun(request, { facts }, async ({ runId }) => {
      await ready(page, "/");
      await page.context().addCookies([{ name: "locale", value: "ko", url: new URL(page.url()).origin }]);
      await ready(page, `/workflows/runs/${runId}`);
      const card = page.locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
      const label = card.getByTestId("workflow-approval-fact-label");
      await expect(label).toHaveText("확인할 내용, 줄이 넘어갈 만큼 긴 이름", { timeout: 10_000 });
      await page.screenshot({ path: test.info().outputPath("label-whole-320.png") });
      // Whole: nothing hidden past its box, no ellipsis.
      const cut = await label.evaluate((element) => element.scrollWidth > element.clientWidth + 1 || getComputedStyle(element).textOverflow === "ellipsis");
      expect(cut, "the label is cut").toBe(false);
      // Every line of the Korean value, and of the label, starts after a space: never inside a word.
      for (const target of [label, card.getByTestId("workflow-approval-fact-value")]) {
        const inside = await target.evaluate((element, words) => {
          const node = element.firstChild;
          if (!node || node.nodeType !== Node.TEXT_NODE) return ["no text"];
          const text = node.textContent ?? "";
          const end = Math.min(text.length, words);
          const range = document.createRange();
          let lastTop: number | null = null;
          const breaks: string[] = [];
          for (let index = 0; index < end; index++) {
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            const box = range.getClientRects()[0];
            if (!box || text[index] === " ") continue;
            if (lastTop !== null && box.top > lastTop + 2 && text[index - 1] !== " ") breaks.push(text.slice(Math.max(0, index - 3), index + 3));
            lastTop = box.top;
          }
          return breaks;
        }, korean.length);
        expect(inside, "a line breaks inside a Korean word").toEqual([]);
      }
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(sideways, "the page scrolls sideways").toBe(false);
    });
  });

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
  test.setTimeout(90_000);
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
});

/** Eight long facts, one of them not given. */
const EIGHT = Array.from({ length: 8 }, (_, index) => ({
  label: `Fact ${index + 1} with a label long enough to wrap`,
  labels: { ko: `확인할 내용 ${index + 1}, 줄이 넘어갈 만큼 긴 이름` },
  value: index === 3 ? "{{ nodes.start.output.shipped }}" : `배포 전에 확인한 내용이 길게 이어지는 사실 값입니다 ${LONG}`,
}));

// ⚠ A STANDING TEST ASSERTS; IT DOES NOT TAKE A PICTURE SET. One page per thing it protects, and every wait has an end of its own.
test("[TC-PDWEB-357] with eight long facts and with none the run's page does not scroll sideways, at 1440 and 320", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(150_000);
  for (const [name, facts] of [["eight", EIGHT], ["none", undefined]] as const) {
    await withWaitingRun(request, { facts }, async ({ runId }) => {
      for (const width of [1440, 320] as const) {
        await page.setViewportSize({ width, height: 900 });
        await ready(page, `/workflows/runs/${runId}`);
        const card = page.locator(`[data-testid="workflow-approval"][data-run-id="${runId}"]`);
        await expect(card).toBeVisible({ timeout: 10_000 });
        await expect(card.getByTestId("workflow-approval-facts")).toHaveCount(facts ? 1 : 0, { timeout: 10_000 });
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        expect(sideways, `${name} at ${width} scrolls sideways`).toBe(false);
      }
    });
  }
});

test("[TC-PDWEB-376] the step's detail draws the approval's facts as the card does, waiting and answered, not as raw JSON", { tag: "@exclusive" }, async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withWaitingRun(request, {}, async ({ runId }) => {
    const detail = async (state: string): Promise<void> => {
      await ready(page, `/workflows/runs/${runId}`);
      await openStepLine(page, "ask", { timeout: 10_000 });
      const facts = page.getByTestId("workflow-step-facts");
      await expect(facts.getByTestId("workflow-approval-fact-label"), state).toHaveText(["Verdict", "Shipped in", "Long"], { timeout: 10_000 });
      await expect(facts.getByTestId("workflow-approval-fact-value").nth(1), state).toHaveAttribute("data-empty", "true");
      await expect(page.getByTestId("workflow-step-output").locator("dt").filter({ hasText: /^facts$/ }), state).toHaveCount(0);
      // The facts are not printed again among the raw rows (the options still are: not a fact, left as it was).
      await expect(page.getByTestId("workflow-step-output"), state).not.toContainText("Verdict");
    };
    await detail("waiting");
    const read = (await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ id: string; nodeId: string }> } };
    const stepId = read.run.steps.find((step) => step.nodeId === "ask")?.id ?? "";
    expect((await request.post(`/api/workflows/approvals/${stepId}`, { data: { option: "hold" } })).ok()).toBe(true);
    await detail("answered");
  });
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
