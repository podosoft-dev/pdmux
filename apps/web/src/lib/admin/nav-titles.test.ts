import { describe, expect, it } from "vitest";
import { LOCALES, loadMessages, type Messages } from "#lib/i18n/messages.js";
import { adminNavEntries } from "./nav";

// A menu entry and the title of the page it opens are the same word, so a person
// who clicked "Sessions" lands on "Sessions" (the breadcrumb repeats the entry).
// PodoKit's pages and the catalogue key each one's header reads:
const PAGE_TITLES: Record<string, (t: Messages) => string> = {
  "/admin": (t) => t.dashboard.title,
  "/admin/users": (t) => t.users.title,
  "/admin/sessions": (t) => t.adminSessions.title,
  "/admin/organizations": (t) => t.organizations.title,
  "/admin/audit": (t) => t.audit.title,
  "/admin/settings": (t) => t.settings.title,
};

describe("admin menu entries name their pages", () => {
  it.each(LOCALES)("%s: every PodoKit entry matches its page title", async (locale) => {
    const t = await loadMessages(locale);
    const entries = adminNavEntries({ auditLog: true, organization: true }, "admin").filter((entry) => entry.href in PAGE_TITLES);
    expect(entries.map((entry) => entry.href).sort()).toEqual(Object.keys(PAGE_TITLES).sort());
    for (const entry of entries) {
      expect(entry.label(t), `${locale} ${entry.href}`).toBe(PAGE_TITLES[entry.href]?.(t));
    }
  });
});
