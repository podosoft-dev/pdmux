import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import AppFlagsSettings from "./app-flags-settings.svelte";

const name = "abcdefghij".repeat(12);

vi.mock("$app/state", async () => {
  const { loadMessages } = await import("#lib/i18n/messages.js");
  return { page: { url: new URL("http://localhost/"), data: { locale: "en", messages: await loadMessages("en") } } };
});
vi.mock("$app/navigation", () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock("#lib/admin/app-flag-settings.js", () => ({
  appFlagCards: () => [{ flag: "reports", name: "abcdefghij".repeat(12), description: "Opens the reports.", on: true, available: true }],
}));

describe("AppFlagsSettings", () => {
  // A name without spaces was as wide as it is long and pushed its switch out of the card.
  it("lets a long name break so that the switch stays in the card", () => {
    const { body } = render(AppFlagsSettings);
    const classes = new RegExp(`<span class="([^"]*)">${name}</span>`).exec(body)?.[1].split(" ") ?? [];
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("wrap-anywhere");
  });
});
