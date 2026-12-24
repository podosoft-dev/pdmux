import { expect, test, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import { ONE_AI } from "./ais.fixture";
import { clipped, shot } from "./looks";
import { openRun, running } from "./run-rows.fixture";

/** The gallery's questions of the template that chooses its host: who decides, and on which host. */
const words = english.workflows.gallery.hostChoice;
const HOSTS = [
  { id: "11111111-1111-4111-8111-111111111111", label: "build-1", tags: [], os: "linux" },
  { id: "22222222-2222-4222-8222-222222222222", label: "desk-of-the-customer-portal-team-without-a-space-anywhere 🧭", tags: [], os: "windows" },
  { id: "33333333-3333-4333-8333-333333333333", label: "build-3", tags: [] },
];

type Sent = { nodes: Array<{ id: string; type: string; config: Record<string, unknown> }> };

/** The gallery with the template's questions open; what Create sends is kept, and answered as a refusal so the page stays. */
async function ask(page: Page, query: string, hosts: unknown[] = HOSTS): Promise<Sent[]> {
  const sent: Sent[] = [];
  await page.route("**/api/**", async (route) => {
    if (new URL(route.request().url()).pathname === "/api/ais") return route.fulfill({ json: { ais: ONE_AI } });
    if (route.request().method() === "POST") sent.push(((body) => body.definition ?? body)(route.request().postDataJSON()));
    return route.fulfill({ status: route.request().method() === "POST" ? 503 : 200, json: {} });
  });
  await page.goto(`/?part=gallery&${query}&hosts=${encodeURIComponent(JSON.stringify(hosts))}`);
  await page.locator('[data-testid="workflow-template"][data-template="chooseHost"]').click();
  await expect(page.getByTestId("template-decides")).toBeVisible();
  return sent;
}
const host = (page: Page) => page.getByTestId("template-decider-host");

test("[TC-PDWEB-550] it is made with the host and the one that decides, and not before a host is chosen", async ({ page }) => {
  const sent = await ask(page, "lang=en");
  await expect(page.getByRole("radio", { checked: true })).toBeFocused();
  await page.getByTestId("template-create").click();
  await expect(page.getByTestId("template-problem")).toHaveText(words.hostRequired);
  expect(sent).toEqual([]);
  await host(page).click();
  // The script is for `sh`: a Windows host is in the list with the reason, and cannot be taken.
  const windows = page.getByRole("option").filter({ hasText: "desk-of" });
  await expect(windows).toContainText(words.hostWindows);
  await expect(windows).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("option", { name: "build-3" }).click();
  await expect(page.getByTestId("template-problem")).toHaveCount(0);
  await page.getByTestId("template-create").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.nodes.find((node) => node.id === "decide")).toMatchObject({ type: "host.exec", config: { hostId: HOSTS[2]!.id } });
});

test("[TC-PDWEB-550] an AI may decide on any host, and going back to the script lets go of one it cannot run on", async ({ page }) => {
  const sent = await ask(page, "lang=en");
  await page.locator('[data-testid="template-decides-choice"][data-decides="ai"]').click();
  await host(page).click();
  await page.getByRole("option").filter({ hasText: "desk-of" }).click();
  await expect(host(page)).toContainText("desk-of");
  await page.getByTestId("template-create").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.nodes.find((node) => node.id === "decide")).toMatchObject({ type: "agent.judge", config: { hostId: HOSTS[1]!.id, choicesFrom: "look" } });
  await page.locator('[data-testid="template-decides-choice"][data-decides="script"]').click();
  await expect(host(page)).toHaveText(words.hostChoose);
});

test("[TC-PDWEB-550] the graph it makes reads from top to bottom in one column", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1500 });
  const sent = await ask(page, "lang=en", HOSTS.slice(0, 1));
  await page.getByTestId("template-create").click();
  await expect.poll(() => sent.length).toBe(1);
  await openRun(page, "lang=en", { ...running(), steps: [] }, sent[0] as never);
  await page.getByTestId("workflow-run-graph-size").click();
  const main = ["start", "look", "decide", "pick", "launch", "ask", "wait", "tell", "release"];
  const cards = page.getByTestId("workflow-node");
  await expect(cards).toHaveCount(main.length + 1);
  const boxes = await cards.evaluateAll((all) => all.map((card) => ({ id: card.dataset.nodeId, left: Math.round(card.getBoundingClientRect().left), top: card.getBoundingClientRect().top })));
  const column = boxes.filter((box) => box.left === boxes.find((one) => one.id === "look")!.left).sort((a, b) => a.top - b.top);
  expect(column.map((box) => box.id)).toEqual(main);
  await shot(page, "template-graph-1440-en");
});

test("[TC-PDWEB-550] the only host is chosen already, none says so, and Back returns to the card", async ({ page }) => {
  await ask(page, "lang=en", HOSTS.slice(0, 1));
  await expect(host(page)).toHaveText("build-1");
  await page.getByTestId("template-back").click();
  await expect(page.locator('[data-template="chooseHost"]')).toBeFocused();
  await ask(page, "lang=en", []);
  await host(page).click();
  await expect(page.getByRole("option")).toContainText([words.hostNoneWhy]);
});

for (const [width, query] of [[1440, "lang=en"], [1440, "lang=ko&dark=1"], [768, "lang=ko"], [390, "lang=ko"], [390, "lang=en&dark=1"], [320, "lang=ko"], [320, "lang=en"]] as const) {
  test(`[TC-PDWEB-550] the questions are whole on screen, with both buttons in sight (${width} ${query})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: width < 900 ? 700 : 900 }, hasTouch: width < 900, isMobile: width < 900 });
    const page = await context.newPage();
    await ask(page, query);
    await page.getByTestId("template-create").click();
    await expect(page.getByTestId("template-problem")).toBeVisible();
    for (const id of ["template-back", "template-create"]) await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    expect(await clipped(page, "[role='dialog']")).toEqual([]);
    if (width < 900) for (const id of ["template-back", "template-create", "template-decider-host"]) expect((await page.getByTestId(id).boundingBox())!.height, id).toBeGreaterThanOrEqual(44);
    await shot(page, `template-host-${width}-${query.replace(/[=&]/g, "-")}`);
    await context.close();
  });
}
