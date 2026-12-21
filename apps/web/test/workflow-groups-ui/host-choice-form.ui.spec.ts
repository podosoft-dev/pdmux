import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { HOST, openIn, WORDS } from "./node-panel.fixture";

/** The editor's settings of a run that chooses its host: the look, a judge that answers with one of its hosts, and the pick that tries it first. */

const position = { x: 0, y: 0 };
const LONG = "the-step-that-chooses-a-host-for-the-customer-portal-team-without-a-space-anywhere 🧭";
const answers = [{ id: "yes", label: "Go", description: "Fine" }, { id: "no", label: "Wait", description: "Not fine" }];
type Configs = { look?: Record<string, unknown>; judge?: Record<string, unknown>; pick?: Record<string, unknown>; name?: string };

/** start -> early -> look -> score -> judge -> pick, a pick beside them, and a line from the judge to each of its answers' steps. */
function workflow({ look = { pick: "pick" }, judge = { hostId: HOST, prompt: "Ready?", choices: answers, votes: 3, undecided: "no" }, pick = { want: "shell", program: "claude" }, name }: Configs = {}): WorkflowDefinition {
  const named = (text: string) => (name ? { name: `${text} ${name}` } : { name: text });
  const hosts = judge.choicesFrom !== undefined;
  return {
    schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position }, { id: "early", type: "session.pick", config: { want: "idle" }, position, ...named("Early pick") },
      { id: "look", type: "session.look", config: look, position, ...named("See the hosts") }, { id: "score", type: "host.exec", config: { hostId: HOST, command: "sh" }, position, ...named("Score them") },
      { id: "judge", type: "agent.judge", config: judge, position, ...named("Ask the AI") }, { id: "pick", type: "session.pick", config: pick, position, ...named("Take a session") },
      { id: "other", type: "session.pick", config: { want: "shell" }, position, ...named("Other pick") }, ...(hosts ? [] : [{ id: "tell", type: "notify", config: { title: "No" }, position, ...named("Say no") }]),
    ],
    edges: [
      { id: "e1", from: "start", to: "early", when: "success" }, { id: "e2", from: "early", to: "look", when: "success" }, { id: "e3", from: "look", to: "score", when: "unclear" },
      { id: "e4", from: "score", to: "judge", when: "success" }, { id: "e5", from: "look", to: "pick", when: "clear" }, { id: "e6", from: "start", to: "other", when: "success" },
      ...(hosts ? [{ id: "e7", from: "judge", to: "pick", when: "decided" }] : [{ id: "e7", from: "judge", to: "pick", when: "yes" }, { id: "e8", from: "judge", to: "tell", when: "no" }]),
    ],
  };
}

interface Editor { draft: WorkflowDefinition; dirty: boolean; commit(definition: WorkflowDefinition): void }
const draft = (page: Page): Promise<WorkflowDefinition> => page.evaluate(() => JSON.parse(JSON.stringify((window as unknown as { workflowEditor: Editor }).workflowEditor.draft)) as WorkflowDefinition);
const dirty = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as { workflowEditor: Editor }).workflowEditor.dirty);
const config = async (page: Page, id: string) => (await draft(page)).nodes.find((node) => node.id === id)!.config;
/** What the API stores of the draft, and the panel opened on it again. */
async function saveAndOpen(page: Page, id: string, look = "lang=en"): Promise<Locator> {
  const saved = parseWorkflow(await draft(page));
  if (!saved.ok) throw new Error(JSON.stringify(saved.issues));
  return openIn(page, saved.definition, id, look);
}
const field = (panel: Locator, name: string): Locator => panel.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
const reason = (panel: Locator, name: string): Locator => panel.locator(`[data-testid="workflow-unclear-reason"][data-reason="${name}"]`);
const sheet = WORDS.en.sheet as unknown as Record<string, string> & { pickRefused: Record<string, string>; lookRefused: Record<string, string> };

test.describe("choosing a program and a session on a phone", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("[TC-PDWEB-568] shows the pick and host with finger-sized rows and program search", async ({ page }) => {
    const definition: WorkflowDefinition = {
      schema: WORKFLOW_SCHEMA, name: "Launch", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position },
        { id: "p12", name: "Build shell", type: "session.pick", config: { want: "shell", hostIds: [HOST] }, position },
        { id: "run", type: "agent.start", config: { program: "claude", session: "p12" }, position },
      ],
      edges: [{ id: "a", from: "start", to: "p12", when: "success" }, { id: "b", from: "p12", to: "run", when: "success" }],
    };
    expect(parseWorkflow(definition).ok).toBe(true);
    const panel = await openIn(page, definition, "run");
    const trigger = field(panel, "session").getByTestId("workflow-field-select");
    const label = "Build shell · build-agent-07.example.test";
    await expect(trigger).toHaveText(label);
    await trigger.click();
    const rows = page.getByRole("option");
    await expect(rows).toHaveCount(2);
    await expect(rows.last()).toHaveText(label);
    await expect.poll(() => rows.evaluateAll((items) => Math.min(...items.map((row) => row.getBoundingClientRect().height)))).toBeGreaterThanOrEqual(44);
    expect(await clipped(page, '[role="listbox"]')).toEqual([]);
    await shot(page, "session-choices-390");
    await page.keyboard.press("Escape");
    await panel.getByTestId("workflow-field-program").click();
    const search = page.getByTestId("workflow-program-search");
    await expect(search).toBeVisible();
    await expect.poll(() => search.evaluate((input) => input.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await shot(page, "program-choices-390");
  });
});

test("[TC-PDWEB-549] a look names a pick after it; the ones it cannot name are in the list with the reason, and cannot be chosen", async ({ page }) => {
  const panel = await openIn(page, workflow({ look: {} }), "look");
  const steps = field(panel, "pick").getByTestId("workflow-field-steps");
  await expect(steps).toHaveText(sheet.pickChoose!);
  await steps.click();
  const options = page.getByRole("option");
  await expect(options).toHaveText(["Take a session", `Early pick ${sheet.pickRefused.before}`, `Other pick ${sheet.pickRefused.apart}`].map((text) => new RegExp(`^\\s*${text.replace(/ (It|No)/, "\\s*$1")}\\s*$`)));
  expect(await options.evaluateAll((all) => all.map((one) => one.getAttribute("aria-disabled") === "true"))).toEqual([false, true, true]);
  // A press on one of those changes nothing.
  await options.nth(1).click({ force: true });
  expect(await config(page, "look")).toEqual({});
  await options.nth(0).click();
  await expect(steps).toHaveText("Take a session");
  expect(await config(page, "look")).toEqual({ pick: "pick" });
  await expect(field((await saveAndOpen(page, "look")), "pick").getByTestId("workflow-field-steps")).toHaveText("Take a session");
});

test("[TC-PDWEB-549] a workflow with no pick says so in the list, and a judge with no look too", async ({ page }) => {
  const base = workflow({ look: {} });
  const left = (gone: string[]) => ({ ...base, nodes: base.nodes.filter((node) => !gone.includes(node.id)), edges: base.edges.filter((edge) => !gone.includes(edge.from) && !gone.includes(edge.to)) });
  let panel = await openIn(page, left(["early", "pick", "other"]), "look");
  await field(panel, "pick").getByTestId("workflow-field-steps").click();
  await expect(page.getByRole("option")).toContainText([sheet.pickNoneWhy!]);
  await page.keyboard.press("Escape");
  panel = await openIn(page, left(["look"]), "judge");
  await field(panel, "choicesFrom").getByTestId("workflow-answers-from").click();
  await expect(page.getByRole("option")).toContainText([sheet.answersHere!, sheet.lookNoneWhy!]);
});

test("[TC-PDWEB-549] each reason is switched by itself; none is a choice that is said, saved and opened again", async ({ page }) => {
  let panel = await openIn(page, workflow({ look: { pick: "pick", closePct: 5 } }), "look");
  for (const name of ["unknown", "close", "busy"]) await expect(reason(panel, name)).toBeChecked();
  await reason(panel, "busy").click();
  expect(await config(page, "look")).toEqual({ pick: "pick", closePct: 5, unclearWhen: ["unknown", "close"] });
  // How near is close goes with it.
  await reason(panel, "close").click();
  await expect(field(panel, "closePct")).toHaveCount(0);
  await expect(panel.getByTestId("workflow-unclear-never")).toHaveCount(0);
  await reason(panel, "unknown").click();
  await expect(panel.getByTestId("workflow-unclear-never")).toHaveText(sheet.unclearNever!);
  expect(await config(page, "look")).toEqual({ pick: "pick", unclearWhen: [] });
  panel = await saveAndOpen(page, "look");
  for (const name of ["unknown", "close", "busy"]) await expect(reason(panel, name)).not.toBeChecked();
  await expect(panel.getByTestId("workflow-unclear-never")).toBeVisible();
  for (const name of ["busy", "unknown", "close"]) await reason(panel, name).click();
  expect(await config(page, "look")).toEqual({ pick: "pick" });
  await expect(field(panel, "closePct")).toBeVisible();
});

test("[TC-PDWEB-549] a pick that names no program is said where the look can never be clear for it", async ({ page }) => {
  const panel = await openIn(page, workflow({ pick: { want: "shell" } }), "look");
  await expect(panel.getByTestId("workflow-unclear-always")).toHaveText(sheet.unclearAlways!);
  await reason(panel, "unknown").click();
  await expect(panel.getByTestId("workflow-unclear-always")).toHaveCount(0);
});

test("[TC-PDWEB-549] a judge changes over to a look's hosts and back before a save, with its answers, its votes and its lines", async ({ page }) => {
  const before = workflow();
  let panel = await openIn(page, before, "judge");
  const from = () => field(panel, "choicesFrom").getByTestId("workflow-answers-from");
  const choose = async (index: number) => { await from().click(); await page.getByRole("option").nth(index).click(); };
  await expect(from()).toHaveText(sheet.answersHere!);
  await choose(1);
  await expect(from()).toHaveText(sheet.answersLook!.replace("{step}", "See the hosts"));
  for (const name of ["choices", "votes", "undecided"]) await expect(field(panel, name)).toHaveCount(0);
  expect(await config(page, "judge")).toEqual({ hostId: HOST, prompt: "Ready?", choicesFrom: "look" });
  expect((await draft(page)).edges.filter((edge) => edge.from === "judge").map((edge) => [edge.to, edge.when])).toEqual([["pick", "decided"], ["tell", "no"]]);
  // The line that has nowhere to hang is named, with the answer it hung on and the step it leads to.
  await expect(panel.getByTestId("workflow-node-panel-problems")).toHaveText(sheet.lineHangs!.replace("{when}", "Wait").replace("{step}", "Say no"));
  await choose(0);
  await expect(panel.getByTestId("workflow-node-panel-problems")).toHaveCount(0);
  await expect(field(panel, "choices").getByTestId("workflow-choice-label").nth(0)).toHaveValue("Go");
  expect(await draft(page)).toEqual(before);
  expect(await dirty(page)).toBe(false);

  // Without that line it is saved, and still the hosts of the look when it is opened again.
  const alone = { ...before, nodes: before.nodes.filter((node) => node.id !== "tell"), edges: before.edges.filter((edge) => edge.id !== "e8") };
  panel = await openIn(page, alone, "judge");
  await choose(1);
  panel = await saveAndOpen(page, "judge");
  await expect(from()).toHaveText(sheet.answersLook!.replace("{step}", "See the hosts"));
  expect(await config(page, "judge")).toEqual({ hostId: HOST, prompt: "Ready?", choicesFrom: "look" });
});

test("[TC-PDWEB-549] the hosts to try first take what a step before said with one press, and text of the author's own", async ({ page }) => {
  let panel = await openIn(page, workflow({ judge: { hostId: HOST, prompt: "Which one?", choicesFrom: "look" } }), "pick");
  const prefer = () => field(panel, "prefer").getByTestId("workflow-field-input");
  const sources = panel.getByTestId("workflow-prefer-source");
  await expect(sources).toHaveText([sheet.preferPrinted!.replace("{step}", "Score them"), sheet.preferChosen!.replace("{step}", "Ask the AI")]);
  await prefer().fill("builder-1");
  await sources.nth(1).click();
  await expect(prefer()).toHaveValue("builder-1\n{{ nodes.judge.output.hostId }}");
  await expect(sources).toHaveCount(1);
  panel = await saveAndOpen(page, "pick");
  await expect(prefer()).toHaveValue("builder-1\n{{ nodes.judge.output.hostId }}");
  // The pick before both has neither.
  panel = await openIn(page, workflow({ judge: { hostId: HOST, prompt: "Which one?", choicesFrom: "look" } }), "early");
  await expect(panel.getByTestId("workflow-prefer-source")).toHaveCount(0);
});

for (const [width, height, touch] of [[1440, 1000, false], [768, 1024, true], [390, 844, true], [320, 568, true]] as const) {
  test(`[TC-PDWEB-549] nothing of it is cut at ${width}px with the longest names, and a finger finds 44px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const page = await context.newPage();
    test.setTimeout(120_000);
    for (const lang of ["en", "ko"] as const) {
      for (const dark of lang === "ko" ? ["", "&dark"] : [""]) {
        const look = `lang=${lang}${dark}`;
        const name = (part: string) => `form-${part}-${width}-${lang}${dark ? "-dark" : ""}`;
        let panel = await openIn(page, workflow({ name: LONG, look: { pick: "early", unclearWhen: ["unknown", "close"] }, pick: { want: "shell" } }), "look", look);
        expect(await clipped(page), name("look")).toEqual([]);
        await shot(page, name("look"));
        if (touch) {
          expect((await field(panel, "pick").getByTestId("workflow-field-steps").boundingBox())!.height).toBeGreaterThanOrEqual(44);
          for (const label of await field(panel, "unclearWhen").locator("label").all()) if (await label.getByRole("checkbox").count()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        await field(panel, "pick").getByTestId("workflow-field-steps").click();
        await expect(page.getByRole("option")).toHaveCount(3);
        expect(await clipped(page, "body"), name("look-list")).toEqual([]);
        await shot(page, name("look-list"));
        await page.keyboard.press("Escape");

        panel = await openIn(page, workflow({ name: LONG }), "judge", look);
        await field(panel, "choicesFrom").getByTestId("workflow-answers-from").click();
        await page.getByRole("option").nth(1).click();
        await expect(panel.getByTestId("workflow-node-panel-problems")).toBeVisible();
        expect(await clipped(page), name("judge")).toEqual([]);
        await shot(page, name("judge"));

        panel = await openIn(page, workflow({ name: LONG, judge: { hostId: HOST, prompt: "Which one?", choicesFrom: "look" } }), "pick", look);
        await field(panel, "prefer").scrollIntoViewIfNeeded();
        for (const source of await panel.getByTestId("workflow-prefer-source").all()) if (touch) expect((await source.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect(await clipped(page), name("pick")).toEqual([]);
        await shot(page, name("pick"));
      }
    }
    await context.close();
  });
}
