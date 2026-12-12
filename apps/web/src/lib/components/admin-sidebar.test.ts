import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import AdminSidebar from "./test-fixtures/admin-sidebar-in-provider.svelte";

vi.mock("$app/state", () => ({
  page: {
    url: new URL("http://localhost/admin"),
    data: {
      locale: "en",
      messages: {
        nav: { home: "Back to home", account: "Account", signOut: "Sign out", overview: "Overview", users: "Users", sessions: "Sessions", settings: "Settings" },
        common: { appName: "Admin" },
      },
    },
  },
}));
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
