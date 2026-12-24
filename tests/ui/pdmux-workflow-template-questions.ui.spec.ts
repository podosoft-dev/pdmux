import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";
import { fetchRoute } from "../helpers/pdmux-route";

/**
 * The new-workflow dialog asks an issue template for its connection, repository and labels
 * before it makes it, in the same dialog: Back returns to the list and keeps nothing, an
 * answer the definition would refuse stands at its field and makes nothing, and the
 * definition made holds only the labels written.
 *
 * A template that starts a coding CLI also needs an AI. With one in the settings it is chosen already and the questions open at the
 * click, so the file adds one; without any, the person chooses a program first.
 */
const AI = "e2e-questions-ai";

const made: string[] = [];
let flagWas = false;

async function setFlag(request: APIRequestContext, on: boolean): Promise<void> {
  expect((await request.put("/api/account/settings", { data: { workflowsEnabled: on } })).ok()).toBe(true);
}

type Listed = { connections: Array<{ kind: string; name: string }> };

/** The real connection list, cut to the rows `keep` names: the dialog then sees exactly those. */
async function onlyConnections(page: Page, keep: (row: { kind: string; name: string }) => boolean): Promise<void> {
  await page.route("**/api/http-connections", async (route) => {
    const response = await fetchRoute(route);
    const body = (await response.json()) as Listed;
    await route.fulfill({ response, json: { ...body, connections: body.connections.filter(keep) } });
  });
}

async function makeConnection(request: APIRequestContext, name: string): Promise<string> {
  const created = await request.post("/api/http-connections", {
    data: { name, baseUrl: "https://tracker.example.com", methods: ["GET", "POST", "PUT"], headers: [], internal: false, kind: "jira", deployment: "cloud" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return ((await created.json()) as { id: string }).id;
}

async function openQuestions(page: Page, id: string): Promise<void> {
  await ready(page, "/workflows");
  await page.getByTestId("workflow-new").click();
  await page.locator(`[data-testid="workflow-template"][data-template="${id}"]`).click();
  await expect(page.getByTestId("workflow-template-questions")).toHaveAttribute("data-template", id);
}

/** The workflow the dialog made, by the editor's address; it is deleted after the file. */
async function madeDefinition(page: Page): Promise<string> {
  await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}/);
  const id = /\/workflows\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  made.push(id);
  const response = await page.request.get(`/api/workflows/${id}`);
  expect(response.ok()).toBe(true);
  return JSON.stringify(await response.json());
}

/** Each node's `questions` setting in a made workflow, as parsed data. */
function questionsOf(made: string): unknown[] {
  const body = JSON.parse(made) as { workflow?: { definition?: { nodes?: Array<{ config?: { questions?: unknown } }> } } };
  return (body.workflow?.definition?.nodes ?? []).flatMap((node) => (node.config?.questions === undefined ? [] : [node.config.questions]));
}

test.describe("the new-workflow dialog's questions", { tag: "@exclusive" }, () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ request }) => {
    const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
    flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
    await setFlag(request, true);
    await request.delete(`/api/ais/${AI}?confirm=true`);
    const added = await request.post("/api/ais", { data: { key: AI, kind: "ai", label: "E2E questions AI", spec: { program: "claude" } } });
    expect(added.ok(), await added.text()).toBe(true);
  });

  test.afterAll(async ({ request }) => {
    for (const id of made) await request.delete(`/api/workflows/${id}`);
    await request.delete(`/api/ais/${AI}?confirm=true`);
    await setFlag(request, flagWas);
  });

  test("[TC-PDWEB-348] an issue template opens its questions in the same dialog, and Back returns to the list keeping nothing", async ({ page }) => {
    await openQuestions(page, "githubIssues");
    const gallery = page.getByTestId("workflow-gallery");
    await expect(gallery).toHaveAttribute("data-step", "questions");
    await expect(page.getByTestId("workflow-template")).toHaveCount(0);
    // The first field has the focus.
    await expect(page.locator("[data-template-field]").first()).toBeFocused();
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await page.getByTestId("template-progress").click();
    await expect(page.getByTestId("template-progress-labels")).toBeVisible();

    await page.getByTestId("template-back").click();
    await expect(gallery).toHaveAttribute("data-step", "list");
    await expect(page.locator('[data-testid="workflow-template"][data-template="githubIssues"]')).toBeFocused();
    await page.locator('[data-testid="workflow-template"][data-template="githubIssues"]').click();
    await expect(page.locator('[data-template-field="project"]')).toHaveValue("");
    await expect(page.getByTestId("template-progress-labels")).toHaveCount(0);
    // A template that asks nothing is still made on the click.
    await page.getByTestId("template-back").click();
    await page.locator('[data-testid="workflow-template"][data-template="blank"]').click();
    expect(await madeDefinition(page)).not.toContain("issue.find");
  });

  test("[TC-PDAUTO-734] with an AI the questions open at the click and the workflow names it; with none it says so, and a program is chosen first", async ({ page }) => {
    const make = async (): Promise<Array<Record<string, unknown>>> => {
      await page.locator('[data-template-field="project"]').fill("octo/app");
      await page.locator('[data-template-field="label"]').fill("queue");
      await page.getByTestId("template-create").click();
      const { workflow } = JSON.parse(await madeDefinition(page)) as { workflow: { definition: { nodes: Array<{ type: string; config: Record<string, unknown> }> } } };
      return workflow.definition.nodes.filter(({ type }) => type === "session.pick" || type === "agent.start").map(({ config }) => config);
    };
    await openQuestions(page, "githubIssues");
    await expect(page.getByTestId("template-coder-none")).toHaveCount(0);
    const named = await make();
    expect(named.length).toBeGreaterThan(1);
    expect(named.filter(({ ai }) => ai !== undefined).length).toBeGreaterThan(0);
    expect(named.filter(({ program }) => program !== undefined)).toEqual([]);

    // The real list with every one switched off, whatever AIs this stack holds.
    await page.route("**/api/ais", async (route) => {
      const response = await fetchRoute(route);
      const body = (await response.json()) as { ais: object[] };
      await route.fulfill({ response, json: { ...body, ais: body.ais.map((one) => ({ ...one, enabled: false })) } });
    });
    await ready(page, "/workflows");
    await page.getByTestId("workflow-new").click();
    await expect(page.getByTestId("template-coder-none")).toHaveAttribute("data-why", "none");
    // Not the program a host may have had chosen already.
    await page.getByTestId("template-coder-select").click();
    await page.locator('[role="option"][data-program="claude"]').click();
    await page.locator('[data-testid="workflow-template"][data-template="githubIssues"]').click();
    await expect(page.getByTestId("workflow-template-questions")).toHaveAttribute("data-template", "githubIssues");
    const own = await make();
    expect(own.map(({ ai, program }) => [ai, program])).toEqual(named.map(() => [undefined, "claude"]));
  });

  test("[TC-PDWEB-349] a missing or malformed repository stands at its field and makes nothing; the answers make the definition", async ({ page }) => {
    await openQuestions(page, "githubIssues");
    // Without a person (chosen at first) a run picks issues by a label or an author.
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.getByTestId("template-create").click();
    const problem = page.locator('[data-testid="template-problem"][data-field="project"]');
    await expect(problem).toBeVisible();
    await expect(page.locator('[data-template-field="project"]')).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator('[data-template-field="project"]')).toBeFocused();
    // The error takes the hint's place: both would name the shape.
    await expect(page.locator("#template-project-help")).toHaveCount(0);
    await expect(page).toHaveURL(/\/workflows$/);
    await page.locator('[data-template-field="project"]').fill("octo");
    await page.getByTestId("template-create").click();
    await expect(problem).toBeVisible();
    await expect(page).toHaveURL(/\/workflows$/);

    await page.locator('[data-template-field="project"]').fill("octo/app");
    await expect(problem).toHaveCount(0);
    await expect(page.locator("#template-project-help")).toBeVisible();
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.getByTestId("template-progress").click();
    await page.locator('[data-template-field="started"]').fill("doing");
    await page.getByTestId("template-create").click();
    const definition = await madeDefinition(page);
    expect(definition).toContain('"project":"octo/app"');
    expect(definition).toContain('"labels":["queue"]');
    expect(definition).toContain('"addLabels":["doing"]');
    expect(definition).not.toMatch(/"addLabels":\["queue"\]|"removeLabels":\["queue"\]/);
  });

  test("[TC-PDWEB-350] with no connection of the kind it says so and still makes the workflow; with one, it is chosen already", async ({ page, request }) => {
    // Whatever Jira connections this stack holds, the dialog sees none here, then only the one made below.
    await onlyConnections(page, () => false);
    await openQuestions(page, "jiraIssues");
    await expect(page.getByTestId("template-connection-none")).toBeVisible();
    await page.locator('[data-template-field="project"]').fill("OPS");
    // Asking a person needs no label: the definition then holds none.
    await page.locator('[data-testid="template-runs-choice"][data-runs="asks"]').click();
    await page.getByTestId("template-create").click();
    const definition = await madeDefinition(page);
    expect(definition).toContain('"connection":"jira"');
    expect(definition).not.toContain('"labels"');

    const connectionId = await makeConnection(request, "tracker-e2e");
    await page.unrouteAll();
    await onlyConnections(page, (row) => row.name === "tracker-e2e");
    try {
      await openQuestions(page, "jiraIssues");
      await expect(page.getByTestId("template-connection")).toHaveText("tracker-e2e");
      await expect(page.getByTestId("template-connection")).toBeFocused();
    } finally {
      await request.delete(`/api/http-connections/${connectionId}`);
    }
  });

  test("[TC-PDWEB-351] Enter in a field creates, Escape closes, and on a phone the dialog scrolls with 44px targets", async ({ page, browser }) => {
    await openQuestions(page, "issueEndToEnd");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workflow-gallery")).toHaveCount(0);
    await openQuestions(page, "issueEndToEnd");
    await page.locator('[data-template-field="project"]').fill("octo/app");
    // Without a person (chosen at first) a run picks issues by a label or an author.
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.locator('[data-template-field="project"]').press("Enter");
    expect(await madeDefinition(page)).toContain('"repo":"github.com/octo/app"');

    const phone = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
    try {
      const small = await phone.newPage();
      await openQuestions(small, "githubIssues");
      await small.getByTestId("template-progress").click();
      const sizes = await small.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
        const body = document.querySelector('[data-testid="template-questions-body"]') as HTMLElement;
        return { create: box('[data-testid="template-create"]'), back: box('[data-testid="template-back"]'), field: box('[data-template-field="project"]'), scrolls: body.scrollHeight > body.clientHeight };
      });
      expect(sizes).toEqual({ create: expect.any(Number), back: expect.any(Number), field: expect.any(Number), scrolls: true });
      for (const height of [sizes.create, sizes.back, sizes.field]) expect(height).toBeGreaterThanOrEqual(44);
      await small.getByTestId("template-create").scrollIntoViewIfNeeded();
      await expect(small.getByTestId("template-create")).toBeInViewport();
    } finally {
      await phone.close();
    }
  });

  test("[TC-PDWEB-362] with two connections one must be chosen; a list that is refused says so and still makes the workflow", async ({ page, request }) => {
    const ids = [await makeConnection(request, "tracker-e2e-a"), await makeConnection(request, "tracker-e2e-b")];
    try {
      await onlyConnections(page, (row) => row.name.startsWith("tracker-e2e-"));
      await openQuestions(page, "jiraIssues");
      await expect(page.getByTestId("template-connection")).toBeFocused();
      await page.locator('[data-template-field="project"]').fill("OPS");
      await page.locator('[data-template-field="label"]').fill("queue");
      await page.getByTestId("template-create").click();
      await expect(page.locator('[data-testid="template-problem"][data-field="connection"]')).toBeVisible();
      await expect(page.getByTestId("template-connection")).toHaveAttribute("aria-invalid", "true");
      await expect(page).toHaveURL(/\/workflows$/);
      await page.getByTestId("template-connection").click();
      await page.getByRole("option", { name: "tracker-e2e-b" }).click();
      await expect(page.locator('[data-testid="template-problem"][data-field="connection"]')).toHaveCount(0);
      await page.getByTestId("template-create").click();
      expect(await madeDefinition(page)).toContain('"connection":"tracker-e2e-b"');
    } finally {
      for (const id of ids) await request.delete(`/api/http-connections/${id}`);
    }

    // Not measured against a real refusal: any failed read is the same branch of the dialog.
    await page.unrouteAll();
    await page.route("**/api/http-connections", (route) => route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "Forbidden" } } }));
    await openQuestions(page, "jiraIssues");
    await expect(page.getByTestId("template-connection-unread")).toBeVisible();
    await page.locator('[data-template-field="project"]').fill("OPS");
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.getByTestId("template-create").click();
    expect(await madeDefinition(page)).toContain('"connection":"jira"');
  });

  test("[TC-PDWEB-363] a double click on Create makes one workflow", async ({ page, request }) => {
    const count = async (): Promise<number> => ((await (await request.get("/api/workflows")).json()) as { workflows: unknown[] }).workflows.length;
    const before = await count();
    await openQuestions(page, "issueEndToEnd");
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await page.locator('[data-template-field="label"]').fill("queue");
    await page.getByTestId("template-create").dblclick();
    await madeDefinition(page);
    await page.waitForTimeout(1_000);
    expect(await count()).toBe(before + 1);
  });

  test("[TC-PDWEB-364] on a phone the title and both buttons stay put, side by side, and only the questions scroll; with the keyboard open the field and Create are reachable", async ({ browser }) => {
    for (const [width, height] of [[320, 568], [390, 844], [320, 300], [390, 420]] as const) {
      const phone = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
      try {
        const small = await phone.newPage();
        await openQuestions(small, "githubIssues");
        await small.getByTestId("template-progress").click();
        const create = small.getByTestId("template-create");
        const back = small.getByTestId("template-back");
        const title = small.getByTestId("workflow-gallery").getByRole("heading");
        for (const shown of [create, back, title]) await expect(shown).toBeInViewport({ ratio: 1 });
        const [c, b] = [await create.boundingBox(), await back.boundingBox()];
        expect([width, Math.round(c?.y ?? 0)]).toEqual([width, Math.round(b?.y ?? -1)]);
        const before = await create.boundingBox();
        await small.getByTestId("template-questions-body").evaluate((body) => body.scrollTo(0, body.scrollHeight));
        expect(await create.boundingBox()).toEqual(before);
        await expect(title).toBeInViewport({ ratio: 1 });
        // The keyboard's place: a field at the bottom of the questions takes the focus.
        await small.locator('[data-template-field="blocked"]').focus();
        await expect(small.locator('[data-template-field="blocked"]')).toBeInViewport({ ratio: 1 });
        await expect(create).toBeInViewport({ ratio: 1 });
        // A low window (the keyboard open) keeps the button row slim: 44px buttons with 8px above and
        // below them, not 16 (76px of 300 before).
        const around = await small.evaluate(() => {
          const create = document.querySelector('[data-testid="template-create"]') as HTMLElement;
          const row = create.parentElement?.getBoundingClientRect();
          const above = create.parentElement?.previousElementSibling?.getBoundingClientRect();
          const dialog = document.querySelector('[data-testid="workflow-gallery"]')?.getBoundingClientRect();
          return [Math.round((row?.top ?? 0) - (above?.bottom ?? 0)), Math.round((dialog?.bottom ?? 0) - (row?.bottom ?? 0))];
        });
        if (height < 480) expect.soft(around, `${width}x${height}`).toEqual([8, 8]);
        // A low window: the dialog takes its whole height, so its edge does not cut across the tab bar.
        const edges = await small.getByTestId("workflow-gallery").boundingBox();
        if (height < 480) expect.soft([Math.round(edges?.y ?? -1), Math.round((edges?.y ?? 0) + (edges?.height ?? 0))], `${width}x${height}`).toEqual([0, height]);
      } finally {
        await phone.close();
      }
    }

    // The keyboard opens after the field takes the focus: the window gets lower under it, and the field stays whole in view.
    // On a slow phone (the CPU at a quarter), measured once the dialog has settled at the window's height. The dialog
    // used to take 100ms to follow the window (shadcn's `duration-100` made its height a transition): the field was
    // scrolled against the height the dialog started at and ended under the fold, and a measure taken inside those
    // 100ms still passed, so a quiet machine passed and a loaded one failed.
    for (const [width, height, keyboard] of [[320, 568, 300], [390, 844, 460]] as const) {
      const phone = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
      try {
        const small = await phone.newPage();
        await openQuestions(small, "githubIssues");
        await small.getByTestId("template-progress").click();
        const field = small.locator('[data-template-field="blocked"]');
        await (await phone.newCDPSession(small)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await field.focus();
        await small.setViewportSize({ width, height: keyboard });
        const gallery = small.getByTestId("workflow-gallery");
        await expect.poll(async () => Math.round((await gallery.boundingBox())?.height ?? 0), `${width}x${keyboard}`).toBe(keyboard);
        const [box, body] = [await field.boundingBox(), await small.getByTestId("template-questions-body").boundingBox()];
        expect.soft((box?.y ?? 0) >= (body?.y ?? 0) - 1 && (box?.y ?? 0) + (box?.height ?? 0) <= (body?.y ?? 0) + (body?.height ?? 0) + 1, `${width}x${height} to ${keyboard}`).toBe(true);
        await expect.soft(small.getByTestId("template-create"), `${width}x${keyboard}`).toBeInViewport({ ratio: 1 });
      } finally {
        await phone.close();
      }
    }
  });

  test("[TC-PDWEB-365] how it runs: without a person is chosen first, needs a label or an author, and makes a workflow nobody has to answer; asking a person makes the one of before", async ({ page }) => {
    await openQuestions(page, "issueEndToEnd");
    const choice = (runs: string) => page.locator(`[data-testid="template-runs-choice"][data-runs="${runs}"]`);
    await expect(choice("alone")).toHaveAttribute("aria-checked", "true");
    await expect(choice("asks")).toHaveAttribute("aria-checked", "false");
    const create = page.getByTestId("template-create");
    const why = page.getByTestId("template-needs-filter");
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await expect(create).toBeDisabled();
    await expect(why).toBeVisible();
    // What the window says of itself is the template's (a person reads it behind the hint beside the title); the hints, the reason at Create, each choice's words and the info box are this template's.
    const words = (await page.locator("html").getAttribute("lang"))?.startsWith("ko") ? korean.workflows : english.workflows;
    const form = page.getByTestId("workflow-template-questions");
    await expect(page.getByTestId("template-description")).toHaveText(words.templates.issueEndToEnd.description);
    await expect(form).toContainText(words.gallery.labelHelpAlone);
    await expect(form).toContainText(words.gallery.authorHelpAlone.github);
    await expect(why).toHaveText(words.gallery.needsFilter.github);
    for (const runs of ["alone", "asks"] as const) {
      await expect(choice(runs).getByTestId("template-runs-what")).toHaveText(words.gallery.how.issueEndToEnd[runs].what);
      await expect(choice(runs).getByTestId("template-runs-risk")).toHaveText(words.gallery.how.issueEndToEnd[runs].risk);
    }
    // What a label is, is behind the hint beside it; what one may be typed as stands under the field.
    await expect(page.locator("#template-label-help")).toHaveText(words.gallery.labelHelpAlone);
    await expect(page.locator("#template-label-about")).toHaveText(words.gallery.labelHelp);
    const info = form.getByTestId("info-hint").and(page.getByRole("button", { name: words.gallery.runs }));
    await info.click();
    await expect(page.getByTestId("template-runs-info")).toContainText(words.gallery.runsInfo.alone);
    await expect(page.getByTestId("template-runs-again")).toHaveText(words.gallery.how.issueEndToEnd.alone.again);
    await info.click();
    await page.mouse.move(0, 0);
    await expect(create).toHaveAttribute("aria-describedby", "template-needs-filter");
    // Enter in a field makes nothing either.
    await page.locator('[data-template-field="project"]').press("Enter");
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(/\/workflows$/);
    await page.locator('[data-template-field="author"]').fill("reporter-e2e");
    await expect(why).toHaveCount(0);
    await create.click();
    const alone = await madeDefinition(page);
    expect(alone).not.toContain('"type":"approval"');
    expect(alone).toContain('"permissionMode":"auto"');
    expect(alone).not.toContain('"permissionMode":"default"');
    // Read as data, not as text: a field the templates add to `questions` must not break this.
    const questions = questionsOf(alone);
    expect(questions).toHaveLength(2);
    for (const asked of questions) expect(asked).toMatchObject({ by: "ai", personMinutes: 30 });
    expect(alone).toContain('"author":"reporter-e2e"');
    expect(alone).not.toContain('"allowBypass":true');

    await openQuestions(page, "issueEndToEnd");
    await choice("asks").click();
    await expect(choice("asks")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("template-description")).toHaveText(words.templates.issueEndToEnd.description);
    await expect(page.locator("#template-label-help")).toHaveText(words.gallery.labelEmpty);
    await expect(page.locator("#template-label-about")).toHaveText(words.gallery.labelHelp);
    await expect(form).toContainText(words.gallery.authorHelp.github);
    await page.locator('[data-template-field="project"]').fill("octo/app");
    await expect(why).toHaveCount(0);
    await expect(create).toBeEnabled();
    await create.click();
    const asks = await madeDefinition(page);
    expect(asks).toContain('"type":"approval"');
    expect(asks).toContain('"permissionMode":"default"');
    expect(asks).not.toContain('"questions"');
    expect(asks).not.toContain('"author"');
  });
  test("[TC-PDWEB-383] a queue says for each choice what it does, that it does not push, when it closes, when a person is asked", async ({ page }) => {
    const ko = (await page.locator("html").getAttribute("lang"))?.startsWith("ko") ?? false;
    const words = ko ? korean.workflows : english.workflows;
    // What each text must say, read off the English catalogue whatever the page's language (the public
    // repository holds no Korean prose): a catalogue that stops saying one of these fails here. Every
    // sentence is held to the definition it describes by [TC-PDWEB-396].
    const facts = {
      alone: [/Nobody is asked/u, /new commits and nothing uncommitted/u, /closes the issue|moves the issue to Done/u, /waits 30 minutes for you/u, /ends with a comment and is left to you/u],
      asks: [/before each issue starts/u, /you say whether the work is done/u, /closes the issue|moves the issue to Done/u],
    };
    const choice = (runs: string) => page.locator(`[data-testid="template-runs-choice"][data-runs="${runs}"]`);
    const line = page.getByTestId("template-description");
    for (const id of ["githubIssues", "jiraIssues"] as const) {
      await openQuestions(page, id);
      expect(english.workflows.templates[id].description).toMatch(/never pushes/u);
      for (const runs of ["alone", "asks"] as const) {
        await choice(runs).click();
        await expect(line).toHaveText(words.templates[id].description);
        await expect(choice(runs).getByTestId("template-runs-what")).toHaveText(words.gallery.how[id][runs].what);
        for (const fact of facts[runs]) expect(english.workflows.gallery.how[id][runs].what).toMatch(fact);
      }
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("workflow-gallery")).toHaveCount(0);
    }
  });

  test("[TC-PDWEB-398][TC-PDWEB-399] the questions stay where they are when the choice changes, fade where more is below, and fill a phone's screen", async ({ page, browser }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const choice = (runs: string) => page.locator(`[data-testid="template-runs-choice"][data-runs="${runs}"]`);
    const dialog = page.getByTestId("workflow-gallery");
    const boxes = async () => [await dialog.boundingBox(), await choice("alone").boundingBox(), await choice("asks").boundingBox(), await page.getByTestId("template-create").boundingBox()];
    for (const id of ["issueEndToEnd", "githubIssues", "jiraIssues"] as const) {
      await openQuestions(page, id);
      const before = await boxes();
      await choice("asks").click();
      await expect(choice("asks")).toHaveAttribute("aria-checked", "true");
      expect(await boxes(), `${id}: choosing asks moved something`).toEqual(before);
      await page.locator('[data-template-field="project"]').fill(id === "jiraIssues" ? "OPS" : "octo/app");
      await choice("alone").click();
      await expect(page.getByTestId("template-needs-filter")).toBeVisible();
      const [box, alone, asks] = await boxes();
      expect([box, alone, asks], `${id}: choosing alone moved something`).toEqual(before.slice(0, 3));
      await page.keyboard.press("Escape");
    }

    // More below: the bottom of the questions fades, and stops fading at the end.
    await openQuestions(page, "githubIssues");
    await page.getByTestId("template-progress").click();
    const body = page.getByTestId("template-questions-body");
    await expect(body).toHaveAttribute("data-pdmux-clipped-bottom", "");
    expect(await body.evaluate((element) => getComputedStyle(element).maskImage)).toContain("linear-gradient");
    await body.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expect(body).not.toHaveAttribute("data-pdmux-clipped-bottom", "");
    expect(await body.evaluate((element) => getComputedStyle(element).maskImage)).toBe("none");
    await page.keyboard.press("Escape");

    // A phone: the whole screen, the list as the questions, as the settings window is.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, storageState: "playwright/.auth/pdmux-e2e.json" });
    try {
      const small = await phone.newPage();
      await ready(small, "/workflows");
      await small.getByTestId("workflow-new").click();
      const window = small.getByTestId("workflow-gallery");
      const edges = async () => Object.values((await window.boundingBox()) ?? {}).map(Math.round);
      await expect.poll(edges).toEqual([0, 0, 390, 844]);
      await small.locator('[data-testid="workflow-template"][data-template="jiraIssues"]').click();
      await expect.poll(edges).toEqual([0, 0, 390, 844]);
    } finally {
      await phone.close();
    }
  });
});
