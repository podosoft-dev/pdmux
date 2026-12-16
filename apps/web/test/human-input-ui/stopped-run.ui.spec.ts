import { expect, test } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { HOST, open, refused, runOf, serve, SESSION, stoppedBy, TYPED_AGAIN_AT, TYPED_AT } from "./run";

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const CATALOGS = { en: english, ko: korean } as const;

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-468] the run's page says which session a person typed into, what it was and when, ${size.name} ${lang}`, async ({ page }) => {
      const words = CATALOGS[lang];
      await page.setViewportSize(size);
      await serve(page, { run: runOf({ stopped: [stoppedBy({ source: "prompt", tag: "relay-next", origin: "typed" })] }) }, () => refused("NOT_USED"));
      await open(page, `lang=${lang}`);
      const card = page.getByTestId("workflow-run-stopped-lease");
      await expect(card).toHaveCount(1);
      await expect(card).toContainText(words.workflows.runView.stopped.title.replace("{session}", SESSION).replace("{host}", HOST));
      await expect(card.getByTestId("workflow-run-stopped-what")).toContainText(words.humanInput.promptTag.replace("{tag}", "relay-next"));
      await expect(card.locator("time")).toHaveAttribute("datetime", TYPED_AT);
      await expect(card.locator("time")).not.toBeEmpty();
      const button = card.getByTestId("workflow-run-let-go-on");
      await expect(button).toHaveText(words.workflows.runView.stopped.letGoOn);
      // It leads the page: above the step in focus, with nothing cut on either size.
      const top = (await card.boundingBox())!;
      expect(top.y + top.height).toBeLessThanOrEqual((await page.getByTestId("workflow-run-step").boundingBox())!.y);
      expect(await clipped(page)).toEqual([]);
      expect(await card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
      await shot(page, `stopped-${size.name}-${lang}`);
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await shot(page, `stopped-${size.name}-${lang}-dark`);
    });
  }
}

test("[TC-PDWEB-468] an older agent's typing is said without how, and a run nobody typed into says nothing", async ({ page }) => {
  const state = { run: runOf({ stopped: [stoppedBy(null)] }) };
  await serve(page, state, () => refused("NOT_USED"));
  await open(page, "lang=en");
  await expect(page.getByTestId("workflow-run-stopped-what")).toContainText(english.humanInput.unknown);
  // The server says the run changed: the page reads it again, as it does when a person types while it is open.
  state.run = runOf();
  await page.evaluate(() => (window as unknown as { runsChanged: () => void }).runsChanged());
  await expect(page.getByTestId("workflow-run-stopped")).toHaveCount(0);
});

test("[TC-PDWEB-468] a member who may not let it go on reads who may, and an administrator has the button", async ({ page }) => {
  await serve(page, { run: runOf({ stopped: [stoppedBy({ source: "keys" })] }) }, () => refused("NOT_USED"));
  await open(page, "lang=en&user=colleague");
  await expect(page.getByTestId("workflow-run-stopped-lease")).toContainText("Kim Minji, who owns the workflow, or an administrator can let the run go on.");
  await expect(page.getByTestId("workflow-run-let-go-on")).toHaveCount(0);
  await open(page, "lang=en&user=colleague&admin");
  await expect(page.getByTestId("workflow-run-let-go-on")).toBeVisible();
});

test("[TC-PDWEB-468] the button names the typing the card shows; typed again meanwhile, the page says so and shows the newer one", async ({ page }) => {
  const state = { run: runOf({ stopped: [stoppedBy({ source: "keys" })] }) };
  const posted = await serve(page, state, (_path, body) => {
    if (body.seen !== TYPED_AT) {
      state.run = runOf({ revision: 5, changes: [{ at: "2026-12-16T00:07:00.000Z", byId: "owner", byName: "Kim Minji", action: "acknowledge", nodeId: "pick", seen: TYPED_AGAIN_AT, revision: 5 }] });
      return { status: 200, json: { run: state.run } };
    }
    state.run = runOf({ stopped: [stoppedBy({ source: "prompt" }, TYPED_AGAIN_AT)] });
    return refused("LEASE_INTERVENED", { intervenedAt: TYPED_AGAIN_AT });
  });
  await open(page, "lang=en");
  await page.getByTestId("workflow-run-let-go-on").click();
  await expect(page.getByText(english.workflows.runView.stopped.again)).toBeVisible();
  await expect(page.getByTestId("workflow-run-stopped-lease").locator("time")).toHaveAttribute("datetime", TYPED_AGAIN_AT);
  await page.getByTestId("workflow-run-let-go-on").click();
  await expect(page.getByTestId("workflow-run-stopped")).toHaveCount(0);
  expect(posted).toEqual([TYPED_AT, TYPED_AGAIN_AT].map((seen) => ({ path: "/api/workflows/runs/run-1/leases/lease-1/acknowledge", body: { seen } })));
  // Its history says who did it, and the step that picked the session is not marked as changed.
  await expect(page.getByTestId("workflow-run-timeline")).toContainText("Kim Minji let the run type again into the session of Pick a session");
});

test("[TC-PDWEB-468] the button is a finger's size on a touch screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await serve(page, { run: runOf({ stopped: [stoppedBy({ source: "keys" })] }) }, () => refused("NOT_USED"));
  await open(page, "lang=ko");
  for (const button of await page.getByTestId("workflow-run-stopped-lease").getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await context.close();
});

for (const by of ["run", "tool"] as const) {
  test(`[TC-PDWEB-469] the pane's menu over a session a ${by} holds`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await serve(page, { run: runOf() }, () => refused("NOT_USED"));
    await open(page, `part=pane&lang=ko&by=${by}`);
    await page.locator('[aria-haspopup="menu"]').click();
    const note = page.locator("[data-pdmux-automation-note]");
    const pane = korean.pdmux.pane.automation;
    await expect(note).toHaveText(`${korean.humanInput.keys} ${by === "run" ? pane.run.stopped : pane.stopped}`);
    await shot(page, `pane-${by}`);
    const toRun = page.locator("[data-pdmux-open-run]");
    if (by === "tool") return void (await expect(toRun).toHaveCount(0));
    await toRun.click();
    expect(await page.evaluate(() => (window as unknown as { went?: string[] }).went)).toEqual(["/workflows/runs/run-1"]);
  });
}
