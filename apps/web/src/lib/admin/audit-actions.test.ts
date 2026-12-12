import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILT_IN_AUDIT_ACTIONS, auditActionKey, auditActionLabel } from "./audit-actions";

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
});
