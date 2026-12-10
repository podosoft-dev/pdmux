import { expect, test } from "@playwright/test";
import { seededAdmin } from "../helpers/seeded-admin";

// admin storageState (admin-dashboard project default). The Operator
// notifications tab saves a webhook pointed at the dev sink, then the test
// button shows each channel's result.
const SINK = process.env.SMS_SINK_URL ?? "http://localhost:8095";

async function sinkReady(): Promise<boolean> {
  try {
    return (await fetch(`${SINK}/readyz`)).ok;
  } catch {
    return false;
  }
}

test("operator notifications tab saves a webhook and shows test results", { tag: "@exclusive" }, async ({ page }) => {
  test.skip(!(await seededAdmin()), "requires the admin-dashboard module");
  test.skip(!(await sinkReady()), `no sink answers at ${SINK}`);
  // Loaded here: admin-dashboard installs the hydration helper.
  const { ready } = await import("../helpers/hydration");
  const hookName = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    await ready(page, "/admin/settings");
    await page.getByRole("tab", { name: "Notifications" }).click();
    const panel = page.getByTestId("notifier-settings");
    await expect(panel.getByRole("heading", { name: "Operator notifications" })).toBeVisible();

    const webhook = panel.locator('[data-channel="webhook"]');
    const toggle = webhook.getByRole("switch", { name: "Webhook" });
    await expect(toggle).toBeEnabled();
    await webhook.getByLabel("Webhook URL").fill(`${SINK}/hooks/${hookName}`);
    if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
    await panel.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Notification settings saved")).toBeVisible();
    await expect(webhook.getByLabel("Webhook URL")).toHaveValue("");
    await expect(webhook.getByLabel("Webhook URL")).toHaveAttribute("placeholder", "Saved — leave blank to keep");

    await panel.getByRole("button", { name: "Send test notification" }).click();
    const results = page.getByTestId("notifier-test-results");
    await expect(results.locator('[data-result-channel="webhook"]')).toContainText("Sent");

    const hooks = await (await fetch(`${SINK}/hooks`)).json() as Array<{ name: string }>;
    expect(hooks.some((hook) => hook.name === hookName)).toBe(true);
  } finally {
    await page.request.put("/api/admin/notifier/config", {
      data: { webhook: { enabled: false, url: null } },
    });
  }
});

test("targets and rules tabs add a target and a rule, and the log lists deliveries @smoke", { tag: "@exclusive" }, async ({ page }) => {
  test.skip(!(await seededAdmin()), "requires the admin-dashboard module");
  const { ready } = await import("../helpers/hydration");
  const name = `ui-target-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const event = `ui.check.${Date.now()}`;

  try {
    await ready(page, "/admin/settings");
    await page.getByRole("tab", { name: "Notifications" }).click();
    const panel = page.getByTestId("notifier-settings");

    await panel.getByRole("tab", { name: "Targets" }).click();
    const targets = page.getByTestId("notify-targets");
    await targets.getByRole("button", { name: "Add target" }).click();
    const form = page.getByTestId("notify-target-form");
    await form.getByLabel("Name").fill(name);
    await form.getByLabel("Channel").click();
    await page.getByRole("option", { name: "Webhook" }).click();
    await form.getByLabel("URL", { exact: true }).fill("https://hooks.example.com/podokit");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Target saved")).toBeVisible();
    const row = targets.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("Webhook");

    // A saved secret is never shown again; the field says it is kept.
    await row.getByRole("button", { name: `Actions: ${name}` }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await expect(form.getByLabel("URL", { exact: true })).toHaveValue("");
    await expect(form.getByLabel("URL", { exact: true })).toHaveAttribute("placeholder", "Saved — leave blank to keep");
    await form.getByRole("button", { name: "Cancel" }).click();

    await panel.getByRole("tab", { name: "Rules" }).click();
    const rules = page.getByTestId("notify-rules");
    await rules.getByRole("button", { name: "Add rule" }).click();
    const ruleForm = page.getByTestId("notify-rule-form");
    await ruleForm.getByLabel("Event").fill(event);
    await ruleForm.getByLabel("Target").click();
    await page.getByRole("option", { name }).click();
    await ruleForm.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Rule saved")).toBeVisible();
    await expect(rules.getByRole("row").filter({ hasText: event })).toContainText(name);

    let logRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/admin/notifier/deliveries") logRequests += 1;
    });
    await panel.getByRole("tab", { name: "Delivery log" }).click();
    const log = page.getByTestId("notify-deliveries");
    await expect(log.getByRole("heading", { name: "Delivery log" })).toBeVisible();
    // A select is announced as one: bits-ui renders Select.Trigger as a
    // combobox from 2.20.0, the template's floor. Before it, a plain button.
    await expect(log.getByRole("combobox", { name: "Status" })).toBeVisible();
    await expect(log.getByRole("button", { name: "Refresh" })).toBeEnabled();
    // Opening the log loads it once; the panel must not refetch on its own updates.
    await page.waitForTimeout(1_500);
    expect(logRequests).toBe(1);
  } finally {
    const listed = await page.request.get("/api/admin/notifier/targets");
    const all = listed.ok() ? ((await listed.json()) as { targets: Array<{ id: string; name: string }> }).targets : [];
    for (const target of all.filter((entry) => entry.name === name)) {
      await page.request.delete(`/api/admin/notifier/targets/${target.id}`);
    }
  }
});

test("an unknown notification action link says it is not valid", async ({ page }) => {
  test.skip(!(await seededAdmin()), "requires the admin-dashboard module");
  const { ready } = await import("../helpers/hydration");
  await ready(page, `/notify/a/${"b".repeat(43)}`);
  await expect(page.getByTestId("notify-action-message")).toHaveText("This link is not valid.");
  await expect(page.getByRole("button", { name: "Go to the home page" })).toBeVisible();
});
