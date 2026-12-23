import { describe, expect, it } from "vitest";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** Actions the server records for a person's typing into a held session and for starting a run past its lock group. */
const CODES = ["session.lease.intervened", "workflow.run.group-skip"] as const;

describe("[TC-PDWEB-480] the audit page names a person's typing into a held session and a run started past its lock group", () => {
  it("[TC-PDWEB-480] reads a name in each language, not the code", () => {
    for (const [name, labels] of [["en", english.auditActions], ["ko", korean.auditActions]] as const) {
      for (const code of CODES) {
        const label = auditActionLabel(code, labels as Readonly<Record<string, string>>);
        expect({ name, code, named: label !== code && label.length > 8 }).toEqual({ name, code, named: true });
      }
    }
    for (const code of CODES) {
      expect(auditActionLabel(code, korean.auditActions as Readonly<Record<string, string>>)).not.toBe(auditActionLabel(code, english.auditActions as Readonly<Record<string, string>>));
    }
  });
});

it("[TC-PDWEB-584] names workflow actions in the audit table and its filter without changing the action code", () => {
  for (const code of [
    "workflow.run.conversation", "workflow.node-run", "workflow.not-sent", "workflow.run.interrupted",
    "workflow.ask.answered", "mcp.tool.workflow_issue_forget",
  ]) {
    const en = auditActionLabel(code, english.auditActions);
    const ko = auditActionLabel(code, korean.auditActions);
    expect(en, code).not.toBe(code);
    expect(ko, code).toMatch(/\p{Script=Hangul}/u);
    expect(ko, code).not.toBe(en);
  }
  expect(auditActionLabel("workflow.custom", korean.auditActions)).toBe("workflow.custom");
});
