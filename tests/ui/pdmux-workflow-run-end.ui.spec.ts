import { type APIRequestContext, type Browser, type Page, devices } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { mockAppearance } from "../helpers/appearance";
import { fetchRoute } from "../helpers/pdmux-route";
import { expectOpenStep, openStepLine } from "../helpers/workflow-step";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";

/**
 * How an ended run's page opens. A run that succeeded leads with what came out of it (the pull
 * request, the issue, the comment) as links, with no line open; a failed or handed-over run opens the line
 * of the step that stopped it, inside a repeat group the inner step, never the clean-up after it; the
 * failure is said at the top and under that line, never in the rows; an issue step's output is words and
 * links; no output box is wider than its card; the AI's decisions are in the page's language and a long
 * question opens on a click or a tap.
 *
 * ⚠ MOCKED: a run that a real coding CLI ended on a real tracker is not something this stack can make.
 * The run is real (it waits at its approval and is cancelled through the API); the browser's reads of it
 * return the ended run, its steps shaped as a real run on a practice repository recorded them
 * (2026-12-15). The page is reached by a link from the workflow's runs, so that the data it opens with is the
 * browser's read too (`openEnded`): which line is open is decided as the page opens, not by a later read.
 *
 * ⚠ EXCLUSIVE: a run starts only with the server-wide `workflowsEnabled` flag on. The test turns it on and
 * puts back what it found.
 */

type Json = Record<string, unknown>;
type Look = { locale: "ko" | "en"; phone: boolean };

const ISSUE = "https://github.com/acme/practice/issues/1";
const PULL = "https://github.com/acme/practice/pull/101";
const COMMENT = `${ISSUE}#issuecomment-5001`;
const HOST = { hostId: "00000000-0000-4000-8000-0000000e0d01", hostLabel: "build-1", backend: "tmux", sessionKey: "$0", sessionName: "work" };
const LONG_QUESTION = `Bash: d=***; ls -la $d; cat $d/issue.md; echo ----; git branch -a; git status --short; git ls-files; echo ----; git ls-files | xargs tail -n +1; ${"ls -la ~/.cache/pdmux-tasks/***/ ".repeat(6)}😀`;
const DECISIONS = [
  { at: "2026-12-15T11:54:00.841Z", by: "ai", kind: "permission", answer: "allow once", reason: "Read-only commands: they list and read the issue folder the task says to start with.", question: LONG_QUESTION, costUsd: 0.018, durationMs: 2499 },
  { at: "2026-12-15T11:54:12.660Z", by: "ai", kind: "permission", answer: "refuse: Do not list the home directory, ~/.cache or the parent pdmux-tasks folder; the task does not need them.", reason: "The command also lists folders outside the task's work folder.", question: "Bash: ls -la ~ ~/.cache", costUsd: 0.028, durationMs: 6649 },
];
const definition = (name: string): Json => ({
  schema: "pdmux.workflow/v1",
  name,
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "ask", type: "approval", name: "Go?", config: { title: "Go on?", options: [{ id: "go", label: "Go" }] }, position: { x: 0, y: 128 } },
    { id: "done", type: "notify", name: "Say it went well", config: { title: "Done" }, position: { x: 0, y: 256 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "ask", when: "success" },
    { id: "e2", from: "ask", to: "done", when: "go" },
  ],
});

/** The ended run's own definition: the nodes its steps name, so each line has its title. */
const SHOWN: Json = {
  schema: "pdmux.workflow/v1",
  name: "Issue to pull request",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "read", type: "issue.get", name: "Read the issue", config: {}, position: { x: 0, y: 120 } },
    { id: "pick", type: "session.pick", name: "Pick a session", config: { want: "idle", program: "claude" }, position: { x: 0, y: 240 } },
    { id: "tries", type: "repeat", name: "Repeat", config: { max: 3 }, position: { x: -16, y: 344 } },
    { id: "work", type: "agent.task", group: "tries", name: "Give the CLI the task", config: { text: "Do the task." }, position: { x: 0, y: 384 } },
    { id: "ship", type: "agent.task", name: "Open the pull request", config: { text: "Push and open a pull request." }, position: { x: 0, y: 560 } },
    { id: "update", type: "issue.update", name: "Update the issue", config: {}, position: { x: 0, y: 680 } },
    { id: "probe", type: "host.exec", name: "Read the build log", config: { command: "cat build.log" }, position: { x: 0, y: 800 } },
    { id: "person", type: "handoff", name: "Ask a person", config: { message: "A person has to look." }, position: { x: 288, y: 560 } },
    { id: "cleanup", type: "cleanup.start", config: { when: "both", timeoutSec: 120 }, position: { x: 320, y: 0 } },
    { id: "note", type: "issue.update", name: "Leave a note", config: {}, position: { x: 320, y: 120 } },
  ],
  edges: [
    { id: "e1", from: "start", to: "read", when: "success" },
    { id: "e2", from: "read", to: "pick", when: "success" },
    { id: "e3", from: "pick", to: "tries", when: "success" },
    { id: "e4", from: "tries", to: "ship", when: "done" },
    { id: "e5", from: "ship", to: "update", when: "success" },
    { id: "e6", from: "update", to: "probe", when: "success" },
    { id: "e7", from: "tries", to: "person", when: "failure" },
    { id: "c1", from: "cleanup", to: "note", when: "success" },
  ],
};

function steps(entries: Array<[string, string, Json | null, Json?]>): Json[] {
  const start = Date.parse("2026-12-15T11:53:00.000Z");
  return entries.map(([nodeId, nodeType, output, extra], index) => {
    const at = new Date(start + index * 7_000).toISOString();
    return {
      id: `mock-${index}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output,
      hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, carriedFromRunId: null, hookNote: null, cleanup: false, pass: 0,
      createdAt: at, startedAt: at, finishedAt: at, ...extra,
    };
  });
}

const READ = { key: "acme/practice#1", url: ISSUE, title: "Add a subtract function to calc.py", body: "calc.py has add() only.", state: "open" };
const ENDS: Record<"succeeded" | "failed" | "handedOver" | "longOutput", Json> = {
  succeeded: {
    status: "succeeded", code: null, message: null, subject: { key: "acme/practice#1", url: ISSUE }, cleanup: { status: "none", deadlineAt: null },
    steps: steps([
      ["start", "trigger.manual", { type: "manual" }],
      ["read", "issue.get", READ],
      ["pick", "session.pick", HOST],
      ["tries", "repeat", { max: 3, pass: 1 }],
      ["work", "agent.task", { outcome: "done", ended: "stop", decisions: DECISIONS, sessionKey: "$0" }, { pass: 1 }],
      ["ship", "agent.task", { outcome: "pushed", value: PULL, ended: "stop", sessionKey: "$0" }],
      ["update", "issue.update", { key: "acme/practice#1", url: ISSUE, added: [], status: null, comment: { id: "5001", url: COMMENT }, removed: [], assignee: null }],
    ]),
  },
  failed: {
    status: "failed", code: "WAIT_TIMEOUT", message: "tries: work: The session did not settle in time (last waiting)", subject: { key: "acme/practice#1", url: ISSUE }, cleanup: { status: "succeeded", deadlineAt: null },
    steps: steps([
      ["start", "trigger.manual", { type: "manual" }],
      ["read", "issue.get", READ],
      ["pick", "session.pick", HOST],
      ["tries", "repeat", { max: 3, pass: 1, nodeId: "work" }, { status: "failed", code: "WAIT_TIMEOUT", message: "work: The session did not settle in time (last waiting)" }],
      ["work", "agent.task", { held: "not-pressed", decisions: DECISIONS, sessionKey: "$0" }, { status: "failed", code: "WAIT_TIMEOUT", message: "The session did not settle in time (last waiting)", pass: 1, hostId: HOST.hostId }],
      ["cleanup", "cleanup.start", { code: "WAIT_TIMEOUT", nodeId: "tries", status: "failed", message: "tries: work: The session did not settle in time (last waiting)" }, { cleanup: true }],
      ["note", "issue.update", { key: "acme/practice#1", url: ISSUE, added: [], comment: { id: "5002", url: `${ISSUE}#issuecomment-5002` } }, { cleanup: true }],
    ]),
  },
  handedOver: {
    status: "handed-over", code: null, message: null, subject: null, cleanup: { status: "none", deadlineAt: null },
    steps: steps([
      ["start", "trigger.manual", { type: "manual" }],
      ["pick", "session.pick", HOST],
      ["work", "agent.task", { held: "not-pressed", ask: { kind: "permission", tool: "Write", text: "~/.cache/pdmux-tasks/***/work-p0-a0.txt", questions: [] }, sessionKey: "$0" }, { branch: "waiting", hostId: HOST.hostId }],
      ["person", "handoff", { from: [{ when: "waiting", nodeId: "work" }], message: "A person has to look." }],
    ]),
  },
  longOutput: {
    status: "succeeded", code: null, message: null, subject: null, cleanup: { status: "none", deadlineAt: null },
    steps: steps([
      ["start", "trigger.manual", { type: "manual" }],
      ["probe", "host.exec", { exitCode: 0, stdout: `${JSON.stringify({ id: "5001", url: COMMENT, paths: Array.from({ length: 12 }, (_, at) => `/srv/build/output/${at}/artifact.tar.gz`) })}\n${"=".repeat(400)}\ndone`, stderr: "" }],
    ]),
  },
};

const SENTENCE = { ko: korean.workflows.runView.codes.WAIT_TIMEOUT, en: english.workflows.runView.codes.WAIT_TIMEOUT };
const words = (locale: "ko" | "en") => (locale === "ko" ? korean : english).workflows.runView;

async function startRun(request: APIRequestContext, workflowId: string): Promise<string> {
  let runId = "";
  await expect
    .poll(async () => {
      const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: { inputs: {} } });
      if (started.status() === 202) runId = ((await started.json()) as { run: { id: string } }).run.id;
      return started.status();
    }, { timeout: 10_000 })
    .toBe(202);
  await expect
    .poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ nodeId: string; status: string }> } }).run.steps.find((step) => step.nodeId === "ask")?.status, { timeout: 20_000 })
    .toBe("waiting");
  return runId;
}

/** A workflow whose run waits at its approval and is then cancelled: the run whose page is opened. */
async function withRun(request: APIRequestContext, body: (workflowId: string, runId: string, real: Json) => Promise<void>): Promise<void> {
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId = "";
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const created = await request.post("/api/workflows", { data: { definition: definition(`run-end-${Date.now().toString(36)}`) } });
    expect(created.status(), await created.text()).toBe(201);
    workflowId = ((await created.json()) as { id: string }).id;
    const runId = await startRun(request, workflowId);
    expect((await request.post(`/api/workflows/runs/${runId}/cancel`, { data: {} })).ok()).toBe(true);
    await expect.poll(async () => ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: { status: string } }).run.status, { timeout: 15_000 }).toBe("cancelled");
    const real = ((await (await request.get(`/api/workflows/runs/${runId}`)).json()) as { run: Json }).run;
    await body(workflowId, runId, real);
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
}

/** Puts `value` into a page's data as SvelteKit sends it (devalue: every value an index into one list), and returns its index. */
function pack(list: unknown[], value: unknown): number {
  if (value === undefined) return -1;
  const at = list.push(value) - 1;
  if (Array.isArray(value)) list[at] = value.map((item) => pack(list, item));
  else if (value !== null && typeof value === "object") list[at] = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pack(list, item)]));
  return at;
}

/** A page on the run whose reads return `end`, in `look`'s language and pointer, showing the ended run. */
async function openEnded(browser: Browser, baseURL: string | undefined, e2eState: string, ids: { workflowId: string; runId: string; real: Json }, end: Json, look: Look) {
  const context = await browser.newContext({ ...(look.phone ? devices["Pixel 7"] : {}), baseURL, storageState: e2eState, viewport: look.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
  await context.addCookies([{ name: "locale", value: look.locale, url: baseURL! }]);
  const page = await context.newPage();
  await mockAppearance(page, { theme: "system", locale: look.locale });
  const shown = { ...ids.real, ...end, definition: SHOWN, finishedAt: "2026-12-15T11:57:27.000Z" };
  await page.route((url) => url.pathname === `/api/workflows/runs/${ids.runId}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({ status: 200, contentType: "application/json", json: { run: shown } });
  });
  await page.route((url) => url.pathname === `/workflows/runs/${ids.runId}/__data.json`, async (route) => {
    const response = await fetchRoute(route);
    const body = (await response.json()) as { nodes: Array<{ type: string; data?: unknown[] } | null> };
    for (const node of body.nodes) {
      const root = node?.type === "data" ? (node.data?.[0] as Record<string, number> | undefined) : undefined;
      if (root && "run" in root) root.run = pack(node!.data!, shown);
    }
    await route.fulfill({ response, json: body });
  });
  await ready(page, `/workflows/${ids.workflowId}?tab=runs`);
  await page.locator(`a[href="/workflows/runs/${ids.runId}"]`).first().click();
  await expect(page.getByTestId("workflow-run-page")).toHaveAttribute("data-status", String(end.status), { timeout: 20_000 });
  return { page, close: () => context.close() };
}

/** Nothing in the open step or the result card reaches past its box, and nothing scrolls sideways. */
async function expectFits(page: Page, label: string): Promise<void> {
  const problems = await page.getByTestId("workflow-run-main").evaluate((main) => {
    const found: string[] = [];
    const cards = main.querySelectorAll("[data-testid='workflow-timeline-open'], [data-testid='workflow-run-result']");
    if (cards.length === 0) found.push("neither an open step nor a result to measure");
    for (const card of cards) {
      const box = card.getBoundingClientRect();
      for (const part of card.querySelectorAll("pre, dd, a, p, li")) {
        const rect = part.getBoundingClientRect();
        if (rect.width > 0 && rect.right > box.right + 0.5) found.push(`${part.tagName.toLowerCase()} "${(part.textContent ?? "").slice(0, 40)}" ends at ${Math.round(rect.right)} past its card's ${Math.round(box.right)}`);
      }
    }
    const scroll = document.querySelector("[data-testid='workflow-run-scroll']");
    if (scroll && scroll.scrollWidth > scroll.clientWidth + 1) found.push(`the run scrolls sideways (${scroll.scrollWidth} > ${scroll.clientWidth})`);
    return found;
  });
  expect(problems, label).toEqual([]);
}

/** Pictures at every width and both schemes the look's pointer has. */
async function pictures(page: Page, name: string, look: Look): Promise<void> {
  for (const width of look.phone ? [390, 320] : [1440, 820]) {
    await page.setViewportSize({ width, height: look.phone ? (width === 320 ? 568 : 844) : 900 });
    for (const scheme of look.locale === "ko" ? (["light", "dark"] as const) : (["light"] as const)) {
      await page.emulateMedia({ colorScheme: scheme });
      await expectFits(page, `${name} ${look.locale} ${width} ${scheme}`);
      await page.screenshot({ path: test.info().outputPath(`${name}-${look.locale}-${scheme}-${width}.png`) });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
}

const LOOKS: Look[] = [
  { locale: "ko", phone: false },
  { locale: "ko", phone: true },
  { locale: "en", phone: false },
  { locale: "en", phone: true },
];

test("[TC-PDWEB-384] an ended run opens on what came out of it, or on the step that stopped it", { tag: "@exclusive" }, async ({ browser, baseURL, e2eState, request }) => {
  test.setTimeout(600_000);
  await withRun(request, async (workflowId, runId, real) => {
    for (const look of LOOKS) {
      const copy = words(look.locale);
      // Succeeded: the result card comes first, above the timeline, each thing a link with its name; no line is open.
      const won = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.succeeded, look);
      const result = won.page.getByTestId("workflow-run-result");
      await expect(result).toBeVisible();
      const order = await won.page.getByTestId("workflow-run-main").evaluate((main) => [...main.querySelectorAll("[data-testid='workflow-run-result'], [data-testid='workflow-run-timeline']")].map((card) => card.getAttribute("data-testid")));
      expect(order).toEqual(["workflow-run-result", "workflow-run-timeline"]);
      await expect(won.page.getByTestId("workflow-timeline-entry")).toHaveCount(7);
      await expect(won.page.getByTestId("workflow-timeline-open")).toHaveCount(0);
      const links = won.page.getByTestId("workflow-run-result-link");
      expect(await links.evaluateAll((items) => items.map((item) => [item.getAttribute("data-kind"), item.querySelector("a")?.getAttribute("href"), item.querySelector("a")?.textContent?.trim()]))).toEqual([
        ["pull", PULL, "acme/practice#101"],
        ["issue", ISSUE, `acme/practice#1 ${READ.title}`],
        ["comment", COMMENT, copy.end.comment],
      ]);
      if (look.phone) for (const box of await links.locator("a").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(44);
      await openStepLine(won.page, "update");
      await pictures(won.page, "succeeded", look);
      await won.close();

      // Failed inside a repeat: the inner step, with its reason and the way back to its session; the clean-up is not it.
      const lost = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.failed, look);
      await expectOpenStep(lost.page, "work");
      await expect(lost.page.getByTestId("workflow-run-to-stop")).toBeVisible();
      await expect(lost.page.getByTestId("workflow-step-message")).toHaveText(new RegExp(`^${SENTENCE[look.locale].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      await expect(lost.page.getByTestId("workflow-run-result")).toHaveCount(0);
      await pictures(lost.page, "failed", look);
      await lost.close();

      // Handed over: the step whose edge led there, with why it went to a person; its session offered once.
      const handed = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.handedOver, look);
      await expect(handed.page.getByTestId("workflow-run-handoff")).toBeVisible();
      await expectOpenStep(handed.page, "work");
      await expect(handed.page.getByTestId("workflow-step-held")).toHaveText(copy.task.held["not-pressed"]);
      await pictures(handed.page, "handed-over", look);
      await handed.close();
    }
  });
});

test("[TC-PDWEB-385] an issue step's output is words and links, and no output box is wider than its card", { tag: "@exclusive" }, async ({ browser, baseURL, e2eState, request }) => {
  test.setTimeout(300_000);
  await withRun(request, async (workflowId, runId, real) => {
    for (const look of LOOKS.filter((entry) => entry.locale === "ko" || entry.phone)) {
      const copy = words(look.locale);
      const won = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.succeeded, look);
      const update = await openStepLine(won.page, "update");
      await expect(won.page.getByTestId("workflow-step-comment-link")).toHaveAttribute("href", COMMENT);
      await expect(won.page.getByTestId("workflow-step-comment-link")).toHaveText(copy.end.comment);
      await expect(won.page.getByTestId("workflow-step-issue-link")).toHaveAttribute("href", ISSUE);
      await expect(update).not.toContainText('{"id"');
      await won.close();

      const long = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.longOutput, look);
      await openStepLine(long.page, "probe");
      await expect(long.page.getByTestId("workflow-step-output-block").first()).toBeVisible();
      await pictures(long.page, "long-output", look);
      await long.close();
    }
  });
});

test("[TC-PDWEB-386] decisions are in the page's language, a long question opens, and the failure is said once", { tag: "@exclusive" }, async ({ browser, baseURL, e2eState, request }) => {
  test.setTimeout(300_000);
  await withRun(request, async (workflowId, runId, real) => {
    for (const look of LOOKS) {
      const copy = words(look.locale);
      const lost = await openEnded(browser, baseURL, e2eState, { workflowId, runId, real }, ENDS.failed, look);
      const page = lost.page;
      // At the top, and first under the open line of the step itself: not in the repeat's row, not in the step's row.
      const said = async (): Promise<number> => (await page.getByTestId("workflow-run-main").innerText()).split(SENTENCE[look.locale]).length - 1;
      const detail = await expectOpenStep(page, "work");
      await expect(page.getByTestId("workflow-run-message")).toContainText(SENTENCE[look.locale]);
      await expect(detail.getByTestId("workflow-step-message")).toContainText(SENTENCE[look.locale]);
      expect(await said()).toBe(2);
      // With its line closed, once: the line then says the reason short.
      await page.locator('[data-testid="workflow-timeline-entry"][data-node-id="work"]').click();
      await expect(page.getByTestId("workflow-timeline-open")).toHaveCount(0);
      expect(await said()).toBe(1);
      const row = (nodeId: string) => page.locator(`[data-testid="workflow-timeline-entry"][data-node-id="${nodeId}"]`);
      await expect(row("tries")).toContainText(copy.end.stoppedAt.replace("{step}", "Give the CLI the task"));
      await expect(row("tries")).toHaveAttribute("data-status", "failed");
      await expect(row("work")).toHaveAttribute("data-status", "failed");
      await expect(row("work")).toContainText(SENTENCE[look.locale].split(/(?<=[.])\s/u)[0]!);
      await openStepLine(page, "work");

      // The act in the page's language, the AI's own words as they are.
      const answers = await page.getByTestId("workflow-timeline-decision-answer").allInnerTexts();
      expect(answers).toEqual([copy.end.acts.allowOnce, `${copy.end.acts.refuse}: Do not list the home directory, ~/.cache or the parent pdmux-tasks folder; the task does not need them.`]);

      // A long question is one line until a click or a tap opens it whole.
      const question = page.getByTestId("workflow-timeline-decision-question").first();
      await question.scrollIntoViewIfNeeded();
      const closed = await question.boundingBox();
      await expect(question).toHaveAttribute("aria-expanded", "false");
      if (look.phone) await question.tap();
      else await question.click();
      await expect(question).toHaveAttribute("aria-expanded", "true");
      const open = await question.boundingBox();
      expect(open!.height, "the opened question shows more than one line").toBeGreaterThan(closed!.height * 2);
      await expectFits(page, `decisions ${look.locale} ${look.phone ? "phone" : "desktop"}`);
      await page.screenshot({ path: test.info().outputPath(`question-open-${look.locale}-${look.phone ? 390 : 1440}.png`) });
      await lost.close();
    }
  });
});
