import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };

/** The phone's terminal header: what its line gives the session, its tags and the chat button. */
test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

const RUN = { runId: "00000000-0000-4000-8000-000000000001", label: "Fix an issue", tags: ["ACME-101"] };
const head = (query: Record<string, string>): string => `/?${new URLSearchParams({ part: "head", actions: "", ...query })}`;

/** The tag box and the chips drawn in it, in px from the box's left edge. */
function tagLine(page: Page): Promise<{ box: number; row: number; chips: { text: string; right: number }[] }> {
  return page.getByTestId("phone-session-tags").evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      box: box.width,
      row: element.firstElementChild!.getBoundingClientRect().width,
      chips: [...element.querySelectorAll(".pdmux-pane-tag")].map((chip) => ({ text: chip.textContent ?? "", right: chip.getBoundingClientRect().right - box.left })),
    };
  });
}

for (const [lang, copy] of [["en", en.chatNotice], ["ko", ko.chatNotice]] as const) {
  // The header's chat button took the link's place (2026-12-25): the list stays reachable from the session sheet.
  test(`[TC-PDUI-278] the chat button keeps its 44px beside tags, a run or a notice, and there is no second way in (${lang})`, async ({ page }) => {
    const header = page.getByTestId("phone-terminal-head");
    const chat = header.locator("[data-pdmux-chat]");
    await page.goto(head({ lang }));
    await expect(chat).toHaveAccessibleName(new RegExp(`^${copy.chat}`));
    await expect(header.getByRole("link")).toHaveCount(0);

    const detailed: Record<string, Record<string, string>> = {
      tags: { label: "Shop", tags: "on-call,canary" },
      // A short run label: one that does not fit beside the place kept for "fit to this screen" is "+N" from the start.
      run: { label: "Shop", host: JSON.stringify({ session: { automation: { lease: { run: { ...RUN, label: "job-7" } } } } }) },
      notice: { notice: "Reconnecting" },
    };
    for (const [what, query] of Object.entries(detailed)) {
      await page.goto(head({ lang, ...query }));
      await expect(chat, what).toBeVisible();
      const box = (await chat.boundingBox())!;
      expect(Math.min(box.width, box.height), `${what}: the button is a full touch target`).toBeGreaterThanOrEqual(44);
      if (what === "run") await expect(page.locator("[data-pdmux-run-chip]")).toBeVisible();
      if (what === "notice") await expect(page.getByTestId("phone-notice")).toBeVisible();
      if (what === "tags") expect((await tagLine(page)).chips.map((chip) => chip.text), "both short tags are whole beside a short name").toEqual(["on-call", "canary"]);
    }
  });
}

test("[TC-PDUI-349] a font that arrives after the header was measured is measured again, so no chip is cut", async ({ page }) => {
  // Before the fix (Linux Chromium headless, dpr 1): a box of 84px kept for chips that had grown to 93px, for good.
  // The page is drawn, measured and settled in the fallback font; the web font comes only then.
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  await page.route("**/*.woff2", async (route) => {
    held += 1;
    await released;
    await route.continue();
  });
  await page.goto(head({ label: "Shop", tags: "on-call,canary" }), { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
  await expect.poll(() => held).toBeGreaterThan(0);
  // Let the page's own late changes (its words, the notes' counts) pass: each measures the line again, and one
  // that came after the font would hide a header that never does so for the font.
  await page.waitForTimeout(500);
  const before = await tagLine(page);
  expect(before.chips).toHaveLength(2);
  expect(Math.abs(before.box - before.row), "the box fits its chips in the fallback font").toBeLessThanOrEqual(0.5);

  release();
  await expect.poll(async () => (await tagLine(page)).row, { message: "the web font draws the chips in another width" }).not.toBe(before.row);
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect.poll(async () => { const now = await tagLine(page); return Math.abs(now.box - now.row); }, { message: "the box fits its chips in the web font" }).toBeLessThanOrEqual(0.5);
  const after = await tagLine(page);
  for (const chip of after.chips) expect(chip.right, `chip ${chip.text} is whole inside its box`).toBeLessThanOrEqual(after.box + 0.5);
});

/** What the header draws for the run from now on: a new entry (the chip's text or "folded", then "+N") only when it changes. */
async function recordRunChip(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __runChip: string[] }).__runChip = seen;
    const tick = (): void => {
      const tags = document.querySelector("[data-testid='phone-session-tags'][data-tags-ready]");
      if (tags) {
        const state = `${tags.querySelector("[data-pdmux-run-chip]")?.textContent ?? "folded"} ${tags.querySelector("[data-testid='phone-session-tags-more']")?.textContent ?? "-"}`;
        if (seen[seen.length - 1] !== state) seen.push(state);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return () => page.evaluate(() => (window as unknown as { __runChip: string[] }).__runChip);
}

test("[TC-PDWEB-361] the phone header keeps the run's chip it drew first when \"fit to this screen\" comes, and draws it whole at once when the run comes later", async ({ page }) => {
  // The chip "acme#412" as Linux Chromium draws it (81px; 77.5px on a Mac), whatever this machine's fonts are.
  const chip = ".pdmux-pane-tag-run { width: 81px !important; }";
  const held = { session: { automation: { lease: { run: { runId: RUN.runId, label: "acme#412", tags: [] } } } } };
  const label = "pdmux-e2e-w0";
  const size = page.getByTestId("phone-size-take");
  const settle = (): Promise<void> => page.waitForTimeout(500);

  await page.goto(head({ label, host: JSON.stringify(held) }));
  await page.addStyleTag({ content: chip });
  await expect(page.locator("[data-pdmux-run-chip]")).toBeVisible();
  await expect(size).toHaveCount(0);
  await settle();
  const kept = await recordRunChip(page);
  await page.evaluate(() => dispatchEvent(new Event("size-offered")));
  await expect(size).toBeVisible();
  await settle();
  expect(await kept(), "the size button takes its room").toEqual(["acme#412 -"]);
  expect((await page.getByTestId("phone-session-name").boundingBox())!.width, "the name keeps its floor").toBeGreaterThanOrEqual(63.5);
  if (process.env.SHOTS) await page.getByTestId("phone-terminal-head").screenshot({ path: `${process.env.SHOTS}/run-390.png` });

  await page.goto(head({ label, fit: "" }));
  await page.addStyleTag({ content: chip });
  await expect(size).toBeVisible();
  await settle();
  const drawn = await recordRunChip(page);
  await page.evaluate((state) => dispatchEvent(new CustomEvent("host-state", { detail: state })), held);
  await expect(page.locator("[data-pdmux-run-chip]")).toBeVisible();
  await settle();
  expect(await drawn(), "a run takes the session on screen").toEqual(["acme#412 -"]);
});

/** The host's report of a session a run holds, with its CLI's state when given. */
const heldHost = (activity?: { state: string; profile: string }): { session: object } =>
  ({ session: { automation: { lease: { run: { runId: RUN.runId, label: "acme#412", tags: [] } } }, ...(activity ? { activity } : {}) } });
const NAME = "pdmux-e2e-w0";

/** The header once it has settled, the run's chip forced to `chip` px: a longer label, whatever this machine's fonts are. */
async function drawHeld(page: Page, query: Record<string, string>, chip: number): Promise<void> {
  await page.goto(head({ label: NAME, ...query }));
  await page.addStyleTag({ content: `.pdmux-pane-tag-run { width: ${chip}px !important; }` });
  await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
  await page.waitForTimeout(300);
}

/** What a late button could move: the run's chip or "folded", "+N", the name's width, and the marks and toggles drawn. */
function headState(page: Page): Promise<string> {
  return page.getByTestId("phone-terminal-head").evaluate((element) => {
    const part = (id: string): Element | null => element.querySelector(`[data-testid='${id}']`);
    const marks = ["phone-session-kind", "phone-session-chevron", "phone-toggle-git", "phone-toggle-files"];
    return [
      element.querySelector("[data-pdmux-run-chip]")?.textContent ?? "folded",
      part("phone-session-tags-more")?.textContent ?? "-",
      element.querySelector("[data-pdmux-phase]")?.getAttribute("data-pdmux-phase") ?? "no-state",
      `name ${Math.round(part("phone-session-name")!.getBoundingClientRect().width)}`,
      ...marks.filter((id) => (part(id)?.getClientRects().length ?? 0) > 0),
    ].join(" ");
  });
}

test("[TC-PDUI-350] a held session's phone header is drawn the same before \"fit to this screen\" comes as with it, whatever the run's label needs", async ({ page }) => {
  const size = page.getByTestId("phone-size-take");
  for (const width of [390, 320]) for (const busy of [false, true]) for (const chip of [81, 111]) {
    const what = `${width}px, ${busy ? "a busy CLI" : "no state"}, a ${chip}px chip`;
    const host = JSON.stringify(heldHost(busy ? { state: "busy", profile: "claude" } : undefined));
    await page.setViewportSize({ width, height: 844 });

    await drawHeld(page, { host, fit: "" }, chip);
    await expect(size, what).toBeVisible();
    const withButton = await headState(page);

    await drawHeld(page, { host }, chip);
    await expect(size, what).toHaveCount(0);
    // Only the short chip at 390px fits beside the button and the name's floor; a busy CLI's icon gives way to it.
    const whole = width === 390 && chip === 81;
    await expect(page.locator("[data-pdmux-phase='working']"), what).toHaveCount(busy && !whole ? 1 : 0);
    const first = await headState(page);
    expect(first, what).toMatch(whole ? /^acme#412 - / : /^folded \+1 /);
    expect(first, `${what}: from the start as with the button there`).toBe(withButton);
    const kept = await recordRunChip(page);
    await page.evaluate(() => dispatchEvent(new Event("size-offered")));
    await expect(size, what).toBeVisible();
    await page.waitForTimeout(300);
    expect(await kept(), `${what}: the chip as first drawn`).toHaveLength(1);
    expect(await headState(page), `${what}: nothing moved when the button came`).toBe(first);
    expect((await page.getByTestId("phone-session-name").boundingBox())!.width, `${what}: the name keeps its floor`).toBeGreaterThanOrEqual(63.5);
  }
});

const cli = (state: string): { state: string; profile: string } => ({ state, profile: "claude" });

test("[TC-PDUI-353] a CLI that works or has finished gives its icon up to a short run label on a 390px phone", async ({ page }) => {
  const words = en.pdmux.pane.phase;
  for (const [state, word] of [["busy", words.working], ["idle", words.done], ["draft", words.done]] as const) {
    const host = JSON.stringify(heldHost(cli(state)));
    for (const query of [{ host }, { host, fit: "" }] as Record<string, string>[]) {
      const what = `${state}${"fit" in query ? " beside fit to this screen" : ""}`;
      await drawHeld(page, query, 81);
      await expect(page.locator("[data-pdmux-run-chip]"), what).toHaveText("acme#412");
      await expect(page.getByTestId("phone-session-tags-more"), what).toHaveCount(0);
      await expect(page.locator("[data-pdmux-phase]"), what).toHaveCount(0);
      const line = await tagLine(page);
      expect(line.chips[0]!.right, `${what}: the chip is whole`).toBeLessThanOrEqual(line.box + 0.5);
      expect((await page.getByTestId("phone-session-name").boundingBox())!.width, `${what}: the name keeps its floor`).toBeGreaterThanOrEqual(63.5);
      await expect(page.getByTestId("phone-session-button"), what).toHaveAccessibleName(new RegExp(`— ${word} —`));
    }
  }
});

test("[TC-PDUI-354] a session waiting for an answer keeps its icon at 390px and 320px, although the run's label folds", async ({ page }) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await drawHeld(page, { host: JSON.stringify(heldHost(cli("waiting"))) }, 81);
    const mark = page.locator("[data-pdmux-phase='needs']");
    await expect(mark, `${width}px`).toBeVisible();
    const icon = await mark.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const hit = (x: number): boolean => element.contains(document.elementFromPoint(x, box.top + box.height / 2));
      return { width: box.width, clear: hit(box.left + 1) && hit(box.right - 1) };
    });
    expect(icon.width, `${width}px: the icon is not squeezed`).toBeGreaterThanOrEqual(13.5);
    expect(icon.clear, `${width}px: the icon is not clipped or covered`).toBe(true);
    await expect(page.getByTestId("phone-session-tags-more"), `${width}px`).toHaveText("+1");
  }
});

test("[TC-PDUI-355] the state icon stays where the run's chip is whole beside it, or would fold without it too", async ({ page }) => {
  const held = JSON.stringify(heldHost(cli("busy")));
  const noRun = JSON.stringify({ session: { activity: cli("busy") } });
  const long = "a-session-name-far-too-long-for-a-phone";
  const mark = page.locator("[data-pdmux-phase='working']");
  const chip = page.locator("[data-pdmux-run-chip]");
  const cases: { what: string; width: number; query: Record<string, string>; chip: number; whole: boolean }[] = [
    { what: "a wider phone, a long name", width: 440, query: { host: held, label: long }, chip: 81, whole: true },
    { what: "320px", width: 320, query: { host: held }, chip: 81, whole: false },
    { what: "a longer run label", width: 390, query: { host: held }, chip: 111, whole: false },
    { what: "a person's tags and no run", width: 390, query: { host: noRun, tags: "on-call,canary,staging,production" }, chip: 81, whole: false },
  ];
  for (const each of cases) {
    await page.setViewportSize({ width: each.width, height: 844 });
    await drawHeld(page, each.query, each.chip);
    await expect(mark, each.what).toBeVisible();
    await expect(chip, each.what).toHaveCount(each.whole ? 1 : 0);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(head({ label: long, host: noRun }));
  await expect(mark, "a long name alone").toBeVisible();
});

test("[TC-PDUI-356] a state that changes on a drawn header folds the run's label only for a question", async ({ page }) => {
  const say = async (state: string): Promise<void> => {
    await page.evaluate((detail) => void dispatchEvent(new CustomEvent("host-state", { detail })), heldHost(cli(state)));
    await page.waitForTimeout(300);
  };
  const chip = page.locator("[data-pdmux-run-chip]");
  const mark = page.locator("[data-pdmux-phase]");
  const height = async (): Promise<number> => (await page.getByTestId("phone-terminal-head").boundingBox())!.height;
  await drawHeld(page, { host: JSON.stringify(heldHost()) }, 81);
  const kept = await recordRunChip(page);
  for (const state of ["busy", "idle"]) {
    await say(state);
    await expect(mark, state).toHaveCount(0);
    expect(await height(), state).toBe(44);
  }
  expect(await kept(), "a CLI that starts and finishes never folds the chip").toEqual(["acme#412 -"]);
  await say("waiting");
  await expect(page.locator("[data-pdmux-phase='needs']")).toBeVisible();
  await expect(chip).toHaveCount(0);
  expect(await height(), "waiting").toBe(44);
  await say("busy");
  await expect(mark).toHaveCount(0);
  await expect(chip).toHaveText("acme#412");
  expect(await height(), "at work again").toBe(44);
});

test("[TC-PDUI-351]\"fit to this screen\" leaving, once this screen sets the size, moves nothing in a held session's phone header", async ({ page }) => {
  const size = page.getByTestId("phone-size-take");
  for (const chip of [81, 111]) {
    await drawHeld(page, { host: JSON.stringify(heldHost()), fit: "" }, chip);
    await expect(size).toBeVisible();
    const first = await headState(page);
    const kept = await recordRunChip(page);
    await page.evaluate(() => dispatchEvent(new Event("size-taken")));
    await expect(size).toHaveCount(0);
    await page.waitForTimeout(300);
    expect(await kept(), `a ${chip}px chip`).toHaveLength(1);
    expect(await headState(page), `a ${chip}px chip`).toBe(first);
  }
});

test("[TC-PDUI-352] no place is kept for \"fit to this screen\" without a run on the header or beside a desktop's pane, and a kept place is no control", async ({ page }) => {
  const place = page.getByTestId("phone-size-place");
  const actions = page.getByTestId("pane-actions");

  await page.goto(head({ label: NAME, host: JSON.stringify(heldHost()) }));
  await expect(place).toHaveAttribute("aria-hidden", "true");
  expect(await place.evaluate((element: HTMLElement) => [element.tagName, element.textContent, element.tabIndex, element.getBoundingClientRect().width])).toEqual(["SPAN", "", -1, 44]);
  await page.evaluate(() => dispatchEvent(new CustomEvent("host-state", { detail: {} })));
  await expect(page.locator("[data-pdmux-run-chip]"), "the run ended").toHaveCount(0);
  await expect(place, "the run ended").toHaveCount(0);

  await page.goto(head({ label: NAME, tags: "on-call" }));
  await expect(actions).toBeVisible();
  await expect(page.getByTestId("phone-session-tags")).toHaveAttribute("data-tags-ready", "true");
  await expect(place, "a person's tags only").toHaveCount(0);

  // A host that is not connected: the header draws no chip from its last report.
  await page.goto(head({ label: NAME, host: JSON.stringify({ connected: false, ...heldHost() }) }));
  await expect(actions).toBeVisible();
  await expect(page.locator("[data-pdmux-run-chip]")).toHaveCount(0);
  await expect(place, "a host that is not connected").toHaveCount(0);

  const pane = `/?${new URLSearchParams({ part: "pane", host: JSON.stringify(heldHost()) })}`;
  await page.goto(pane);
  await expect(place, "the same session's buttons on a phone").toHaveCount(1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(pane);
  await expect(actions).toBeVisible();
  await expect(place, "a desktop's pane").toHaveCount(0);
});
