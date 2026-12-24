import { expect, test, type Page } from "@playwright/test";
import { editorData, LONG, type Kind } from "./editor-header.fixture";

/**
 * The editor's one-row header never draws one control over another: the name shortens, then the
 * chips drop their words, then Trace and Test run do. The harness has no shell, so the 56px rail
 * is padding; the viewport is then the window's width, with the list column from 1200px.
 */
type Open = Kind & { lang?: string; list?: boolean; tab?: string;
  clean?: boolean; height?: number };

async function open(page: Page, width: number, o: Open = {}) {
  await page.setViewportSize({ width, height: o.height ?? 720 });
  await page.route("**/api/test/editor-page",
    (route) => route.fulfill({ json: editorData(o) }));
  const query = `part=editor-page&tab=${o.tab ?? "settings"}`;
  const list = o.list === false ? "" : "&list-open";
  await page.goto(`/?${query}${list}&lang=${o.lang ?? "en"}`);
  await expect(page.getByTestId("workflow-editor-header"))
    .toBeVisible();
  if (width >= 900) await rail(page, 56);
  if (!o.clean && !o.team && (o.tab ?? "settings") === "settings")
    await page.getByTestId("workflow-settings-name")
      .fill(`${o.name ?? LONG} 2`);
  await settled(page);
}
/** Two frames: the resize observer and the fit it starts have run. */
const settled = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  for (let i = 0; i < 3; i++)
    await new Promise((done) => requestAnimationFrame(done));
});
/** The width the shell and the list column take from the row. */
async function rail(page: Page, px: number) {
  await page.addStyleTag({ content: `main{padding-left:${px}px}` });
}
/** What is wrong with the row as drawn: controls over each other or out of it. */
const faults = (page: Page) => page.evaluate(() => {
  const row = document.querySelector("header")!;
  const all = [...row.querySelectorAll<HTMLElement>(
    "button, a, h1, [data-slot=status-chip]")];
  const drawn = all.filter((e) => e.getBoundingClientRect().width > 1
    && !all.some((other) => other !== e && other.contains(e)));
  const called = (e: HTMLElement) =>
    e.dataset.testid ?? e.textContent!.trim();
  const edge = row.getBoundingClientRect();
  const found: string[] = [];
  drawn.forEach((e, i) => {
    const a = e.getBoundingClientRect();
    if (a.left < edge.left - 0.5 || a.right > edge.right + 0.5)
      found.push(`${called(e)} leaves the row`);
    for (const other of drawn.slice(i + 1)) {
      const b = other.getBoundingClientRect();
      const over = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      if (over > 0.5) found.push(
        `${called(e)} over ${called(other)} by ${Math.round(over)}px`);
    }
  });
  if (edge.height !== 48) found.push(`the row is ${edge.height}px`);
  const name = row.querySelector("h1")!;
  if (name.clientWidth < Math.min(name.scrollWidth, 96))
    found.push(`the name has ${name.clientWidth}px`);
  return found;
});
/** Which of the row's controls have their words drawn; absent ones are left out. */
const words = (page: Page) => page.evaluate(() => {
  const spots = { unsaved: "[data-testid=workflow-dirty]",
    readonly: "[data-testid=workflow-readonly] [data-slot] span",
    share: "[data-pdmux-share] > span",
    trace: "[data-testid=workflow-trace] > span",
    test: "[data-testid=workflow-test-run] > span",
    run: "[data-testid=workflow-start-run] > span" };
  const out: Record<string, boolean> = {};
  for (const [key, spot] of Object.entries(spots)) {
    const found = document.querySelector(`header ${spot}`);
    if (found) out[key] = found.getBoundingClientRect().width > 1;
  }
  for (const key of ["problems", "warnings"]) {
    const chip = document.querySelector(
      `header [data-testid=workflow-${key}]`);
    if (chip) out[key] = chip.textContent!.trim()
      !== chip.getAttribute("data-count");
  }
  return out;
});
const full: Kind = { problem: true, issues: true };

test("[TC-PDAUTO-888] a warning and an unsaved draft fit beside the list at 1280",
  async ({ page }) => {
    for (const lang of ["en", "ko"]) {
      await open(page, 1280, { lang });
      await expect(page.getByTestId("workflow-list-column")).toBeVisible();
      await expect(page.getByTestId("workflow-warnings")).toBeVisible();
      await expect(page.getByTestId("workflow-problems")).toHaveCount(0);
      await expect(page.getByTestId("workflow-dirty")).toBeAttached();
      expect(await faults(page), lang).toEqual([]);
      if (process.env.SHOTS) await page.screenshot(
        { path: `${process.env.SHOTS}/header-1280-${lang}.png` });
    }
  });

test("[TC-PDAUTO-889] the fullest header holds every control at every width",
  async ({ page }) => {
    for (const lang of ["en", "ko"])
      for (const width of [900, 1024, 1200, 1280, 1440]) {
        await open(page, width, { ...full, lang });
        for (const id of ["problems", "warnings", "tab-issues"])
          await expect(page.getByTestId(`workflow-${id}`)).toBeVisible();
        expect(await faults(page), `${lang} ${width}`).toEqual([]);
        if (process.env.SHOTS) await page.screenshot(
          { path: `${process.env.SHOTS}/full-${width}-${lang}.png` });
      }
  });

test("[TC-PDAUTO-890] a folded chip keeps its count, name and list",
  async ({ page }) => {
    await open(page, 900, full);
    expect(await words(page)).toMatchObject(
      { unsaved: false, problems: false, warnings: false });
    await expect(page.getByTestId("workflow-dirty"))
      .toHaveText("Unsaved changes");
    for (const [id, name, count] of [["warnings", "1 warnings", 1],
      ["problems", "3 problems", 3]] as const) {
      const chip = page.getByRole("button", { name, exact: true });
      await expect(chip).toHaveText(`${count}`);
      await expect(chip.locator("svg")).toBeVisible();
      await chip.click();
      await expect(page.getByTestId(`workflow-${id}-list`)
        .getByRole("button")).toHaveCount(count);
      await page.keyboard.press("Escape");
    }
  });

test("[TC-PDAUTO-891] nothing folds while there is room", async ({ page }) => {
  // A short name needs only itself: it must not count as cut.
  await open(page, 1920, { ...full, name: "CI" });
  expect(await words(page)).toEqual({ unsaved: true, problems: true,
    warnings: true, trace: true, test: true });
  await open(page, 1280);
  expect(await words(page)).toMatchObject({ trace: true, test: true });
});

test("[TC-PDAUTO-892] the name shortens first, then chips, then the buttons",
  async ({ page }) => {
    await open(page, 1920, full);
    const seen = new Set<string>();
    for (let width = 1920; width >= 900; width -= 20) {
      await page.setViewportSize({ width, height: 720 });
      await settled(page);
      const w = await words(page);
      const cut = await page.getByTestId("workflow-editor-title")
        .evaluate((e) => e.scrollWidth > e.clientWidth);
      const step = !w.trace ? "buttons" : !w.problems ? "counts"
        : !w.unsaved ? "unsaved" : cut ? "name" : "none";
      seen.add(step);
      // Each step keeps the ones before it.
      if (step !== "none") expect(cut, `${width} ${step}`).toBe(true);
      if (!w.problems) expect(w.unsaved, `${width}`).toBe(false);
      if (!w.trace) expect([w.problems, w.warnings, w.test],
        `${width}`).toEqual([false, false, false]);
      await expect(page.getByTestId("workflow-save")).toHaveText("Save");
    }
    expect([...seen]).toEqual(
      ["none", "name", "unsaved", "counts", "buttons"]);
    await expect(page.getByRole("button", { name: "Test run" }))
      .toBeDisabled();
    const trace = page.getByRole("button", { name: "Trace" });
    await trace.click();
    await expect(trace).toHaveAttribute("aria-pressed", "true");
  });

test("[TC-PDAUTO-893] the fold follows the room as it changes",
  async ({ page }) => {
    await open(page, 1200, { ...full, clean: true });
    await expect(page.getByTestId("workflow-dirty")).toHaveCount(0);
    expect(await faults(page), "saved").toEqual([]);
    await page.getByTestId("workflow-settings-name").fill(`${LONG} 2`);
    await settled(page);
    expect(await faults(page), "edited").toEqual([]);
    expect((await words(page)).unsaved).toBe(false);
    await page.setViewportSize({ width: 1920, height: 720 });
    await settled(page);
    expect(Object.values(await words(page))).not.toContain(false);
    // The row narrows with the window as it was, as when the list opens.
    await rail(page, 900);
    await settled(page);
    expect((await words(page)).problems).toBe(false);
    await rail(page, 56);
    await settled(page);
    expect(Object.values(await words(page))).not.toContain(false);
    // Widening a step at a time: each step unfolds from a folded row.
    for (let width = 900; width <= 1920; width += 10) {
      await page.setViewportSize({ width, height: 720 });
      await settled(page);
      expect(await faults(page), `widening ${width}`).toEqual([]);
    }
  });

test("[TC-PDAUTO-895] a team member's read-only and team chips fit",
  async ({ page }) => {
    for (const width of [900, 1200]) {
      await open(page, width, { team: true, issues: true });
      await expect(page.getByTestId("workflow-readonly")).toBeVisible();
      expect(await faults(page), `${width}`).toEqual([]);
      await expect(page.getByTestId("workflow-readonly"))
        .toHaveText("Read only");
      await expect(page.getByRole("link",
        { name: /Release operations team/ })).toBeVisible();
      if (process.env.SHOTS) await page.screenshot(
        { path: `${process.env.SHOTS}/team-${width}.png` });
    }
    // Narrow enough, and both chips are icons under the same names.
    await rail(page, 208);
    await settled(page);
    expect(await words(page)).toMatchObject(
      { readonly: false, share: false });
    expect(await faults(page), "folded").toEqual([]);
    await expect(page.getByTestId("workflow-readonly"))
      .toHaveText("Read only");
    await expect(page.getByRole("link",
      { name: /Release operations team/ })).toBeVisible();
  });

test("[TC-PDAUTO-896] a phone keeps its chips over the graph, words and all",
  async ({ page }) => {
    await open(page, 390, { ...full, tab: "editor", height: 844 });
    const header = page.getByTestId("workflow-editor-header");
    await expect(header.getByTestId("workflow-warnings")).toHaveCount(0);
    await expect(page.getByTestId("workflow-warnings"))
      .toHaveText("1 warnings");
    await expect(page.getByTestId("workflow-problems"))
      .toHaveText("3 problems");
    expect(await page.evaluate(
      () => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    // On a 280px cover screen the name is under the floor, and still nothing folds.
    await page.setViewportSize({ width: 280, height: 653 });
    await settled(page);
    await expect(page.getByTestId("workflow-warnings"))
      .toHaveText("1 warnings");
  });

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("[TC-PDAUTO-894] folded chips and icon buttons stay 44px to press",
    async ({ page }) => {
      // The chips fold at 1024; the two buttons too only at 900.
      for (const [width, ids] of [[1024, ["warnings", "problems"]],
        [900, ["warnings", "problems", "trace", "test-run"]]] as const) {
      await open(page, width, full);
      const folded = await words(page);
      for (const id of ids) expect(
        folded[id === "test-run" ? "test" : id], `${width} ${id}`).toBe(false);
      // A point 21px each way from the middle must still press the control.
      const missed = await page.evaluate((list) => list.flatMap((id) => {
        const own = document.querySelector(`[data-testid=workflow-${id}]`)!;
        const box = own.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        if (Math.min(box.width, box.height) < 44) return [`${id} is small`];
        return [[-21, 0], [21, 0], [0, -21], [0, 21]].some(([dx, dy]) =>
          document.elementFromPoint(x + dx!, y + dy!)
            ?.closest(`[data-testid=workflow-${id}]`) !== own)
          ? [`${id} is covered`] : [];
      }), [...ids]);
      // A disabled button takes no press; only its size is asked of it.
      expect(missed.filter((m) => m !== "test-run is covered")).toEqual([]);
      // With everything folded and 44px each, the name gives up a little more.
      expect((await faults(page)).filter((f) => !f.startsWith("the name")),
        `${width}`).toEqual([]);
      expect((await page.getByTestId("workflow-editor-title")
        .boundingBox())!.width).toBeGreaterThanOrEqual(64);
      }
    });
});
