import { expect, test, type Page } from "@playwright/test";
import en from "../../src/lib/i18n/catalogs/app/en.json" with { type: "json" };
import ko from "../../src/lib/i18n/catalogs/app/ko.json" with { type: "json" };
import { serve } from "./server";

async function check(page: Page, name: string): Promise<void> {
  const broken = await page.evaluate(() => [...document.querySelectorAll("button, textarea, input")].flatMap((item) => {
    const r = (item.matches("[data-slot=checkbox]") ? item.closest("label")! : item).getBoundingClientRect();
    const min = matchMedia("(pointer: coarse)").matches ? 43.5 : 24;
    if (r.width && (r.right > innerWidth + 0.5 || r.left < -0.5 || r.width < min || r.height < min)) return [`${item.getAttribute("aria-label")} ${r.width}x${r.height} at ${r.left}`];
    return [];
  }));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  expect(broken).toEqual([]);
}

for (const [lang, copy] of [["ko", ko.conversations], ["en", en.conversations]] as const) {
  test.describe(lang, () => {
    test.use({ hasTouch: lang === "en" });
    test("[TC-PDCOORD-230] the conversation fits a desktop, phone and terminal panel", async ({ page }) => {
      const server = await serve(page);
      await page.setViewportSize({ width: 1080, height: 720 });
      await page.goto("/?lang=" + lang);
      await expect(page.locator("strong")).toHaveText("Two changes");
      await check(page, lang + "-desktop");
      await page.setViewportSize({ width: 320, height: 568 });
      await expect(page.getByRole("button", { name: copy.back })).toBeVisible();
      await check(page, lang + "-phone");
      await page.getByRole("button", { name: copy.back }).click();
      await page.getByRole("searchbox").fill("test-");
      await expect(page.getByTestId("conversation-row")).toHaveCount(1);
      await check(page, lang + "-list");
      await page.setViewportSize({ width: 380, height: 640 });
      server.messages[1]!.text = "**Safe** <script>alert(1)</script> ![image](https://example.test/unsafe) [click](javascript:alert(1))";
      await page.goto("/?target&compact&dark&lang=" + lang);
      await expect(page.locator("strong")).toHaveText("Safe");
      await expect(page.locator("article :is(img,script,a)")).toHaveCount(0);
      await page.getByRole("button", { name: copy.terminal }).click();
      await expect(page.locator("main")).toHaveAttribute("data-terminal", "$3");
      await check(page, lang + "-compact");
    });
  });
}

test("[TC-PDCOORD-228] both new and existing sessions need consent and bind only the exact target", async ({ page }) => {
  const server = await serve(page);
  server.items.shift();
  await page.goto("/?lang=ko&target");
  const connect = page.getByTestId("conversation-connect");
  await expect(connect).toBeDisabled();
  await page.getByRole("checkbox").click();
  await check(page, "connect");
  await connect.click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0]).toEqual({ hostId: "box", backend: "tmux", sessionKey: "$3", provider: "claude" });
  await page.getByTestId("conversation-new").click();
  await page.getByRole("button", { name: ko.conversations.create }).click();
  await page.getByLabel(ko.conversations.cwd).fill("/srv/app");
  await page.getByLabel(ko.conversations.model).fill("sonnet");
  const name = page.getByLabel(ko.conversations.name);
  await name.fill("bad name");
  await page.getByRole("checkbox").click();
  await expect(connect).toBeDisabled();
  await name.fill("release");
  await check(page, "create");
  await connect.click();
  await expect.poll(() => server.posts.length).toBe(3);
  expect(server.posts[1]).toMatchObject({ name: "release", cwd: "/srv/app", model: "sonnet", provider: "claude", requestId: expect.any(String) });
  expect(server.posts[2]).toMatchObject({ sessionKey: "$7" });
});

test("[TC-PDCOORD-231] permissions are bound to one request and never replayed", async ({ page }) => {
  const server = await serve(page, { state: "waiting", ask: { id: "once", kind: "permission", text: "git status", questions: [] } });
  await page.goto("/?lang=ko&id=abc");
  const approve = page.getByRole("button", { name: ko.conversations.approve, exact: true });
  await expect(approve).toBeVisible();
  await check(page, "approval");
  await approve.click();
  await expect(approve).toBeDisabled();
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0]).toMatchObject({ askId: "once", decision: "approve", requestId: expect.any(String) });
});

test("[TC-PDCOORD-231] one question uses a one-based choice and a truncated one opens only in the terminal", async ({ page }) => {
  const ask = { id: "choice", kind: "question", text: "Where?", questions: [{ text: "Where?", options: [{ label: "Lab" }, { label: "Office" }] }] };
  const server = await serve(page, { state: "waiting", ask });
  await page.goto("/?id=abc");
  await page.getByRole("button", { name: "Office" }).click();
  await expect.poll(() => server.posts.length).toBe(1);
  expect(server.posts[0]).toMatchObject({ askId: "choice", choice: 2 });
  server.row.ask = { ...ask, truncated: true };
  await page.reload();
  await expect(page.getByText(en.conversations.terminalOnly)).toBeVisible();
  await expect(page.getByRole("button", { name: "Office" })).toHaveCount(0);
});

test("[TC-PDCOORD-231] an uncertain paste leaves the draft blocked and does not fabricate a message", async ({ page }) => {
  const server = await serve(page);
  server.status = "needs-attention";
  await page.goto("/?lang=ko&id=abc");
  const draft = page.getByRole("textbox", { name: ko.conversations.draft });
  const send = page.getByRole("button", { name: ko.conversations.send, exact: true });
  await draft.fill("!pwd");
  await expect(send).toBeDisabled();
  await draft.fill("Explain the failing test");
  await draft.press("Enter");
  await expect(page.getByText(ko.conversations.uncertain)).toBeVisible();
  await draft.press("Enter");
  await expect(send).toBeDisabled();
  await expect(page.getByTestId("conversation-message")).toHaveCount(2);
  await expect(draft).toHaveValue("Explain the failing test");
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0]).toMatchObject({ text: "Explain the failing test", requestId: expect.any(String) });
});

test("[TC-PDCOORD-230] a manager can set the retention period and disconnect collection", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/");
  await page.getByTestId("conversation-retention").click();
  await page.getByRole("spinbutton").fill("366");
  const save = page.getByRole("button", { name: en.conversations.save });
  await expect(save).toBeDisabled();
  await page.getByRole("spinbutton").fill("7");
  await save.click();
  await expect.poll(() => server.days).toBe(7);
  await page.getByRole("button", { name: en.conversations.disconnect, exact: true }).click();
  await expect(page.getByText(en.conversations.disclosure)).toBeVisible();
  await page.getByRole("button", { name: en.conversations.disconnect, exact: true }).last().click();
  await expect(page.locator("section[aria-label]").first()).toBeVisible();
  await expect(page.getByRole("textbox", { name: en.conversations.draft })).toHaveCount(0);
});

test("[TC-PDCOORD-230] refresh removes expired content and clears history after access is revoked", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/?id=abc");
  await expect(page.getByTestId("conversation-message")).toHaveCount(2);
  server.messages.shift();
  await expect(page.getByTestId("conversation-message")).toHaveCount(1, { timeout: 8000 });
  server.items.shift();
  await expect(page.getByText(en.conversations.gone)).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("conversation-message")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: en.conversations.draft })).toHaveCount(0);
});
