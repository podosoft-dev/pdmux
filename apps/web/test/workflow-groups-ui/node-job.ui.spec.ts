import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/** An `agent.run` that goes on with an earlier one's conversation, and a command that runs as a job of its host: in the editor, and on the page of a run. */

type Json = Record<string, unknown>;
const catalogue = (lang: string) => (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { workflows: Record<string, never> }).workflows as unknown as {
  sheet: { resume: Record<string, string>; unset: string; detachedCleanup: string };
  runView: { agentRun: Record<string, string>; commandJob: Record<string, string>; codes: Record<string, string>; waitingFor: Record<string, string>; rows: Record<string, string>; cost: { problems: Record<string, string> } };
};
const WORDS = { en: catalogue("en"), ko: catalogue("ko") } as const;
const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "768", width: 768, height: 1024 }, { name: "390", width: 390, height: 844 }, { name: "320", width: 320, height: 568 }] as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const HOST_NAME = "build-agent-07.example.test";
const position = { x: 0, y: 0 };
const claude = (id: string, name: string, config: Json): Json => ({ id, type: "agent.run", name, config: { prompt: "Go on with the migration", timeLimitMinutes: 60, ...config }, position });
const command = (id: string, config: Json = {}, name?: string): Json => ({ id, type: "host.exec", ...(name ? { name } : {}), config: { hostId: HOST, command: "import.sh", ...config }, position });
const PLAN = "Plan the migration of the customer portal in every region";
const definition = {
  schema: "pdmux.workflow/v1", name: "Migrate", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position }, claude("plan", PLAN, { hostId: HOST, cwd: "~/portal", permissionMode: "plan" }), command("check", {}, "Check the plan"),
    claude("look", "Look into what failed", { hostId: HOST }),
    { id: "ask", type: "approval", name: "Go on?", config: { title: "Go on?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }, position },
    claude("apply", "Apply it", { hostId: HOST, cwd: "~/portal" }), claude("goon", "Finish it", { resume: "plan" }),
    command("import", { detached: true, timeLimitMinutes: 180 }, "Import the customers' records"), claude("tell", "Write the summary", { hostId: HOST }),
    { id: "end", type: "cleanup.start", config: { when: "both" }, position }, command("tidy"),
  ].map((node, index) => ({ ...node, position: { x: 0, y: index * 140 } })),
  edges: [["start", "plan"], ["plan", "check"], ["check", "ask"], ["check", "look", "failure"], ["look", "ask"], ["ask", "apply", "yes"], ["apply", "goon"], ["goon", "import"], ["import", "tell"], ["end", "tidy"]].map(([from, to, when = "success"], index) => ({ id: `e${index}`, from, to, when })),
};

async function panel(page: Page, nodeId: string, look = "lang=en", given: Json = definition): Promise<void> {
  await page.unrouteAll();
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname === "/api/test/node-hints") return route.fulfill({ json: { definition: given, nodeId, programs: [], connections: [], hosts: [{ id: HOST, label: HOST_NAME, tags: [], os: "linux" }], enabledAt: "2026-12-01T00:00:00.000Z" } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=node-hints&${look}`);
  await page.getByTestId("workflow-node-panel").waitFor();
}
const field = (page: Page, name: string) => page.locator(`[data-testid="workflow-field"][data-field="${name}"]`);
const draft = async (page: Page): Promise<Json> => JSON.parse((await page.getByTestId("draft").textContent())!) as Json;
async function dark(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  // The boxes change colour over a moment: a picture before that shows neither theme.
  await page.waitForTimeout(300);
  await shot(page, name);
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

const at = "2026-12-19T01:00:00.000Z";
const step = (nodeId: string, nodeType: string, over: Json = {}): Json => ({
  id: `s-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: "success", code: null, message: null, output: null, hostId: HOST, waitingFor: null, deadlineAt: null, decision: null,
  started: true, carriedFromRunId: null, cleanup: false, pass: 0, createdAt: at, firstStartedAt: at, startedAt: at, finishedAt: "2026-12-19T01:09:00.000Z", ...over,
});
const GONE_ON = { answer: "All nine regions are migrated.", answerCut: false, turns: 12, conversationId: "00000000-0000-4000-8000-000000000003", cwd: "/home/me/portal", costUsd: 0.42, totalCostUsd: 1.61, exitCode: 0 };
const before = [step("start", "trigger.manual"), step("plan", "agent.run", { output: { ...GONE_ON, answer: "Nine regions, one after the other.", costUsd: 1.19, totalCostUsd: undefined } }), step("goon", "agent.run", { output: GONE_ON })];
const JOB = { id: "00000000-0000-4000-8000-0000000000aa", command: "import.sh", deadlineAt: "2026-12-19T04:00:00.000Z" };
const atWork = (output: Json): Json => step("import", "host.exec", { status: "waiting", branch: null, waitingFor: "job", finishedAt: null, output });
const inLine = (output: Json | null): Json => step("import", "host.exec", { status: "queued", branch: null, waitingFor: "slot", startedAt: null, firstStartedAt: null, finishedAt: null, output });
const unsure = (output: Json): Json => step("import", "host.exec", { status: "needs-attention", branch: null, code: "EXEC_STOP_UNCONFIRMED", message: "English from the server", finishedAt: null, output });
/** The shapes `workflow-job-states.test.ts` reads from the server itself. */
const RUNS = {
  late: { run: { status: "failed", code: "STEP_FAILED", finishedAt: "2026-12-19T04:09:00.000Z" }, step: step("import", "host.exec", { status: "failed", branch: "failure", code: "EXEC_TIMEOUT", message: "English from the server", finishedAt: "2026-12-19T04:09:00.000Z", output: { exitCode: 143, timedOut: true, truncated: false, stdout: "7 of 9 regions imported", stderr: "" } }) },
  place: { run: { status: "running" }, step: inLine(null) },
  full: { run: { status: "running" }, step: inLine({ heldFor: "full" }) },
  earlier: { run: { status: "running" }, step: inLine({ heldFor: "earlier" }) },
  under: { run: { status: "running" }, step: atWork({ job: { ...JOB, seen: true, again: false, startedAt: at } }) },
  sent: { run: { status: "running" }, step: atWork({ job: JOB }) },
  stopping: { run: { status: "cancelled", finishedAt: "2026-12-19T01:09:00.000Z" }, step: atWork({ job: { ...JOB, seen: true, again: false, startedAt: at, stop: { at: "2026-12-19T01:09:00.000Z", why: "ended" } } }) },
  unsure: { run: { status: "needs-attention" }, step: unsure({ job: { ...JOB, seen: true, again: false, startedAt: at, stop: { at: "2026-12-19T04:00:00.000Z", why: "timeout", unconfirmed: true } } }) },
  gone: { run: { status: "needs-attention" }, step: unsure({ exitCode: 143, timedOut: true, truncated: false, stdout: "7 of 9 regions imported\n", stderr: "", goneAt: "2026-12-19T04:31:00.000Z" }) },
  stopped: { run: { status: "cancelled", finishedAt: "2026-12-19T01:09:00.000Z" }, step: step("import", "host.exec", { status: "cancelled", branch: null, code: "RUN_ENDED", message: "English from the server", output: { exitCode: 143, timedOut: false, truncated: false, stdout: "2 of 9 regions imported\n", stderr: "" } }) },
  below: { run: { status: "succeeded", finishedAt: "2026-12-19T01:09:00.000Z" }, step: step("import", "host.exec", { output: { exitCode: 0, timedOut: false, truncated: false, stdout: "9 of 9 regions imported\n", stderr: "", costUsd: 0, totalCostUsd: 0.2, conversationId: "00000000-0000-4000-8000-000000000004", reportProblem: { code: "REPORT_TOTAL_BELOW", message: "English from the server" } } }) },
} as const;
async function run(page: Page, state: keyof typeof RUNS, lang: string): Promise<void> {
  const view = {
    id: "run-1", workflowId: "w1", workflowName: "Migrate", version: 1, revision: 1, trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", createdAt: at, startedAt: at, finishedAt: null, inputs: {}, changes: [], held: false, stopped: [], typedSinceEnd: [],
    cleanup: { status: "none", code: null, message: null }, steps: [...before, RUNS[state].step], ...RUNS[state].run,
  };
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // Twenty minutes into the run, or after all that a state speaks of: a job never runs longer than its limit.
  await page.clock.setFixedTime(new Date(["late", "unsure", "gone"].includes(state) ? "2026-12-19T05:00:00.000Z" : "2026-12-19T01:20:00.000Z"));
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: view, definition, programs: [], connections: [], hosts: [{ id: HOST, label: HOST_NAME, tags: [] }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path.endsWith("/output")) return route.fulfill({ json: { output: { state: "none", connected: true, version: null } } });
    if (path.endsWith("/conversation")) return route.fulfill({ status: 404, json: { error: { code: "CONVERSATION_MISSING", message: "x" } } });
    return route.fulfill({ json: path === "/api/workflows" ? { workflows: [] } : { run: view } });
  });
  await page.goto(`/?part=run-page&lang=${lang}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
}
async function detail(page: Page, nodeId: string): Promise<ReturnType<Page["locator"]>> {
  const open = page.locator(`[data-testid="workflow-step-detail"][data-node-id="${nodeId}"]`);
  if (!(await open.isVisible())) await page.locator(`[data-step-id="s-${nodeId}"] button`).first().click();
  await expect(open).toBeVisible();
  await open.scrollIntoViewIfNeeded();
  return open;
}

/** Two earlier steps of one name, and a third whose conversation is of a step that is gone. */
const alike = { ...definition, nodes: definition.nodes.map((node) => ({ ...node, ...(node.id === "look" ? { name: PLAN } : {}), ...(node.id === "tell" ? { config: { ...(node as { config: Json }).config, resume: "removed-step" } } : {}) })) };

for (const [width, height] of [[390, 844], [320, 568]] as const) {
  test.describe(`by touch, ${width}px`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-554] a finger finds every row of the list of conversations, and two steps of one name say their IDs, ${lang}`, async ({ page }) => {
        const list = page.locator('[data-slot="select-item"]');
        const heights = (): Promise<number[]> => list.evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
        const open = async (nodeId: string, rows: number): Promise<void> => {
          await panel(page, nodeId, `lang=${lang}`, alike);
          await page.getByTestId("workflow-field-resume").tap();
          await expect(list).toHaveCount(rows);
          await page.waitForTimeout(200);
          for (const row of await heights()) expect(row).toBeGreaterThanOrEqual(44);
        };
        await open("apply", 5);
        for (const id of ["plan", "look"]) await expect(list.filter({ hasText: `${PLAN} (${id})` })).toHaveCount(1);
        await expect(list.filter({ hasText: "Write the summary" })).not.toContainText("(tell)");
        expect(await clipped(page, "body")).toEqual([]);
        await shot(page, `resume-alike-${width}-${lang}`);
        if (lang === "ko") await dark(page, `resume-alike-${width}-ko-dark`);
        await list.filter({ hasText: `${PLAN} (look)` }).tap();
        await expect(page.getByTestId("workflow-field-resume")).toHaveAttribute("title", `${PLAN} (look)`);
        await page.waitForTimeout(200);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `resume-chosen-${width}-${lang}`);

        // One row more than its choices: the step it names, which is not there any more.
        await open("tell", 6);
        await expect(list.filter({ hasText: "removed-step" })).toHaveCount(1);
      });
    }
  });
}

for (const size of SIZES) {
  test.describe(size.name, () => {
    const touch = size.width < 900;
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: touch, isMobile: touch });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-534][TC-PDWEB-536] the form fits with and without them, ${lang}`, async ({ page }) => {
        const { sheet } = WORDS[lang];
        await panel(page, "apply", `lang=${lang}`);
        await field(page, "resume").scrollIntoViewIfNeeded();
        await expect(page.getByTestId("info-hint")).toHaveCount(3);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `run-fresh-${size.name}-${lang}`);
        const box = page.getByTestId("workflow-field-resume");
        expect((await box.boundingBox())!.height).toBeGreaterThanOrEqual(touch ? 44 : 32);
        await box.click();
        const rows = page.getByTestId("workflow-resume-choice");
        await expect(rows).toHaveCount(4);
        const maybe = rows.filter({ hasText: "Look into what failed" });
        await expect(maybe).toContainText(sheet.resume.maybe!);
        await expect(maybe).not.toHaveAttribute("data-disabled");
        const later = rows.filter({ hasText: "Write the summary" });
        await expect(later).toContainText(sheet.resume.later!);
        await expect(later).toHaveAttribute("data-disabled");
        await expect(rows.filter({ hasText: PLAN })).not.toHaveAttribute("data-about");
        expect(await clipped(page, "body")).toEqual([]);
        await page.waitForTimeout(200);
        await shot(page, `run-list-${size.name}-${lang}`);
        await rows.filter({ hasText: PLAN }).click();
        await expect(page.getByTestId("workflow-resume-rule")).toHaveText(sheet.resume.place!);
        expect(await clipped(page)).toEqual([]);
        await page.waitForTimeout(200);
        await shot(page, `run-resume-${size.name}-${lang}`);
        if (size.name === "390" && lang === "ko") await dark(page, "run-resume-390-ko-dark");

        await panel(page, "import", `lang=${lang}`);
        await field(page, "detached").scrollIntoViewIfNeeded();
        await expect(field(page, "detached").getByTestId("info-hint")).toHaveCount(1);
        expect((await page.getByTestId("workflow-exec-job-limit").boundingBox())!.height).toBeGreaterThanOrEqual(touch ? 44 : 32);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `job-${size.name}-${lang}`);
        if (size.name === "390" && lang === "ko") await dark(page, "job-390-ko-dark");
        await panel(page, "tidy", `lang=${lang}`);
        await field(page, "detached").scrollIntoViewIfNeeded();
        await expect(field(page, "detached")).toContainText(sheet.detachedCleanup);
        await expect(page.getByTestId("workflow-exec-job-switch")).toBeDisabled();
        expect(await clipped(page)).toEqual([]);
        await shot(page, `job-cleanup-${size.name}-${lang}`);
      });

      test(`[TC-PDWEB-534][TC-PDWEB-537][TC-PDAUTO-643] the run's page says which step it went on with, and what a job waits for or ended with, ${lang}`, async ({ page }) => {
        const { runView } = WORDS[lang];
        await run(page, "late", lang);
        await expect((await detail(page, "import")).getByTestId("workflow-step-message")).toContainText(runView.codes.EXEC_TIMEOUT!);
        expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
        await shot(page, `page-late-${size.name}-${lang}`);
        const goesOn = await detail(page, "goon");
        await expect(goesOn.getByTestId("workflow-step-resumed")).toHaveText(runView.agentRun.resumed!.replace("{name}", PLAN));
        await expect(goesOn.getByTestId("workflow-agent-run-cwd")).toHaveText("/home/me/portal");
        expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
        await shot(page, `page-resumed-${size.name}-${lang}`);
        await run(page, "place", lang);
        await expect((await detail(page, "import")).getByTestId("workflow-step-waiting")).toHaveText(runView.commandJob.place!);
        expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
        await shot(page, `page-place-${size.name}-${lang}`);
        if (size.name === "1440" && lang === "ko") await dark(page, "page-place-1440-ko-dark");
        for (const [state, words, short] of [["full", runView.commandJob.placeFull!, runView.jobLine.full!], ["earlier", runView.commandJob.placeEarlier!, runView.jobLine.earlier!]] as const) {
          await run(page, state, lang);
          // The step at work says it above, and the closed line of the timeline, before anything is opened.
          await expect(page.getByTestId("workflow-run-now-facts"), state).toContainText(short);
          await expect(page.locator('[data-step-id="s-import"]').getByTestId("workflow-timeline-entry"), state).toContainText(short);
          for (const part of ["workflow-run-now", "workflow-timeline"]) expect(await clipped(page, `[data-testid="${part}"]`), state).toEqual([]);
          await shot(page, `page-line-${state}-${size.name}-${lang}`);
          await expect((await detail(page, "import")).getByTestId("workflow-step-waiting"), state).toHaveText(words.replace("{host}", HOST_NAME));
          expect(await clipped(page, '[data-testid="workflow-step-detail"]'), state).toEqual([]);
          await shot(page, `page-${state}-${size.name}-${lang}`);
        }
        await run(page, "under", lang);
        await expect(page.getByTestId("workflow-run-now-facts")).toContainText(runView.waitingFor.job!);
      });

      test(`[TC-PDWEB-537][TC-PDWEB-552][TC-PDWEB-538] every state of a job on its host fits, in words and without a raw value, ${lang}`, async ({ page }) => {
        const { runView } = WORDS[lang];
        const begins = (words: string): string => words.replace("{host}", HOST_NAME).split("{")[0]!;
        for (const [state, testid, words] of [
          ["sent", "workflow-step-command-job", begins(runView.commandJob.sent!)], ["under", "workflow-step-command-job", begins(runView.commandJob.working!)],
          ["stopping", "workflow-step-command-job", begins(runView.commandJob.stopping!)], ["unsure", "workflow-step-message", runView.codes.EXEC_STOP_UNCONFIRMED!],
          ["gone", "workflow-step-command-job", HOST_NAME], ["stopped", "workflow-step-result", `143, ${runView.rows.byStop!}`], ["below", "workflow-step-report-problem", runView.cost.problems.REPORT_TOTAL_BELOW!],
        ] as const) {
          await run(page, state, lang);
          const open = await detail(page, "import");
          await expect(open.getByTestId(testid), state).toContainText(words);
          for (const raw of ["goneAt", "reportProblem", "totalCostUsd:", "English from the server", "2026-12-19T"]) await expect(open, `${state} ${raw}`).not.toContainText(raw);
          expect(await clipped(page, '[data-testid="workflow-step-detail"]'), state).toEqual([]);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), state).toBe(0);
          await page.evaluate(() => window.scrollTo(0, 0));
          await shot(page, `page-${state}-${size.name}-${lang}`);
          if (lang === "ko" && state === "gone" && (size.name === "1440" || size.name === "390")) await dark(page, `page-gone-${size.name}-ko-dark`);
        }
      });
    }
  });
}

test("[TC-PDWEB-534] choosing a step takes host, session and folder away, from the form and from what is saved; choosing none brings them back", async ({ page }) => {
  const { resume } = WORDS.en.sheet;
  await panel(page, "apply");
  const places = ["session", "hostId", "cwd"];
  for (const name of places) await expect(field(page, name)).toHaveCount(1);
  const own = await draft(page);
  const choose = async (option: string): Promise<void> => {
    await page.getByTestId("workflow-field-resume").click();
    await page.getByRole("option", { name: option }).click();
  };
  await choose(PLAN);
  for (const name of places) await expect(field(page, name)).toHaveCount(0);
  expect(await draft(page)).toEqual({ prompt: own.prompt, timeLimitMinutes: own.timeLimitMinutes, resume: "plan" });
  await expect(page.getByTestId("workflow-field-problem")).toHaveCount(0);
  await expect(page.getByTestId("workflow-node-panel-problems")).toHaveCount(0);
  // With the keyboard: a step that cannot be continued is passed over.
  await page.getByTestId("workflow-field-resume").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("workflow-resume-choice")).toHaveCount(4);
  for (let key = 0; key < 5; key++) {
    await page.keyboard.press("ArrowDown");
    await expect(page.locator('[data-slot="select-item"][data-highlighted]')).toHaveCount(1);
    await expect(page.locator('[data-testid="workflow-resume-choice"][data-about="later"][data-highlighted]')).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
  await choose(resume.none!);
  for (const name of places) await expect(field(page, name)).toHaveCount(1);
  await expect(field(page, "hostId").getByTestId("workflow-field-select")).toHaveText(HOST_NAME);
  expect(await draft(page)).toEqual(own);
  // The only step that runs Claude has nothing to go on with, and says so.
  await panel(page, "plan", "lang=en", { ...definition, nodes: definition.nodes.filter((node) => !["look", "apply", "goon", "tell"].includes(node.id as string)), edges: [{ id: "e", from: "start", to: "plan", when: "success" }] });
  await expect(page.getByTestId("workflow-field-resume")).toBeDisabled();
  await expect(page.getByTestId("workflow-resume-rule")).toHaveText(resume.alone!);
});

test("[TC-PDWEB-536] switched on, a command needs a limit from 1 to 240 minutes in place of the short one; off, it has the short one again", async ({ page }) => {
  await panel(page, "check", "lang=en", { ...definition, nodes: definition.nodes.map((node) => (node.id === "check" ? command("check", { execTimeoutMs: 30_000 }) : node)) });
  const own = await draft(page);
  const toggle = page.getByTestId("workflow-exec-job-switch");
  const [limit, rule] = [page.getByTestId("workflow-exec-job-limit"), page.getByTestId("workflow-exec-job-limit-rule")];
  await expect(limit).toHaveCount(0);
  await toggle.click();
  await expect(field(page, "execTimeoutMs")).toHaveCount(0);
  await expect(limit).toHaveValue("");
  await expect(rule).toHaveAttribute("data-bad", "true");
  for (const [typed, bad] of [["241", "true"], ["240", "false"], ["0", "true"], ["90", "false"]] as const) {
    await limit.fill(typed);
    await expect(rule, typed).toHaveAttribute("data-bad", bad);
  }
  expect(await draft(page)).toEqual({ hostId: HOST, command: "import.sh", detached: true, timeLimitMinutes: 90 });
  await toggle.click();
  await expect(limit).toHaveCount(0);
  expect(await draft(page)).toEqual(own);
});
