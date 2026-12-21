import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { clipped, shot } from "./looks";

/** A command run again until it is ready, where a clean-up command runs, and what a trace is about: the boxes and their limits. */

type Json = Record<string, unknown>;
const catalogue = (lang: string) => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as { workflows: { nodeTypes: { "session.pick": { label: string } }; sheet: Record<string, string> & { pending: Record<string, string> }; trace: Record<string, string> } };
const WORDS = { en: catalogue("en").workflows, ko: catalogue("ko").workflows } as const;
const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "768", width: 768, height: 1024 }, { name: "390", width: 390, height: 844 }, { name: "320", width: 320, height: 568 }] as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const position = { x: 0, y: 0 };
const command = (id: string, config: Json = {}, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: "deploy.sh", ...config }, position, ...extra });
const flow = {
  schema: "pdmux.workflow/v1", name: "Deploy", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position }, { id: "pick-a-session", type: "session.pick", config: { want: "idle" }, position },
    command("deploy", {}, { retry: { attempts: 2, delayMs: 5_000, pending: { exitCodes: [75, 3], everySec: 60, limitMinutes: 120 } } }),
    { id: "end", type: "cleanup.start", config: { when: "both" }, position }, command("tidy"),
  ],
  edges: [["start", "pick-a-session"], ["pick-a-session", "deploy"], ["end", "tidy"]].map(([from, to], index) => ({ id: `e${index}`, from, to, when: "success" })),
};

async function panel(page: Page, nodeId: string, look = "lang=en"): Promise<void> {
  await page.unrouteAll();
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname === "/api/test/node-hints") return route.fulfill({ json: { definition: flow, nodeId, programs: [], connections: [], hosts: [{ id: HOST, label: "build-agent-07.example.test", tags: [], os: "linux" }], enabledAt: "2026-12-01T00:00:00.000Z" } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`/?part=node-hints&${look}`);
  await page.getByTestId("workflow-node-panel").waitFor();
}

for (const size of SIZES) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height }, hasTouch: size.width < 900, isMobile: size.width < 900 });
    for (const lang of ["en", "ko"] as const) {
      test(`[TC-PDWEB-527][TC-PDWEB-529][TC-PDWEB-530] the boxes fit, ${lang}`, async ({ page }) => {
        await panel(page, "deploy", `lang=${lang}`);
        const group = page.getByTestId("workflow-pending");
        await group.scrollIntoViewIfNeeded();
        // What happens in the end is said on the page: the form has its three circled i already.
        await expect(group.getByTestId("workflow-pending-over")).toHaveText(WORDS[lang].sheet.pending.over!);
        await expect(page.getByTestId("info-hint")).toHaveCount(3);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `editor-waiting-${size.name}-${lang}`);
        for (const box of await group.locator("input").all()) expect((await box.boundingBox())!.height).toBeGreaterThanOrEqual(size.width < 900 ? 44 : 32);
        if (size.name === "390" && lang === "ko") {
          await page.evaluate(() => document.documentElement.classList.add("dark"));
          // The boxes change colour over a moment: a picture before that shows neither theme.
          await page.waitForTimeout(300);
          await shot(page, "editor-waiting-390-ko-dark");
        }
        await panel(page, "tidy", `lang=${lang}`);
        await page.locator('[data-testid="workflow-field"][data-field="session"]').scrollIntoViewIfNeeded();
        // One fewer than elsewhere: a command of the clean-up cannot be a job of the host, and that is said on the page.
        await expect(page.getByTestId("info-hint")).toHaveCount(2);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `editor-cleanup-${size.name}-${lang}`);
        await trace(page, `&lang=${lang}`);
        await page.getByTestId("workflow-trace-subject").scrollIntoViewIfNeeded();
        await expect(page.getByTestId("info-hint")).toHaveCount(3);
        expect(await clipped(page)).toEqual([]);
        await shot(page, `trace-subject-${size.name}-${lang}`);
      });
    }
  });
}

test("[TC-PDWEB-527][TC-PDWEB-528] limits are said on the page as a person types, and each part is switched by itself", async ({ page }) => {
  await panel(page, "deploy");
  const bad = (part: string) => page.getByTestId(`workflow-pending-${part}-rule`);
  for (const part of ["exitCodes", "everySec", "limitMinutes"]) await expect(bad(part)).toHaveAttribute("data-bad", "false");
  const codes = page.getByTestId("workflow-pending-exitCodes");
  await codes.fill("");
  await codes.pressSequentially("75, 256");
  // The comma a person types stays where it is.
  await expect(codes).toHaveValue("75, 256");
  await expect(bad("exitCodes")).toHaveAttribute("data-bad", "true");
  await codes.fill("75,3");
  await expect(bad("exitCodes")).toHaveAttribute("data-bad", "false");
  await page.getByTestId("workflow-pending-everySec").fill("29");
  await expect(bad("everySec")).toHaveAttribute("data-bad", "true");
  await page.getByTestId("workflow-pending-everySec").fill("30");
  await expect(bad("everySec")).toHaveAttribute("data-bad", "false");
  // Clearing the attempts leaves the waiting, and the boxes that belong to the attempts are empty.
  await page.locator("#node-retry-attempts").fill("");
  await expect(page.locator("#node-retry-delay")).toHaveValue("");
  await expect(page.locator("#node-retry-delay")).toBeDisabled();
  await expect(codes).toHaveValue("75, 3");
  await page.getByTestId("workflow-pending-switch").click();
  await expect(codes).toHaveCount(0);
  await expect(page.locator("#node-retry-attempts")).toHaveValue("");
});

test("[TC-PDWEB-529] a clean-up command runs on a host or on a picked session's, and choosing one lets the other go", async ({ page }) => {
  const { sheet } = WORDS.en;
  await panel(page, "tidy");
  const pick = (field: string) => page.locator(`[data-testid="workflow-field"][data-field="${field}"]`);
  const choose = async (field: string, option: string): Promise<void> => {
    await pick(field).getByTestId("workflow-field-select").click();
    await page.getByRole("option", { name: option }).click();
  };
  await expect(pick("session")).toContainText(sheet.cleanupSession!);
  await expect(pick("session").getByTestId("workflow-field-select")).toHaveText(sheet.unset!);
  const session = `${WORDS.en.nodeTypes["session.pick"].label} · ${sheet.anyHost}`;
  await choose("session", session);
  await expect(pick("session").getByTestId("workflow-field-select")).toHaveText(session);
  await expect(pick("hostId").getByTestId("workflow-field-select")).toHaveText(sheet.unset!);
  await choose("hostId", "build-agent-07.example.test");
  await expect(pick("hostId").getByTestId("workflow-field-select")).toHaveText("build-agent-07.example.test");
  await expect(pick("session").getByTestId("workflow-field-select")).toHaveText(sheet.unset!);
  // A command of the run itself names its session as before.
  await panel(page, "deploy");
  await expect(pick("session").getByTestId("workflow-field-select")).toHaveText(sheet.automatic!);
});

async function trace(page: Page, look = ""): Promise<Json[]> {
  const asked: Json[] = [];
  const definition = { ...flow, nodes: [flow.nodes[0]!, command("deploy")], edges: [{ id: "e0", from: "start", to: "deploy", when: "success" }] };
  await page.unrouteAll();
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/test/trace") return route.fulfill({ json: definition });
    if (path.endsWith("/trace")) {
      asked.push(route.request().postDataJSON() as Json);
      return route.fulfill({ status: 503, json: { error: { code: "UNAVAILABLE", message: "x" } } });
    }
    return route.fulfill({ json: { runs: [] } });
  });
  await page.goto(`/?part=trace${look}`);
  await page.getByTestId("workflow-trace-subject").waitFor();
  return asked;
}

test("[TC-PDWEB-530] a trace is sent with the subject and the address, and not with one past its limits", async ({ page }) => {
  const asked = await trace(page);
  const go = page.getByTestId("workflow-trace-run-button");
  await page.getByTestId("workflow-trace-subject-text").fill("OPS-12");
  await page.getByTestId("workflow-trace-subject-url").fill("ftp://tracker.example/OPS-12");
  await expect(page.getByTestId("workflow-trace-subject-url-rule")).toHaveClass(/text-status-danger/u);
  await expect(go).toBeDisabled();
  await shot(page, "trace-subject-wrong-1440-en");
  await page.getByTestId("workflow-trace-subject-url").fill("https://tracker.example/OPS-12");
  await expect(page.getByTestId("workflow-trace-subject-url-rule")).not.toHaveClass(/text-status-danger/u);
  await go.click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ subject: "OPS-12", subjectUrl: "https://tracker.example/OPS-12" });
});
