import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { text } from "../helpers/catalogue";

/**
 * The page of every session's chat in the real shell: the old addresses lead to it, and the list takes the session
 * list's column. What the list shows and does is `apps/web/test/chat-list-ui/`.
 */
test.describe("the page of every chat", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("[TC-PDCOORD-296] the old addresses open the matching place", async ({ page }) => {
    await ready(page, "/terminals/notes");
    await expect(page).toHaveURL(/\/terminals\/conversations$/);
    await expect(page.getByTestId("chat-page")).toBeVisible();

    await ready(page, "/terminals/notes?view=history");
    await expect(page).toHaveURL(/\/terminals\/conversations\?view=history$/);
    await expect(page.getByTestId("history-search")).toBeVisible();

    await ready(page, "/terminals/conversations?id=00000000-0000-4000-8000-000000000000");
    await expect(page.getByTestId("chat-list-notice")).toHaveText(text("en", "conversationNav.gone"));
    await expect(page.getByTestId("chat-list-column")).toBeVisible();
  });

  test("[TC-PDCOORD-293] the list of chats stands where the session list was, and leads back to the terminals", async ({ page }) => {
    await ready(page, "/terminals/conversations");
    await expect(page.getByTestId("chat-list-column")).toBeVisible();
    await expect(page.getByTestId("shell-sidebar")).toHaveCount(0);
    expect((await page.getByTestId("chat-list-column").boundingBox())!.width).toBeCloseTo(372, 0);
    await page.getByTestId("chat-list-head").getByRole("link").click();
    await expect(page).toHaveURL(/\/terminals$/);
    await expect(page.getByTestId("shell-sidebar")).toBeVisible();
  });
});
