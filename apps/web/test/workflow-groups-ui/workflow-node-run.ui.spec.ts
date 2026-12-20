import { readFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { clipped, shot } from "./looks";

/** 「Run only this node」 in the real settings panel, with the server's answers stood in for (their shapes are the API's, `node-run.http.spec.ts`). */

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const LONG = `${"Move the customer portal to the new cluster. ".repeat(60)}\nhttps://example.test/${"a".repeat(180)}`;
const base = { workflowId: "w1", workflowName: "Plan check", version: 4, revision: 7, trigger: "manual", code: null, message: null, ownerId: "o", ownerName: "Owner", startedByName: "Owner", inputs: { target: "api" }, definition: null, changes: [], createdAt: "2026-12-16T03:00:00.000Z", startedAt: "2026-12-16T03:00:00.000Z", finishedAt: "2026-12-16T03:04:00.000Z", steps: [] };
const step = (nodeId: string, nodeType: string, over: Record<string, unknown>): Record<string, unknown> => ({ id: `s-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, carriedFromRunId: null, createdAt: "2026-12-16T03:00:00.000Z", startedAt: "2026-12-16T03:00:00.000Z", finishedAt: "2026-12-16T03:00:21.000Z", ...over });
const past = { ...base, id: "past", status: "handed-over", steps: [step("read", "host.exec", { output: { exitCode: 0, stdout: LONG } })] };
/** The words the panel is drawn with, so the assertion follows the catalogue. */
const korean = JSON.parse(readFileSync(new URL("../../src/lib/i18n/catalogs/app/ko.json", import.meta.url), "utf8")) as { workflows: { errors: Record<string, string> } };
const REASON = "The plan names both files it changes and a test for each, and the rollback is one command.";

/** `seen`: the run goes on until this settles, for a test that looks at it while it runs. */
async function open(page: Page, query: string, ended: Record<string, unknown>, seen?: Promise<void>): Promise<{ asked: unknown[] }> {
  const asked: unknown[] = [];
  let over = seen === undefined;
  void seen?.then(() => (over = true));
  let reads = 0;
  const answer = (route: Route, json: unknown, status = 200): Promise<void> => route.fulfill({ status, json });
  await page.route("**/api/workflows/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/node-runs")) {
      asked.push(route.request().postDataJSON());
      return answer(route, { run: { ...base, id: "made", status: "queued", onlyNodeId: "judge", dryRun: true } }, 202);
    }
    if (pathname.endsWith("/runs/past")) return answer(route, { run: past });
    if (pathname.endsWith("/runs/made")) {
      reads += 1;
      return answer(route, { run: reads < 2 || !over
        ? { ...base, id: "made", status: "running", onlyNodeId: "judge", dryRun: true, finishedAt: null, steps: [step("judge", "agent.judge", { status: "waiting", finishedAt: null })] }
        : { ...base, id: "made", onlyNodeId: "judge", dryRun: true, ...ended } });
    }
    return answer(route, { runs: [{ ...past, steps: undefined }, { ...base, id: "other", status: "succeeded", onlyNodeId: "judge", dryRun: true }], quietHidden: 0 });
  });
  await page.goto(`/?part=node-run&${query}`);
  await expect(page.getByTestId("part")).toBeVisible();
  return { asked };
}

/** The panel scrolls inside itself, so what is cut there is measured against its own box. */
async function inside(page: Page): Promise<string[]> {
  return page.getByTestId("workflow-node-run").evaluate((section) => {
    const box = section.getBoundingClientRect();
    return [...section.querySelectorAll<HTMLElement>("*")].filter((element) => {
      const own = element.getBoundingClientRect();
      return own.width > 0 && (own.right > box.right + 0.5 || own.left < box.left - 0.5);
    }).map((element) => element.dataset.testid ?? element.textContent!.trim().slice(0, 40));
  });
}

for (const size of SIZES) {
  for (const look of ["lang=en", "lang=ko", "lang=ko&dark"] as const) {
    test(`[TC-PDWEB-431] the values and the answer are whole in the panel, ${size.name} ${look}`, async ({ page }) => {
      await page.setViewportSize(size);
      let end = (): void => undefined;
      const seen = new Promise<void>((done) => (end = done));
      const { asked } = await open(page, look, { status: "succeeded", steps: [step("read", "host.exec", { carriedFromRunId: "past" }), step("judge", "agent.judge", { branch: "ready", output: { choice: "ready", reason: REASON, costUsd: 0.0213, durationMs: 21_000 } })] }, seen);
      const section = page.getByTestId("workflow-node-run");
      await section.getByTestId("workflow-node-run-open").click();
      await section.getByTestId("workflow-node-run-past").click();
      // A run of one node has values somebody put in, not a run's: it is not offered.
      await expect(page.getByRole("option")).toHaveCount(2);
      await page.getByRole("option").nth(1).click();
      const value = section.locator('[data-key="nodes.read.output.stdout"]').getByTestId("workflow-node-run-input");
      await expect(value).toHaveValue(LONG);
      // As long as an issue gets, a value leaves the button in reach.
      expect((await value.boundingBox())!.height).toBeLessThanOrEqual(130);
      await section.locator('[data-key="inputs.target"]').getByTestId("workflow-node-run-input").fill("docs");
      await section.getByTestId("workflow-node-run-submit").scrollIntoViewIfNeeded();
      expect(await inside(page)).toEqual([]);
      await shot(page, `node-run-values-${size.name}-${look.replace(/\W/g, "-")}`);
      await section.getByTestId("workflow-node-run-submit").click();
      await expect(section.getByTestId("workflow-node-run-cancel")).toBeVisible();
      end();
      await expect(section.getByTestId("workflow-node-run-choice")).toContainText("ready");
      await expect(section.getByTestId("workflow-node-run-reason")).toHaveText(REASON);
      await expect(section.getByTestId("workflow-node-run-cost")).toContainText("0.0213");
      await expect(section.getByTestId("workflow-node-run-link")).toHaveAttribute("href", "/workflows/runs/made");
      await expect(section.getByTestId("workflow-node-run-cancel")).toHaveCount(0);
      expect(asked).toEqual([{ nodeId: "judge", fromRunId: "past", inputs: { target: "docs" } }]);
      await section.getByTestId("workflow-node-run-result").scrollIntoViewIfNeeded();
      expect(await inside(page)).toEqual([]);
      expect(await clipped(page)).toEqual([]);
      await shot(page, `node-run-result-${size.name}-${look.replace(/\W/g, "-")}`);
    });
  }

  test(`[TC-PDWEB-431] a refusal and an answer that could not be used are said in the panel, ${size.name}`, async ({ page }) => {
    await page.setViewportSize(size);
    await open(page, "lang=ko", { status: "failed", steps: [step("judge", "agent.judge", {
      // What the engine keeps of a CLI that answered and then ended in an error (`JudgeFailure`).
      status: "failed", code: "JUDGE_FAILED", message: "The CLI ended in an error after it answered; the answer is kept on the step and was not used",
      output: { costUsd: 0.0213, durationMs: 21_000, failure: { exitCode: 1, isError: true, subtype: "success", terminalReason: "completed", stopReason: "refusal", apiErrorStatus: 529, numTurns: 2, hadStructuredOutput: true, answer: { choice: "ready", reason: REASON } } },
    })] });
    const section = page.getByTestId("workflow-node-run");
    await section.getByTestId("workflow-node-run-open").click();
    await page.route("**/node-runs", (route) => route.fulfill({ status: 400, json: { error: { code: "NODE_RUN_VALUES_MISSING", message: "Nothing was sent", details: { expressions: ["{{ nodes.read.output.stdout }}"] } } } }), { times: 1 });
    await section.getByTestId("workflow-node-run-submit").click();
    await expect(section.getByTestId("workflow-node-run-failure")).toContainText(korean.workflows.errors.NODE_RUN_VALUES_MISSING!);
    await section.getByTestId("workflow-node-run-submit").click();
    await expect(section.getByTestId("workflow-node-run-failed")).toBeVisible();
    expect(await inside(page)).toEqual([]);
    await section.getByTestId("workflow-node-run-result").scrollIntoViewIfNeeded();
    await shot(page, `node-run-failed-${size.name}`);
  });
}
