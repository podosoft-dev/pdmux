import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILT_IN_AUDIT_ACTIONS, auditActionKey, auditActionLabel } from "./audit-actions";
import { LOCALES, catalogOrder, loadMessages, mergeCatalog } from "#lib/i18n/messages.js";

// Every catalogue this module ships, so a new locale cannot leave an action as a code.
const catalogues = new URL("../i18n/catalogs/admin-dashboard/", import.meta.url);
const locales = readdirSync(catalogues).filter((name) => name.endsWith(".json"));

describe("audit action labels", () => {
  it.each(locales)("names every built-in action in %s", (file) => {
    const catalogue = JSON.parse(readFileSync(new URL(file, catalogues), "utf8")) as {
      auditActions?: Record<string, string>;
    };
    const labels = catalogue.auditActions ?? {};
    const missing = BUILT_IN_AUDIT_ACTIONS.filter((code) => !labels[auditActionKey(code)]?.trim());
    expect(missing).toEqual([]);
    // No label left over for an action nobody records.
    const known = new Set(BUILT_IN_AUDIT_ACTIONS.map(auditActionKey));
    expect(Object.keys(labels).filter((key) => !known.has(key))).toEqual([]);
  });

  it("falls back to the code for a custom action", () => {
    expect(auditActionLabel("invoice.paid", { auth_login: "Signed in" })).toBe("invoice.paid");
    expect(auditActionLabel("auth.login", { auth_login: "Signed in" })).toBe("Signed in");
  });

  // An app names the actions it records itself in its own catalogue,
  // `catalogs/app/<code>.json`, under `auditActions` (dots as underscores). That file
  // merges last, so its names are found before the fallback to the code.
  it("uses the app's name for its own action, before the code", () => {
    const order = catalogOrder(["./catalogs/app/en.json", "./catalogs/admin-dashboard/en.json", "./catalogs/analytics/en.json"]);
    expect(order.at(-1)).toBe("./catalogs/app/en.json");
    const module = { auditActions: { auth_login: "Signed in" } };
    const app = { auditActions: { terminal_open: "Opened a terminal" } };
    const labels = (mergeCatalog(module, app) as { auditActions: Record<string, string> }).auditActions;
    expect(auditActionLabel("terminal.open", labels)).toBe("Opened a terminal");
    expect(auditActionLabel("auth.login", labels)).toBe("Signed in");
    expect(auditActionLabel("terminal.close", labels)).toBe("terminal.close");
  });

  it.each(LOCALES)("%s: the app's own action names reach the page", async (locale) => {
    const own = new URL(`../i18n/catalogs/app/${locale}.json`, import.meta.url);
    const catalogue = (existsSync(own) ? JSON.parse(readFileSync(own, "utf8")) : {}) as { auditActions?: Record<string, string> };
    const app = catalogue.auditActions ?? {};
    const t = await loadMessages(locale);
    for (const [key, name] of Object.entries(app)) expect(t.auditActions[key as keyof typeof t.auditActions]).toBe(name);
  });
});
