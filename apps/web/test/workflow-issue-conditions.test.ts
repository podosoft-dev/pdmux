import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, fieldLabel, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const languages = [["en", en], ["ko", ko]] as const;
const names = (config: Record<string, unknown>, kind?: "github" | "jira" | "http") => nodeFields("issue.find", config, kind).map((field) => field.name);
const base = { connection: "tracker", project: "acme/app" };

describe("[TC-PDAUTO-442] the editor offers the labels to leave out and the members beside labels and author", () => {
  it("[TC-PDAUTO-442] in that order, the labels typed as a comma list, the members as a switch", () => {
    expect(names(base, "github").slice(1, 7)).toEqual(["projects", "project", "labels", "withoutLabels", "author", "fromMembers"]);
    const fields = nodeFields("issue.find", base, "github");
    expect(fields.find((field) => field.name === "withoutLabels")?.widget).toBe("tags");
    expect(fields.find((field) => field.name === "fromMembers")?.widget).toBe("switch");
  });

  it("[TC-PDAUTO-442] a Jira connection is not offered the members, and choosing one takes them out", () => {
    expect(names(base, "jira")).not.toContain("fromMembers");
    expect(names({ ...base, fromMembers: false }, "jira")).not.toContain("fromMembers");
    expect(names(base, "jira")).toContain("withoutLabels");
    // The page may not know the connection; then nothing is hidden and nothing is taken out.
    expect(names(base)).toContain("fromMembers");
    const asking = { ...base, fromMembers: true, withoutLabels: ["hold"] };
    expect(configWith("issue.find", asking, "connection", "ops", "jira")).toEqual({ ...base, connection: "ops", withoutLabels: ["hold"] });
    expect(configWith("issue.find", asking, "connection", "other", "github")).toEqual({ ...asking, connection: "other" });
    expect(configWith("issue.find", asking, "order", "newest")).toEqual({ ...asking, order: "newest" });
    // Switched on in a definition made elsewhere: shown, so that it can be switched off.
    expect(names(asking, "jira")).toContain("fromMembers");
  });

  it("[TC-PDAUTO-442] says both in each language, and why a label cannot be in both lists", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows;
      const hangul = (text: string) => expect(/[\uac00-\ud7a3]/.test(text), text).toBe(locale === "ko");
      for (const name of ["withoutLabels", "fromMembers"] as const) {
        hangul(fieldLabel("issue.find", name, copy as never));
      }
      hangul(copy.fieldRules.fromMembers);
      const node = { type: "issue.find", config: base };
      expect(fieldMessages([{ code: "ISSUE_LABELS_CONTRADICT", path: "nodes[1].config.withoutLabels" }], node, "withoutLabels", copy as never)).toEqual([copy.issues.ISSUE_LABELS_CONTRADICT]);
      hangul(copy.issues.ISSUE_LABELS_CONTRADICT);
      // The refusal of a run names the switch as the editor does.
      expect(copy.runView.codes.ISSUE_QUERY_UNSUPPORTED).toContain(copy.fields.fromMembers);
    }
  });
});

describe("[TC-PDAUTO-440] the run page says that there may be more than was looked at", () => {
  const skipped = { total: 0, reasons: { held: 0, attempts: 0, cooldown: 0, subject: 0, created: 0 }, keys: [], leftOut: 0, boundReached: true, filtered: 90 };

  it("[TC-PDAUTO-440] how many did not fit, and that only the first ones were looked at", () => {
    for (const [, messages] of languages) {
      const copy = messages.workflows.skipped;
      const say = (block: Record<string, unknown>) => issueStepSentence({ found: false, skipped: block }, messages.workflows as never);
      expect(say(skipped)).toBe(`${copy.filtered.replace("{count}", "90")} ${copy.boundReached.replace("{count}", "90")}`);
      const mixed = say({ ...skipped, total: 1, reasons: { ...skipped.reasons, held: 1 }, filtered: 89 }) ?? "";
      expect(mixed).toContain(copy.filtered.replace("{count}", "89"));
      expect(mixed).toContain(copy.boundReached.replace("{count}", "90"));
      // A run from before has no such number, and is said as it was.
      expect(say({ ...skipped, total: 90, reasons: { ...skipped.reasons, held: 90 }, filtered: undefined })).not.toContain(copy.filtered.replace("{count} ", "").replace("{count}", ""));
    }
  });
});
