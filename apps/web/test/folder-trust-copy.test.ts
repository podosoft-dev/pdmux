import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { auditActionLabel } from "../src/lib/admin/audit-actions";

const copies = { en: english.workflows, ko: korean.workflows } as const;
const sentences = (text: string): number => text.split(".").filter((part) => part.trim() !== "").length;
const HANGUL = /\p{Script=Hangul}/u;

describe("[TC-PDWEB-183] allowBypass says it also answers the CLI's folder-trust question", () => {
  it("[TC-PDWEB-183] says so under the switch in each language, and that a mode that asks still needs a person once", () => {
    const en = copies.en.settings.allowBypassHelp;
    expect(en).toContain("on the owner's behalf");
    expect(en).toContain("first-time warning");
    expect(en).toContain("whether to trust the folder the step names");
    expect(en).toContain("A start in a mode that asks still needs a person the first time it opens a new folder.");
    const ko = copies.ko.settings.allowBypassHelp;
    expect(ko).toContain(copies.ko.columns.owner);
    expect(sentences(ko)).toBe(sentences(en));
    expect(ko).not.toMatch(/(Claude Code|CLI) \p{Script=Hangul}/u);
    // Words are not joined with a middle dot (the plain Korean glossary).
    expect(ko).not.toContain("·");
  });

  it("[TC-PDWEB-183] the audit log names an accepted folder-trust question in each language", () => {
    const en = auditActionLabel("workflow.run.folder-trust-accepted", english.auditActions);
    const ko = auditActionLabel("workflow.run.folder-trust-accepted", korean.auditActions);
    expect(en).toContain("trusting a folder");
    expect(ko).not.toBe("workflow.run.folder-trust-accepted");
    expect(ko).toMatch(HANGUL);
    expect(ko).not.toBe(auditActionLabel("workflow.run.bypass-warning-accepted", korean.auditActions));
  });
});
