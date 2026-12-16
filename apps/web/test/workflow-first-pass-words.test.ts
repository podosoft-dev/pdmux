import { notYetMessage } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { failureWords } from "../src/lib/workflows/error-words";
import { unfilledSentence } from "../src/lib/workflows/trace-view";

describe("[TC-PDAUTO-173] the sentence of a command that reads a value which is not there yet", () => {
  const message = notYetMessage("nodes.check.output.stdout", { setting: "args.1", group: "loop" });

  it("[TC-PDAUTO-173] names the setting, the value and the condition to add, in the reader's language", () => {
    for (const { workflows } of [en, ko]) {
      for (const said of [message, `rm: ${message}`, `loop: rm: ${message}`]) {
        const { text, detail } = failureWords({ message: said, code: "TEMPLATE_MISSING" }, "none", {}, workflows.runView.codes);
        expect(text).toContain("args.1");
        expect(text).toContain("nodes.check.output.stdout");
        expect(text).toContain("{{ repeat.loop.pass }}");
        expect(text).not.toMatch(/\{(setting|value|group)\}/);
        expect(text).not.toBe(said);
        expect(detail).toBe("TEMPLATE_MISSING");
      }
      expect(unfilledSentence({ code: "TEMPLATE_MISSING", fails: true, message }, workflows)).toBe(failureWords({ message, code: "TEMPLATE_MISSING" }, "none", {}, workflows.runView.codes).text);
    }
  });

  it("[TC-PDAUTO-173] any other missing value keeps the general sentence", () => {
    for (const said of [null, "Nothing at nodes.check.output.stdout", "inputs.key is empty, and this setting needs a value there"]) {
      expect(failureWords({ message: said, code: "TEMPLATE_MISSING" }, "none", {}, ko.workflows.runView.codes).text).toBe(ko.workflows.runView.codes.TEMPLATE_MISSING);
      expect(unfilledSentence({ code: "TEMPLATE_MISSING", ...(said ? { message: said } : {}) }, ko.workflows)).toBe(ko.workflows.trace.unfilledWhy.TEMPLATE_MISSING);
    }
  });
});
