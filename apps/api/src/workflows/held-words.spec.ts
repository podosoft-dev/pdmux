import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HELD_REASON } from "./ask-desk";

/**
 * [TC-PDFLOW-677] Every reason the engine hands a question to a person (`AskHeld`, all keys of `HELD_REASON`) is a
 * sentence on the run page (`workflows.runView.task.held`, `decisionHeldText`), in both languages. A reason without
 * one showed no line at all: the page drops a reason it does not know.
 */
describe("[TC-PDFLOW-677] every reason a question goes to a person has a sentence on the run page", () => {
  for (const language of ["en", "ko"]) {
    it(`in ${language}`, () => {
      const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
        workflows: { runView: { task: { held: Record<string, unknown> } } };
      };
      const held = catalogue.workflows.runView.task.held;
      expect(Object.keys(HELD_REASON).filter((reason) => typeof held[reason] !== "string" || String(held[reason]).trim() === "")).toEqual([]);
      expect(Object.keys(held).filter((reason) => !(reason in HELD_REASON))).toEqual([]);
    });
  }
});
