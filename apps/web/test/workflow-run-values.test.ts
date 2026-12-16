import { RUN_KEYS, templatePaths } from "@pdmux/core";
import { describe, expect, it } from "vitest";

import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { unfilledSentence } from "../src/lib/workflows/trace-view";

type Copy = Parameters<typeof unfilledSentence>[1];
const catalogues = { en: en.workflows, ko: ko.workflows } as unknown as Record<"en" | "ko", Copy & { sheet: { templateHint: string } }>;

describe("a run's own values in the editor", () => {
  it("[TC-PDWEB-442] the list of values a field can use has the three, in both languages", () => {
    for (const [language, copy] of Object.entries(catalogues)) {
      const lines = copy.sheet.templateHint.split("\n").filter((line) => line.startsWith("{{ run."));
      expect(lines, language).toHaveLength(RUN_KEYS.length);
      for (const [index, key] of RUN_KEYS.entries()) {
        const [template, words] = (lines[index] ?? "").split(" — ");
        expect(templatePaths(template ?? ""), `${language} ${key}`).toEqual({ ok: true, paths: [["run", key]] });
        expect(words?.length ?? 0, `${language} ${key}`).toBeGreaterThan(5);
        expect(/\p{Script=Hangul}/u.test(words ?? ""), `${language} ${key}`).toBe(language === "ko");
      }
    }
  });

  it("[TC-PDFLOW-991] a trace says a run's value is settled at the start, not that its name is wrong", () => {
    for (const copy of Object.values(catalogues)) {
      const missing = unfilledSentence({ code: "TEMPLATE_MISSING", expression: "{{ nodes.build.output.url }}" }, copy);
      const ofRun = unfilledSentence({ code: "TEMPLATE_MISSING", expression: "{{ run.id }}" }, copy);
      expect(ofRun.length).toBeGreaterThan(10);
      expect(ofRun).not.toBe(missing);
      expect(unfilledSentence({ code: "TEMPLATE_MISSING" }, copy)).toBe(missing);
      // A name that does not exist is still what it was: a template nobody can read.
      expect(unfilledSentence({ code: "TEMPLATE_SYNTAX", expression: "{{ run.secret }}" }, copy)).not.toBe(ofRun);
    }
  });
});
