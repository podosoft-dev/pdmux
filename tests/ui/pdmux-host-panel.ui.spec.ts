import type { Page } from "@playwright/test";
import { readLayout, writeLayout, type SavedLayout } from "../helpers/pdmux-layout";
import { BUILD, DOWN, withFleet } from "../helpers/host-panel";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { openSidebar } from "../helpers/shell";

/**
 * The host panel at the foot of the column (2026-12-10 review).
 *
 * When the column became one line per host, its usage widgets moved to the overview page, a
 * page away from the terminals they explain. The panel brings them back without lines in the
 * list: folded it is one line (the host and its CPU/MEM), unfolded it shows one host's AI
 * usage, machine load with history, agent and power, and it follows the focused pane.
 */

const panel = (page: Page) => page.getByTestId("shell-host-panel");
const head = (page: Page) => page.getByTestId("shell-host-panel-head");

test.describe("[TC-PDWEB-067] the host panel under the column", () => {
  let saved: SavedLayout | null = null;
  test.beforeEach(async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    saved = await readLayout(request);
  });
  test.afterEach(async ({ page, request }) => {
    // Closed first, so a fold still waiting in the page's save debounce cannot land after the restore.
    await page.close();
    await writeLayout(request, saved ?? { name: "default", isDefault: true, payload: { slots: [], focusId: null, hostPanelOpen: false } });
  });

  test("folded it is one line with the focused pane's host and its CPU/MEM; the fold survives a reload", async ({ page, request }) => {
    await withFleet(page, request, saved, { layout: { hostPanelOpen: false } });
    await ready(page, "/terminals");
    await openSidebar(page);

    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-host", BUILD.id as string);
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-open", "false");
    await expect(head(page)).toContainText("panel-build");
    await expect(page.getByTestId("shell-host-panel-summary")).toHaveText("CPU 17% · MEM 33%");
    const folded = await panel(page).evaluate((node) => {
      const box = node.getBoundingClientRect();
      const name = node.querySelector("[data-pdmux-panel-name]")!.getBoundingClientRect();
      return { height: box.height, nameHeight: name.height };
    });
    // One 32px menu row inside the panel's 8px padding, and the name on one line.
    expect(folded.height).toBeLessThanOrEqual(32 + 16 + 1);
    expect(folded.nameHeight).toBeLessThanOrEqual(21);

    await head(page).click();
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-open", "true");
    await expect(page.getByTestId("shell-host-panel-summary")).toHaveCount(0);
    await expect.poll(async () => (await readLayout(request))?.payload.hostPanelOpen).toBe(true);

    await page.reload();
    await openSidebar(page);
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-open", "true");
  });

  test("unfolded it shows the host's AI usage, machine load with history, agent update and power, from one left edge", async ({ page, request }) => {
    await withFleet(page, request, saved, { layout: { hostPanelOpen: true } });
    await ready(page, "/terminals");
    await openSidebar(page);

    const body = page.getByTestId("shell-host-panel-body");
    await expect(body.getByTestId("shell-host-panel-usage").locator("li")).not.toHaveCount(0);
    await expect(body.getByTestId("shell-host-panel-resources").locator("li")).toHaveCount(4);
    await expect(body.locator("[data-pdmux-metric='CPU']")).toContainText("17%");
    // The history arrives as a line, not as an empty box.
    await expect(body.locator("[data-pdmux-metric='CPU'] svg path, [data-pdmux-metric='CPU'] svg polyline").first()).toBeAttached();
    await expect(body.getByTestId("shell-host-panel-agent")).toContainText("1.4.0");
    await expect(body.getByTestId("shell-host-panel-update")).toBeVisible();

    const geometry = await body.evaluate((node) => {
      const name = document.querySelector("[data-testid='shell-host-panel'] [data-pdmux-panel-name]")!.getBoundingClientRect();
      const lefts = [...node.querySelectorAll("li, [data-testid='shell-host-panel-agent']")].map((row) => Math.round(row.getBoundingClientRect().left));
      const labels = [...node.querySelectorAll(".pdmux-metric-label, .pdmux-agent-label, dt")].map((label) => {
        const box = label.getBoundingClientRect();
        return { width: Math.round(box.width), cut: label.scrollWidth > label.clientWidth + 1 };
      });
      return { name: Math.round(name.left), lefts, labels };
    });
    // Every line starts where the host's name starts, and every label is one column wide and whole.
    expect(new Set(geometry.lefts)).toEqual(new Set([geometry.name]));
    expect(new Set(geometry.labels.map((label) => label.width)).size).toBe(1);
    expect(geometry.labels.filter((label) => label.cut)).toEqual([]);

    await body.getByTestId("shell-host-panel-update").click();
    await expect(page.getByTestId("agent-update-popover")).toBeVisible();
  });

  for (const width of [180, 234, 300]) {
    test(`folded at a ${width}px column the name keeps its room and the summary gives way, in en and ko`, async ({ page, request, baseURL }) => {
      // Reported at 234: "revi…  CPU 14% · MEM 50%" — the summary kept its width and cut the
      // name, which is what says whose panel this is. The summary drops a whole part at a
      // time (MEM, then CPU), and the name is cut only once nothing of it is left.
      const name = "review-agent";
      await withFleet(page, request, saved, { layout: { hostPanelOpen: false, sidebarWidth: width }, name });
      for (const lang of ["en", "ko"]) {
        await page.context().addCookies([{ name: "locale", value: lang, url: baseURL ?? "http://localhost:5001" }]);
        await ready(page, "/terminals");
        await openSidebar(page);
        await expect(panel(page).locator("[data-pdmux-panel-name]")).toHaveText(name);
        const fit = await head(page).evaluate((button) => {
          const label = button.querySelector("[data-pdmux-panel-name]")!;
          const summary = button.querySelector("[data-testid='shell-host-panel-summary']");
          const clip = summary?.getBoundingClientRect();
          const edge = button.getBoundingClientRect();
          const parts = summary ? [...summary.querySelectorAll("[data-pdmux-summary-part]")] : [];
          const drawn = (parts.length ? parts : summary ? [summary] : []).map((part) => {
            const box = part.getBoundingClientRect();
            const inside = !!clip && box.width > 0 && box.left >= clip.left - 0.5 && box.right <= Math.min(clip.right, edge.right) + 0.5 && box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5;
            const touching = !!clip && box.right > clip.left && box.left < clip.right && box.bottom > clip.top && box.top < clip.bottom;
            return { text: (part.textContent ?? "").trim(), inside, partial: touching && !inside };
          });
          return {
            nameCut: label.scrollWidth > label.clientWidth + 0.5,
            shown: drawn.filter((part) => part.inside).map((part) => part.text),
            partial: drawn.filter((part) => part.partial).map((part) => part.text),
          };
        });
        expect(fit.partial, `${lang} at ${width}px: a summary part is half drawn`).toEqual([]);
        if (fit.nameCut) expect(fit.shown, `${lang} at ${width}px: the name is cut while the summary shows`).toEqual([]);
        if (width >= 234) expect(fit.nameCut, `${lang} at ${width}px: a 12-character name is cut`).toBe(false);
        if (width === 300) expect(fit.shown.join(" "), `${lang} at ${width}px: room for the summary, none shown`).toContain("CPU 17%");
      }
    });
  }

  for (const width of [180, 234]) {
    test(`at a ${width}px column every line fits, or ends in an ellipsis, in en and ko`, async ({ page, request, baseURL }) => {
      // 180 is the narrowest the column can be dragged (`SIDEBAR_WIDTH_MIN`); 234 is where the
      // usage note was reported cut mid-word ("no budget reporte").
      await withFleet(page, request, saved, { layout: { hostPanelOpen: true, sidebarWidth: width } });
      for (const lang of ["en", "ko"]) {
        await page.context().addCookies([{ name: "locale", value: lang, url: baseURL ?? "http://localhost:5001" }]);
        await ready(page, "/terminals");
        await openSidebar(page);
        const body = page.getByTestId("shell-host-panel-body");
        await expect(body.locator("[data-pdmux-empty='usage']")).toBeVisible();
        const lines = await body.evaluate((node) =>
          [...node.querySelectorAll("li, [data-testid='shell-host-panel-agent'], [data-testid='shell-host-panel-power']")].map((line) => ({
            text: (line.textContent ?? "").replace(/\s+/g, " ").trim(),
            over: line.scrollWidth - line.clientWidth,
            right: line.getBoundingClientRect().right,
          })),
        );
        const edge = await body.evaluate((node) => node.getBoundingClientRect().right);
        expect(lines.filter((line) => line.over > 0 || line.right > edge + 0.5), `${lang} at ${width}px`).toEqual([]);
        // A note that had to shorten keeps its whole sentence for a pointer and a reader.
        const note = body.locator("[data-pdmux-empty='usage']").first();
        await expect(note).toHaveAttribute("title", ((await note.textContent()) ?? "").trim());
      }
    });
  }

  test("a host clicked in the column wins until a pane takes the focus; the chosen row carries a mark", async ({ page, request }) => {
    await withFleet(page, request, saved, { layout: { hostPanelOpen: true, mode: "split2" } });
    await ready(page, "/terminals");
    await openSidebar(page);
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-host", BUILD.id as string);
    await expect(page.locator(`[data-pdmux-host='${BUILD.id}']`)).toHaveAttribute("data-pdmux-selected", "true");

    const down = page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${DOWN.id}']`);
    await down.locator("[data-pdmux-fold]").click();
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-host", DOWN.id as string);
    await expect(down).toHaveAttribute("data-pdmux-selected", "true");
    await expect(page.locator(`[data-pdmux-host='${BUILD.id}']`)).toHaveAttribute("data-pdmux-selected", "false");
    // The mark is a bar in the row's margin, not the current page's fill.
    const mark = await down.evaluate((node) => {
      const before = getComputedStyle(node, "::before");
      const button = node.querySelector("[data-pdmux-fold]")!;
      const left = node.getBoundingClientRect().left + Number.parseFloat(before.left);
      return { width: before.width, right: left + Number.parseFloat(before.width), buttonLeft: button.getBoundingClientRect().left, active: button.getAttribute("data-active") };
    });
    expect(mark.width).toBe("2px");
    expect(mark.right).toBeLessThanOrEqual(mark.buttonLeft);
    expect(mark.active).not.toBe("true");

    // Focusing a pane hands the panel back to the grid: its host, not the one clicked.
    await page.locator("[data-pdmux-pane='s1'] [data-pdmux-surface]").click();
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-host", BUILD.id as string);
    await expect(down).toHaveAttribute("data-pdmux-selected", "false");
  });

  test("with nothing chosen the panel says how to choose; an offline host says so instead of numbers", async ({ page, request }) => {
    await withFleet(page, request, saved, { layout: { hostPanelOpen: true, slots: [], focusId: null } });
    await ready(page, "/terminals");
    await openSidebar(page);
    await expect(page.getByTestId("shell-host-panel-hint")).toBeVisible();
    await expect(panel(page)).toHaveAttribute("data-pdmux-panel-host", "");

    await page.locator(`[data-pdmux-sidebar] [data-pdmux-host='${DOWN.id}'] [data-pdmux-fold]`).click();
    await head(page).click();
    await expect(page.getByTestId("shell-host-panel-summary")).not.toContainText("%");
  });

  test("the list scrolls on its own and the panel, open or folded, never covers it", async ({ page, request }) => {
    await withFleet(page, request, saved, { fillers: true, layout: { hostPanelOpen: true } });
    // Short enough that the unfolded panel's content (about 235px) is more than its 40% share.
    await page.setViewportSize({ width: 1280, height: 520 });
    await ready(page, "/terminals");
    await openSidebar(page);

    const measure = () =>
      page.evaluate(() => {
        const sidebar = document.querySelector("[data-pdmux-sidebar]")!.getBoundingClientRect();
        const content = document.querySelector("[data-pdmux-sidebar] [data-sidebar='content']") as HTMLElement;
        const box = document.querySelector("[data-testid='shell-host-panel']")!.getBoundingClientRect();
        const body = document.querySelector("[data-testid='shell-host-panel-body']") as HTMLElement | null;
        return {
          sidebar: sidebar.height,
          contentBottom: content.getBoundingClientRect().bottom,
          contentScrolls: content.scrollHeight > content.clientHeight,
          panelTop: box.top,
          panelHeight: box.height,
          bodyScrollable: body ? getComputedStyle(body).overflowY : null,
          bodyScrolls: body ? body.scrollHeight > body.clientHeight : false,
        };
      });
    const open = await measure();
    expect(open.contentScrolls).toBe(true);
    expect(open.contentBottom).toBeLessThanOrEqual(open.panelTop + 0.5);
    expect(open.panelHeight).toBeLessThanOrEqual(open.sidebar * 0.4 + 1);
    expect(open.bodyScrollable).toBe("auto");
    expect(open.bodyScrolls).toBe(true);

    // The last host can be scrolled into view above the panel.
    const last = page.locator("[data-pdmux-sidebar] [data-pdmux-host]").last();
    await last.scrollIntoViewIfNeeded();
    const lastBox = await last.boundingBox();
    expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(open.panelTop + 0.5);

    await head(page).click();
    const folded = await measure();
    expect(folded.panelHeight).toBeLessThanOrEqual(49);
    expect(folded.contentBottom).toBeLessThanOrEqual(folded.panelTop + 0.5);
  });
});
