import { CHECK_GIT_TESTS, CHECK_RULE_KINDS, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { CATALOGUE, FULL, openIn, openNode, word, WORDS, type Lang } from "./node-panel.fixture";

/** How the fields of a node's settings lie beside each other, and what they say of each other: every node type, with every field it can show. */
const SHAPES = [...Object.keys(WORKFLOW_NODE_TYPES), "issue.find+look"];
const LANGS = ["en", "ko"] as const;
const SIZES = [[1440, 900], [390, 844], [320, 568]] as const;
const rule = (id: string, kind: string, more: object = {}): object => ({ id, kind, ...more });
/** A rule of every kind, and of every question about git. */
const RULES = [
  ...CHECK_RULE_KINDS.filter((kind) => kind !== "git").map((kind) => rule(kind.toLowerCase(), kind, kind === "ran" || kind === "didNot" ? { tool: "Skill" } : {})),
  ...CHECK_GIT_TESTS.map((test) => rule(test.toLowerCase(), "git", { test })),
];

interface Found { lies: string[]; cut: string[]; uneven: string[] }
/** Controls that lie on each other, choices of a rule whose name does not fit, and neighbours whose boxes are not on one line. */
async function look(page: Page): Promise<Found> {
  return page.getByTestId("workflow-node-panel").evaluate((panel) => {
    const all = [...panel.querySelectorAll<HTMLElement>("input:not([type='checkbox']), textarea, button, [role='combobox']")].filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().width > 1);
    const name = (one: HTMLElement): string => one.getAttribute("aria-label") ?? (one.id && panel.querySelector(`label[for='${CSS.escape(one.id)}']`)?.textContent) ?? one.textContent?.trim() ?? one.tagName;
    /** What of it is drawn, with the words that stick out of it. */
    const drawn = (one: HTMLElement): { left: number; right: number; top: number; bottom: number } => {
      const { left, right, top, bottom } = one.getBoundingClientRect();
      const inner = [...one.querySelectorAll("svg")].map((part) => part.getBoundingClientRect().right);
      return { left, right: Math.max(right, ...inner), top, bottom };
    };
    const found: Found = { lies: [], cut: [], uneven: [] };
    /** Only what scrolls together can lie on each other: the bar under the fields covers what is scrolled behind it. */
    const scroller = (one: HTMLElement): Element | null => {
      let at = one.parentElement;
      while (at && !/auto|scroll/.test(getComputedStyle(at).overflowY)) at = at.parentElement;
      return at;
    };
    const typed = (one: HTMLElement): boolean => one.tagName === "INPUT" || one.dataset.slot === "select-trigger";
    all.forEach((one, at) => {
      if (one.dataset.slot === "select-trigger" && one.closest("[data-testid='workflow-check-rule']") && [one, ...one.querySelectorAll<HTMLElement>("span")].some((part) => part.scrollWidth > part.clientWidth + 1)) found.cut.push(name(one));
      const a = drawn(one);
      for (const other of all.slice(at + 1)) {
        if (one.contains(other) || other.contains(one) || scroller(one) !== scroller(other)) continue;
        const b = drawn(other);
        const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (across > 0.5 && down > 0.5) found.lies.push(`${name(one)} / ${name(other)}: ${Math.round(across)}px`);
        else if (down > 0.5 && typed(one) && typed(other) && Math.abs(a.top - b.top) > 1) found.uneven.push(`${name(one)} / ${name(other)}: ${Math.round(a.top - b.top)}px`);
      }
    });
    return found;
  });
}

for (const [width, height] of SIZES) {
  for (const lang of LANGS) {
    test(`[TC-PDAUTO-535] [TC-PDAUTO-537] no box of the settings lies on another, and neighbours stand on one line (${width}px, ${lang})`, async ({ browser }) => {
      test.setTimeout(180_000);
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
      const page = await context.newPage();
      const wrong: string[] = [];
      for (const shape of SHAPES) {
        await openNode(page, shape, { look: `lang=${lang}` });
        const { lies, uneven } = await look(page);
        wrong.push(...lies.map((one) => `${shape}, on each other: ${one}`), ...uneven.map((one) => `${shape}, not on one line: ${one}`));
      }
      expect(wrong).toEqual([]);
      await context.close();
    });

    test(`[TC-PDAUTO-535] every kind of rule has room for its name beside the button that removes it (${width}px, ${lang})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
      const page = await context.newPage();
      await openNode(page, "session.check", { look: `lang=${lang}`, config: { since: "ask", rules: RULES } });
      const kinds = page.getByTestId("workflow-check-rule-kind");
      await expect(kinds).toHaveCount(RULES.length);
      const longest = Math.max(...(await kinds.evaluateAll((all) => all.map((one) => one.textContent!.trim().length))));
      expect(longest).toBe(Math.max(...CHECK_RULE_KINDS.map((kind) => word(lang, `checkRule/kinds/${kind}`).length)));
      const found = await look(page);
      if (process.env.SHOTS) {
        await page.setViewportSize({ width, height: 2400 });
        await shot(page, `check-rules-${width}-${lang}`);
      }
      expect(found).toEqual({ lies: [], cut: [], uneven: [] });
      await context.close();
    });
  }
}

/**
 * Every text of the settings that says where another field stands: the shape that shows both, the words' place, the field
 * it speaks of, and the side it says. `null`: what it points at is not a field of the panel.
 */
const PLACES: Record<string, readonly [shape: string, words: string, field: string, side: "above" | "below"] | null> = {
  "fieldHints/facts": null, // the approval's card
  "fieldHints/recentMinutes": ["issue.find+look", "fields/recentMinutes", "fields/labels", "above"],
  "issues/CYCLE": null, // the graph
  "issues/TIME_LIMIT_WITH_TIMEOUT": ["approval", "typeFields/approval/timeLimitMinutes", "fields/timeoutMs", "below"],
  "sheet/languagesEmpty": ["approval", "sheet/languagesEmpty", "fields/message", "above"],
  "sheet/orderNeedsProgram": ["session.pick", "typeFields/session.pick/order", "fields/program", "above"],
  "sheet/skipCountHint": ["issue.find", "sheet/skipCountHint", "sheet/skipCooldown", "below"],
  "typeFieldHints/notify/key": ["notify", "typeFields/notify/key", "typeFields/notify/minIntervalMinutes", "below"],
  "typeFieldRules/agent.task/outcomes": null, // the list's own order
  "typeFieldRules/notify/key": ["notify", "typeFieldRules/notify/key", "typeFields/notify/minIntervalMinutes", "below"],
};
const SAYS_WHERE = { en: /\b(below|above)\b/i, ko: /아래|위의 |위에/ } as const;

test("[TC-PDAUTO-536] every text of the settings that says where a field is, is looked at", () => {
  const found = LANGS.flatMap((lang) =>
    ["sheet", "fieldHints", "fieldRules", "typeFieldHints", "typeFieldRules", "checkRule", "issues"].flatMap((part) => {
      const walk = (at: unknown, path: string): string[] => (typeof at === "string" ? (SAYS_WHERE[lang].test(at) ? [path] : []) : Object.entries(at as object).flatMap(([key, next]) => walk(next, `${path}/${key}`)));
      return walk(WORDS[lang][part], part);
    }),
  );
  expect([...new Set(found)].sort()).toEqual(Object.keys(PLACES).sort());
});

for (const lang of LANGS) {
  test(`[TC-PDAUTO-536] a text that says where a field is, is right (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1400 });
    const middle = async (shape: string, path: string): Promise<number> => {
      const box = await page.getByTestId("workflow-node-panel").getByText(word(lang, path)).first().boundingBox();
      if (!box) throw new Error(`${shape}: ${path} is not drawn`);
      return box.y + box.height / 2;
    };
    for (const [path, place] of Object.entries(PLACES)) {
      if (!place) continue;
      const [shape, words, field, side] = place;
      await openNode(page, shape, { look: `lang=${lang}` });
      const down = (await middle(shape, field)) - (await middle(shape, words));
      expect(side === "below" ? down : -down, `${path} says ${side}`).toBeGreaterThan(0);
    }
    // The approval's answers name the field they speak of.
    await openNode(page, "approval", { look: `lang=${lang}` });
    await expect(page.getByTestId("workflow-option-grants-hint")).toContainText(word(lang, "typeFields/approval/session"));
    await page.getByTestId("workflow-option-grants-hint").scrollIntoViewIfNeeded();
    await shot(page, `approval-grants-1440-${lang}`);
  });

  test(`[TC-PDAUTO-538] a session is picked by its host's tags, and the field says their rule (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = await openNode(page, "session.pick", { look: `lang=${lang}`, config: { ...FULL["session.pick"], tags: ["ci"] } });
    const tags = panel.getByRole("textbox", { name: word(lang, "fields/tags"), exact: true });
    await expect(tags).toHaveAccessibleDescription(word(lang, "typeFieldRules/session.pick/tags"));
    await expect(panel).not.toContainText(word(lang, "typeFieldRules/session.tag/tags"));
    await tags.scrollIntoViewIfNeeded();
    await shot(page, `pick-tags-1440-${lang}`);
    // The rule is the session's own tags' where those are set.
    await expect(await openNode(page, "session.tag", { look: `lang=${lang}` })).toContainText(word(lang, "typeFieldRules/session.tag/tags"));
  });
}

test.describe("the fields of two lines", () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  for (const [shape, lang, field, name] of [["agent.prompt", "en", "#node-retry-attempts", "fields/retryDelayMs"], ["issue.get", "ko", "[data-testid='workflow-save-max-file']", "sheet/saveMaxFile"]] as const) {
    test(`[TC-PDAUTO-537] a name of two lines leaves both boxes on one line (${shape}, ${lang})`, async ({ page }) => {
      const panel = await openNode(page, shape, { look: `lang=${lang}` });
      // Two lines: otherwise nothing here is tested.
      expect(await panel.getByText(word(lang as Lang, name), { exact: true }).evaluate((label) => { const range = document.createRange(); range.selectNodeContents(label); return new Set([...range.getClientRects()].map((one) => Math.round(one.top))).size; })).toBe(2);
      expect((await look(page)).uneven).toEqual([]);
      await panel.locator(field).scrollIntoViewIfNeeded();
      await shot(page, `two-lines-320-${lang}`);
    });
  }
});

/** A check after three steps it may count from, two of them of one name, and what it counts from now. */
const ASK = "Ask for the fix of the customer portal in every region";
function counting(since: string): object {
  const step = (id: string, type: string, config: object, name?: string): object => ({ id, type, config, ...(name ? { name } : {}), position: { x: 0, y: 0 } });
  const steps = [
    step("start", "trigger.manual", {}), step("pick", "session.pick", { want: "idle" }), step("open", "agent.start", { program: "claude", session: "pick" }, "Start the CLI"),
    step("ask", "agent.prompt", { text: "Fix it", session: "pick" }, ASK), step("again", "agent.prompt", { text: "Again", session: "pick" }, ASK),
    step("check", "session.check", { session: "pick", since, rules: [{ id: "reviewed", kind: "ran", tool: "Skill" }] }),
  ] as Array<{ id: string }>;
  return { schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [], nodes: steps, edges: steps.slice(1).map(({ id }, at) => ({ id: `e${at}`, from: steps[at]!.id, to: id, when: "success" })) };
}
for (const [width, height, touch] of [[1440, 900, false], [390, 844, true], [320, 568, true]] as const) {
  test.describe(`what a check counts from, ${width}px`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    for (const lang of LANGS) {
      test(`[TC-PDWEB-558] a finger finds every step in the list, and two of one name say their ids (${lang})`, async ({ page }) => {
        const rows = page.locator('[data-slot="select-item"]');
        const closed = page.getByTestId("workflow-field-since");
        const open = async (since: string, count: number): Promise<void> => {
          await openIn(page, counting(since), "check", `lang=${lang}`);
          await closed.click();
          await expect(rows).toHaveCount(count);
          // The list grows into its place: a row measured before that is a little smaller than it is.
          await page.locator('[data-slot="select-content"]').evaluate((list) => Promise.all(list.getAnimations({ subtree: true }).map((one) => one.finished)));
          const heights = await rows.evaluateAll((all) => all.map((row) => row.getBoundingClientRect().height));
          if (touch) expect(heights.filter((one) => one < 44)).toEqual([]);
          // A mouse has the row of one line it had.
          else expect(heights[0]).toBeLessThan(44);
        };
        await open("open", 4);
        await expect(rows).toHaveText([word(lang, "sheet/unset"), "Start the CLI", `${ASK} (ask)`, `${ASK} (again)`]);
        expect(await clipped(page, "body")).toEqual([]);
        await shot(page, `since-list-${width}-${lang}`);
        await rows.nth(3).click();
        await expect(closed).toHaveText(`${ASK} (again)`);
        expect(JSON.parse((await page.getByTestId("draft").textContent())!)).toMatchObject({ since: "again" });
        await closed.click();
        await rows.first().click();
        await expect(closed).toHaveText(word(lang, "checkRule/since"));
        expect(JSON.parse((await page.getByTestId("draft").textContent())!)).not.toHaveProperty("since");
        // One row more: the step it names, which is not there any more.
        await open("removed-step", 5);
        await expect(rows.last()).toHaveText("removed-step");
      });
    }
  });
}

test("[TC-PDAUTO-538] the two languages have a rule for both kinds of tags", () => {
  for (const lang of LANGS) expect((CATALOGUE[lang].workflows.fieldRules as Record<string, string>).tags, lang).toBeUndefined();
});
