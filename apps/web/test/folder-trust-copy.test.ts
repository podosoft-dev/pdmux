import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { auditActionLabel } from "../src/lib/admin/audit-actions";

const copies = { en: english.workflows, ko: korean.workflows } as const;
const sentences = (text: string): number => text.split(".").filter((part) => part.trim() !== "").length;
const HANGUL = /\p{Script=Hangul}/u;

/** The length of the longest run of characters two texts share. */
function longestShared(a: string, b: string): number {
  let best = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let n = 0;
      while (i + n < a.length && j + n < b.length && a[i + n] === b[j + n]) n++;
      best = Math.max(best, n);
    }
  }
  return best;
}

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

describe("[TC-PDWEB-308] allowBypass says a start answers only for a folder with nothing to load, and that the CLI keeps the trust", () => {
  it("[TC-PDWEB-308] says it waits for a folder with project settings or MCP servers, here or above, and what a later change does, in each language", () => {
    const en = copies.en.settings.allowBypassHelp;
    expect(en).toContain("It answers that question only for a new folder with nothing for the CLI to load: if the folder, a folder above it or a folder below it has project settings or MCP servers, if it is the home folder or a folder above it, if another user can change it or a folder in it, or if it holds too much to look through, the start waits for a person.");
    expect(en).toContain("The CLI keeps a folder it was told to trust as trusted for good on that host account, with every folder that will ever be below it");
    expect(en).not.toContain("hook commands");
    const ko = copies.ko.settings.allowBypassHelp;
    expect(ko).toContain("MCP");
    expect(ko).toMatch(HANGUL);
    expect(sentences(ko)).toBe(sentences(en));
    expect(ko).not.toContain("·");
  });
});

describe("[TC-PDWEB-320] allowBypass says how to run real repositories hands-free: a person trusts the parent of the work folders once", () => {
  it("[TC-PDWEB-320] says trust covers every folder below, for good, and that a person trusts the parent once, in each language", () => {
    const en = copies.en.settings.allowBypassHelp;
    expect(en).toContain("To run real repositories hands-free, a person trusts the folder that holds the work folders once on the host; the CLI then asks nothing below it, and a start has nothing to answer.");
    const ko = copies.ko.settings.allowBypassHelp;
    // The help and the run page's waiting sentence name the parent folder in the same words.
    expect(longestShared(ko, copies.ko.runView.trustWait.trustParent)).toBeGreaterThanOrEqual(12);
    expect(longestShared(en, copies.en.runView.trustWait.trustParent)).toBeGreaterThanOrEqual(30);
    expect(sentences(ko)).toBe(sentences(en));
    expect(ko).not.toContain("·");
  });
});

describe("[TC-PDWEB-334] a start waits for a folder another user can change, and the help and the run page say so", () => {
  it("[TC-PDWEB-334] says it under the switch and as the cause on the run page, in each language", () => {
    expect(copies.en.settings.allowBypassHelp).toContain("if another user can change it or a folder in it");
    expect(copies.en.runView.trustWait.shared).toBe("A start answers only for a folder no other user can change, and another user can change this folder or a folder in it.");
    for (const locale of ["en", "ko"] as const) {
      const shared = copies[locale].runView.trustWait.shared;
      expect(shared).not.toBe(copies[locale].runView.trustWait.unlooked);
      expect(shared).not.toBe(copies[locale].runView.trustWait.noCause);
      expect(shared).not.toContain("shared");
    }
    // The help and the run page name the other user in the same words.
    expect(longestShared(copies.ko.settings.allowBypassHelp, copies.ko.runView.trustWait.shared)).toBeGreaterThanOrEqual(8);
    expect(copies.ko.runView.trustWait.shared).toMatch(HANGUL);
    expect(copies.ko.runView.trustWait.shared).not.toContain("·");
    expect(sentences(copies.ko.settings.allowBypassHelp)).toBe(sentences(copies.en.settings.allowBypassHelp));
  });
});

describe("[TC-PDWEB-335] the advice to trust the parent of the work folders says it also lets later hooks run with no question", () => {
  it("[TC-PDWEB-335] says it beside the advice, under the switch and on the run page, in each language", () => {
    const caution = "That also covers the hooks of any repository cloned there later: they run at the next start without a question.";
    const help = copies.en.settings.allowBypassHelp;
    expect(help).toContain(`a start has nothing to answer. ${caution}`);
    expect(copies.en.runView.trustWait.trustParent.endsWith(`asks nothing there. ${caution}`)).toBe(true);
    for (const ko of [copies.ko.settings.allowBypassHelp, copies.ko.runView.trustWait.trustParent]) {
      expect(ko).toContain("\uD6C5");
      expect(ko).toMatch(HANGUL);
      expect(ko).not.toContain("·");
    }
    // The same words in both places, right after the advice.
    expect(longestShared(copies.ko.settings.allowBypassHelp, copies.ko.runView.trustWait.trustParent)).toBeGreaterThanOrEqual(30);
    // Last in both, after the advice: the Korean advice is two sentences where the English is one.
    const koCaution = copies.ko.settings.allowBypassHelp.split(". ").find((part) => part.includes("\uD6C5"));
    expect(koCaution && copies.ko.runView.trustWait.trustParent.endsWith(`${koCaution}.`)).toBe(true);
  });
});

describe("[TC-PDWEB-338] the switch's help says what trusting a folder lets the files in it do", () => {
  it("[TC-PDWEB-338] says they can run code and change settings without asking, in each language, in the words the run page uses for trust", () => {
    const en = "Trusting a folder lets the files in it run code and change settings without asking, now and at every later start.";
    expect(copies.en.settings.allowBypassHelp).toContain(`whether to trust the folder the step names. ${en}`);
    // Korean: the same verb for trusting a folder as the run page's line for an answered question.
    const ko = "\uD3F4\uB354\uB97C \uBBFF\uC73C\uBA74 \uADF8 \uC548\uC758 \uD30C\uC77C\uC774 \uC9C0\uAE08\uB3C4, \uB098\uC911\uC758 \uBAA8\uB4E0 \uC2DC\uC791\uC5D0\uC11C\uB3C4 \uBB3B\uC9C0 \uC54A\uACE0 \uCF54\uB4DC\uB97C \uC2E4\uD589\uD558\uACE0 \uC124\uC815\uC744 \uBC14\uAFC0 \uC218 \uC788\uC2B5\uB2C8\uB2E4.";
    const trust = "\uBBFF";
    expect(copies.ko.settings.allowBypassHelp).toContain(ko);
    expect(copies.ko.runView.acceptedFolderTrust).toContain(trust);
    expect(ko.startsWith(`${copies.ko.runView.trustWait.declaresBelow.split(" ")[0]} ${trust}`)).toBe(true);
    expect(ko).not.toContain("\u00B7");
  });
});
