import { expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** What the MCP tools that change a host's services and settings record. */
const CODES = [
  "host_service_create", "host_service_update", "host_service_delete", "host_service_reorder",
  "host_exposure_create", "host_exposure_update", "host_exposure_delete",
  "host_git_root_add", "host_git_root_update", "host_git_root_delete",
  "host_collect", "host_enrollment_revoke", "host_reorder", "host_icon_set",
  "vm_link", "vm_unlink", "vm_enroll",
].map((tool) => `mcp.tool.${tool}`);

it("[TC-PDMCP-399] names each of the host settings MCP actions on the audit page in both languages", () => {
  for (const code of CODES) {
    const en = auditActionLabel(code, english.auditActions as Readonly<Record<string, string>>);
    const ko = auditActionLabel(code, korean.auditActions as Readonly<Record<string, string>>);
    expect(en, code).toMatch(/^MCP /);
    expect(ko, code).toMatch(/^MCP /);
    expect(ko, code).not.toBe(en);
  }
});
