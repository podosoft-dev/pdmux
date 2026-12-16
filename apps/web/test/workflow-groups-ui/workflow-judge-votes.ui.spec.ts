import { expect, test } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { shot } from "./looks";

const fmt = (text: string, values: Record<string, string | number>): string => text.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));

/** A judge that asks several times, in the real settings panel: how it is set, and how its answers read after a run of it. */

const SIZES = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
const REASON = "The plan names both files it changes and a test for each, and the rollback is one command. It says nothing of https://example.test/a/very/long/path/that/does/not/break/anywhere/at/all/by/itself.";
const at = "2026-12-16T03:00:00.000Z";
const made = { id: "made", workflowId: "w1", workflowName: "Plan check", version: 4, revision: 7, trigger: "manual", status: "succeeded", code: null, message: null, ownerId: "o", ownerName: "Owner", startedByName: "Owner", inputs: {}, definition: null, changes: [], onlyNodeId: "judge", dryRun: true, createdAt: at, startedAt: at, finishedAt: "2026-12-16T03:01:03.000Z" };
const step = { id: "s", nodeId: "judge", nodeType: "agent.judge", status: "succeeded", attempt: 0, branch: "ready", code: null, message: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, carriedFromRunId: null, createdAt: at, startedAt: at, finishedAt: at };

for (const size of SIZES) {
  for (const look of ["lang=en", "lang=ko", "lang=ko&dark"] as const) {
    test(`[TC-PDWEB-434] [TC-PDWEB-435] the settings of several answers, and the answers, ${size.name} ${look}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.route("**/api/workflows/**", (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/node-runs")) return route.fulfill({ status: 202, json: { run: { ...made, status: "queued", steps: [] } } });
        const votes = [{ choice: "ready", reason: REASON }, { choice: "hold", reason: "No step says how to check it." }, { choice: "ready", reason: "" }];
        if (pathname.endsWith("/runs/made")) return route.fulfill({ json: { run: { ...made, steps: [{ ...step, output: { choice: "ready", reason: REASON, costUsd: 0.0639, durationMs: 63_000, votes } }] } } });
        return route.fulfill({ json: { runs: [], quietHidden: 0 } });
      });
      await page.goto(`/?part=node-run&${look}`);
      const config = async (): Promise<Record<string, unknown>> => JSON.parse((await page.getByTestId("value").textContent())!) as Record<string, unknown>;
      const votes = page.locator('[id="node-judge-votes"]');
      await expect(votes).toBeVisible();
      await expect(page.getByTestId("workflow-choice-unanimous")).toHaveCount(0);
      await expect(page.locator('[id="node-judge-undecided"]')).toHaveCount(0);

      await votes.fill("3");
      await expect(page.getByTestId("workflow-choice-unanimous")).toHaveCount(2);
      await page.getByTestId("workflow-choice-unanimous").first().click();
      await page.locator('[id="node-judge-undecided"]').click();
      // What needs every answer cannot be where a split goes: the first choice is not offered.
      await expect(page.getByRole("option")).toHaveCount(2);
      await page.getByRole("option").nth(1).click();
      expect(await config()).toMatchObject({ votes: 3, undecided: "hold", choices: [{ id: "ready", unanimous: true }, { id: "hold" }] });
      // Its name changes: what names it follows.
      await page.getByTestId("workflow-choice-id").nth(1).fill("");
      await page.getByTestId("workflow-choice-id").nth(1).pressSequentially("wait");
      expect(await config()).toMatchObject({ undecided: "wait", choices: [{ id: "ready" }, { id: "wait" }] });
      await page.getByTestId("workflow-choice-row").first().scrollIntoViewIfNeeded();
      await shot(page, `judge-votes-settings-${size.name}-${look.replace(/\W/g, "-")}`);
      await page.locator('[id="node-judge-undecided"]').scrollIntoViewIfNeeded();
      await shot(page, `judge-votes-fields-${size.name}-${look.replace(/\W/g, "-")}`);

      const section = page.getByTestId("workflow-node-run");
      await section.getByTestId("workflow-node-run-open").click();
      await section.locator('[data-key="nodes.read.output.stdout"]').getByTestId("workflow-node-run-input").fill("The plan");
      const words = (look === "lang=en" ? en : ko).workflows.nodeRun;
      await expect(section.getByTestId("workflow-node-run-real")).toHaveText(`${words.real} ${fmt(words.realVotes, { count: 3 })}`);
      await section.getByTestId("workflow-node-run-submit").click();
      const said = section.getByTestId("workflow-judge-votes");
      await expect(said.getByTestId("workflow-judge-votes-summary")).toHaveText(fmt((look === "lang=en" ? en : ko).workflows.runView.judge.votes, { asked: 3, count: 2, choice: "Good to go" }));
      await expect(said.getByTestId("workflow-judge-vote")).toHaveCount(3);
      // One reason, in one place: at its answer.
      await expect(section.getByText(REASON)).toHaveCount(1);
      await said.scrollIntoViewIfNeeded();
      const [box, held] = await Promise.all([said.boundingBox(), section.boundingBox()]);
      expect(box!.x + box!.width).toBeLessThanOrEqual(held!.x + held!.width + 0.5);
      expect(await said.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== "inline").length)).toBe(0);
      await shot(page, `judge-votes-answers-${size.name}-${look.replace(/\W/g, "-")}`);

      // Back to one answer: what only several give a meaning goes with it.
      await votes.fill("1");
      await expect(page.getByTestId("workflow-choice-unanimous")).toHaveCount(0);
      const once = await config();
      expect(once).not.toHaveProperty("undecided");
      expect(JSON.stringify(once)).not.toContain("unanimous");
    });
  }
}
