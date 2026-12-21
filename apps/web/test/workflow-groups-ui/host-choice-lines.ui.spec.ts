import { applyRunEdit, parseWorkflow, traceWorkflow, WORKFLOW_SCHEMA, type RunEdit, type WorkflowDefinition } from "@pdmux/core";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";
import { HOST, WORDS, type Lang } from "./node-panel.fixture";

/** A judge that chooses among the hosts of a look: what a trace says of its choices, and what the page of a run does with its lines when it changes over. */

const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;
const sheetOf = (lang: Lang) => WORDS[lang].sheet as Record<string, string>;
const LOOK = "Look at which hosts are free";
const PICK = "Take a session on one of them";
const TELL = "Say that nothing is done today";
const ANSWERS = [{ id: "yes", label: "Go", description: "It is ready" }, { id: "no", label: "Wait", description: "Something is missing" }];
const at = "2026-12-16T03:00:00Z";
type Line = [from: string, to: string, when: string];

function flow(judge: Record<string, unknown>, lines: Line[]): WorkflowDefinition {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Ship", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} }, { id: "gate", type: "approval", name: "Go?", config: { title: "Go?", options: [{ id: "go", label: "Go" }] } },
      { id: "look", type: "session.look", name: LOOK, config: { pick: "pick" } }, { id: "judge", type: "agent.judge", name: "Ask the AI", config: { hostId: HOST, prompt: "Which one?", ...judge } },
      { id: "pick", type: "session.pick", name: PICK, config: { want: "shell" } }, { id: "tell", type: "notify", name: TELL, config: { title: "Not today" } },
    ].map((node, index) => ({ position: { x: 0, y: index * 120 }, ...node })),
    edges: ([["start", "gate", "success"], ["gate", "look", "go"], ["look", "pick", "clear"], ["look", "judge", "unclear"], ["pick", "tell", "failure"], ...lines] as Line[]).map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}
const step = (nodeId: string, nodeType: string, status: string) => ({
  id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
  started: true, createdAt: at, startedAt: at, finishedAt: status === "succeeded" ? at : null,
});

interface Served { definition: WorkflowDefinition; sent: unknown[] }
/** The page of a run that waits at its gate. The server's half is the engine's own function, so what it would refuse is refused here. */
async function openRun(page: Page, lang: Lang, definition: WorkflowDefinition): Promise<Served> {
  const state: Served = { definition, sent: [] };
  let revision = 4;
  const run = () => ({
    id: "run-1", workflowId: "w1", workflowName: "Ship", version: 3, revision, status: "needs-attention", trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", startedByName: "Owner",
    createdAt: at, startedAt: at, finishedAt: null, inputs: {}, steps: [step("start", "trigger.manual", "succeeded"), step("gate", "approval", "waiting")], definition: state.definition, changes: [], held: false,
  });
  await page.unrouteAll();
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: run(), definition, programs: [], connections: [], hosts: [{ id: HOST, label: "build-agent-07.example.test", tags: [] }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path === "/api/workflows") return route.fulfill({ json: { workflows: [] } });
    if (path === "/api/workflows/runs/run-1/edits") {
      const { revision: _seen, ...edit } = route.request().postDataJSON() as RunEdit & { revision: number };
      state.sent.push(edit);
      const made = applyRunEdit(state.definition, edit, new Set(["start", "gate"]));
      if (!made.ok) return route.fulfill({ status: 400, json: { error: { code: made.code, message: made.message } } });
      revision += 1;
      state.definition = made.definition;
      return route.fulfill({ json: { run: run(), nodeId: made.nodeId } });
    }
    return route.fulfill({ json: { run: run() } });
  });
  await page.goto(`/?part=run-page&lang=${lang}`);
  await page.locator('.svelte-flow__node[data-id="judge"]').click();
  await page.getByTestId("workflow-step-edit").click();
  await expect(page.getByTestId("workflow-node-panel")).toBeVisible();
  return state;
}
const panel = (page: Page): Locator => page.getByTestId("workflow-node-panel");
const from = (page: Page): Locator => panel(page).getByTestId("workflow-answers-from");
async function choose(page: Page, index: number): Promise<void> {
  await from(page).click();
  await page.getByRole("option").nth(index).click();
}
const leaving = ({ definition }: Served): unknown[] => definition.edges.filter((edge) => edge.from === "judge").map((edge) => [edge.to, edge.when]);

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test.describe(`${size.name} ${lang}`, () => {
      const touch = size.width < 900;
      test.use({ viewport: { width: size.width, height: size.height }, hasTouch: touch, isMobile: touch });
      const sheet = sheetOf(lang);

      test("[TC-PDAUTO-644] a judge ahead in a run changes over to the hosts of a look, and is saved with its line", async ({ page }) => {
        const served = await openRun(page, lang, flow({ choices: ANSWERS }, [["judge", "pick", "yes"], ["judge", "pick", "no"]]));
        await choose(page, 1);
        await expect(from(page)).toHaveText(sheet.answersLook!.replace("{step}", LOOK));
        await expect(panel(page).getByTestId("workflow-node-panel-problems")).toHaveCount(0);
        await expect(panel(page).getByTestId("workflow-answers-one-way")).toHaveCount(0);
        await from(page).scrollIntoViewIfNeeded();
        await shot(page, `run-judge-hosts-${size.name}-${lang}`);
        await page.getByTestId("workflow-node-panel-apply").click();
        await expect(panel(page)).toHaveCount(0);
        // One request with the step's settings, and nothing about a line in it.
        expect(served.sent).toEqual([{ action: "update", nodeId: "judge", node: { type: "agent.judge", name: "Ask the AI", config: { hostId: HOST, prompt: "Which one?", choicesFrom: "look" } } }]);
        expect(leaving(served)).toEqual([["pick", "decided"]]);
      });

      test("[TC-PDAUTO-644] back to answers the page says that every one of them goes the same way", async ({ page }) => {
        const served = await openRun(page, lang, flow({ choicesFrom: "look" }, [["judge", "pick", "decided"]]));
        await choose(page, 0);
        await expect(panel(page).getByTestId("workflow-answers-one-way")).toHaveText(sheet.answersOneWay!);
        // A new answer says nothing of itself yet: that is asked for, and nothing about a line.
        const when = panel(page).getByRole("textbox", { name: sheet.choiceDescription!, exact: true });
        await expect(when).toHaveCount(2);
        for (const [index, text] of ["It is ready", "Something is missing"].entries()) await when.nth(index).fill(text);
        await expect(panel(page).getByTestId("workflow-field-problem")).toHaveCount(0);
        await expect(panel(page).getByTestId("workflow-node-panel-problems")).toHaveCount(0);
        expect(await clipped(page, "[data-testid='workflow-node-panel']")).toEqual([]);
        await from(page).scrollIntoViewIfNeeded();
        await shot(page, `run-judge-answers-${size.name}-${lang}`);
        await page.getByTestId("workflow-node-panel-apply").click();
        await expect(panel(page)).toHaveCount(0);
        expect(leaving(served)).toEqual([["pick", "yes"], ["pick", "no"]]);
      });

      test("[TC-PDAUTO-644] a line that cannot follow is named with its answer and its step, and nothing can be sent", async ({ page }) => {
        const served = await openRun(page, lang, flow({ choices: ANSWERS }, [["judge", "pick", "yes"], ["judge", "tell", "no"]]));
        await choose(page, 1);
        // At the field that was changed, where it is in sight on a phone too, and once.
        const left = panel(page).getByText(sheet.lineHangsRun!.replace("{when}", "Wait").replace("{step}", TELL), { exact: true });
        await expect(left).toHaveCount(1);
        await expect(left).toBeInViewport({ ratio: 1 });
        await expect(page.getByTestId("workflow-node-panel-apply")).toBeDisabled();
        expect(await clipped(page, "[data-testid='workflow-node-panel']")).toEqual([]);
        await shot(page, `run-judge-line-left-${size.name}-${lang}`);
        await choose(page, 0);
        await expect(left).toHaveCount(0);
        expect(served.sent).toEqual([]);
      });

      test("[TC-PDWEB-556] a trace says where the judge's choices come from in the reader's language, with the look's name", async ({ page }) => {
        const definition = flow({ choicesFrom: "look" }, [["judge", "pick", "decided"]]);
        await page.route("**/api/**", (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api/test/trace") return route.fulfill({ json: definition });
          if (path.endsWith("/trace")) return route.fulfill({ json: { trace: traceWorkflow({ definition, given: [{ nodeId: "gate", branch: "go" }, { nodeId: "look", branch: "unclear" }] }) } });
          return route.fulfill({ json: { runs: [] } });
        });
        await page.goto(`/?part=trace&lang=${lang}`);
        await page.getByTestId("workflow-trace-run-button").click();
        const visit = page.getByTestId("workflow-trace-visit").filter({ hasText: "Ask the AI" });
        const words = (WORDS[lang].trace as { placeholderText: Record<string, string> }).placeholderText.HOSTS_FROM_LOOK!;
        const choices = visit.locator("[data-kind='placeholder']").filter({ hasText: LOOK });
        await expect(choices).toHaveText(words.replace("{name}", LOOK));
        await expect(page.getByTestId("workflow-trace-panel")).not.toContainText("finds: a trace");
        await choices.scrollIntoViewIfNeeded();
        expect(await clipped(page)).toEqual([]);
        await shot(page, `trace-judge-hosts-${size.name}-${lang}`);
      });
    });
  }
}
