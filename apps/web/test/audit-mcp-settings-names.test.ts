import { describe, expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** The MCP tools that change fleet settings, AI programs, AIs, clean-ups and a person's screens. */
const TOOLS = [
  "fleet_settings_set", "ai_program_create", "ai_program_update", "ai_program_delete", "ai_create", "ai_update", "ai_delete", "ai_rested",
  "workflow_cleanup_stop", "layout_create", "layout_update", "layout_delete", "host_widgets_set", "language_set",
  "identity_icon_set", "identity_icon_reset",
] as const;

describe("[TC-PDMCP-305] the audit page names what these MCP tools did", () => {
  it("[TC-PDMCP-305] has an English and a Korean name for each, never the code", () => {
    for (const tool of TOOLS) {
      const code = `mcp.tool.${tool}`;
      const en = auditActionLabel(code, english.auditActions as Readonly<Record<string, string>>);
      const ko = auditActionLabel(code, korean.auditActions as Readonly<Record<string, string>>);
      expect([en.startsWith("MCP "), ko.startsWith("MCP "), en === ko], code).toEqual([true, true, false]);
    }
  });
});
