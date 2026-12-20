import { expect, test, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";
import { open, runOf, serve } from "./run";

/** A command that says "not ready yet" and is run again: waiting on every part of the run's page, never an error. */

type Json = Record<string, unknown>;
const CATALOGS = { en: english, ko: korean } as const;
const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "768", width: 768, height: 1024 }, { name: "390", width: 390, height: 844 }, { name: "320", width: 320, height: 568 }] as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const START = "2026-12-16T00:00:00.000Z";
const NOW = "2026-12-16T00:12:00.000Z";
const PENDING = { since: START, until: "2026-12-16T02:00:00.000Z", calls: 12, lastAt: "2026-12-16T00:11:30.000Z", nextAt: "2026-12-16T00:12:30.000Z" };

const definition = {
  schema: "pdmux.workflow/v1", name: "Deploy", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "build", type: "host.exec", name: "Wait for the build of the customer portal in every region", config: { hostId: HOST, command: "ready" }, position: { x: 0, y: 110 } },
    { id: "ship", type: "host.exec", name: "Ship the release", config: { hostId: HOST, command: "ship" }, position: { x: 0, y: 220 } },
  ],
  edges: [{ id: "e0", from: "start", to: "build", when: "success" }, { id: "e1", from: "build", to: "ship", when: "success" }],
};
const step = (nodeId: string, nodeType: string, extra: Json = {}): Json => ({
  id: `step-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
  decision: null, started: true, carriedFromRunId: null, cleanup: false, pass: 0, createdAt: START, firstStartedAt: START, startedAt: START, finishedAt: START, ...extra,
});
const build = (extra: Json = {}): Json => step("build", "host.exec", { status: "queued", startedAt: null, finishedAt: null, waitingFor: "time", output: { exitCode: 75, stdout: "The build has 3 of 9 regions left", stderr: "", truncated: false, timedOut: false }, pending: PENDING, ...extra });
const STATES: Record<string, Json> = {
  counting: runOf({ definition, steps: [step("start", "trigger.manual"), build()] }),
  away: runOf({ definition, steps: [step("start", "trigger.manual"), build({ code: "HOST_OFFLINE", message: "The host's agent is not connected" })] }),
  over: runOf({
    definition, status: "failed", code: "EXEC_PENDING_TIMEOUT", message: "English from the server", finishedAt: PENDING.until,
    steps: [step("start", "trigger.manual"), build({ status: "failed", startedAt: START, finishedAt: PENDING.until, waitingFor: null, code: "EXEC_PENDING_TIMEOUT", message: "English from the server", pending: { ...PENDING, calls: 120, lastAt: PENDING.until, nextAt: null } })],
  }),
};
async function show(page: Page, state: keyof typeof STATES, query: string): Promise<void> {
  await page.unrouteAll();
  await page.clock.setFixedTime(new Date(state === "over" ? "2026-12-16T02:05:00.000Z" : NOW));
  await serve(page, { run: STATES[state]! }, () => ({ status: 200, json: {} }));
  await open(page, query);
  await page.getByTestId("workflow-timeline-entry").last().waitFor();
}
/** Everything on the page drawn in one of the status colours. */
const drawnIn = (page: Page, colour: string): Promise<string[]> => page.evaluate((name) => {
  const probe = document.createElement("i");
  probe.className = name;
  document.body.append(probe);
  const drawn = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll("main *, [data-testid='part'] *")].filter((element) => ![...element.children].some((child) => child.textContent?.trim()) && element.textContent?.trim() && getComputedStyle(element).color === drawn).map((element) => element.textContent!.trim().slice(0, 60));
}, colour);

for (const size of SIZES) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.width < 900, isMobile: size.width < 900 });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-526] between two looks the step waits, on the card, the line, the graph and its detail, ${lang}`, async ({ page }) => {
        const words = CATALOGS[lang].workflows;
        const looked = words.runView.pending.looked.replace("{count}", "12");
        for (const state of ["counting", "away"] as const) {
          await show(page, state, `lang=${lang}`);
          const card = page.getByTestId("workflow-run-now");
          await expect(card.getByTestId("workflow-step-status")).toHaveAttribute("data-status", "waiting");
          await expect(card.getByTestId("workflow-run-now-facts")).toContainText(looked);
          await expect(card.getByTestId("workflow-run-now-facts")).toContainText("00:12:30");
          await expect(card.getByTestId("workflow-run-now-facts")).toContainText("02:00:00");
          await expect(card.getByTestId("workflow-run-now-said")).toHaveCount(state === "away" ? 1 : 0);
          const row = page.getByTestId("workflow-timeline-entry").last();
          await expect(row).toContainText(looked);
          await expect(row.getByTestId("workflow-step-status")).toHaveAttribute("data-status", "waiting");
          await expect(page.getByTestId("workflow-run-canvas").locator('[data-testid="workflow-step-status"][data-status="waiting"]')).toHaveCount(1);
          await row.click();
          await expect(page.getByTestId("workflow-step-pending")).toContainText(looked);
          await expect(page.getByTestId("workflow-step-message")).toHaveCount(0);
          await expect(page.getByTestId("workflow-step-actions")).toHaveCount(0);
          // Nobody has to answer it: the colour of work under way wherever the word stands, and not the one that calls a person.
          expect([await drawnIn(page, "text-status-danger"), await drawnIn(page, "text-status-warning")], state).toEqual([[], []]);
          expect((await drawnIn(page, "text-status-info")).filter((text) => text === words.stepStatus.waiting), state).toHaveLength(3);
          expect(await clipped(page), state).toEqual([]);
          await shot(page, `pending-${state}-${size.name}-${lang}`);
        }
        await page.evaluate(() => document.documentElement.classList.add("dark"));
        if (size.name === "390" || size.name === "1440") await shot(page, `pending-away-${size.name}-${lang}-dark`);
      });
    }

    test("[TC-PDWEB-526] when the time is over it failed, in a sentence, and says how often it was not ready", async ({ page }) => {
      await show(page, "over", "lang=ko");
      await expect(page.getByTestId("workflow-step-message")).toContainText(korean.workflows.runView.codes.EXEC_PENDING_TIMEOUT);
      await expect(page.getByTestId("workflow-step-pending")).toContainText(korean.workflows.runView.pending.waited.replace("{count}", "120"));
      await expect(page.getByText("English from the server")).toHaveCount(0);
      expect(await clipped(page)).toEqual([]);
      await shot(page, `pending-over-${size.name}-ko`);
    });
  });
}
