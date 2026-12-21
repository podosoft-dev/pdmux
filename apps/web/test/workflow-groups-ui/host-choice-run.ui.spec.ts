import { expect, test, type Locator, type Page } from "@playwright/test";
import english from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { bare, chose, clear, definition, EMOJI, LEFT_OUT, MANY, offer, picked, REASON, run, scored, seen, unclear, wanted, type Decider, type Raw } from "./host-choice-rows.fixture";
import { clipped, shot } from "./looks";
import { LONG, looking as pickLooking, TOOK } from "./pick-rows.fixture";
import { after, openRun } from "./run-rows.fixture";

/** What a run's page says of the host it chose: what the look saw and why it was not clear, what a script or an AI answered, and who decided. */
const copy = english.workflows.runView;
const detail = (page: Page): Locator => page.getByTestId("workflow-step-detail");
const rawKeys = (page: Page): Locator => page.getByTestId("workflow-step-output").locator("dt");
const chooser = (page: Page): Locator => page.getByTestId("workflow-step-result").locator('[data-key="chooser"] dd');
const list = (page: Page): Locator => page.getByTestId("workflow-look-list");

async function openStep(page: Page, nodeId: string, shown: Raw, decides: Decider = "ai", query = "lang=en", over = {}): Promise<void> {
  await openRun(page, query, shown, definition(decides, over));
  const line = page.locator(`[data-step-id="s-${nodeId}"]`);
  if ((await detail(page).count()) === 0 || (await line.getByTestId("workflow-step-detail").count()) === 0) await line.getByTestId("workflow-timeline-entry").click();
  await expect(detail(page)).toBeVisible();
}

test.describe("at a desk", () => {
  test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));

  test("[TC-PDWEB-549] a look says first that it was not clear and why, then shows the hosts in order with what speaks for each", async ({ page }) => {
    await openStep(page, "look", run(unclear(MANY, ["close", "busy"], { count: 56, hostsMore: 6 }), chose(EMOJI)));
    await expect(page.getByTestId("workflow-look-lead")).toHaveText(copy.look.unclearWhy);
    await expect(page.getByTestId("workflow-look-reasons").locator("li")).toHaveText(["The next account has about as much left: the two are within 10 percentage points.", copy.look.reasons.busy]);
    await expect(page.getByTestId("workflow-look-title")).toHaveText("Hosts with a free session, in the order they are tried: 56");
    await expect(list(page).getByTestId("workflow-look-name")).toHaveText([LONG, EMOJI, "build-3"]);
    await expect(page.getByTestId("workflow-look-more")).toHaveText("and 6 more");
    await shot(page, "look-unclear-1440-en");
    const first = list(page).getByTestId("workflow-look-host").first();
    await expect(first.locator("dt")).toHaveText(["Free sessions", copy.pick.left, "Account", "Load", "CPU", "Memory", "Tags"]);
    await expect(first.locator("dd")).toHaveText(["2", "50% of its 5h limit, measured 13:59:22", "claude:the-operations-team-of-the-customer-portal@mail.example.test", "0.5 on 8 cores", "12%", "42%", /^gpu, .*<b>bold<\/b>$/]);
    // A host that reports nothing has no zeros.
    await expect(list(page).getByTestId("workflow-look-host").nth(2).locator("dt")).toHaveText(["Free sessions", copy.pick.left]);
    await expect(list(page).getByTestId("workflow-look-host").nth(2)).toContainText(copy.pick.notMeasured);
    await page.getByTestId("workflow-look-toggle").click();
    await expect(page.getByTestId("workflow-look-host")).toHaveCount(50);
    await expect(page.getByTestId("workflow-look-rest")).toHaveAttribute("start", "4");
    await expect(page.getByTestId("workflow-look-blocked")).toHaveText([copy.look.blocked.load, copy.look.blocked.cpu, copy.look.blocked.memory, copy.look.blockedOther]);
    await expect(page.locator("main b")).toHaveCount(0);
    // Said once: the hosts are not in the plain rows again.
    for (const raw of ["hostsMore", "remainingPct", "memPct", "freeSessions", "id-build-3"]) await expect(detail(page)).not.toContainText(raw);
  });

  test("[TC-PDWEB-549] a look that was clear says so, and shows the few hosts there are without a press", async ({ page }) => {
    await openStep(page, "look", run(clear([seen("build-1", { usage: { remainingPct: 90, window: "session", measuredAt: after(-40), stale: false } }), bare("build-2")]), picked("build-1")));
    await expect(page.getByTestId("workflow-look-lead")).toHaveText(copy.look.clear);
    await expect(page.getByTestId("workflow-look-reasons")).toHaveCount(0);
    await expect(page.getByTestId("workflow-look-host")).toHaveCount(2);
    await expect(page.getByTestId("workflow-look-toggle")).toHaveCount(0);
  });

  test("[TC-PDWEB-549] a judge shows the host it chose, its reason as text, what it could choose from and what it cost", async ({ page }) => {
    await openStep(page, "decide", run(unclear(MANY, ["close"]), chose(EMOJI)));
    await expect(page.getByTestId("workflow-judge-host-name")).toHaveText(EMOJI);
    await expect(page.getByTestId("workflow-judge-host-reason")).toHaveText(REASON, { useInnerText: true });
    await expect(detail(page).locator("img, a[href*='example.test']")).toHaveCount(0);
    expect(await page.title()).not.toBe("ran");
    await expect(page.getByTestId("workflow-judge-host-offered").locator("li")).toHaveText([LONG, EMOJI, "build-3", "and 4 more"]);
    await expect(detail(page)).toContainText("$0.04");
    await expect(rawKeys(page)).not.toContainText(["offered"]);
    await expect(detail(page).getByText(EMOJI, { exact: true })).toHaveCount(2);
    await shot(page, "judge-host-1440-en");
  });

  test("[TC-PDWEB-549] a judge with one host to choose from says nobody was asked, and no cost", async ({ page }) => {
    await openStep(page, "decide", run(unclear([bare("build-3")], ["unknown"]), chose("build-3", { reason: "", asked: false, costUsd: null, durationMs: null, offered: offer("build-3"), offeredMore: undefined })));
    await expect(page.getByTestId("workflow-judge-host-alone")).toHaveText(copy.judgeHost.alone);
    await expect(page.getByTestId("workflow-judge-host-offered")).toHaveCount(0);
    await expect(page.getByTestId("workflow-judge-host-reason")).toHaveCount(0);
    await expect(detail(page)).not.toContainText("$");
  });

  test("[TC-PDWEB-549] a judge run by itself from the editor says the host it chose and why", async ({ page }) => {
    const { steps: _steps, ...rest } = run() as { steps: unknown };
    const made = { ...rest, onlyNodeId: "judge" };
    await page.route("**/api/workflows/**", (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/node-runs")) return route.fulfill({ status: 202, json: { run: { ...made, id: "made", status: "queued", steps: [] } } });
      if (pathname.endsWith("/runs/made")) return route.fulfill({ json: { run: { ...made, id: "made", status: "succeeded", finishedAt: after(20), steps: [{ ...chose(EMOJI), nodeId: "judge" }] } } });
      return route.fulfill({ json: { runs: [], quietHidden: 0 } });
    });
    await page.goto("/?part=node-run&lang=en");
    const section = page.getByTestId("workflow-node-run");
    await section.getByTestId("workflow-node-run-open").click();
    await section.locator('[data-key="nodes.read.output.stdout"]').getByTestId("workflow-node-run-input").fill("The plan");
    await section.getByTestId("workflow-node-run-submit").click();
    await expect(section.getByTestId("workflow-judge-host-name")).toHaveText(EMOJI);
    await expect(section.getByTestId("workflow-judge-host-offered").locator("li")).toHaveCount(4);
  });

  test("[TC-PDWEB-549] an answer that was not used names its host, in the last try and the ones before", async ({ page }) => {
    const failure = (choice: string): Raw => ({ answer: { choice, reason: "Why not" } });
    const tried = { startedAt: after(3), at: after(5), code: "JUDGE_NO_ANSWER", message: "Not one of the hosts", failure: failure(`id-${LONG}`), offered: offer(LONG) };
    const broken = chose(EMOJI);
    const output = { failure: failure("id-build-3"), offered: offer("build-3", EMOJI), previousAttempts: [tried] };
    await openStep(page, "decide", run(unclear(MANY, ["close"]), { ...broken, status: "failed", branch: null, code: "JUDGE_NO_ANSWER", message: "Not one of the hosts", attempt: 1, output }, picked("build-3")));
    await expect(detail(page)).toContainText("build-3");
    await expect(detail(page)).not.toContainText("id-build-3");
    await expect(detail(page)).not.toContainText(`id-${LONG}`);
  });

  test("[TC-PDWEB-549] a pick says the AI chose its host, which hosts it was asked for first, and what it did not go by", async ({ page }) => {
    await openStep(page, "pick", run(unclear(MANY, ["close"]), chose(EMOJI), picked(EMOJI, wanted([EMOJI, LONG], LEFT_OUT, { ignoredMore: 3 }))));
    await expect(chooser(page)).toHaveText("the AI in “Ask which”");
    await expect(page.getByTestId("workflow-prefer-used").locator("li")).toHaveText([EMOJI, LONG]);
    const left = page.getByTestId("workflow-prefer-ignored");
    await expect(left.locator("li bdi")).toHaveText(LEFT_OUT.map((one) => one.name as string));
    await expect(left.locator("li span")).toHaveText([copy.prefer.reasons.unknown, copy.prefer.reasons.ambiguous, copy.prefer.reasons["not-candidate"], copy.pick.unknownReason]);
    await expect(left).toContainText("and 3 more");
    await expect(rawKeys(page)).not.toContainText(["prefer"]);
    await expect(detail(page)).not.toContainText("not-candidate");
    await shot(page, "pick-prefer-1440-en");
  });

  test("[TC-PDWEB-549] a pick says a script chose, or the order alone and that the script had failed", async ({ page }) => {
    await openStep(page, "pick", run(unclear(MANY, ["close"]), scored(`id-${EMOJI}\n`), picked(EMOJI, wanted([EMOJI]))), "script");
    await expect(chooser(page)).toHaveText("the script in “Score them”");
    await openStep(page, "pick", run(unclear(MANY, ["close"]), scored("", { status: "failed", code: "EXIT_NONZERO", message: "The command exited with 1" }), picked(LONG)), "script");
    await expect(chooser(page)).toHaveText("the order set in this step, since “Score them” failed");
    await expect(page.getByTestId("workflow-pick-prefer")).toHaveCount(0);
    await openStep(page, "pick", run(clear([seen("build-1")]), picked("build-1")), "script");
    await expect(chooser(page)).toHaveText(copy.prefer.order);
  });

  test("[TC-PDWEB-549] while the pick waits, what it was asked for first is in sight, and nobody is said to have chosen", async ({ page }) => {
    const waiting = picked("build-3", undefined, { status: "waiting", waitingFor: "pick", finishedAt: null, output: { skipped: [], prefer: wanted([], [{ name: "build-3", reason: "not-candidate" }]) } });
    await openStep(page, "pick", run(unclear(MANY, ["close"]), chose("build-3"), waiting));
    await expect(page.getByTestId("workflow-prefer-ignored")).toContainText(copy.prefer.reasons["not-candidate"]);
    await expect(chooser(page)).toHaveCount(0);
  });

  test("[TC-PDWEB-549] a run from before, and a reader who is not given the hosts, see nothing of it and no claim", async ({ page }) => {
    await openRun(page, "lang=en", { ...pickLooking(null), steps: [...(pickLooking(null).steps as Raw[]).slice(0, 1), picked("build-2", undefined, { output: TOOK })] });
    await page.locator('[data-step-id="s-pick"]').getByTestId("workflow-timeline-entry").click();
    await expect(detail(page)).toBeVisible();
    await expect(page.locator('[data-key="chooser"]')).toHaveCount(0);
    const withheld = definition("ai");
    for (const node of withheld.nodes) if (node.id === "pick") delete node.config.prefer;
    await openRun(page, "lang=en", run(unclear([], ["close"], { hosts: undefined, count: undefined }), chose("build-3", { hostId: undefined, hostLabel: undefined, reason: undefined, offered: undefined, offeredMore: undefined }), picked("build-3")), withheld);
    for (const nodeId of ["look", "decide", "pick"]) {
      await page.locator(`[data-step-id="s-${nodeId}"]`).getByTestId("workflow-timeline-entry").click();
      await expect(page.locator(`[data-step-id="s-${nodeId}"]`).getByTestId("workflow-step-detail")).toBeVisible();
      for (const absent of ["workflow-look-title", "workflow-look-host", "workflow-judge-host", "workflow-pick-prefer"]) await expect(page.getByTestId(absent)).toHaveCount(0);
      await expect(page.locator('[data-key="chooser"]')).toHaveCount(0);
    }
  });
});

for (const [width, lang, catalog] of [[1440, "ko", korean], [768, "en", english], [390, "ko", korean], [320, "ko", korean], [320, "en", english]] as const) {
  test(`[TC-PDWEB-549] fifty hosts, long names and every reason are whole on screen (${width} ${lang})`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 900 ? 844 : 900 });
    const steps = [unclear(MANY, ["unknown", "close", "busy", "asleep"], { count: 56, hostsMore: 6 }), chose(EMOJI), picked(EMOJI, wanted([EMOJI, LONG], LEFT_OUT, { usedMore: 2, ignoredMore: 3 }))];
    for (const nodeId of ["look", "decide", "pick"]) {
      await openStep(page, nodeId, run(...steps), "ai", `lang=${lang}${width === 390 ? "&dark=1" : ""}`);
      const toggle = page.getByTestId("workflow-look-toggle");
      await shot(page, `${nodeId}-${width}-${lang}`);
      if (nodeId === "look") {
        if (width < 900) expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(28);
        await toggle.click();
        await expect(page.getByTestId("workflow-look-host")).toHaveCount(50);
        await expect(page.getByTestId("workflow-look-reasons").locator("li")).toHaveCount(4);
        await expect(page.getByTestId("workflow-look-reasons")).toContainText(catalog.workflows.runView.pick.unknownReason);
      }
      expect(await clipped(page, "[data-testid='workflow-step-detail']")).toEqual([]);
      const lefts = await page.locator("[data-testid='workflow-look-name']").evaluateAll((names) => [...new Set(names.map((name) => Math.round(name.getBoundingClientRect().left)))]);
      // One left line, whatever the number before the name is.
      expect(lefts.length).toBe(nodeId === "look" ? 1 : 0);
    }
  });
}
