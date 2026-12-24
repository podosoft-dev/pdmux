import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { text } from "../helpers/catalogue";

/**
 * The version of an AI CLI from the settings window, against the real API and the real vendor: checked, saved for a tag
 * and given up. The host is a row without an agent, so nothing is installed anywhere.
 *
 * The server asks the vendor over the internet. Where it cannot be reached the test is skipped, and only then.
 */
const say = (key: string, values: Record<string, string | number> = {}): string => text("en", `aiCliInstalls.${key}`, values);
const VERSION = "2.1.357";

test("[TC-PDWEB-593] [TC-PDWEB-594] a version is checked, saved for a tag, followed on its host and given up", async ({ page, request }) => {
  const stamp = Date.now().toString(36);
  const [tag, label] = [`cli-${stamp}`, `e2e-cli-${stamp}`];
  const made = await request.post("/api/hosts", { data: { label, tags: [tag] } });
  expect(made.ok(), await made.text()).toBe(true);
  const { id } = (await made.json()) as { id: string };
  const stored = async (): Promise<unknown[]> => ((await (await request.get("/api/ai-cli-installs")).json()) as { installs: unknown[] }).installs;
  try {
    expect(await stored()).toEqual([]);
    await ready(page, "/hosts?preferences=aiPrograms");
    await page.getByTestId("ai-cli-open-claude").filter({ visible: true }).click();
    await page.locator("#ai-cli-version").fill(VERSION);
    await page.getByTestId("ai-cli-target").click();
    await page.getByRole("option", { name: tag, exact: true }).click();
    await expect(page.getByTestId("ai-cli-save")).toBeDisabled();
    const answer = page.waitForResponse((response) => response.url().endsWith("/api/ai-cli-installs/preview"));
    await page.getByTestId("ai-cli-check").click();
    const checked = await answer;
    if (!checked.ok()) {
      const { error } = (await checked.json()) as { error: { code: string } };
      test.skip(error.code === "AI_CLI_SOURCE_UNREACHABLE", "the server cannot reach the vendor");
    }
    await expect(page.getByTestId("ai-cli-preview")).toContainText(say("checks.signature"));
    await expect(page.getByTestId("ai-cli-reach")).toContainText(label);
    // Checking stores nothing.
    expect(await stored()).toEqual([]);

    await page.getByTestId("ai-cli-save").click();
    await expect(page.getByTestId("ai-cli-about")).toContainText(VERSION);
    const host = page.getByTestId(`ai-cli-on-${label}`);
    await expect(host).toContainText(say("states.waiting"));
    await expect(host).toContainText(say("row.offline"));
    expect(await stored()).toMatchObject([{ programId: "claude", version: VERSION, checkedBy: "signature", targets: [{ tag }] }]);

    await ready(page, "/hosts?preferences=aiPrograms");
    const row = page.getByTestId("ai-cli-row-claude").filter({ visible: true });
    await expect(row).toContainText(VERSION);
    await row.getByRole("button").click();
    await page.getByTestId("ai-cli-stop").click();
    await expect(page.getByTestId("ai-cli-stop-what")).toContainText(say("stop.nowhere"));
    await page.getByTestId("ai-cli-stop-confirm").click();
    await expect(row).toHaveText(say("setVersion"));
    expect(await stored()).toEqual([]);
  } finally {
    await request.delete("/api/ai-cli-installs/claude");
    await request.delete(`/api/hosts/${id}`);
  }
});
