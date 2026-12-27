import { expect, test, type Page } from "@playwright/test";
import { openRun, running, step } from "./run-rows.fixture";

/** A press on a step of a run's graph while the page moves the graph: the step is picked, and the graph moves on once the press is over. */

type Frames = Window & { holdFrames: boolean; letFrames: () => void };
const at = (on: string) => ({ ...running(), steps: [step("s-start", "start", 0, 0, { nodeType: "trigger.manual", hostId: null }), step(`s-${on}`, on, 1, null, { status: "running", waitingFor: "exec", output: null })] });
const view = (page: Page): Promise<string> => page.locator(".svelte-flow__viewport").evaluate((graph) => (graph as HTMLElement).style.transform);
/** A card that is whole in sight can measure 0.9999999 of itself, by its place on a fraction of a pixel. */
const WHOLE = { ratio: 0.99 };
const picked = (page: Page) => page.getByTestId("workflow-run-ahead");
const card = (page: Page, id: string) => page.locator(`.svelte-flow__node[data-id="${id}"]`);
async function middle(page: Page, id: string): Promise<{ x: number; y: number }> {
  const box = (await card(page, id).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function pressDown(page: Page, id: string): Promise<void> {
  const { x, y } = await middle(page, id);
  await page.mouse.move(x, y);
  await page.mouse.down();
}
/** An empty corner of the graph: a press there picks nothing. */
async function pressCorner(page: Page): Promise<void> {
  const pane = (await page.getByTestId("workflow-canvas").boundingBox())!;
  await page.mouse.move(pane.x + pane.width - 8, pane.y + 8);
  await page.mouse.down();
}
/** The page's own frames can be held back, so that a press comes at one chosen moment of a move and not by luck. */
async function holdable(page: Page, held: boolean): Promise<void> {
  await page.addInitScript((from) => {
    const own = window as unknown as Frames;
    const real = window.requestAnimationFrame.bind(window);
    let kept: FrameRequestCallback[] = [];
    own.holdFrames = from;
    window.requestAnimationFrame = (draw) => (own.holdFrames ? kept.push(draw) : real(draw));
    own.letFrames = () => {
      own.holdFrames = false;
      for (const draw of kept) real(draw);
      kept = [];
    };
  }, held);
}
const letFrames = (page: Page): Promise<void> => page.evaluate(() => (window as unknown as Frames).letFrames());
/** Once the graph has not moved for half a second. */
async function rest(page: Page): Promise<string> {
  let seen = "";
  await expect.poll(async () => {
    const before = seen;
    seen = await view(page);
    return seen !== "" && seen === before;
  }, { intervals: [500] }).toBe(true);
  return seen;
}

test.use({ viewport: { width: 1440, height: 900 } });

test("[TC-PDWEB-616] a step held while the run goes on to its next step is picked", async ({ page }) => {
  const served = await openRun(page, "lang=en", at("prepare-1"));
  const before = await rest(page);
  await pressDown(page, "prepare-2");
  await served.changed(at("prepare-9"));
  await page.waitForTimeout(400);
  expect(await view(page)).toBe(before);
  await page.mouse.up();
  await expect(picked(page)).toContainText("part 2");
});

test("[TC-PDWEB-616] the graph follows the run once a press that picked nothing is over", async ({ page }) => {
  const served = await openRun(page, "lang=en", at("prepare-1"));
  const before = await rest(page);
  await pressCorner(page);
  await served.changed(at("prepare-9"));
  await page.waitForTimeout(400);
  expect(await view(page)).toBe(before);
  await page.mouse.up();
  await expect(card(page, "prepare-9")).toBeInViewport(WHOLE);
  await expect(picked(page)).toHaveCount(0);
});

test.describe("with a finger", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("[TC-PDWEB-616] a step under a finger while the run goes on is picked", async ({ page }) => {
    const served = await openRun(page, "lang=en", at("prepare-1"));
    await card(page, "prepare-2").scrollIntoViewIfNeeded();
    const before = await rest(page);
    const point = await middle(page, "prepare-2");
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await served.changed(at("prepare-9"));
    await page.waitForTimeout(300);
    expect(await view(page)).toBe(before);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(picked(page)).toContainText("part 2");
  });
});

test("[TC-PDWEB-617] a step pressed before the graph has taken its first place is picked, and the graph takes it afterwards", async ({ page }) => {
  await holdable(page, true);
  await openRun(page, "lang=en", at("prepare-1"));
  await card(page, "prepare-2").waitFor();
  const before = await view(page);
  await pressDown(page, "prepare-2");
  await letFrames(page);
  await page.waitForTimeout(400);
  expect(await view(page)).toBe(before);
  await page.mouse.up();
  await expect(picked(page)).toContainText("part 2");
  await expect.poll(() => view(page)).toContain("scale(0.75)");
});

test("[TC-PDWEB-617] a press stops a graph that is moving, picks the step under it, or lets the graph go on", async ({ page }) => {
  await holdable(page, false);
  const served = await openRun(page, "lang=en", at("prepare-1"));
  /** The run goes on, and the graph is caught in the middle of its way there. */
  const caught = async (next: string): Promise<void> => {
    await rest(page);
    await page.evaluate(() => {
      const graph = document.querySelector(".svelte-flow__viewport")!;
      const seen = new MutationObserver(() => {
        (window as unknown as Frames).holdFrames = true;
        seen.disconnect();
      });
      seen.observe(graph, { attributes: true, attributeFilter: ["style"] });
    });
    served.run = at(next);
    await page.evaluate(() => dispatchEvent(new Event("workflows-changed")));
    await page.waitForFunction(() => (window as unknown as Frames).holdFrames, null, { polling: 20 });
  };
  await caught("prepare-6");
  await pressCorner(page);
  await letFrames(page);
  await page.mouse.up();
  await expect(card(page, "prepare-6")).toBeInViewport(WHOLE);

  await caught("prepare-10");
  await pressDown(page, "prepare-5");
  const stopped = await view(page);
  await letFrames(page);
  await page.waitForTimeout(400);
  expect(await view(page)).toBe(stopped);
  await page.mouse.up();
  await expect(picked(page)).toContainText("part 5");
});
