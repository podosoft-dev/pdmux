import { expect, test, type Locator, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { open, refused, runOf, serve } from "./run";

/** The dialog that skips a step: which way the run goes on, where each way leads, and the ways that are not a skip's to take. */

type Json = Record<string, unknown>;
const CATALOGS = { en: english, ko: korean } as const;
const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "768", width: 768, height: 1024 }, { name: "390", width: 390, height: 844 }, { name: "320", width: 320, height: 568 }] as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const START = "2026-12-16T00:00:00.000Z";
const SKIP = "/api/workflows/runs/run-1/steps/step-look/skip";

const command = (id: string, name: string, config: Json = {}, extra: Json = {}): Json => ({ id, type: "host.exec", name, config: { hostId: HOST, command: "check", ...config }, ...extra });
/** A step that stopped the run, the steps after it and the lines between them, as the run's own definition holds them. */
function definition(stopped: Json, after: Json[], lines: Array<[string, string, string]>): Json {
  const nodes = [{ id: "start", type: "trigger.manual", config: {} }, stopped, ...after].map((node, index) => ({ ...node, position: { x: (index % 3) * 260, y: index * 110 } }));
  return { schema: "pdmux.workflow/v1", name: "Deploy", inputs: [], nodes, edges: [["start", "success", "look"], ...lines].map(([from, when, to], index) => ({ id: `e${index}`, from, when, to })) };
}
const NAMES_KO = [korean.workflows.runView.changedMark, korean.workflows.stepStatus.skipped];
const outcomes = (names: string[], labels: string[] = []) => names.map((name, index) => ({ name, when: { exit: [index + 3] }, ...(labels[index] ? { labels: { ko: labels[index] } } : {}) }));
const ship = command("ship", "Ship the release"), tell = command("tell", "Tell the team");
const LONG = ["needs-a-migration-first", "nothing-changed-since", "docs-only", "waiting-for-review", "other-team-owns-it", "security-fix", "rollback-needed", "try-again-tomorrow"];
/** Sentences stand in for long names an author gave the branches. */
const LONG_KO = Object.values(korean.workflows.runView.codes).slice(0, LONG.length).map((text) => text.slice(0, 44));

const FLOWS: Record<string, Json> = {
  required: definition(command("look", "Look for changes", { outcomes: outcomes(["changed", "nothing"], NAMES_KO) }), [ship, tell], [["look", "changed", "ship"], ["look", "nothing", "tell"]]),
  free: definition(command("look", "Look for changes", { outcomes: outcomes(["changed", "nothing"], NAMES_KO) }), [ship, tell], [["look", "success", "ship"], ["look", "nothing", "tell"]]),
  plain: definition(command("look", "Look for changes"), [ship], [["look", "success", "ship"]]),
  many: definition(command("look", "Look at what changed since the last release of the customer portal", { outcomes: outcomes(LONG, LONG_KO) }), LONG.map((_, index) => command(`go-${index}`, `Step ${index + 1}: carry on with the release of the customer portal in the second region`)), LONG.map((name, index) => ["look", name, `go-${index}`] as [string, string, string])),
  approval: definition({ id: "look", type: "approval", name: "Release approval", config: { title: "Release?", options: [{ id: "go", label: "Release" }, { id: "hold", label: "Hold" }] } }, [ship, tell], [["look", "go", "ship"], ["look", "hold", "tell"]]),
  open: definition({ id: "look", type: "approval", name: "Release approval", config: { title: "Release?", options: [{ id: "go", label: "Release" }, { id: "hold", label: "Hold" }] } }, [ship, tell], [["look", "success", "ship"], ["look", "go", "ship"], ["look", "hold", "tell"]]),
  inside: definition({ id: "look", type: "repeat", name: "Review rounds", config: { max: 3 } }, [command("round", "One round", {}, { group: "look" }), { id: "ask", type: "approval", name: "Ask the reviewer", group: "look", config: { title: "Good?", options: [{ id: "good", label: "Good as it is" }, { id: "bad", label: "Not good enough" }] } }, ship, tell], [["round", "success", "ask"], ["look", "done", "ship"], ["look", "good", "ship"], ["look", "bad", "tell"]]),
  failed: definition(command("look", "Look for changes"), [ship, tell], [["look", "success", "ship"], ["look", "failure", "tell"]]),
};

const step = (nodeId: string, nodeType: string, extra: Json = {}): Json => ({
  id: `step-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
  decision: null, started: true, carriedFromRunId: null, cleanup: false, pass: 0, createdAt: START, startedAt: START, finishedAt: START, ...extra,
});
function stoppedRun(flow: keyof typeof FLOWS, extra: Json = {}): Json {
  const own = FLOWS[flow]!;
  const type = (own.nodes as Json[])[1]!.type as string;
  return runOf({ status: "needs-attention", definition: own, steps: [step("start", "trigger.manual"), step("look", type, { status: "needs-attention", code: "EXEC_UNCONFIRMED", message: "No answer", finishedAt: null })], ...extra });
}

async function ask(page: Page, flow: keyof typeof FLOWS, lang: "en" | "ko", answer = (_path: string, _body: Json) => ({ status: 200, json: { run: stoppedRun(flow) } as Json }), extra: Json = {}): Promise<{ dialog: Locator; confirm: Locator; posted: Array<{ path: string; body: Json }>; state: { run: Json } }> {
  const state = { run: stoppedRun(flow, extra) };
  const posted = await serve(page, state, answer);
  await open(page, `lang=${lang}`);
  await page.getByTestId("workflow-step-skip").first().click();
  const dialog = page.getByTestId("workflow-step-skip-confirm");
  await expect(dialog).toBeVisible();
  return { dialog, confirm: page.getByTestId("workflow-step-skip-confirm-confirm"), posted, state };
}

for (const size of SIZES) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.width < 900, isMobile: size.width < 900 });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-523] eight ways with long names are read and chosen whole, ${lang}`, async ({ page }) => {
        const { dialog, confirm, posted } = await ask(page, "many", lang);
        const ways = dialog.getByTestId("workflow-skip-way");
        await expect(ways).toHaveCount(8);
        await expect(confirm).toBeDisabled();
        await shot(page, `skip-many-${size.name}-${lang}`);
        for (const way of await ways.all()) {
          const box = (await way.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(size.width < 900 ? 44 : 36);
          expect(await way.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
        }
        await ways.last().click();
        await expect(confirm).toBeEnabled();
        const button = (await confirm.boundingBox())!;
        expect(button.y + button.height).toBeLessThanOrEqual(size.height);
        expect(await clipped(page)).toEqual([]);
        await confirm.click();
        await expect(dialog).toHaveCount(0);
        expect(posted).toEqual([{ path: SKIP, body: { revision: 4, branch: LONG[7] } }]);
      });

      test(`[TC-PDWEB-523][TC-PDWEB-524] each question fits the screen, ${lang}`, async ({ page }) => {
        for (const flow of ["required", "free", "approval", "open", "inside", "failed"] as const) {
          const { dialog } = await ask(page, flow, lang);
          const box = (await dialog.boundingBox())!;
          expect([box.x >= 0, box.x + box.width <= size.width, box.y >= 0, box.y + box.height <= size.height], flow).toEqual([true, true, true, true]);
          expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth), flow).toBeLessThanOrEqual(0);
          await shot(page, `skip-${flow}-${size.name}-${lang}`);
          if (size.name === "390" && lang === "ko") {
            await page.evaluate(() => document.documentElement.classList.add("dark"));
            await shot(page, `skip-${flow}-${size.name}-${lang}-dark`);
          }
          await page.unrouteAll();
        }
      });
    }
  });
}

test("[TC-PDWEB-523] a way has to be chosen before the step is skipped, and the keyboard alone can do it", async ({ page }) => {
  const { dialog, confirm, posted } = await ask(page, "required", "en");
  await expect(dialog.getByTestId("workflow-skip-ways-required")).toHaveText(english.workflows.runView.skipWays.required);
  await expect(dialog.getByTestId("workflow-skip-way")).toHaveText([/changed\s*Next: Ship the release/u, /nothing\s*Next: Tell the team/u]);
  await expect(dialog.locator('[role="radio"][aria-checked="true"]')).toHaveCount(0);
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("radio").first().focus();
  // With nothing chosen an arrow only moves along the ways; the space bar chooses one.
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio").last()).toBeFocused();
  await expect(confirm).toBeDisabled();
  await page.keyboard.press("Space");
  await expect(dialog.getByRole("radio").last()).toBeChecked();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  expect(posted).toEqual([{ path: SKIP, body: { revision: 4, branch: "nothing" } }]);
});

test("[TC-PDWEB-523] with a line for success a skip is two presses as before, and another way can still be taken", async ({ page }) => {
  const usual = await ask(page, "free", "en");
  await expect(usual.dialog.getByRole("radio").first()).toBeChecked();
  await usual.confirm.click();
  await expect(usual.dialog).toHaveCount(0);
  expect(usual.posted).toEqual([{ path: SKIP, body: { revision: 4 } }]);
  await page.getByTestId("workflow-step-skip").first().click();
  await usual.dialog.getByRole("radio").last().click();
  await usual.confirm.click();
  await expect(usual.dialog).toHaveCount(0);
  expect(usual.posted.at(-1)).toEqual({ path: SKIP, body: { revision: 4, branch: "nothing" } });
  await page.unrouteAll();
  const plain = await ask(page, "plain", "en");
  await expect(plain.dialog.getByRole("radio")).toHaveCount(0);
  await plain.confirm.click();
  expect(plain.posted).toEqual([{ path: SKIP, body: { revision: 4 } }]);
});

test("[TC-PDWEB-524] an approval is not answered by a skip, nor through the group it is in", async ({ page }) => {
  const step = await ask(page, "approval", "en");
  await expect(step.dialog).toContainText(english.workflows.runView.skipWays.approvalStep);
  // Nothing can be confirmed: the one button puts the dialog away.
  await expect(step.confirm).toHaveCount(0);
  await expect(step.dialog.locator("[data-pdmux-popup-footer]").getByRole("button")).toHaveText([english.popups.close]);
  await page.getByTestId("workflow-step-skip-confirm-close").click();
  await expect(step.dialog).toHaveCount(0);
  expect(step.posted).toEqual([]);
  await page.unrouteAll();
  const inside = await ask(page, "inside", "en");
  await expect(inside.dialog).toContainText(english.workflows.runView.skipWays.approvalOnly.replace("{approval}", "Ask the reviewer"));
  await expect(inside.confirm).toHaveCount(0);
  await page.unrouteAll();
  // With a line for success it can be passed over along that, and the answers stand under it, not for choosing.
  const passable = await ask(page, "open", "en");
  await expect(passable.dialog.getByTestId("workflow-skip-closed-why")).toContainText("Release approval");
  await expect(passable.dialog.getByTestId("workflow-skip-way-closed")).toHaveText([/Release\s*Next: Ship the release/u, /Hold\s*Next: Tell the team/u]);
  await expect(passable.dialog.getByRole("radio")).toHaveCount(1);
  await passable.confirm.click();
  await expect(passable.dialog).toHaveCount(0);
  expect(passable.posted).toEqual([{ path: SKIP, body: { revision: 4 } }]);
});

test("[TC-PDWEB-523] a step can be passed over as if it had failed, where a line leaves it for that", async ({ page }) => {
  const { dialog, confirm, posted } = await ask(page, "failed", "en");
  await expect(dialog.getByTestId("workflow-skip-way")).toHaveText([/As if it had succeeded\s*Next: Ship the release/u, /As if it had failed\s*Next: Tell the team/u]);
  await expect(dialog.getByRole("radio").first()).toBeChecked();
  await dialog.getByRole("radio").last().click();
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  expect(posted).toEqual([{ path: SKIP, body: { revision: 4, branch: "failure" } }]);
});

test("[TC-PDWEB-524] a refusal stays in the dialog as a sentence, over the ways there are now", async ({ page }) => {
  let state: { run: Json } | null = null;
  const asked = await ask(page, "free", "ko", () => {
    if (state) state.run = stoppedRun("required", { revision: 5 });
    return refused("SKIP_BRANCH_REQUIRED", { nodeId: "look", branches: ["changed", "nothing"] });
  });
  state = asked.state;
  await asked.confirm.click();
  await expect(asked.dialog.getByRole("alert")).toHaveText(korean.workflows.errors.SKIP_BRANCH_REQUIRED);
  await expect(asked.dialog.getByTestId("workflow-skip-way")).toHaveCount(2);
  await expect(asked.dialog.locator('[role="radio"][aria-checked="true"]')).toHaveCount(0);
  await expect(asked.confirm).toBeDisabled();
  await expect(page.getByText("English from the server")).toHaveCount(0);
  await shot(page, "skip-refused-1440-ko");
});

test("[TC-PDWEB-525] the record of changes says the way of a skip, and the pass and the attempt of a retry", async ({ page }) => {
  const change = (extra: Json): Json => ({ at: "2026-12-16T00:02:00.000Z", byName: "Kim Minji", action: "skip", revision: 5, nodeId: "look", ...extra });
  const words = korean.workflows.runView;
  const dot = "\u00a0· ";
  const said = (text: string, values: Record<string, string>): string => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page, { run: stoppedRun("required", { changes: [change({ branch: "nothing" }), change({ at: "2026-12-16T00:01:00.000Z", revision: 4, action: "retry", attempt: 1, pass: 2 })] }) }, () => ({ status: 200, json: {} }));
  await open(page, "lang=ko");
  await expect(page.getByTestId("workflow-timeline-change-text")).toHaveText([
    [said(words.changes.retry, { name: "Kim Minji", node: "Look for changes" }), said(words.passLabel, { pass: "2" }), said(words.attemptOf, { attempt: "2" })].join(dot),
    said(words.changes.skipTo, { name: "Kim Minji", node: "Look for changes", branch: NAMES_KO[1]! }),
  ]);
  expect(await clipped(page)).toEqual([]);
  await page.getByTestId("workflow-timeline-change").last().scrollIntoViewIfNeeded();
  await shot(page, "changes-390-ko");
});
