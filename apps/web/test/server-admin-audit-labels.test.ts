import { describe, expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** The server administration tools that change or send something, so write an audit line. */
const CODES = ["mcp.tool.site_settings_set", "mcp.tool.notifier_config_set", "mcp.tool.notifier_test", "mcp.tool.notify_targets_test"] as const;

describe("[TC-PDMCP-340] the audit page names what the server administration tools did", () => {
  it("[TC-PDMCP-340] reads a name in English and in Korean, not the code", () => {
    for (const code of CODES) {
      const en = auditActionLabel(code, english.auditActions);
      const ko = auditActionLabel(code, korean.auditActions);
      expect(en, code).not.toBe(code);
      expect(ko, code).not.toBe(code);
      expect(ko, code).not.toBe(en);
    }
  });
});
