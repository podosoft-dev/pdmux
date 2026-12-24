import { expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** What the MCP tools that end, rename and read back sessions and read the notes record. */
const CODES = [
  "session_terminate", "session_rename", "session_history", "session_lease_renew",
  "session_notes_counts", "session_notes_history", "session_notes_exchanges", "session_notes_accepting",
].map((tool) => `mcp.tool.${tool}`);

it("[TC-PDMCP-225] names each of the new MCP actions on the audit page in both languages", () => {
  for (const code of CODES) {
    const en = auditActionLabel(code, english.auditActions as Readonly<Record<string, string>>);
    const ko = auditActionLabel(code, korean.auditActions as Readonly<Record<string, string>>);
    expect(en, code).toMatch(/^MCP /);
    expect(ko, code).toMatch(/^MCP /);
    expect(ko, code).not.toBe(en);
  }
});
