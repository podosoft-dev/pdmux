import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { clipped, shot } from "./looks";

/**
 * What an `agent.stop` says on the run page when its own stop key caused the failure: the question
 * the key refused, with the tool the CLI's hook named and without one, and the run's prompt put back
 * in the input box. The tool is a long MCP name, the longest kind a hook gives.
 */

const TOOL = "mcp__issue_tracker__create_issue_comment";
const at = "2026-12-17T03:00:00.000Z";
const SIZES = [{ name: "phone", width: 390, height: 844 }, { name: "desktop", width: 1280, height: 800 }] as const;
const fmt = (text: string, values: Record<string, string>): string => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

const node = (id: string, type: string, x: number, y: number, name?: string) => ({
  id, type, ...(name ? { name } : {}), position: { x, y },
  config: type === "agent.stop" ? { session: "pick", interrupt: true } : type === "session.pick" ? { want: "idle" } : {},
});
const DEFINITION = {
  schema: WORKFLOW_SCHEMA, name: "Stop", inputs: [],
  nodes: [
    node("start", "trigger.manual", 0, 0), node("pick", "session.pick", 0, 140), node("refused", "agent.stop", -320, 280, "Stop Claude"), node("bare", "agent.stop", 0, 280, "Stop Codex"),
    node("returned", "agent.stop", 320, 280, "Stop Gemini"), node("unconfirmed", "agent.stop", 0, 420, "Stop Claude again"),
  ],
  edges: [["start", "pick"], ["pick", "refused"], ["pick", "bare"], ["pick", "returned"], ["bare", "unconfirmed"]].map(([from, to], index) => ({ id: `e${index}`, from, to, when: "success" })),
};
const step = (nodeId: string, nodeType: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
  started: true, createdAt: at, startedAt: at, finishedAt: at, ...extra,
});
const stopped = { interrupted: true, sentAt: null, sessionKey: "$1", program: "claude" };
const STEPS = [
  step("start", "trigger.manual", "succeeded"),
  step("pick", "session.pick", "succeeded"),
  step("refused", "agent.stop", "failed", { code: "STOP_QUESTION_REFUSED", message: `The stop key refused a question the program opened about ${TOOL} as it was pressed; the exit command was not sent`, output: { ...stopped, refusedTool: TOOL } }),
  step("bare", "agent.stop", "failed", { code: "STOP_QUESTION_REFUSED", message: "The stop key refused a question the program opened as it was pressed; the exit command was not sent", output: stopped }),
  step("returned", "agent.stop", "failed", { code: "STOP_PROMPT_RETURNED", message: "The stop key reached the program before it answered, and it put this run's prompt back in the input box; nothing was typed", output: stopped }),
  step("unconfirmed", "agent.stop", "failed", { code: "STOP_UNCONFIRMED", message: "The exit command was sent, and the session was not back at its shell within the time limit", output: { ...stopped, interrupted: false, sentAt: at } }),
];
const RUN = {
  id: "run-1", workflowId: "w1", workflowName: "Stop", version: 1, revision: 1, status: "failed", trigger: "manual", code: "STOP_QUESTION_REFUSED", message: null, ownerId: "owner", ownerName: "Owner", startedByName: "Owner",
  createdAt: at, startedAt: at, finishedAt: at, inputs: {}, steps: STEPS, definition: null, changes: [], held: false,
};

async function open(page: Page, lang: "en" | "ko"): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: RUN, definition: DEFINITION, programs: [], connections: [], hosts: [], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path === "/api/workflows") return route.fulfill({ json: { workflows: [] } });
    return route.fulfill({ json: { run: RUN } });
  });
  await page.goto(`/?part=run-page&lang=${lang}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
}

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDAUTO-285] a stop its own key failed says so in sentences, with no raw tool row, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, lang);
      const copy = (lang === "en" ? en : ko).workflows;
      const toolSentence = fmt(copy.stopRun.refusedTool, { tool: TOOL });
      const programSentence = fmt(copy.stopRun.program, { program: "Claude Code" });
      for (const id of ["refused", "bare", "returned"] as const) {
        await page.locator(`[data-testid="workflow-timeline-entry"][data-node-id="${id}"]`).click();
        const detail = page.locator(`[data-testid="workflow-step-detail"][data-node-id="${id}"]`);
        await expect(detail).toBeVisible();
        await expect(detail).toContainText(copy.runView.codes[id === "returned" ? "STOP_PROMPT_RETURNED" : "STOP_QUESTION_REFUSED"].slice(0, 24));
        const lines = detail.getByTestId("workflow-step-stopped");
        if (id === "refused") {
          await expect(lines).toHaveText([programSentence, copy.stopRun.interrupted, toolSentence]);
          const sentence = await lines.nth(2).boundingBox();
          expect(sentence?.height ?? 0).toBeGreaterThan(0);
          expect((sentence?.x ?? 0) + (sentence?.width ?? 0)).toBeLessThanOrEqual(size.width);
        } else {
          await expect(lines).toHaveText([programSentence, copy.stopRun.interrupted]);
        }
        await expect(detail.locator("dt", { hasText: /^refusedTool$/ })).toHaveCount(0);
        expect(await clipped(page, `[data-testid="workflow-step-detail"][data-node-id="${id}"]`)).toEqual([]);
        if (lang === "en" || id === "refused") {
          await lines.first().scrollIntoViewIfNeeded();
          await shot(page, `stop-${id}-${size.name}-${lang}`);
        }
      }
    });
  }
}

for (const size of SIZES) {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDAUTO-296] every stop result names the CLI in a sentence, with no raw program row, ${size.name} ${lang}`, async ({ page }) => {
      await page.setViewportSize(size);
      await open(page, lang);
      const copy = (lang === "en" ? en : ko).workflows;
      const programSentence = fmt(copy.stopRun.program, { program: "Claude Code" });
      for (const id of ["refused", "bare", "returned", "unconfirmed"] as const) {
        await page.locator(`[data-testid="workflow-timeline-entry"][data-node-id="${id}"]`).click();
        const detail = page.locator(`[data-testid="workflow-step-detail"][data-node-id="${id}"]`);
        await expect(detail).toBeVisible();
        const lines = detail.getByTestId("workflow-step-stopped");
        await expect(lines.first()).toHaveText(programSentence);
        await expect(detail.locator("dt", { hasText: /^program$/ })).toHaveCount(0);
        const sentence = await lines.first().boundingBox();
        expect(sentence?.height ?? 0).toBeGreaterThan(0);
        expect((sentence?.x ?? 0) + (sentence?.width ?? 0)).toBeLessThanOrEqual(size.width);
        expect(await clipped(page, `[data-testid="workflow-step-detail"][data-node-id="${id}"]`)).toEqual([]);
        if (id === "unconfirmed") {
          await expect(lines).toHaveText([programSentence]);
          await lines.first().scrollIntoViewIfNeeded();
          await shot(page, `stop-program-${id}-${size.name}-${lang}`);
        }
      }
    });
  }
}
