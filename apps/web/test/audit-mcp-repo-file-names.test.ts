import { expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** What the MCP tools of a host's repositories and files record. */
const CODES = [
  "repo_graph", "repo_tree", "repo_commit", "repo_diff", "repo_file",
  "files_list", "file_read", "file_write", "file_delete",
].map((tool) => `mcp.tool.host_${tool}`);

it("[TC-PDMCP-456] names each of the nine actions on the audit page", () => {
  for (const code of CODES) {
    const names = [english, korean].map((catalog) =>
      auditActionLabel(code, catalog.auditActions as Readonly<Record<string, string>>));
    for (const name of names) expect(name, code).toMatch(/^MCP /);
    expect(names[1], code).not.toBe(names[0]);
  }
});
