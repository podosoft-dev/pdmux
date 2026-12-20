import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, fieldLabel, nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const languages = [["en", en], ["ko", ko]] as const;
const names = (config: Record<string, unknown>) => nodeFields("issue.find", config).map((field) => field.name);

describe("[TC-PDWEB-443] the editor keeps a look and its time", () => {
  it("[TC-PDWEB-443] another field's change leaves both", () => {
    const config = { connection: "github", project: "acme/app", peek: true, recentMinutes: 30 };
    expect(configWith("issue.find", config, "order", "newest")).toEqual({ ...config, order: "newest" });
    expect(names(config)).toEqual(expect.arrayContaining(["peek", "recentMinutes"]));
  });

  it("[TC-PDWEB-443] switching the look on takes out what chooses an issue to take, and off takes out its time", () => {
    const queue = { connection: "github", project: "acme/app", skip: { held: "workflow" } };
    expect(names(queue)).toContain("skip");
    expect(names(queue)).not.toContain("recentMinutes");
    const looking = configWith("issue.find", queue, "peek", true);
    expect(looking).toEqual({ connection: "github", project: "acme/app", peek: true });
    expect(names(looking)).not.toContain("skip");
    expect(configWith("issue.find", { ...looking, recentMinutes: 30 }, "peek", undefined)).toEqual({ connection: "github", project: "acme/app" });
  });
});

describe("[TC-PDWEB-444] a look is said in words, in both languages", () => {
  it("[TC-PDWEB-444] the fields, the card, and a run that found nothing new", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows;
      const hangul = (text: string) => expect(/[\uac00-\ud7a3]/.test(text), text).toBe(locale === "ko");
      for (const name of ["peek", "recentMinutes"] as const) {
        hangul(fieldLabel("issue.find", name, copy as never));
        hangul(copy.fieldRules[name]);
      }
      const card = nodeSummary({ id: "find", type: "issue.find", config: { connection: "github", peek: true }, position: { x: 0, y: 0 } } as never, copy as never);
      expect(card).toBe(`${copy.sheet.findLooks} · github`);
      const said = issueStepSentence({ found: false, recentMinutes: 30 }, copy as never) ?? "";
      expect(said).toBe(copy.skipped.nothingNew.replace("{minutes}", "30"));
      expect(said).toContain("30");
      hangul(said);
      hangul(copy.runView.codes.ISSUE_RECENT_UNKNOWN);
      expect(issueStepSentence({ found: true, key: "acme/app#1" }, copy as never)).toBeNull();
    }
  });
});
