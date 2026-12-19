import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/** The run page with an `agent.run` on it: what the API answers is written as the server's specs record it, its stream as Claude Code 2.1.352 printed it. */
const HOST = "11111111-1111-4111-8111-111111111111";
const STREAM = readFileSync(new URL("../../../api/src/workflows/fixtures/agent-run-stream.jsonl", import.meta.url), "utf8");
const said = (text: string): string => `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
const at = "2026-12-16T03:00:00Z";
const definition = {
  schema: WORKFLOW_SCHEMA, name: "Nightly fix", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "work", type: "agent.run", name: "Fix the failing test", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 }, position: { x: 0, y: 120 } },
  ],
  edges: [{ id: "e", from: "start", to: "work", when: "success" }],
};
const step = (nodeId: string, nodeType: string, over: object = {}) => ({
  id: `s-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
  started: true, createdAt: at, startedAt: at, firstStartedAt: at, finishedAt: at, ...over,
});
const held = (job: object) => ({ status: "waiting", waitingFor: "job", hostId: HOST, finishedAt: null, output: { job: { id: "j", command: "claude", deadlineAt: at, seen: true, startedAt: at, ...job } } });
const ANSWER = "Fixed.\n\nThe test compared two times in different zones. It now compares both in UTC, and <b>all 214 tests</b> pass: https://example.test/report";
const ended = { jobId: "j", command: "claude", startedAt: at, endedAt: "2026-12-16T03:21:00Z", timedOut: false, durationMs: 1_260_000, conversationId: "00000000-0000-4000-8000-000000000003", transcriptPath: "~/.claude/projects/-home-me-work/00000000-0000-4000-8000-000000000003.jsonl" };
const STATES = {
  working: { run: { status: "running" }, work: held({}) },
  stopping: { run: { status: "cancelled", code: "CANCELLED", message: "Cancelled by Owner", finishedAt: at }, work: held({ stop: { at, why: "ended" } }) },
  /** Claude has ended, and the run waits for a person through another branch: the step is settled when the run goes on. */
  ended: { run: { status: "needs-attention", code: "STEP_ATTENTION" }, work: held({ end: { state: "exited", said: {} } }) },
  /** Cancelled, and the host has just said that its job is gone. */
  cancelled: { run: { status: "cancelled", code: "CANCELLED", message: "Cancelled by Owner", finishedAt: at }, work: held({ stop: { at, why: "ended" }, end: { state: "stopped", said: {} } }) },
  /** The Claude of an earlier run was not seen gone. */
  earlier: { run: { status: "running" }, work: { status: "waiting", waitingFor: "job", hostId: HOST, finishedAt: null, output: { heldFor: "earlier" } } },
  /** The server started again while Claude worked. */
  unheard: { run: { status: "running" }, work: held({}) },
  /** Cancelled while the host was away: the stop was not confirmed, and the host said later that Claude is gone. */
  gone: { run: { status: "cancelled", code: "CANCELLED", message: "Cancelled by Owner", finishedAt: "2026-12-16T03:00:19Z" }, work: { status: "cancelled", code: "JOB_STOP_UNCONFIRMED", message: "x", hostId: HOST, finishedAt: "2026-12-16T03:00:19Z", output: { jobId: "j", goneAt: "2026-12-16T03:00:44Z" } } },
  /** Cancelled with a Claude whose end nobody knows: the step stays for a person. */
  lost: { run: { status: "cancelled", code: "CANCELLED", message: "Cancelled by Owner", finishedAt: "2026-12-16T03:00:07Z" }, work: { status: "needs-attention", code: "AGENT_RUN_LOST", message: "x", hostId: HOST, finishedAt: null, output: { jobId: "j" } } },
  /** The reader is below `operate` through a team share. */
  withheld: { run: { status: "running" }, work: held({}) },
  succeeded: { run: { status: "succeeded", finishedAt: at, agentRunCostUsd: 1.42, judgeCostUsd: 0.31, judgeApiKey: "none", commandCostUsd: 3.41 }, work: { hostId: HOST, finishedAt: "2026-12-16T03:21:00Z", output: { ...ended, exitCode: 0, answer: ANSWER, answerCut: false, turns: 37, costUsd: 1.02, apiKeySource: "none", previousAttempts: [{ at, startedAt: "2026-12-16T02:00:00Z", code: "AGENT_RUN_TIMEOUT", message: "Claude did not finish", costUsd: 0.4, durationMs: null }] } } },
  failed: { run: { status: "failed", code: "STEP_FAILED", finishedAt: at }, work: { status: "failed", code: "AGENT_RUN_FAILED", message: "Not logged in", hostId: HOST, output: { ...ended, exitCode: 1, answer: "Not logged in · Please run /login", answerCut: false, turns: 1, apiKeySource: "none", stderr: "Error: no credentials were found for this account" } } },
} as const;

async function open(page: Page, state: keyof typeof STATES, lang = "ko") {
  const { run, work } = STATES[state];
  const server = { stream: STREAM, outputs: 0, conversations: 0 };
  const view = { id: "run-1", workflowId: "w1", workflowName: "Nightly fix", version: 1, revision: 1, trigger: "manual", code: null, message: null, ownerId: "owner", ownerName: "Owner", createdAt: at, startedAt: at, finishedAt: null, inputs: {}, changes: [], held: false, stopped: [], typedSinceEnd: [], cleanup: { status: "none", deadlineAt: null }, definition, steps: [step("start", "trigger.manual"), step("work", "agent.run", work)], ...run };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/run-page") return route.fulfill({ json: { run: view, definition, programs: [], connections: [], hosts: [{ id: HOST, label: "build-agent-07", tags: [] }], canManage: true, user: { id: "owner", name: "Owner" }, phoneHint: false } });
    if (path.endsWith("/output")) {
      server.outputs += 1;
      if (state === "withheld") return route.fulfill({ json: { output: { state: "withheld", connected: true, version: null } } });
      return route.fulfill({ json: { output: { state: "live", connected: true, version: `${server.stream.length}`, stdout: [state === "unheard" ? { text: server.stream, missing: true, unheard: true } : { text: server.stream, missing: false }], stderr: [] } } });
    }
    if (path.endsWith("/conversation")) {
      server.conversations += 1;
      return route.fulfill({ status: 404, json: { error: { code: "CONVERSATION_MISSING", message: "The file is not there" } } });
    }
    return route.fulfill({ json: path === "/api/workflows" ? { workflows: [] } : { run: view } });
  });
  await page.goto(`/?part=run-page&lang=${lang}`);
  await expect(page.getByTestId("workflow-run-page")).toBeVisible();
  const row = page.getByTestId("workflow-step-detail");
  if (!(await row.isVisible())) await page.locator('[data-step-id="s-work"] button').first().click();
  await expect(row).toBeVisible();
  return server;
}

for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
  test(`[TC-PDAUTO-384] an agent.run on the run page reads as sentences and a conversation, never as JSON (${name})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    for (const state of Object.keys(STATES) as Array<keyof typeof STATES>) {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await open(page, state);
      const detail = page.getByTestId("workflow-step-detail");
      const words = ko.workflows.runView;
      await expect(page.getByTestId("workflow-step-conversation-start")).toHaveCount(state === "unheard" ? 1 : 0);
      if (state === "unheard") await expect(page.getByTestId("workflow-step-conversation-start")).toHaveText(words.conversation.startUnheard);
      if (state === "earlier") {
        await expect(page.getByTestId("workflow-step-agent-run")).toHaveText(words.agentRun.earlier.replace("{host}", "build-agent-07"));
        await expect(page.getByTestId("workflow-agent-run-live")).toHaveCount(0);
      } else if (state === "gone") {
        await expect(page.getByTestId("workflow-step-agent-run")).toContainText("build-agent-07");
      } else if (state === "lost") {
        await expect(page.getByTestId("workflow-step-message")).toContainText(words.codes.AGENT_RUN_LOST);
      } else if (state === "cancelled") {
        await expect(page.getByTestId("workflow-step-agent-run")).toHaveText(words.agentRun.stopping.replace("{host}", "build-agent-07"));
      } else if (state === "working" || state === "stopping" || state === "unheard") {
        await expect(page.getByTestId("workflow-agent-run-live").getByTestId("workflow-conversation-entry")).toHaveCount(2);
        await expect(page.getByTestId("workflow-step-agent-run")).toContainText("build-agent-07");
      } else if (state === "ended") {
        await expect(page.getByTestId("workflow-step-agent-run")).toContainText(ko.workflows.runView.agentRun.ended.replace("{host}", "build-agent-07"));
        await expect(page.getByTestId("workflow-agent-run-live")).toHaveCount(0);
      } else if (state === "withheld") await expect(page.getByTestId("workflow-step-live-said")).toHaveText(ko.workflows.runView.live.withheld);
      else {
        await expect(page.getByTestId("workflow-agent-run-answer")).toBeVisible();
        await expect(page.getByTestId("workflow-agent-run-conversation")).toHaveText(ended.conversationId);
        await expect(page.getByTestId("workflow-agent-run-transcript")).toHaveText(ended.transcriptPath);
        await expect(detail).not.toContainText(/conversationId|transcriptPath/);
      }
      // [TC-PDAUTO-426] What the run is on says so too: a Claude that has ended is not waited for.
      const facts = page.getByTestId("workflow-run-now-facts");
      if (state === "ended") await expect(facts).not.toContainText(ko.workflows.runView.waitingFor.job);
      if (state === "working") await expect(facts).toContainText(ko.workflows.runView.waitingFor.job);
      // [TC-PDAUTO-422] No button that the server would refuse: why, in a sentence.
      const refusal = page.getByTestId("workflow-step-continue-refusal");
      if (state === "stopping" || state === "cancelled") await expect(refusal).toHaveText(ko.workflows.errors.AGENT_RUN_STOPPING);
      else await expect(refusal).toHaveCount(0);
      if (state === "succeeded") {
        const costs = page.getByTestId("workflow-run-costs");
        await expect(costs).toContainText(ko.workflows.runView.cost.decisions.replace("{cost}", "$0.31"));
        await expect(costs).toContainText(ko.workflows.runView.cost.agentRun.replace("{cost}", "$1.42"));
        await expect(costs).not.toContainText(") (");
      }
      await expect(detail).not.toContainText(/session_id|"type"|workflow_|\{[a-z]+\}/);
      expect(await detail.locator("b, a").count()).toBe(0);
      await shot(page, `agent-run-${state}-${name}`);
      expect(await clipped(page, '[data-testid="workflow-step-detail"]')).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    }
  });
}

test("[TC-PDAUTO-380] the live conversation follows its end, and a reader who scrolled up stays where they read", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const server = await open(page, "working", "en");
  server.stream += Array.from({ length: 40 }, (_, index) => said(`Step ${index} of the work, said in a sentence.`)).join("");
  const box = page.getByTestId("workflow-step-conversation-box");
  await expect(box).toContainText("Step 39");
  const place = () => box.evaluate((part) => ({ top: part.scrollTop, left: part.scrollHeight - part.clientHeight - part.scrollTop }));
  await expect.poll(async () => (await place()).left).toBeLessThan(2);
  await box.evaluate((part) => { part.scrollTop = 100; });
  server.stream += said("The newest of all.");
  await expect(box).toContainText("The newest of all.");
  expect((await place()).top).toBe(100);
});

test("[TC-PDAUTO-375] the conversation of an ended agent.run is asked for when its button is pressed, and a file that is not there is said", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await open(page, "succeeded", "en");
  expect([server.conversations, server.outputs]).toEqual([0, 0]);
  await page.getByTestId("workflow-step-conversation-open").first().click();
  await expect(page.getByTestId("workflow-step-conversation-problem")).toHaveAttribute("data-code", "CONVERSATION_MISSING");
});

test("[TC-PDAUTO-434] a Claude that is known to be gone is not said to be unknown", async ({ page }) => {
  await open(page, "gone");
  const detail = page.getByTestId("workflow-step-detail");
  await expect(detail).toContainText(ko.workflows.runView.agentRun.gone.split("{host}")[1]!);
  await expect(detail).not.toContainText(ko.workflows.runView.codes.JOB_STOP_UNCONFIRMED);
});

test("[TC-PDAUTO-435] a step left for a person stops counting where its run ended, on its line and on the graph", async ({ page }) => {
  await open(page, "lost");
  const seven = ko.workflows.elapsed.seconds.replace("{s}", "7");
  await expect(page.locator('[data-step-id="s-work"]')).toContainText(seven);
  await expect(page.locator('.svelte-flow__node[data-id="work"]')).toContainText(seven);
});

test("[TC-PDAUTO-386] an agent.run in the editor says what it needs and what nobody can answer", async ({ page }) => {
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/?part=agent-run-node&lang=ko");
    await expect(page.getByTestId("workflow-field-permission")).toBeVisible();
    await expect(page.getByTestId("workflow-host-cannot")).toBeVisible();
    await page.getByTestId("workflow-field-permission").scrollIntoViewIfNeeded();
    await shot(page, `agent-run-editor-${name}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
});
