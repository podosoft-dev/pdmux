import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

const APPROVAL = { stepId: "s1", runId: "r1", workflowId: "w1", workflowName: "Release", nodeId: "ask", kind: "step", title: "Push the release?", message: "", options: [{ id: "push", label: "Push" }, { id: "stop", label: "Stop" }], ownerName: "Owner", createdAt: "2026-12-16T03:00:00Z", deadlineAt: null };

/** The inbox, opened; `approvals` is what the server lists, or no answer at all. */
async function open(page: Page, query: string, approvals: unknown[] | "fails" = []): Promise<void> {
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname !== "/api/workflows/approvals") return route.fulfill({ json: {} });
    return approvals === "fails" ? route.fulfill({ status: 500, json: { success: false, error: { code: "INTERNAL", message: "no", statusCode: 500 } } }) : route.fulfill({ json: { approvals } });
  });
  await page.goto(`/?part=inbox&${query}`);
  await page.getByTestId("workflow-inbox").click();
  await expect(page.getByTestId("workflow-inbox-panel")).toBeVisible();
}
const panel = (page: Page) => page.getByTestId("workflow-inbox-panel");

for (const [width, height, query] of [[1440, 900, "lang=en"], [1440, 900, "lang=ko"], [390, 844, "lang=en"], [390, 844, "lang=ko"], [1440, 900, "lang=ko&dark"], [390, 844, "lang=en&dark"]] as const) {
  test(`[TC-PDAUTO-448] with no approval and sessions that ask, the inbox says how many and lists them (${width} ${query})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const words = (query.startsWith("lang=ko") ? ko : en).workflows.approval;
    await open(page, `${query}&waiting=2`);
    await expect(panel(page)).toContainText(words.sessionsWaiting.replace("{count}", "2"));
    await expect(page.getByTestId("workflow-inbox-empty")).toHaveCount(0);
    await expect(panel(page)).not.toContainText(words.none);
    // Home's own rows: the two that ask, not the one that works, the one at a shell, or the one of a host that is away.
    await expect(page.locator("[data-pdmux-home-title]")).toHaveText(["checkout-api", "fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice"]);
    // The badge and the button's name keep counting approvals.
    await expect(page.getByTestId("workflow-inbox")).toHaveAttribute("data-count", "0");
    await expect(page.getByTestId("workflow-inbox-count")).toHaveCount(0);
    // The sentence and the rows it counts share one left edge.
    const sentence = await page.locator("[data-testid=workflow-inbox-sessions] > p").evaluate((node) => node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft));
    expect((await page.getByTestId("home-session-open").first().boundingBox())!.x).toBeCloseTo(sentence, 0);
    expect(await clipped(page, "[data-testid=workflow-inbox-panel]")).toEqual([]);
    expect(await panel(page).evaluate((box) => [box.scrollWidth - box.clientWidth, box.scrollHeight - box.clientHeight])).toEqual([0, 0]);
    await shot(page, `inbox-sessions-${width}-${query.replace(/[^a-z]/g, "-")}`);
  });
}

test("[TC-PDAUTO-448] the row opens the session in the terminal and closes the panel, and a run's session leads to its run", async ({ page }) => {
  await open(page, "lang=en&waiting=2");
  await expect(page.getByTestId("home-session-run")).toHaveAttribute("href", "/workflows/runs/run-held");
  await page.getByTestId("home-session-open").first().click();
  await expect(panel(page)).toHaveCount(0);
  const revealed = JSON.parse((await page.locator("html").getAttribute("data-revealed")) ?? "null") as [number, { session: string; tmuxId: string }];
  expect([revealed[0], revealed[1].session, revealed[1].tmuxId]).toEqual([0, "checkout-api", "$1"]);
});

test("[TC-PDAUTO-448] approvals stay first and keep the badge; a failed read still shows the sessions", async ({ page }) => {
  await open(page, "lang=en&waiting=1", [APPROVAL]);
  await expect(page.getByTestId("workflow-inbox")).toHaveAttribute("data-count", "1");
  await expect(panel(page)).toContainText("1 session is waiting for your answer.");
  const [card, list] = [await page.getByTestId("workflow-approval").boundingBox(), await page.getByTestId("workflow-inbox-sessions").boundingBox()];
  expect(card!.y + card!.height).toBeLessThanOrEqual(list!.y);
  await shot(page, "inbox-approval-and-session");
  await page.unrouteAll();
  await open(page, "lang=en&waiting=1", "fails");
  await expect(page.getByTestId("workflow-inbox-failed")).toBeVisible();
  await expect(page.getByTestId("workflow-inbox-sessions")).toBeVisible();
});

test("[TC-PDAUTO-448] where no session asks, the words stay about approvals", async ({ page }) => {
  await open(page, "lang=en&waiting=0");
  await expect(page.getByTestId("workflow-inbox-empty")).toHaveText("No approvals are waiting for you.");
  await expect(page.getByTestId("workflow-inbox-sessions")).toHaveCount(0);
});

test("[TC-PDAUTO-448] many sessions scroll inside the panel, with the way to the list at its end", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "lang=ko&waiting=12");
  const box = (await panel(page).boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(844 * 0.7 + 1);
  await page.getByTestId("workflow-inbox-open-list").scrollIntoViewIfNeeded();
  await expect(page.getByTestId("workflow-inbox-open-list")).toBeInViewport();
  await shot(page, "inbox-many-390");
});

for (const width of [390, 320]) {
  test(`[TC-PDAUTO-473] the popup keeps clear of both screen edges and its lines share one left edge (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    // On the phone's home page two more buttons stand right of this one.
    await page.addInitScript(() => addEventListener("DOMContentLoaded", () => document.head.insertAdjacentHTML("beforeend", "<style>[data-testid='workflow-inbox'] { margin-inline-end: 88px }</style>")));
    await open(page, "lang=ko&waiting=2");
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(7.5);
    expect(width - box.x - box.width).toBeGreaterThanOrEqual(7.5);
    const left = (locator: ReturnType<Page["locator"]>) => locator.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    });
    await shot(page, `inbox-edges-${width}`);
    const title = await left(panel(page).locator("> p").first());
    expect(Math.abs(title - (await left(page.getByTestId("workflow-inbox-sessions").locator("> p"))))).toBeLessThan(1);
    expect(await clipped(page, "[data-testid=workflow-inbox-panel]")).toEqual([]);
  });
}
