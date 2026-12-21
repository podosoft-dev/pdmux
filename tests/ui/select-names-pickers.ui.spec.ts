import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/disposable-users";
import { ready } from "../helpers/hydration";
import { expectOptionWhole, expectTriggerText, splitWords } from "../helpers/select-names";

// admin storageState (project default). Two more selects that show what somebody typed:
// the team-member picker (a person's name and address) and a table filter (its value).
// 390 is a common phone; 1280 a desktop.
const baseUrl = process.env.E2E_BASE_URL ?? "http://localhost:5001";
const headers = { origin: baseUrl };
const stamp = Date.now();
const WIDTHS = [390, 1280] as const;

async function setTeams(page: Page, on: boolean): Promise<void> {
  const res = await page.request.put("/api/account/settings", { data: { teams: on }, headers });
  expect(res.ok(), await res.text()).toBeTruthy();
  await expect
    .poll(async () => (await (await page.request.get("/api/account/capabilities")).json()).teams, { timeout: 8000 })
    .toBe(on);
}

// "words" wraps at its spaces. "word" is one 120-character name without a space: the list is as wide as
// its content allows, and a name that cannot break there must break inside the word and not run out of it.
const NAME_KINDS = ["words", "word"] as const;
for (const kind of NAME_KINDS) for (const width of WIDTHS) {
  test(`the team member picker shows a long ${kind === "word" ? "name without spaces" : "name"} and address in full at ${width}px`, { tag: "@exclusive" }, async ({ page, disposableUsers }) => {
    test.slow();
    const caps = await (await page.request.get("/api/account/capabilities")).json();
    test.skip(!caps?.organization, "organizations not enabled");
    const initial = caps.teams === true;
    const person = {
      // Words that each fit a line, and an address that is one long word.
      name: kind === "word"
        ? "abcdefghij".repeat(12)
        : `Research and development shared infrastructure staging environment operations lead for the second quarter ${stamp}`,
      email: `a-rather-long-mailbox-name-without-any-break-${stamp}-${kind}-${width}@a-long-domain-name-for-a-select.example.com`,
    };
    const userId = await disposableUsers.create({ ...person, password: "Podokit3e-Str0ng!pw" });
    let organizationId: string | undefined;
    try {
      await setTeams(page, true);
      const orgName = `Picker ${kind} ${width} ${stamp}`;
      const created = await page.request.post("/api/auth/organization/create", { data: { name: orgName, slug: `picker-${kind}-${width}-${stamp}` }, headers });
      expect(created.ok(), await created.text()).toBeTruthy();
      organizationId = ((await created.json()) as { id: string }).id;
      const joined = await page.request.post("/api/account/org-member", { data: { organizationId, userId, role: "member" }, headers });
      expect(joined.ok(), await joined.text()).toBeTruthy();
      const team = await page.request.post("/api/auth/organization/create-team", { data: { name: "Design", organizationId }, headers });
      expect(team.ok(), await team.text()).toBeTruthy();

      await page.setViewportSize({ width, height: 800 });
      await ready(page, "/admin/organizations");
      const teamsAction = page.getByRole("row", { name: new RegExp(orgName) }).getByRole("button", { name: "Teams", exact: true });
      test.skip((await teamsAction.count()) === 0, "the organizations page does not render the Teams action");
      await teamsAction.click();
      const dialog = page.getByRole("dialog", { name: new RegExp(orgName) });
      await dialog.getByRole("row", { name: /Design/ }).getByRole("button", { name: "Members" }).click();
      const trigger = dialog.locator("#team-member-pick");
      // The dialog and the page stay inside the screen, and the add button is reachable.
      const add = dialog.getByRole("button", { name: "Add to team" });
      for (const box of [await dialog.boundingBox(), await add.boundingBox()]) expect(box!.x + box!.width, "stays on the screen").toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page does not scroll sideways").toBeLessThanOrEqual(width);
      await trigger.click();
      const option = page.getByRole("option", { name: new RegExp(person.email.replace(/[.+]/g, "\\$&")) });
      await expect(option).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`picker-${kind}-${width}-open.png`) });
      await expectOptionWhole(option, width);
      expect(await splitWords(option), "a word that fits is not broken").toEqual([]);
      // The name and the address are on lines of their own, not side by side.
      const rows = await option.evaluate((item) => {
        const name = item.querySelector<HTMLElement>('[data-select-name="item"]')!.getBoundingClientRect();
        const email = item.querySelector<HTMLElement>("[data-select-email]")!.getBoundingClientRect();
        return { nameBottom: name.bottom, emailTop: email.top, nameLeft: name.left, emailLeft: email.left };
      });
      expect(rows.emailTop, "the address sits below the name").toBeGreaterThanOrEqual(rows.nameBottom - 1);
      expect(Math.abs(rows.emailLeft - rows.nameLeft), "both start at the same x").toBeLessThanOrEqual(1);
      await option.click();
      await expect(trigger).toHaveAttribute("title", person.name);
      await expectTriggerText(trigger, true);
      for (const box of [await dialog.boundingBox(), await add.boundingBox()]) expect(box!.x + box!.width, "still on the screen with the name chosen").toBeLessThanOrEqual(width);
      await page.screenshot({ path: test.info().outputPath(`picker-${kind}-${width}-closed.png`) });
    } finally {
      if (organizationId) await page.request.post("/api/auth/organization/delete", { data: { organizationId }, headers });
      await setTeams(page, initial);
    }
  });
}

// No page of the template filters on a name somebody typed, so the audit log's action filter
// stands in: its options come from one request, which this answers with a long code and a
// short one (the shape is the API's own: a JSON array of strings).
for (const width of WIDTHS) {
  test(`a table filter keeps a long value inside its control at ${width}px`, async ({ page }) => {
    const long = `custom.a-long-event-code-that-an-application-defined-without-any-spaces-${stamp}`;
    const short = "custom.short";
    await page.route("**/api/audit-logs/actions", (route) => route.fulfill({ json: [short, long] }));
    await page.setViewportSize({ width, height: 800 });
    await ready(page, "/admin/audit");
    test.skip((await page.getByRole("link", { name: "Audit log" }).count()) === 0, "audit-log module not installed");
    const filter = page.locator('[data-slot="table-toolbar"] [role="group"] button[data-slot="select-trigger"]').first();

    await filter.click();
    const option = page.getByRole("option", { name: long });
    await expect(option).toBeVisible();
    await expectOptionWhole(option, width);
    await option.click();
    await expect(filter).toHaveAttribute("title", new RegExp(`${long}$`));
    await expectTriggerText(filter, true);
    const right = await filter.evaluate((el) => ({ right: el.getBoundingClientRect().right, chevron: el.querySelector("svg:last-of-type")!.getBoundingClientRect().left, text: el.querySelector('[data-select-name="trigger"]')!.getBoundingClientRect().right }));
    expect(right.right, "the filter stays on the screen").toBeLessThanOrEqual(width);
    expect(right.text, "the value ends left of the chevron").toBeLessThanOrEqual(right.chevron + 1);
    await page.screenshot({ path: test.info().outputPath(`filter-${width}-long.png`) });

    await filter.click();
    await page.getByRole("option", { name: short }).click();
    await expectTriggerText(filter, false);
  });
}

