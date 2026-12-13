import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import AdminSidebar from "./test-fixtures/admin-sidebar-in-provider.svelte";

// The app's real merged catalogue: installed modules add menu entries whose labels
// read their own namespaces (blog, analytics, ...), so a hand-written subset would
// break as soon as one of them is installed.
vi.mock("$app/state", async () => {
  const { loadMessages } = await import("#lib/i18n/messages.js");
  return {
    page: {
      url: new URL("http://localhost/admin"),
      data: { locale: "en", messages: await loadMessages("en") },
    },
  };
});
vi.mock("$app/navigation", () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));

const user = { id: "admin-1", name: "Ada", email: "ada@example.com", role: "admin" };

describe("AdminSidebar", () => {
  // An app that updated but kept its own older admin layout still gets the link.
  it("draws the back-to-home link in its footer by default", () => {
    const { body } = render(AdminSidebar, { props: { user } });
    expect(body.match(/data-testid="admin-back-to-app"/g)).toHaveLength(1);
  });

  // The layout PodoKit generates draws it in its header instead: never both.
  it("leaves the link out when the layout draws it", () => {
    const { body } = render(AdminSidebar, { props: { user, backLink: false } });
    expect(body).not.toContain('data-testid="admin-back-to-app"');
  });
});
