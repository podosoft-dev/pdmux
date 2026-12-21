import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/** After which ends of a run its clean-up runs: switched in the editor, told on the hand-over, and shown on the page of a run. */

type Json = Record<string, unknown>;
const catalogue = (lang: string) => (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { workflows: unknown }).workflows as {
  sheet: Record<"cleanupOneEnd" | "cleanupHandedOver" | "handoffCleanup", string>; nodeRules: { handoff: string }; values: { when: Record<string, string> };
  runView: { handoff: Record<string, string>; cleanup: { title: string; outcomes: Record<string, string> } };
};
const WORDS = { en: catalogue("en"), ko: catalogue("ko") } as const;
const SIZES = [[1440, 900], [390, 844], [320, 568]] as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const position = { x: 0, y: 0 };
const command = (id: string, over: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: `./scripts/${id}.sh` }, position, ...over });
const MESSAGE = { en: "The tests of the billing module still fail.\nThe branch fix/7 is checked out in ~/portal.", ko: "청구 모듈의 시험이 아직 실패합니다.\n브랜치 fix/7이 ~/portal에 있습니다." };
const flowWith = (when: unknown) => ({
  schema: "pdmux.workflow/v1", name: "Fix an issue", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position }, command("work"),
    { id: "person", type: "handoff", config: { message: MESSAGE.en }, position },
    { id: "after", type: "cleanup.start", config: when === undefined ? {} : { when }, position }, command("drop-test-database"), command("say-so"),
  ].map((node, index) => ({ ...node, position: { x: 0, y: index * 140 } })),
  edges: [["start", "work"], ["work", "person", "failure"], ["after", "drop-test-database"], ["drop-test-database", "say-so"]].map(([from, to, when = "success"], index) => ({ id: `e${index}`, from, to, when })),
});

async function panel(page: Page, nodeId: string, lang: string, definition: Json): Promise<void> {
  await page.unrouteAll();
  await page.route("**/api/**", (route) => (new URL(route.request().url()).pathname === "/api/test/node-hints"
    ? route.fulfill({ json: { definition, nodeId, programs: [], connections: [], hosts: [{ id: HOST, label: "build-1", tags: [], os: "linux" }], enabledAt: "2026-12-01T00:00:00.000Z" } })
    : route.fulfill({ json: {} })));
  await page.goto(`/?part=node-hints&lang=${lang}`);
  await page.getByTestId("workflow-node-panel").waitFor();
}
/** What the draft holds: the harness prints the settings of the step whose panel is open. */
const draftWhen = async (page: Page): Promise<unknown> => (JSON.parse((await page.getByTestId("draft").textContent())!) as Json).when;
const box = (page: Page, end: string) => page.locator(`[data-testid="workflow-cleanup-end"][data-end="${end}"]`);

const at = "2026-12-20T01:00:00.000Z";
const step = (nodeId: string, nodeType: string, over: Json = {}): Json => ({
  id: `s-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: "success", code: null, message: null, output: null, hostId: HOST, waitingFor: null, deadlineAt: null, decision: null,
  started: true, carriedFromRunId: null, cleanup: false, pass: 0, createdAt: at, firstStartedAt: at, startedAt: at, finishedAt: "2026-12-20T01:09:00.000Z", ...over,
});
async function run(page: Page, lang: "en" | "ko", cleanup: "running" | "succeeded" | "none"): Promise<void> {
  const ended = { status: "handed-over", code: null, message: MESSAGE[lang], nodeId: "person" };
  const own = [step("after", "cleanup.start", { cleanup: true, output: ended }), step("drop-test-database", "host.exec", { cleanup: true, ...(cleanup === "running" ? { status: "running", branch: null, finishedAt: null } : { output: { exitCode: 0, stdout: "", stderr: "" } }) })];
  const view = {
    id: "run-1", workflowId: "w1", workflowName: "Fix an issue", version: 1, revision: 1, trigger: "manual", status: "handed-over", code: null, message: null, ownerId: "owner", ownerName: "Owner",
    createdAt: at, startedAt: at, finishedAt: "2026-12-20T01:09:00.000Z", inputs: {}, changes: [], held: false, stopped: [], typedSinceEnd: [],
    cleanup: { status: cleanup, code: null, message: null, ...(cleanup === "running" ? { deadlineAt: "2026-12-20T01:14:00.000Z" } : {}) },
    steps: [step("start", "trigger.manual"), step("work", "host.exec", { status: "failed", branch: "failure", code: "EXIT_NONZERO", output: { exitCode: 1, stdout: "", stderr: "" } }), step("person", "handoff", { output: { message: MESSAGE[lang], from: [{ nodeId: "work", when: "failure" }] } }), ...(cleanup === "none" ? [] : own)],
  };
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.clock.setFixedTime(new Date("2026-12-20T01:10:00.000Z"));
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: view, definition: flowWith(["failed", "cancelled", "handed-over"]), programs: [], connections: [], hosts: [{ id: HOST, label: "build-1", tags: [] }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path.endsWith("/output")) return route.fulfill({ json: { output: { state: "none", connected: true, version: null } } });
    return route.fulfill({ json: path === "/api/workflows" ? { workflows: [] } : { run: view } });
  });
  await page.goto(`/?part=run-page&lang=${lang}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
}
async function dark(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.waitForTimeout(300);
  await shot(page, name);
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

for (const [width, height] of SIZES) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height }, ...(width < 1000 ? { hasTouch: true, isMobile: true } : {}) });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-559] each end is switched by itself, and the hand-over says who will be there, ${lang}`, async ({ page }) => {
        const words = WORDS[lang];
        await panel(page, "after", lang, flowWith("both"));
        const shown = async (): Promise<boolean[]> => Promise.all(["failed", "cancelled", "handed-over"].map((end) => box(page, end).isChecked()));
        expect(await shown()).toEqual([true, true, false]);
        await expect(page.getByTestId("workflow-cleanup-handed-over")).toHaveCount(0);
        await box(page, "handed-over").click();
        expect([await shown(), await draftWhen(page)]).toEqual([[true, true, true], ["failed", "cancelled", "handed-over"]]);
        await expect(page.getByTestId("workflow-cleanup-handed-over")).toHaveText(words.sheet.cleanupHandedOver);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `cleanup-ends-${width}-${lang}`);
        await dark(page, `cleanup-ends-${width}-${lang}-dark`);
        // Off again: the word every version of the server reads.
        await box(page, "handed-over").click();
        expect(await draftWhen(page)).toBe("both");
        await box(page, "cancelled").click();
        expect(await draftWhen(page)).toBe("failed");
        // The one that is left stays, and the panel says why.
        await expect(box(page, "failed")).toBeDisabled();
        await expect(page.getByTestId("workflow-cleanup-last")).toHaveText(words.sheet.cleanupOneEnd);
        if (width < 1000) for (const label of await page.locator("label").filter({ has: page.getByTestId("workflow-cleanup-end") }).all()) expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      });

      test(`[TC-PDWEB-559] the hand-over step says whether the clean-up runs after it, ${lang}`, async ({ page }) => {
        const rule = page.getByTestId("workflow-node-panel-rule");
        await panel(page, "person", lang, flowWith(undefined));
        await expect(rule).toHaveText(WORDS[lang].nodeRules.handoff);
        await panel(page, "person", lang, flowWith(["failed", "handed-over"]));
        await expect(rule).toHaveText(WORDS[lang].sheet.handoffCleanup);
        await shot(page, `handoff-rule-${width}-${lang}`);
      });

      test(`[TC-PDWEB-559] the page of a handed-over run shows its clean-up by itself, ${lang}`, async ({ page }) => {
        const words = WORDS[lang].runView;
        await run(page, lang, "running");
        await expect(page.getByTestId("workflow-run-handoff-message")).toHaveText(MESSAGE[lang]);
        await expect(page.getByTestId("workflow-run-handoff-cleanup")).toHaveText(words.handoff.cleanupRunning!);
        const own = page.getByTestId("workflow-run-cleanup");
        await expect(own).toHaveAttribute("data-outcome", "running");
        await expect(own.getByTestId("workflow-run-cleanup-outcome")).toHaveText(words.cleanup.outcomes.running!);
        await expect(own.locator("[data-step-id]")).toHaveCount(2);
        await expect(own.getByTestId("workflow-run-cleanup-stop")).toBeVisible();
        for (const part of ["workflow-run-handoff", "workflow-run-cleanup"]) expect(await clipped(page, `[data-testid="${part}"]`), part).toEqual([]);
        await shot(page, `run-cleanup-running-${width}-${lang}`);
        await dark(page, `run-cleanup-running-${width}-${lang}-dark`);
        await own.scrollIntoViewIfNeeded();
        await shot(page, `run-cleanup-running-below-${width}-${lang}`);

        await run(page, lang, "succeeded");
        await expect(page.getByTestId("workflow-run-handoff-cleanup")).toHaveCount(0);
        await expect(own.getByTestId("workflow-run-cleanup-outcome")).toHaveText(words.cleanup.outcomes.succeeded!);
        await run(page, lang, "none");
        await expect(own).toHaveCount(0);
        await expect(page.getByTestId("workflow-run-handoff")).toBeVisible();
      });
    }
  });
}
