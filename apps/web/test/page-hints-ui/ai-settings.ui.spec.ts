import { expect, test, type Page, type Request } from "@playwright/test";
import { serve } from "./server.ts";

/**
 * The settings' AI tab in a real browser, with answers in the shape of docs/CONTRACTS.md C9. `SHOTS=<folder>` keeps pictures.
 */
const caps = (id: string, label: string, more: object = {}): object => ({
  id, label, source: "builtin", startable: true, detects: true, model: true, effort: true, efforts: ["low", "medium", "high"], permissions: ["acceptEdits", "auto"], models: ["opus", "sonnet"], ...more,
});
const PROGRAMS = { programs: [], catalog: [caps("claude", "Claude Code"), caps("codex", "Codex", { models: ["gpt-5.3-codex"] }), caps("gemini", "Gemini CLI", { effort: false, efforts: [], models: [] })] };
interface Row { id: string; key: string; kind: string; label: string; enabled: boolean; spec: Record<string, unknown>; revision: number; programMissing: boolean; workflowCount: number; inUse: number; resting: unknown; createdAt: string; updatedAt: string }
const row = (key: string, label: string, spec: Record<string, unknown>, more: Partial<Row> = {}): Row => ({
  id: `id-${key}`, key, kind: "members" in spec ? "list" : "ai", label, enabled: true, spec, revision: 1, programMissing: false, workflowCount: 0, inUse: 0, resting: null, createdAt: "2026-12-18T01:00:00Z", updatedAt: "2026-12-18T01:00:00Z", ...more,
});
const inMinutes = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();
const LONG = "A very long name that somebody gave the AI for the hardest work of the whole team";
const some = (): Row[] => [
  row("claude-top", "Claude top", { program: "claude", model: "opus", effort: "high", maxConcurrent: 3 }, { inUse: 2, workflowCount: 3 }),
  row("codex-high", LONG, { program: "codex", model: "gpt-5.3-codex", effort: "high" }, { inUse: 1, resting: { everywhere: false, hosts: [{ hostId: "h1", why: "turn-failed", until: inMinutes(6.5), runId: null }] } }),
  row("local", "Local", { program: "my-cli", model: "qwen3-coder" }, { programMissing: true }),
  row("gemini", "Gemini", { program: "gemini" }, { enabled: false }),
  row("hard", "Hard work", { members: ["claude-top", "codex-high", "local"], minLeftPct: 5, whenBusy: "wait", whenNone: "stop" }, { workflowCount: 2 }),
  row("spare", "Spare", { members: ["gemini"], minLeftPct: 5, whenBusy: "wait", whenNone: "stop" }),
];
const many = (): Row[] => [...some(), ...Array.from({ length: 24 }, (_, index) => row(`extra-${index}`, `Extra ${index}`, { program: "codex", maxConcurrent: 50 }, { inUse: index }))];
const USES = {
  lists: ["hard"],
  workflows: [
    { id: "w1", name: "Nightly issues of the web shop with a long name", enabled: true, steps: [{ nodeId: "pick", name: "hard", othersLeft: true }, { nodeId: "review", name: "claude-top", othersLeft: false }] },
    { id: "w2", name: "Alerts", enabled: false, steps: [{ nodeId: "pick", name: "hard", othersLeft: true }] },
  ],
};
const refusal = (code: string, details?: unknown): object => ({ success: false, error: { code, message: code, statusCode: 409, path: "/ais", timestamp: "2026-12-18T01:00:00Z", ...(details ? { details } : {}) } });

async function open(page: Page, ais: Row[], query = "", more: Record<string, unknown> = {}): Promise<void> {
  await serve(page, { "GET /ai-programs": PROGRAMS, "GET /ais": { ais }, ...more });
  await page.goto(`/?part=settings&tab=aiPrograms${query}`);
  await expect(page.getByTestId("ais")).toBeVisible();
}
/** Answers what changes an AI, and keeps what was asked. */
async function writes(page: Page, answer: (request: Request) => { status?: number; json: unknown }): Promise<Array<{ method: string; path: string; body: unknown }>> {
  const asked: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route("**/api/ais**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fallback();
    const url = new URL(request.url());
    asked.push({ method: request.method(), path: url.pathname.replace("/api", "") + url.search, body: request.postDataJSON() as unknown });
    await route.fulfill(answer(request));
  });
  return asked;
}
const ofRow = (page: Page, key: string) => page.locator(`[data-testid=ai-row][data-ai="${key}"]`);
const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

test("[TC-PDAUTO-816] a row says what the AI is, how many use it, that it rests and that its program is gone", async ({ page }) => {
  await open(page, some());
  await expect(ofRow(page, "claude-top").getByTestId("ai-facts")).toHaveText("Claude Code, opus, effort high · 2/3 in use · Workflows: 3");
  await expect(ofRow(page, "codex-high")).toContainText("Resting on 1 host(s), 7 min left");
  await expect(ofRow(page, "codex-high").getByTestId("ai-facts")).toContainText("1 in use");
  await expect(ofRow(page, "local")).toContainText("Program missing");
  await expect(ofRow(page, "gemini").getByTestId("ai-toggle")).toHaveAttribute("aria-checked", "false");
  await expect(ofRow(page, "hard").getByTestId("ai-facts")).toContainText("Local (Program missing)");
  await expect(ofRow(page, "spare")).toContainText("No AI in it can be used");
  // Who may change them and what is not counted stand on the page, not behind a hint.
  await expect(page.getByTestId("ais-who")).toContainText("Only administrators");
  await expect(page.getByTestId("ais-counted")).toContainText("A step that names a program itself is not counted");
});

test("[TC-PDAUTO-816] an empty list and one that could not be loaded say different things", async ({ page }) => {
  await open(page, []);
  await expect(page.getByTestId("ais-empty")).toBeVisible();
  await expect(page.getByTestId("ais-failed")).toHaveCount(0);
  await expect(page.getByTestId("ai-list-add")).toHaveCount(0);
  let broken = true;
  await page.route("**/api/ais", (route) => (broken ? route.fulfill({ status: 503, json: refusal("UNAVAILABLE") }) : route.fallback()));
  await page.reload();
  await expect(page.getByTestId("ais-failed")).toContainText("could not be loaded");
  await expect(page.getByTestId("ais-empty")).toHaveCount(0);
  await expect(page.getByTestId("ai-add")).toBeDisabled();
  broken = false;
  await page.getByTestId("ais-retry").click();
  await expect(page.getByTestId("ais-empty")).toBeVisible();
  await expect(page.getByTestId("ais-failed")).toHaveCount(0);
});

test("[TC-PDAUTO-816] one that is in use is switched off only after what uses it was shown", async ({ page }) => {
  await open(page, some());
  const asked = await writes(page, (request) => ((request.postDataJSON() as { confirm?: boolean }).confirm ? { json: { ai: some()[0] } } : { status: 409, json: refusal("AI_IN_USE", { uses: USES }) }));
  await ofRow(page, "claude-top").getByTestId("ai-toggle").click();
  const confirm = page.getByTestId("ai-confirm");
  await expect(confirm.getByTestId("ai-use")).toHaveCount(2);
  await expect(confirm.locator("[data-others-left=false]")).toHaveText("Step review: no AI is left, so it cannot go on");
  await expect(confirm.getByTestId("ai-use-lists")).toContainText("hard");
  await shot(page, "confirm-off");
  await page.getByTestId("ai-confirm-cancel").click();
  await expect(ofRow(page, "claude-top").getByTestId("ai-toggle")).toHaveAttribute("aria-checked", "true");
  expect(asked).toEqual([{ method: "PUT", path: "/ais/claude-top", body: { revision: 1, enabled: false } }]);
  await ofRow(page, "claude-top").getByTestId("ai-toggle").click();
  await page.getByTestId("ai-confirm-go").click();
  await expect(confirm).toHaveCount(0);
  expect(asked.at(-1)).toEqual({ method: "PUT", path: "/ais/claude-top", body: { revision: 1, enabled: false, confirm: true } });
});

test("[TC-PDAUTO-816] a delete shows what uses it first, and one whose uses could not be read is not confirmed for it", async ({ page }) => {
  await open(page, some(), "", { "GET /ais/claude-top/uses": USES });
  const asked = await writes(page, (request) => (request.url().includes("confirm=true") ? { json: { id: "x", key: "claude-top", label: "Claude top", lists: ["hard"] } } : { status: 409, json: refusal("AI_IN_USE", { uses: USES }) }));
  await ofRow(page, "claude-top").getByTestId("ai-open").click();
  await page.getByTestId("ai-delete").click();
  await expect(page.getByTestId("ai-use")).toHaveCount(2);
  expect(asked).toEqual([]);
  await page.getByTestId("ai-confirm-go").click();
  await expect(page.getByTestId("ais")).toBeVisible();
  expect(asked).toEqual([{ method: "DELETE", path: "/ais/claude-top?confirm=true", body: null }]);
  // Nothing answers for the uses of this one: the server is asked without a confirmation, and its refusal shows them.
  await ofRow(page, "codex-high").getByTestId("ai-open").click();
  await page.getByTestId("ai-delete").click();
  await expect(page.getByTestId("ai-uses")).toContainText("could not be checked");
  await page.getByTestId("ai-confirm-go").click();
  await expect(page.getByTestId("ai-use")).toHaveCount(2);
  expect(asked.at(-1)).toEqual({ method: "DELETE", path: "/ais/codex-high", body: null });
});

test("[TC-PDAUTO-816] an AI is added with a model nobody lists, and the page says where its text goes", async ({ page }) => {
  await open(page, some());
  const asked = await writes(page, () => ({ status: 201, json: { ai: some()[0], uses: USES } }));
  await page.getByTestId("ai-add").click();
  await expect(page.getByTestId("ai-vendor")).toContainText("the text of the issue");
  await page.getByTestId("ai-save").click();
  await expect(page.getByTestId("ai-problem")).toHaveCount(3);
  expect(asked).toEqual([]);
  await page.locator("#ai-label").fill("Codex Night");
  await expect(page.locator("#ai-key")).toHaveValue("codex-night");
  await page.getByTestId("ai-program").click();
  await page.getByRole("option", { name: "Codex" }).click();
  await page.locator("#ai-model").fill("somebody/new-model");
  await page.locator("#ai-maxConcurrent").fill("51");
  await expect(page.getByTestId("ai-problem")).toHaveText("Enter a whole number from 1 to 50, or leave it empty.");
  await page.locator("#ai-maxConcurrent").fill("2");
  await page.getByTestId("ai-save").click();
  await expect(page.getByTestId("ais")).toBeVisible();
  expect(asked).toEqual([{ method: "POST", path: "/ais", body: { key: "codex-night", kind: "ai", label: "Codex Night", spec: { program: "codex", model: "somebody/new-model", maxConcurrent: 2 } } }]);
});

test("[TC-PDAUTO-816] the order of a list is changed with its buttons and by dragging", async ({ page }) => {
  await open(page, some());
  const asked = await writes(page, () => ({ json: { ai: some()[4] } }));
  await ofRow(page, "hard").getByTestId("ai-open").click();
  const order = (): Promise<string[]> => page.getByTestId("ai-member").evaluateAll((rows) => rows.map((one) => one.getAttribute("data-ai") ?? ""));
  await page.locator("[data-testid=ai-member][data-ai=codex-high]").getByTestId("ai-member-up").click();
  expect(await order()).toEqual(["codex-high", "claude-top", "local"]);
  await page.locator("[data-testid=ai-member][data-ai=local]").dragTo(page.locator("[data-testid=ai-member][data-ai=codex-high]"));
  expect(await order()).toEqual(["local", "codex-high", "claude-top"]);
  await page.locator("[data-testid=ai-member][data-ai=local]").getByTestId("ai-member-remove").click();
  await page.getByTestId("ai-save").click();
  await expect(page.getByTestId("ais")).toBeVisible();
  expect(asked).toEqual([{ method: "PUT", path: "/ais/hard", body: { revision: 1, label: "Hard work", spec: { members: ["codex-high", "claude-top"], minLeftPct: 5, whenBusy: "wait", whenNone: "stop" } } }]);
});

test("[TC-PDAUTO-816] a resting AI can be used again at once", async ({ page }) => {
  await open(page, some());
  const asked = await writes(page, () => ({ json: { id: "x", key: "codex-high", hosts: 1 } }));
  await ofRow(page, "codex-high").getByTestId("ai-open").click();
  await page.getByTestId("ai-wake").click();
  await expect.poll(() => asked.map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /ais/codex-high/rested"]);
});

test("[TC-PDAUTO-816] somebody who may not change them reads them and has no control", async ({ page }) => {
  await open(page, some(), "&member");
  await expect(page.getByTestId("ai-row")).toHaveCount(6);
  for (const control of ["ai-add", "ai-open", "ai-toggle", "ai-list-add"]) await expect(page.getByTestId(control)).toHaveCount(0);
});

const SIZES = [[320, 568], [390, 844], [768, 1024], [1120, 760], [1440, 900]] as const;
for (const [width, height] of SIZES) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDAUTO-816] nothing is cut at ${width}x${height} in ${lang}, with 30 of them and long names`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 900, isMobile: width < 900 });
      const page = await context.newPage();
      const wide = async (what: string): Promise<void> => {
        const over = await page.evaluate(() => {
          const frame = document.querySelector<HTMLElement>("[data-testid=settings-dialog]")!;
          const box = frame.getBoundingClientRect();
          return [...frame.querySelectorAll<HTMLElement>("*")].filter((one) => {
            // A name that ends in an ellipsis is cut on purpose, and is whole in its editor.
            if (one.parentElement?.closest(".truncate")) return false;
            const own = one.getBoundingClientRect();
            return own.width > 1 && own.height > 1 && (own.right > box.right + 0.5 || own.left < box.left - 0.5);
          }).map((one) => `${one.tagName} ${one.dataset.testid ?? one.className}`);
        });
        expect(over, what).toEqual([]);
        const small = await page.evaluate((phone) => (phone ? [...document.querySelectorAll<HTMLElement>("[data-testid=ai-add], [data-testid=ai-open], [data-testid=ai-member-up], [data-testid=ai-save], [data-testid=ai-delete]")].filter((one) => one.getBoundingClientRect().height < 44).map((one) => one.dataset.testid) : []), width < 900);
        expect(small, what).toEqual([]);
      };
      for (const dark of ["", "&dark"]) {
        const name = `${width}-${lang}${dark ? "-dark" : ""}`;
        await open(page, many(), `&lang=${lang}${dark}`);
        await expect(page.getByTestId("ai-row")).toHaveCount(30);
        await wide("the list");
        // It waits for the rows, and is at full strength once they are here.
        await expect(page.getByTestId("ai-add")).toBeEnabled();
        await expect(page.getByTestId("ai-add")).toHaveCSS("opacity", "1");
        await shot(page, `list-${name}`);
        await page.getByTestId("ai-row").last().scrollIntoViewIfNeeded();
        await shot(page, `lists-${name}`);
        await ofRow(page, "codex-high").getByTestId("ai-open").click();
        await expect(page.getByTestId("ai-editor")).toBeVisible();
        await wide("an AI");
        await shot(page, `ai-${name}`);
        await page.getByTestId("ai-cancel").click();
        await ofRow(page, "hard").getByTestId("ai-open").click();
        await wide("a list of AIs");
        await shot(page, `list-edit-${name}`);
      }
      await context.close();
    });
  }
}

test("[TC-PDAUTO-816] pictures of the empty and the failed page", async ({ page }) => {
  test.skip(!process.env.SHOTS, "only for looking at them");
  for (const [width, height] of [[390, 844], [1120, 760]] as const) {
    await page.setViewportSize({ width, height });
    await open(page, [], "&lang=ko");
    await shot(page, `empty-${width}`);
    await serve(page, { "GET /ai-programs": PROGRAMS });
    await page.route("**/api/ais", (route) => route.fulfill({ status: 503, json: refusal("UNAVAILABLE") }));
    await page.goto("/?part=settings&tab=aiPrograms&lang=ko");
    await expect(page.getByTestId("ais-failed")).toBeVisible();
    await shot(page, `failed-${width}`);
    await page.unrouteAll();
  }
});

test("[TC-PDAUTO-727] what somebody else changed meanwhile is not written over, and the form is made from it when it is opened again", async ({ page }) => {
  const rows = some();
  await open(page, rows);
  let asks = 0;
  await page.route("**/api/ais", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asks++;
    await route.fulfill({ json: { success: true, data: { ais: rows.map((one) => (one.key === "claude-top" ? { ...one, label: "Theirs", revision: 2 } : one)) }, ais: rows.map((one) => (one.key === "claude-top" ? { ...one, label: "Theirs", revision: 2 } : one)) } });
  });
  const asked = await writes(page, () => ({ status: 409, json: refusal("AI_CHANGED") }));
  await ofRow(page, "claude-top").getByTestId("ai-open").click();
  await page.locator("#ai-label").fill("Mine");
  await page.getByTestId("ai-save").click();
  await expect(page.getByText("Somebody else changed this meanwhile")).toBeVisible();
  await shot(page, "ai-changed");
  // What was typed is still there to be read, and the list behind it is the present one.
  await expect(page.locator("#ai-label")).toHaveValue("Mine");
  await expect.poll(() => asks).toBeGreaterThan(0);
  await page.getByTestId("ai-cancel").click();
  await ofRow(page, "claude-top").getByTestId("ai-open").click();
  await expect(page.locator("#ai-label")).toHaveValue("Theirs");
  await page.getByTestId("ai-save").click();
  await expect.poll(() => asked.map(({ body }) => (body as { revision: number }).revision)).toEqual([1, 2]);
});
