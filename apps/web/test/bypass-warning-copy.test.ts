import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { auditActionLabel } from "../src/lib/admin/audit-actions";
import { fmt } from "../src/lib/i18n/index.js";

const copies = { en: english.workflows, ko: korean.workflows } as const;
const sentences = (text: string): number => text.split(".").filter((part) => part.trim() !== "").length;
const HANGUL = /\p{Script=Hangul}/u;

describe("[TC-PDWEB-159] allowBypass says it also accepts the CLI's first-time warning", () => {
  it("[TC-PDWEB-159] says so under the switch, in each language, on the owner's behalf", () => {
    expect(copies.en.settings.allowBypassHelp).toContain("first-time warning");
    expect(copies.en.settings.allowBypassHelp).toContain("on the owner's behalf");
    expect(copies.en.settings.allowBypassHelp).toContain("Only a fleet administrator can save this.");
    // The Korean help names the owner with the catalogue's own word, and says as much as the English.
    expect(copies.ko.settings.allowBypassHelp).toContain(copies.ko.columns.owner);
    expect(sentences(copies.ko.settings.allowBypassHelp)).toBe(sentences(copies.en.settings.allowBypassHelp));
  });

  it("[TC-PDWEB-159] the Korean mode hints attach the particle to the CLI's name, as each other", () => {
    const limited = fmt(copies.ko.sheet.permissionLimited, { program: "Claude Code" });
    for (const hint of [limited, copies.ko.sheet.permissionPlanBypass]) expect(hint).toMatch(/Claude Code\p{Script=Hangul}/u);
    for (const hint of [limited, copies.ko.sheet.permissionPlanBypass, copies.ko.settings.allowBypassHelp]) {
      expect(hint).not.toMatch(/(Claude Code|CLI) \p{Script=Hangul}/u);
    }
  });
});

describe("[TC-PDWEB-160] the audit log names an accepted CLI warning", () => {
  it("[TC-PDWEB-160] in each language, as a sentence and not the code", () => {
    const en = auditActionLabel("workflow.run.bypass-warning-accepted", english.auditActions);
    const ko = auditActionLabel("workflow.run.bypass-warning-accepted", korean.auditActions);
    expect(en).toContain("bypass warning");
    expect(ko).not.toBe("workflow.run.bypass-warning-accepted");
    expect(ko).toMatch(HANGUL);
  });
});
