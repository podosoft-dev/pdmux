import { expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

const SHARE_CODES = ["share.create", "share.level", "share.revoke", "share.end", "mcp.tool.share_create", "mcp.tool.share_update", "mcp.tool.share_revoke"];

/** What a key's use of conversations records. */
const CODES = [
  "conversation.read", "conversation.connect", "conversation.disconnect", "conversation.retention",
  ...["connect", "disconnect", "send", "answer", "start", "retention_set"].map((tool) => `mcp.tool.conversation_${tool}`),
];

it("[TC-PDMCP-463] names each action of a key in conversations on the audit page, in both languages", () => {
  for (const code of CODES) {
    const [en, ko] = [english, korean].map((catalog) => auditActionLabel(code, catalog.auditActions as Readonly<Record<string, string>>));
    expect([code, en === code, ko === code, ko === en]).toEqual([code, false, false, false]);
  }
});

it("[TC-PDMCP-475] names what a tool did with host credentials on the audit page, in both languages", () => {
  for (const code of ["mcp.tool.credential_update", "mcp.tool.credential_apply", "mcp.tool.credential_delete"]) {
    const [en, ko] = [english, korean].map((catalog) => auditActionLabel(code, catalog.auditActions as Readonly<Record<string, string>>));
    expect([code, en === code, ko === code, ko === en]).toEqual([code, false, false, false]);
  }
});

it("[TC-PDMCP-503] names what a key did with teams on the audit page, in both languages", () => {
  for (const code of ["key.permission.used", "mcp.tool.team_create", "mcp.tool.team_members_change"]) {
    const [en, ko] = [english, korean].map((catalog) => auditActionLabel(code, catalog.auditActions as Readonly<Record<string, string>>));
    expect([code, en === code, ko === code, ko === en]).toEqual([code, false, false, false]);
  }
});

it("[TC-PDMCP-513] names an invitation by a key on the audit page, in both languages", () => {
  const [en, ko] = [english, korean].map((catalog) => auditActionLabel("mcp.tool.organization_invite", catalog.auditActions as Readonly<Record<string, string>>));
  expect([en === "mcp.tool.organization_invite", ko === "mcp.tool.organization_invite", ko === en]).toEqual([false, false, false]);
});

it("[TC-PDMCP-469] names each action of the share log on the audit page, in both languages", () => {
  for (const code of SHARE_CODES) {
    const [en, ko] = [english, korean].map((catalog) => auditActionLabel(code, catalog.auditActions as Readonly<Record<string, string>>));
    expect([code, en === code, ko === code, ko === en]).toEqual([code, false, false, false]);
  }
});
