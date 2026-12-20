import { expect, test, type Locator, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { after, attention, failed, openRun, running, step, succeeded, upToTheGroup } from "./run-rows.fixture";

const took = (minutes: string, seconds: string): string => korean.workflows.elapsed.minutes.replace("{m}", minutes).replace("{s}", seconds);
const scroller = (page: Page): Locator => page.getByTestId("workflow-run-scroll");
const item = (page: Page, stepId: string): Locator => page.locator(`[data-step-id="${stepId}"]`);
const line = (page: Page, stepId: string): Locator => item(page, stepId).getByTestId("workflow-timeline-entry");
const node = (page: Page, id: string): Locator => page.locator(`.svelte-flow__node[data-id="${id}"]`);
const opened = (page: Page): Locator => page.getByTestId("workflow-timeline-open");
const top = async (part: Locator): Promise<number> => part.evaluate((element) => element.getBoundingClientRect().top);
/** How far a line is from where it was when it was pressed. ⚠ Measured at the press: the test browser may scroll on its way to it. */
const movedBy = async (part: Locator, press: () => Promise<void>): Promise<number> => {
  await part.evaluate((element) => element.addEventListener("click", () => ((element as HTMLElement).dataset.pressedAt = String(element.getBoundingClientRect().top)), { capture: true, once: true }));
  await press();
  // Two frames later, so a move that comes after the page was drawn counts too.
  return part.evaluate((element) => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(Math.abs(element.getBoundingClientRect().top - Number((element as HTMLElement).dataset.pressedAt)))))));
};
/** Presses a node of the graph. A graph this long does not fit into its card, and where the pan has left a node is not the matter here. */
const pressNode = async (page: Page, id: string): Promise<void> => node(page, id).dispatchEvent("click");
const inSight = async (page: Page, part: Locator): Promise<boolean> => {
  const view = await scroller(page).evaluate((element) => element.getBoundingClientRect().toJSON() as DOMRect);
  const box = await part.evaluate((element) => element.getBoundingClientRect().toJSON() as DOMRect);
  return box.top >= view.top - 0.5 && box.top + Math.min(box.height, view.height) <= view.bottom + 0.5;
};

test.describe("with a mouse", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("[TC-PDAUTO-344] a line opens its step's detail right under itself, one at a time, and closes it again", async ({ page }) => {
    await openRun(page, "lang=en", running());
    await expect(opened(page)).toHaveCount(0);
    await line(page, "s-write").click();
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-write");
    const row = (await line(page, "s-write").boundingBox())!;
    const band = (await item(page, "s-write").boundingBox())!;
    const detail = (await item(page, "s-write").getByRole("region").boundingBox())!;
    expect(detail.y).toBeCloseTo(row.y + row.height, 0);
    // One band: the line's background is the item's, and the detail lies inside it.
    expect(detail.y + detail.height).toBeLessThanOrEqual(band.y + band.height + 0.5);
    const colour = (part: Locator) => part.evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.mouse.move(0, 0);
    await expect.poll(() => colour(line(page, "s-write"))).toBe(await colour(item(page, "s-write")));
    await shot(page, "rows-open");
    await line(page, "s-prepare-2").click();
    await expect(opened(page)).toHaveCount(1);
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-prepare-2");
    await line(page, "s-prepare-2").click();
    await expect(opened(page)).toHaveCount(0);
  });

  test("[TC-PDAUTO-344] the pressed line does not move, whatever closes above it or under it", async ({ page }) => {
    // Scrolled further than what closes is long: at the very top there is nothing left to scroll, and a line goes up to its place.
    await page.setViewportSize({ width: 1440, height: 600 });
    await openRun(page, "lang=en", running());
    const moves = async (from: string | null, pressed: string, view: "start" | "center" | "end"): Promise<number> => {
      if (from !== null && (await line(page, from).getAttribute("aria-expanded")) !== "true") await line(page, from).click();
      await line(page, pressed).evaluate((element, block) => element.scrollIntoView({ block }), view);
      return movedBy(line(page, pressed), () => line(page, pressed).click());
    };
    // A long detail above closes, one opens, and at the end of the page too, where what is left is too short to scroll that far.
    expect(await moves("s-write", "s-tests-1", "center"), "a line under a long one").toBeLessThanOrEqual(0.5);
    expect(await moves("s-write", "s-last", "end"), "the last line").toBeLessThanOrEqual(0.5);
    expect(await moves("s-write", "s-prepare-9", "center"), "a line above the open one").toBeLessThanOrEqual(0.5);
    // Closed from where it sticks, its own start long out of sight.
    await line(page, "s-write").click();
    await item(page, "s-write").evaluate((element) => element.scrollIntoView({ block: "end" }));
    expect(await movedBy(line(page, "s-write"), () => line(page, "s-write").click()), "closed while it sticks").toBeLessThanOrEqual(0.5);
    await expect(opened(page)).toHaveCount(0);
  });

  test("[TC-PDAUTO-344] an open line stays at the top while its detail scrolls past", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    await openRun(page, "lang=en", running());
    await line(page, "s-write").click();
    await item(page, "s-write").evaluate((element) => element.scrollIntoView({ block: "start" }));
    await scroller(page).evaluate((element) => element.scrollBy(0, 160));
    const edge = await top(scroller(page));
    expect(Math.abs((await top(line(page, "s-write"))) - edge)).toBeLessThanOrEqual(1);
    expect(await top(item(page, "s-write"))).toBeLessThan(edge - 100);
    // Nothing shows through the line.
    const point = await line(page, "s-write").evaluate((element) => {
      const box = element.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("[data-testid]")?.getAttribute("data-testid");
    });
    expect(point).toBe("workflow-timeline-entry");
    await shot(page, "rows-sticky");
  });

  test("[TC-PDAUTO-345] an earlier pass opens with that pass's state, output and error", async ({ page }) => {
    await openRun(page, "lang=en", running());
    await line(page, "s-tests-1").click();
    const detail = opened(page).getByTestId("workflow-step-detail");
    await expect(detail).toContainText("pass 1: cart.test.ts failed");
    await expect(detail).toContainText("pass 1, test 30 of 30");
    await expect(detail).not.toContainText("pass 3");
    await expect(line(page, "s-tests-1")).toHaveAttribute("data-status", "failed");
    await line(page, "s-tests-3").click();
    await expect(opened(page).getByTestId("workflow-step-detail")).toContainText("pass 3, test 30 of 30");
  });

  test("[TC-PDAUTO-346] the card above the timeline is of the step under way, and no press changes it", async ({ page }) => {
    const served = await openRun(page, "lang=en", running());
    const card = page.getByTestId("workflow-run-now");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-node-id", "last");
    await expect(card.getByTestId("workflow-run-now-facts")).toHaveText(/^started 14:35:42\s· build-01\s· Waiting for the command$/);
    await line(page, "s-write").click();
    await pressNode(page, "changes");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-node-id", "last");
    await served.changed(succeeded());
    await expect(card).toHaveCount(0);
  });

  test("[TC-PDAUTO-347] a node of the graph opens its newest line and brings it into sight", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await openRun(page, "lang=en", running());
    await pressNode(page, "tests");
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-tests-3");
    await expect.poll(() => inSight(page, item(page, "s-tests-3"))).toBe(true);
    await expect(line(page, "s-tests-3")).toBeFocused();
    // Pressed again, it stays: the press asks to see it.
    await pressNode(page, "tests");
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-tests-3");
  });

  test("[TC-PDAUTO-347] a node whose only line is older than the lines drawn brings it back", async ({ page }) => {
    const many = Array.from({ length: 120 }, (_, index) => step(`s-more-${index}`, "tests", 2200 + index, 1, { pass: index + 4 }));
    await openRun(page, "lang=en", { ...running(), steps: [...upToTheGroup(), ...many] });
    await expect(item(page, "s-write")).toHaveCount(0);
    await pressNode(page, "write");
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-write");
    await expect.poll(() => inSight(page, item(page, "s-write"))).toBe(true);
    // Closing it does not take it away again from under the pointer.
    await line(page, "s-write").click();
    await expect(line(page, "s-write")).toBeVisible();
  });

  // Somebody who scrolled up in the output reads that: it stays, also when the end of the run puts a button between the line and the box.
  for (const reads of [false, true]) test(`[TC-PDAUTO-348] a live update keeps the open line open, and ${reads ? "the output that is read" : "the line"} where it was`, async ({ page }) => {
    const served = await openRun(page, "lang=en", running());
    await line(page, "s-write").click();
    await line(page, "s-write").evaluate((element) => element.scrollIntoView({ block: "center" }));
    const box = item(page, "s-write").getByTestId("workflow-step-output-block");
    await box.evaluate((element, to) => (element.scrollTop = to), reads ? 40 : 100_000);
    const inBox = await box.evaluate((element) => element.scrollTop);
    const held = reads ? box : line(page, "s-write");
    const before = { held: await top(held), scroll: await scroller(page).evaluate((element) => element.scrollTop) };
    // A second step begins beside the first: the part above the timeline grows by a card, and the timeline by a line.
    const steps = [...(running().steps as Record<string, unknown>[]), step("s-tell", "tell", 2160, null, { status: "running", waitingFor: "exec", output: null })];
    await served.changed({ ...running(), revision: 5, steps });
    await expect(page.getByTestId("workflow-run-now")).toHaveCount(2);
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-write");
    expect(Math.abs((await top(held)) - before.held)).toBeLessThanOrEqual(0.5);
    expect(await scroller(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(before.scroll);
    expect(await box.evaluate((element) => element.scrollTop)).toBe(inBox);
    // The run ends: the cards go, and the line is still there.
    await served.changed(succeeded());
    await expect(page.getByTestId("workflow-run-now")).toHaveCount(0);
    expect(Math.abs((await top(held)) - before.held)).toBeLessThanOrEqual(0.5);
  });

  test("[TC-PDAUTO-348] between two steps the card stays, no line moves, and the graph goes on with the run", async ({ page }) => {
    const before = (running().steps as Record<string, unknown>[]).slice(0, -2);
    const served = await openRun(page, "lang=en", { ...running(), steps: [...before, step("s-changes", "changes", 2125, null, { status: "running", waitingFor: "exec", output: null })] });
    const card = page.getByTestId("workflow-run-now");
    const places = (): Promise<number[]> => page.getByTestId("workflow-timeline-entry").evaluateAll((lines) => lines.map((element) => element.getBoundingClientRect().top));
    const at = await places();
    const whole = async (): Promise<boolean> => {
      const [frame, box] = [(await page.getByTestId("workflow-run-canvas").boundingBox())!, (await node(page, "tell").boundingBox())!];
      return box.y >= frame.y && box.y + box.height <= frame.y + frame.height;
    };
    expect(await whole()).toBe(false);
    // As an open page reads it: the step has ended and the run has not made the next one yet.
    const ended = [...before, step("s-changes", "changes", 2125, 9)];
    await served.changed({ ...running(), revision: 5, steps: ended });
    await expect(line(page, "s-changes").getByTestId("workflow-step-status")).toHaveAttribute("data-status", "succeeded");
    await expect(card).toHaveAttribute("data-node-id", "changes");
    await expect(card).toHaveAttribute("data-status", "succeeded");
    expect(await places()).toEqual(at);
    await served.changed({ ...running(), revision: 6, steps: [...ended, step("s-tell", "tell", 2201, null, { status: "running", waitingFor: "exec", output: null })] });
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-node-id", "tell");
    expect((await places()).slice(0, at.length)).toEqual(at);
    await expect.poll(whole).toBe(true);
    // A step ends and nothing follows: the card goes after a moment, and the line a person has open stays where it is.
    await line(page, "s-tests-1").click();
    await scroller(page).evaluate((element) => element.scrollBy(0, 200));
    const held = await top(line(page, "s-tests-1"));
    await served.changed({ ...running(), revision: 7, steps: [...ended, step("s-tell", "tell", 2201, 10)] });
    await expect(line(page, "s-tell").getByTestId("workflow-step-status")).toHaveAttribute("data-status", "succeeded");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveCount(0);
    expect(Math.abs((await top(line(page, "s-tests-1"))) - held)).toBeLessThanOrEqual(0.5);
    // The end of the run takes it away at once.
    await served.changed({ ...running(), revision: 8, steps: running().steps });
    await expect(card).toHaveCount(1);
    await served.changed(succeeded());
    await expect(card).toHaveCount(0, { timeout: 1_000 });
  });

  test("[TC-PDAUTO-348] with nothing open, what a person scrolled to stays, and the top of the page stays the top", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    const served = await openRun(page, "lang=en", running());
    const more = { ...running(), steps: [...(running().steps as Record<string, unknown>[]), step("s-tell", "tell", 2160, null, { status: "running", waitingFor: "exec", output: null })] };
    await served.changed(more);
    expect(await scroller(page).evaluate((element) => element.scrollTop)).toBe(0);
    await scroller(page).evaluate((element) => element.scrollBy(0, 260));
    const before = await top(line(page, "s-tests-1"));
    await served.changed(succeeded());
    expect(Math.abs((await top(line(page, "s-tests-1"))) - before)).toBeLessThanOrEqual(0.5);
  });

  test("[TC-PDAUTO-349] the step that stopped the run is tried again from its own line, and the request names that step", async ({ page }) => {
    const served = await openRun(page, "lang=en", attention());
    const card = page.getByTestId("workflow-run-now");
    await expect(card.getByTestId("workflow-step-retry")).toBeVisible();
    await expect(card.getByTestId("workflow-step-skip")).toBeVisible();
    await line(page, "s-last").click();
    await opened(page).getByTestId("workflow-step-retry").click();
    // Another line opened meanwhile would not move the question to another step.
    await page.getByTestId("workflow-step-retry-confirm-confirm").click();
    await expect.poll(() => served.sent.map((one) => one.path)).toEqual(["/api/workflows/runs/run-1/steps/s-last/retry"]);
    await line(page, "s-tests-1").click();
    await expect(opened(page).getByTestId("workflow-step-actions")).toHaveCount(0);
  });

  test("[TC-PDAUTO-349] a step the run has not reached is changed from under the graph", async ({ page }) => {
    const served = await openRun(page, "lang=en", running());
    await pressNode(page, "tell");
    const panel = page.getByTestId("workflow-run-ahead");
    await expect(panel).toHaveAttribute("data-node-id", "tell");
    await expect(panel.getByTestId("workflow-step-unreached")).toHaveText(english.workflows.runView.notReached);
    for (const act of ["edit", "insert-before", "insert-after", "delete"]) await expect(panel.getByTestId(`workflow-step-${act}`), act).toBeVisible();
    await expect.poll(() => inSight(page, panel)).toBe(true);
    expect(await clipped(page, '[data-testid="workflow-run-ahead"]')).toEqual([]);
    await shot(page, "rows-ahead");
    // A line opened beside it is another step's: the panel stays as it is until the node is pressed again.
    await panel.getByTestId("workflow-step-delete").click();
    await expect(page.getByTestId("workflow-step-delete-confirm")).toContainText("Tell the team");
    await page.getByTestId("workflow-step-delete-confirm-confirm").click();
    await expect.poll(() => served.sent).toEqual([{ path: "/api/workflows/runs/run-1/edits", body: { action: "delete", nodeId: "tell", revision: 4 } }]);
    await expect(panel).toHaveCount(0);
    await pressNode(page, "tell");
    await expect(panel).toBeVisible();
    await pressNode(page, "tell");
    await expect(panel).toHaveCount(0);
  });

  test("[TC-PDAUTO-350] a line is opened and closed with the keyboard and says whether it is open", async ({ page }) => {
    await openRun(page, "lang=en", running());
    await line(page, "s-write").focus();
    await expect(line(page, "s-write")).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Enter");
    await expect(line(page, "s-write")).toHaveAttribute("aria-expanded", "true");
    await expect(line(page, "s-write")).toBeFocused();
    await expect(page.locator(`#${await line(page, "s-write").getAttribute("aria-controls")}`)).toHaveRole("region");
    await page.keyboard.press("Space");
    await expect(line(page, "s-write")).toHaveAttribute("aria-expanded", "false");
  });

  test("[TC-PDAUTO-389] a failed run opens on the step that stopped it, and the button above brings it into sight", async ({ page }) => {
    await openRun(page, "lang=en", failed());
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-last");
    await expect(page.getByTestId("workflow-run-message")).toContainText(english.workflows.runView.codes.STEP_FAILED);
    expect(await scroller(page).evaluate((element) => element.scrollTop)).toBe(0);
    expect(await inSight(page, item(page, "s-last"))).toBe(false);
    // The sentence leads the page with its button, above the costs, and the graph shows the step.
    expect(await top(page.getByTestId("workflow-run-message"))).toBeLessThan(await top(page.getByTestId("workflow-run-costs")));
    const within = async (): Promise<boolean> => {
      const [frame, card] = [(await page.getByTestId("workflow-run-canvas").boundingBox())!, (await node(page, "last").boundingBox())!];
      return card.y >= frame.y && card.y + card.height <= frame.y + frame.height;
    };
    await expect.poll(within).toBe(true);
    await shot(page, "rows-failed");
    await page.getByTestId("workflow-run-to-stop").click();
    await expect.poll(() => inSight(page, item(page, "s-last"))).toBe(true);
    // Closed and pressed again, the button opens it once more.
    await line(page, "s-last").click();
    await expect(opened(page)).toHaveCount(0);
    await page.getByTestId("workflow-run-to-stop").click();
    await expect(opened(page)).toHaveAttribute("data-step-id", "s-last");
    const done = await page.context().newPage();
    await openRun(done, "lang=en", succeeded());
    await expect(opened(done)).toHaveCount(0);
    await expect(done.getByTestId("workflow-run-to-stop")).toHaveCount(0);
  });

  test("[TC-PDAUTO-356] an earlier attempt opens under its line with the end of what it printed, in sight", async ({ page }) => {
    await openRun(page, "lang=ko", running());
    await line(page, "s-write").click();
    const tries = opened(page).getByTestId("workflow-exec-attempt-line");
    await expect(tries).toHaveCount(3);
    for (const said of ["#1", "14:02:10", took("4", "02"), `${korean.workflows.runView.rows.exitCode} 75`]) await expect(tries.nth(0)).toContainText(said);
    await tries.nth(0).click();
    const said = opened(page).getByTestId("workflow-exec-attempt-stdout");
    await expect(said).toContainText("work left 9, item 14 of 14");
    expect(await said.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
    await expect(opened(page).getByTestId("workflow-exec-attempt-detail")).toContainText(korean.workflows.runView.cost.command.replace("{cost}", "$1.20"));
    // The step's own output opens at its end too.
    const own = opened(page).getByTestId("workflow-step-output-block").first();
    expect(await own.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
    await shot(page, "rows-attempt");
  });

  test("[TC-PDAUTO-344] names, details and the lines under a step begin on one left line", async ({ page }) => {
    await openRun(page, "lang=ko", running());
    await line(page, "s-write").click();
    const left = (part: Locator) => part.evaluate((element) => element.getBoundingClientRect().left);
    const name = await left(line(page, "s-prepare-1").locator(".truncate").first());
    expect(await left(line(page, "s-write").locator(".truncate").first())).toBeCloseTo(name, 0);
    for (const part of ["workflow-step-result", "workflow-step-stream", "workflow-step-reported"]) expect(await left(opened(page).getByTestId(part)), part).toBeCloseTo(name, 0);
    expect(await left(opened(page).getByTestId("workflow-exec-attempt-line").first().locator("span").first())).toBeCloseTo(name, 0);
    const row = (await line(page, "s-prepare-1").boundingBox())!;
    expect(row.height).toBe(28);
  });
});

for (const look of [{ name: "phone", width: 390, height: 844 }, { name: "small-phone", width: 320, height: 568 }, { name: "tablet", width: 768, height: 1024 }]) {
  test.describe(`by touch, ${look.name}`, () => {
    test.use({ viewport: { width: look.width, height: look.height }, hasTouch: true, isMobile: true });

    test(`[TC-PDAUTO-350] an open line fits the width and everything to press is 44px or more, ${look.name}`, async ({ page }) => {
      for (const lang of ["ko", "en"] as const) {
        await openRun(page, `lang=${lang}`, attention());
        await line(page, "s-write").tap();
        await opened(page).getByTestId("workflow-exec-attempt-line").first().tap();
        expect(await scroller(page).evaluate((element) => element.scrollWidth - element.clientWidth), lang).toBe(0);
        // Only the run's own part scrolls: what is around it has nothing to scroll.
        expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), lang).toBe(0);
        expect(await clipped(page, '[data-testid="workflow-run-main"]'), lang).toEqual([]);
        // A step that went well is its icon here, with its word to be read out; one that did not keeps its word.
        const chip = (stepId: string): Locator => line(page, stepId).getByTestId("workflow-step-status");
        await expect(chip("s-write")).toHaveAttribute("title", (lang === "ko" ? korean : english).workflows.stepStatus.succeeded);
        expect((await chip("s-write").boundingBox())!.width, lang).toBeLessThan(32);
        expect((await chip("s-tests-1").boundingBox())!.width, lang).toBeGreaterThan(40);
        const small = await page.getByTestId("workflow-run-main").evaluate((main) =>
          [...main.querySelectorAll<HTMLElement>("button, a, summary")].flatMap((part) => {
            const box = part.getBoundingClientRect();
            return box.height >= 43.5 ? [] : [`${part.dataset.testid ?? part.textContent?.trim().slice(0, 30)} ${Math.round(box.height)}`];
          }),
        );
        expect(small, lang).toEqual([]);
        await shot(page, `rows-${look.name}-${lang}`);
        await line(page, "s-last").tap();
        expect(await scroller(page).evaluate((element) => element.scrollWidth - element.clientWidth), lang).toBe(0);
        await pressNode(page, "tell");
        expect(await clipped(page, '[data-testid="workflow-run-ahead"]'), lang).toEqual([]);
      }
    });

    test(`[TC-PDAUTO-344] the pressed line stays under the finger, ${look.name}`, async ({ page }) => {
      await openRun(page, "lang=ko", running());
      await line(page, "s-write").tap();
      await line(page, "s-tests-1").evaluate((element) => element.scrollIntoView({ block: "center" }));
      expect(await movedBy(line(page, "s-tests-1"), () => line(page, "s-tests-1").tap())).toBeLessThanOrEqual(0.5);
      await expect(opened(page)).toHaveAttribute("data-step-id", "s-tests-1");
    });
  });
}

for (const look of [{ name: "light", query: "lang=ko", words: korean }, { name: "dark", query: "lang=en&dark", words: english }]) {
  test(`[TC-PDAUTO-370] the two costs stand side by side, each with what kind of figure it is, ${look.name}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openRun(page, look.query, running());
    const cost = look.words.workflows.runView;
    const estimate = page.getByTestId("workflow-run-judge-cost");
    const reported = page.getByTestId("workflow-run-command-cost");
    await expect(estimate).toContainText(cost.judgeCost.replace("{cost}", "$0.31"));
    await expect(estimate).toContainText(cost.cost.noKey);
    await expect(reported).toContainText(cost.cost.command.replace("{cost}", "$3.41"));
    await expect(reported).not.toContainText(cost.cost.commandHint);
    await reported.getByTestId("info-hint").click();
    await expect(page.getByTestId("info-hint-content")).toHaveText(cost.cost.commandHint);
    await page.keyboard.press("Escape");
    expect(await top(estimate)).toBeCloseTo(await top(reported), 0);
    await line(page, "s-write").click();
    await shot(page, `rows-costs-${look.name}`);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await top(reported)).toBeGreaterThan(await top(estimate));
    expect(await clipped(page, '[data-testid="workflow-run-costs"]')).toEqual([]);
  });
}

test("[TC-PDAUTO-355] a line says the first start, how often it was tried and the whole time", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openRun(page, "lang=ko", running());
  await expect(line(page, "s-write").getByTestId("workflow-timeline-time")).toHaveText(new Date(after(128)).toISOString().slice(11, 19));
  await expect(line(page, "s-write").getByTestId("workflow-timeline-attempts")).toHaveText(korean.workflows.runView.attempts.replace("{count}", "4"));
  await expect(line(page, "s-write").getByTestId("workflow-timeline-elapsed")).toHaveText(took("13", "41"));
  await expect(line(page, "s-prepare-1").getByTestId("workflow-timeline-attempts")).toHaveCount(0);
});

test("[TC-PDWEB-513] on a touch screen the circled i's of the costs and of the run's kind stay on their own line, where no other target is", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await openRun(page, "lang=ko", { ...succeeded(), dryRun: true, judgeCostUsd: 0.31, agentRunCostUsd: 1.42, commandCostUsd: 3.41 });
  await expect(page.getByTestId("workflow-run-costs").getByTestId("info-hint")).toHaveCount(2);
  // Two sentences that end at the same place have their circled i's one above the other: only the line keeps them apart.
  const found = await page.locator("[data-testid='workflow-run-header'], [data-testid='workflow-run-costs']").getByTestId("info-hint").evaluateAll((all) =>
    all.map((one) => {
      const [box, line] = [one, one.closest("p") ?? one.closest("span")!.parentElement!].map((element) => element.getBoundingClientRect());
      return { size: [Math.round(box!.width), Math.round(box!.height)], over: Math.round(Math.max(0, line!.top - box!.top, box!.bottom - line!.bottom)) };
    }));
  expect(found).toEqual(Array.from({ length: 3 }, () => ({ size: [44, 44], over: 0 })));
  await shot(page, "costs-390-ko-touch");
  await context.close();
});
