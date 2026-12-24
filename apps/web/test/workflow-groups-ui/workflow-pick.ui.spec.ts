import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { openNode, word } from "./node-panel.fixture";
import { definition, foundNone, LEFT, LONG, looking, LOW_AND_OLD, MANY, NO_LIMIT, REASONS, RESET, took, TOOK } from "./pick-rows.fixture";
import { openRun, type Served } from "./run-rows.fixture";

/** What a run's page says of the session a step picked, of the hosts it did not take, and what the editor says of the order. */
const copy = english.workflows.runView.pick;
const toggle = (page: Page): Locator => page.getByTestId("workflow-pick-toggle");
const list = (page: Page): Locator => page.getByTestId("workflow-pick-list");
const host = (page: Page, name: string): Locator => page.getByTestId("workflow-pick-host").filter({ has: page.getByTestId("workflow-pick-name").getByText(name, { exact: true }) });
const fact = (page: Page, key: string): Locator => page.getByTestId("workflow-step-result").locator(`[data-key="${key}"] dd`);

/** The run's page with the pick's line open. An ended run opens the line of the step that stopped it by itself. */
async function openPick(page: Page, run: Record<string, unknown>, query = "lang=en"): Promise<Served> {
  const served = await openRun(page, query, run, definition());
  if (run.finishedAt === null) await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
  await expect(page.getByTestId("workflow-step-detail")).toBeVisible();
  return served;
}

test.describe("at a desk", () => {
  test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));

  test("[TC-PDWEB-581] names engine output in Korean and keeps the raw keys and values", async ({ page }) => {
    await openPick(page, took({ ...TOOK, usage: LOW_AND_OLD, ...MANY }), "lang=ko");
    const names = korean.workflows.runView.outputNames;
    const output = page.getByTestId("workflow-step-output");
    await expect(output.locator("dt")).toHaveText([names.hostId, names.backend, names.sessionKey, names.account]);
    await expect(output.locator("dt").first()).toHaveAttribute("title", "hostId");
    await expect(output.locator("dd")).toHaveText(["h2", "tmux", "$1", "claude:ada@example.test"]);
    expect(await clipped(page, '[data-testid="workflow-step-output"]')).toEqual([]);
    await shot(page, "pick-output-ko");
  });

  test("[TC-PDWEB-548] says which session was taken, what its account had left, and how many hosts were not", async ({ page }) => {
    await openPick(page, took({ ...TOOK, usage: LEFT, ...MANY }));
    await expect(page.getByTestId("workflow-step-result").locator("dt")).toHaveText([copy.session, "Host", copy.left]);
    await expect(fact(page, "session")).toHaveText("w1");
    await expect(fact(page, "host")).toHaveText("build-2");
    await expect(fact(page, "left")).toHaveText("50% of its 5h limit, measured 13:59:22");
    // Closed, with the number in sight: the session's buttons and the output keep their place.
    await expect(toggle(page)).toHaveText("Hosts not taken: 26");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(list(page)).toHaveCount(0);
    await expect(page.getByTestId("workflow-step-detail").getByTestId("workflow-session-view")).toBeInViewport();
    await shot(page, "pick-taken-1440-en");
    await toggle(page).click();
    await expect(page.getByTestId("workflow-pick-host")).toHaveCount(20);
    await expect(page.getByTestId("workflow-pick-hosts-more")).toHaveText("and 6 more");
    await expect(host(page, "build-1")).toContainText("Another host came first; this one had 30% of its 5h limit left");
    await expect(host(page, "build-3")).toContainText(copy.behindNotMeasured);
    await expect(host(page, "build-4")).toContainText("this one had 12% of its 7d limit left, an old value");
    await expect(host(page, "build-12").getByTestId("workflow-pick-why")).toHaveText("Another host came first; this one had 100% left");
    await expect(host(page, "build-1").getByTestId("workflow-pick-session")).toHaveText(["w2 In another state: Working", "review In another state: Needs you", "notes In another state: Done"]);
    await expect(host(page, LONG).getByTestId("workflow-pick-session")).toHaveCount(10);
    await expect(host(page, LONG).getByTestId("workflow-pick-sessions-more")).toHaveText("and 4 more");
    await expect(host(page, "build-11")).toContainText(copy.unknownReason);
    await toggle(page).click();
    await expect(list(page)).toHaveCount(0);
  });

  test("[TC-PDWEB-548] [TC-PDWEB-551] an account whose limits have all reset has all of it left, and no doubt beside it", async ({ page }) => {
    await openPick(page, took({ ...TOOK, usage: RESET, ...MANY }));
    await expect(fact(page, "left")).toHaveText("100%, all limits reset");
    await toggle(page).click();
    await expect(host(page, "build-13").getByTestId("workflow-pick-why")).toHaveText("Another host came first; this one had 100% left, all limits reset");
    await expect(page.getByTestId("workflow-step-detail")).not.toContainText("hours before");
    await expect(page.getByTestId("workflow-step-output")).not.toContainText("usage");
  });

  test("[TC-PDWEB-548] lists nothing twice: what is said is gone from the plain rows, and the ids stay there", async ({ page }) => {
    await openPick(page, took({ ...TOOK, usage: LOW_AND_OLD, ...MANY }));
    await expect(page.getByTestId("workflow-step-output").locator("dt")).toHaveText(["hostId", "backend", "sessionKey", "account"]);
    await toggle(page).click();
    const said = (await page.getByTestId("workflow-step-detail").textContent())!;
    for (const raw of ["remainingPct", "skipped", "keep-free", "automation-off", "asleep", "measuredAt"]) expect(said).not.toContain(raw);
    await expect(fact(page, "left")).toContainText("more than 2 hours before the pick");
  });

  test("[TC-PDWEB-548] only a low account of the session it took is coloured, as on the host card", async ({ page }) => {
    await openPick(page, took({ ...TOOK, usage: LOW_AND_OLD, ...MANY }));
    await toggle(page).click();
    const colours = await page.getByTestId("workflow-step-detail").evaluate((detail) => {
      const of = (element: Element | null): string => getComputedStyle(element!).color;
      const probe = detail.appendChild(document.createElement("i"));
      const named = (name: string): string => ((probe.className = name), of(probe));
      const [plain, muted, danger] = ["text-foreground", "text-muted-foreground", "text-status-danger"].map(named);
      probe.remove();
      const listed = [...detail.querySelectorAll("[data-testid='workflow-pick-list'] *")].map(of).filter((one) => one !== plain && one !== muted);
      return { apart: new Set([plain, muted, danger]).size, listed, left: of(detail.querySelector("[data-key='left'] bdi")) === danger, session: of(detail.querySelector("[data-key='session'] bdi")) === plain };
    });
    expect(colours).toEqual({ apart: 3, listed: [], left: true, session: true });
  });

  test("[TC-PDWEB-548] while it waits it says what it looks at now, keeps the list as its reader left it, and opens it when the time ran out", async ({ page }) => {
    const served = await openPick(page, looking({ skipped: REASONS.slice(5, 6) }));
    // One host is open from the start, and stays so when a second one turns up.
    await expect(toggle(page)).toHaveText("Hosts it looks at now: 1");
    await expect(host(page, "build-7")).toContainText(copy.hosts["account-busy"]);
    await served.changed(looking({ skipped: REASONS.slice(5, 8) }));
    await expect(toggle(page)).toHaveText("Hosts it looks at now: 3");
    await expect(list(page)).toBeVisible();
    await toggle(page).click();
    await served.changed(foundNone({ skipped: REASONS.slice(5, 9) }));
    await expect(toggle(page)).toHaveText("Hosts at its last look: 4");
    await expect(list(page), "closed by the reader, it stays closed").toHaveCount(0);

  });

  test("[TC-PDWEB-548] a step that gives up while its line is open shows its reasons, and an ended one opens with them", async ({ page }) => {
    const served = await openPick(page, looking(MANY));
    await expect(list(page)).toHaveCount(0);
    await served.changed(foundNone(MANY));
    await expect(page.getByTestId("workflow-pick-host")).toHaveCount(20);
    await page.unrouteAll();
    await openPick(page, foundNone(MANY));
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("workflow-pick-host")).toHaveCount(20);
    await shot(page, "pick-none-1440-en");
  });

  test("[TC-PDWEB-548] no host in scope is said, and a run without the list claims nothing", async ({ page }) => {
    const served = await openPick(page, looking({ skipped: [] }));
    const none = page.getByTestId("workflow-step-no-host");
    const claims = page.locator("[data-testid='workflow-step-no-host'], [data-testid='workflow-pick-hosts']");
    await expect(none).toHaveText(copy.noHost);
    await expect(toggle(page)).toHaveCount(0);
    await shot(page, "pick-no-host-1440-en");
    // Before its first look; then what an older server, or a team share, gives of a session that was taken.
    await served.changed(looking(null));
    await expect(claims).toHaveCount(0);
    await served.changed(took({ ...TOOK }));
    await expect(fact(page, "session")).toBeVisible();
    await expect(claims).toHaveCount(0);
    await expect(fact(page, "left")).toHaveCount(0);
    await served.changed(took({ backend: "tmux", sessionKey: "$1", sessionName: "w1", usage: null }));
    await expect(fact(page, "left")).toHaveText(copy.notMeasured);
    await expect(fact(page, "host")).toHaveCount(0);
    await expect(claims).toHaveCount(0);
    // The one host in scope was taken: there is nobody to name, and that is no missing host.
    await served.changed(took({ ...TOOK, usage: LEFT, skipped: [] }));
    await expect(fact(page, "left")).toContainText("50%");
    await expect(claims).toHaveCount(0);
    await served.changed(took({ ...TOOK, usage: NO_LIMIT, skipped: [] }));
    await expect(fact(page, "left")).toHaveText("100%, measured 13:59:22");
  });

  test("[TC-PDWEB-548] the editor says under the order that it needs a program, until one is chosen", async ({ page }) => {
    const panel = await openNode(page, "session.pick", { config: { want: "shell" } });
    const field = (name: string): Locator => panel.locator(`[data-testid='workflow-field'][data-field='${name}']`);
    const problem = (name: string): Locator => field(name).getByTestId("workflow-field-problem");
    await field("order").getByTestId("workflow-field-select").click();
    const { listed, leastRecent, mostRemaining } = english.workflows.values.order;
    await expect(page.getByRole("option")).toHaveText([listed, leastRecent, mostRemaining]);
    await page.getByRole("option", { name: mostRemaining }).click();
    await expect(problem("order")).toHaveText(word("en", "sheet/orderNeedsProgram"));
    await expect(problem("program")).toHaveText(word("en", "issues/PICK_PROGRAM_REQUIRED"));
    // With the AI above the program the field ends at the fold of this window: seen whole, it has the line in it.
    await field("order").scrollIntoViewIfNeeded();
    await expect(problem("order")).toBeInViewport();
    await shot(page, "pick-editor-1440-en");
    await field("program").getByTestId("workflow-field-program").click();
    await page.locator("[data-testid='workflow-program-option'][data-program='claude']").click();
    await expect(panel.getByTestId("workflow-field-problem")).toHaveCount(0);
    await expect(field("order").getByTestId("workflow-field-select")).toHaveText(mostRemaining);
  });
});

const SIZES = [[1440, 900, false], [768, 1024, true], [390, 844, true], [320, 568, true]] as const;
async function inContext(browser: Browser, [width, height, touch]: (typeof SIZES)[number], look: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, locale: "en-US", timezoneId: "UTC" });
  await look(await context.newPage());
  await context.close();
}

for (const size of SIZES) {
  const [width, , touch] = size;
  for (const [lang, words] of [["en", english], ["ko", korean]] as const) {
    test(`[TC-PDWEB-548] every host, session and reason fits, on one left line (${width}px, ${lang})`, async ({ browser }) => {
      await inContext(browser, size, async (page) => {
        for (const [state, run] of [["taken", took({ ...TOOK, sessionName: LONG, hostLabel: LONG, usage: LOW_AND_OLD, ...MANY })], ["none", foundNone(MANY)]] as const) {
          await page.unrouteAll();
          await openPick(page, run, `lang=${lang}`);
          const press = (await toggle(page).boundingBox())!;
          expect(press.height).toBeGreaterThanOrEqual(touch ? 44 : 28);
          if (state === "taken") await toggle(page).click();
          await expect(list(page).getByText(words.workflows.runView.pick.unknownReason)).toHaveCount(2);
          expect(await clipped(page, "[data-testid='workflow-step-detail']"), state).toEqual([]);
          const lines = await page.getByTestId("workflow-pick-hosts").evaluate((part) => {
            const left = (element: Element): number => Math.round(element.getBoundingClientRect().left);
            const title = left(part.querySelector("[data-testid='workflow-pick-toggle'] > span")!);
            const names = [...part.querySelectorAll("[data-testid='workflow-pick-name'], [data-testid$='-more']")];
            const inside = part.closest("[data-testid='workflow-step-detail']")!.getBoundingClientRect();
            const texts = [...part.querySelectorAll("bdi, span, p")].map((one) => one.getBoundingClientRect());
            return { off: names.filter((name) => Math.abs(left(name) - title) > 1).map((name) => `${left(name)} for ${title}`), out: texts.filter((box) => box.right > inside.right + 0.5 || box.height < 1).length, names: names.length };
          });
          expect(lines, state).toEqual({ off: [], out: 0, names: 20 + 14 + 2 });
        }
      });
    });
  }
}

test("[TC-PDWEB-548] on a touch screen the program of a pick is as high to press as the choices beside it", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const panel = await openNode(page, "session.pick", { config: { want: "shell", program: "claude", order: "mostRemaining" } });
  const heights = await panel.locator("[data-testid='workflow-field-program'], [data-testid='workflow-field-select']").evaluateAll((all) => all.map((one) => [one.dataset.testid, one.getBoundingClientRect().height]));
  expect(heights.map(([name]) => name)).toContain("workflow-field-program");
  expect(heights.filter(([, height]) => (height as number) < 44)).toEqual([]);
  await context.close();
});

/** The open list of programs of a pick, and the box of each part of it. */
async function programs(page: Page, look: string): Promise<Record<string, { x: number; width: number; height: number; cut: boolean }>> {
  const panel = await openNode(page, "session.pick", { look, config: { want: "shell", program: "claude", order: "mostRemaining" } });
  await panel.getByTestId("workflow-field-program").click();
  const open = page.getByTestId("workflow-program-list");
  await expect(open.getByTestId("workflow-program-settings")).toBeVisible();
  // The list grows into its place: a part measured before that is a little smaller than it is.
  await open.evaluate((list) => Promise.all(list.getAnimations({ subtree: true }).map((one) => one.finished)));
  expect(await clipped(page, "[data-testid='workflow-program-list']")).toEqual([]);
  return open.evaluate((list) => Object.fromEntries([["list", list], ...["search", "any", "option", "settings"].flatMap((name) => [...list.querySelectorAll(`[data-testid='workflow-program-${name}']`)].slice(0, 1).map((part) => [name, part] as const))].map(([name, part]) => {
    const { x, width, height } = (part as Element).getBoundingClientRect();
    return [name, { x, width, height, cut: (part as Element).scrollWidth > (part as Element).clientWidth + 1 }];
  })));
}

for (const width of [320, 390]) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-557] the way from the list of programs to their settings is a fingertip high on a touch screen, and moves nothing beside it, ${width} ${lang}`, async ({ browser }) => {
      const boxes = async (touch: boolean) => {
        const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
        const page = await context.newPage();
        const found = await programs(page, `lang=${lang}`);
        if (touch) await shot(page, `programs-${width}-${lang}`);
        await context.close();
        return found;
      };
      const [touch, mouse] = [await boxes(true), await boxes(false)];
      expect(touch.settings!.height).toBe(44);
      expect(mouse.settings!.height).toBe(28);
      // Only its height: the parts stand where they stood, as wide as they were, and its words are not cut.
      for (const name of ["list", "search", "option", "settings"]) expect([name, touch[name]!.x, touch[name]!.width, touch[name]!.cut]).toEqual([name, mouse[name]!.x, mouse[name]!.width, false]);
      expect(touch.option!.height).toBeGreaterThanOrEqual(44);
    });
  }
}

if (process.env.SHOTS) {
  for (const [width, look] of [[1440, "lang=en"], [1440, "lang=ko"], [390, "lang=ko&dark"]] as const) {
    test(`picture of the list of programs ${width} ${look}`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 600, isMobile: width < 600 });
      const page = await context.newPage();
      await programs(page, look);
      await shot(page, `programs-${width}-${look.replace("lang=", "").replace("&", "-")}`);
      await context.close();
    });
  }
  for (const size of [SIZES[0], SIZES[2]]) {
    for (const look of ["lang=en", "lang=ko", "lang=en&dark", "lang=ko&dark"]) {
      test(`picture of a pick ${size[0]} ${look}`, async ({ browser }) => {
        await inContext(browser, [size[0], size[0] > 600 ? 1200 : 1500, size[2]] as never, async (page) => {
          const name = `${size[0]}-${look.replace("lang=", "").replace("&", "-")}`;
          const picture = async (what: string, run: Record<string, unknown>, open: boolean): Promise<void> => {
            await page.unrouteAll();
            await openPick(page, run, look);
            if (open) await toggle(page).click();
            await page.locator('[data-step-id="s-pick"]').evaluate((row) => row.scrollIntoView({ block: "start" }));
            await page.mouse.move(0, 0);
            await shot(page, `run-${what}-${name}`);
          };
          await picture("taken-closed", took({ ...TOOK, usage: LEFT, ...MANY }), false);
          await picture("taken-open", took({ ...TOOK, usage: LOW_AND_OLD, ...MANY }), true);
          await picture("reset", took({ ...TOOK, usage: RESET, skipped: REASONS.filter(({ hostId }) => hostId === "h13") }), false);
          await picture("none", foundNone({ skipped: REASONS }), false);
          await picture("waiting", looking({ skipped: REASONS.slice(3, 8) }), true);
          await picture("no-host", looking({ skipped: [] }), false);
          const panel = await openNode(page, "session.pick", { look, config: { want: "shell", order: "mostRemaining" } });
          await panel.locator("[data-field='order']").scrollIntoViewIfNeeded();
          await shot(page, `editor-${name}`);
        });
      });
    }
  }
}
