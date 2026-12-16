import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/** The exit command of an AI program (`agent.stop`), typed in settings and read back after a reload. No host is touched. */

test("[TC-PDWEB-441] a program's exit command is saved with it and is there when its form opens again", async ({ page, request }) => {
  const programId = `exit-${Date.now().toString(36)}`;
  try {
    await ready(page, "/workflows?preferences=aiPrograms");
    const dialog = page.getByTestId("ai-program-dialog");
    const exit = dialog.locator("#ai-program-exitText");
    await page.getByTestId("ai-program-add").click();
    await dialog.locator("#ai-program-id").fill(programId);
    await dialog.locator("#ai-program-label").fill("Exit CLI");
    await dialog.locator("#ai-program-command").fill("exit-cli");
    await dialog.locator("#ai-program-readyPattern").fill("^> $");
    // Too long is refused on its field, and nothing is saved.
    await exit.fill("x".repeat(65));
    await page.getByTestId("ai-program-save").click();
    await expect(dialog.getByTestId("ai-program-field-exitText").getByTestId("ai-program-problem")).toBeVisible();
    await exit.fill(":quit now");
    await page.getByTestId("ai-program-save").click();
    await expect(dialog).toBeHidden();

    await ready(page, "/workflows?preferences=aiPrograms");
    await page.getByTestId(`ai-program-edit-${programId}`).click();
    await expect(exit).toHaveValue(":quit now");
    // Saved again untouched, it is still there.
    await page.getByTestId("ai-program-save").click();
    await expect(dialog).toBeHidden();
    const listed = (await (await request.get("/api/ai-programs")).json()) as { programs: { id: string; spec: { id: string; exitText?: string } }[] };
    expect(listed.programs.find((row) => row.spec.id === programId)?.spec.exitText).toBe(":quit now");
  } finally {
    const listed = (await (await request.get("/api/ai-programs")).json()) as { programs: { id: string; spec: { id: string } }[] };
    for (const row of listed.programs.filter((entry) => entry.spec.id === programId)) await request.delete(`/api/ai-programs/${row.id}`);
  }
});
