import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { judgeVotes } from "../src/lib/workflows/judge-votes";

/** A judge that asked several times and whose result for one question never came (`unanswered` on its output). */

const output = { votes: [{ choice: "ready", reason: "ready because" }], costUsd: 0.008, unanswered: { question: 2, costUsd: null, durationMs: null } };

describe("[TC-PDAUTO-282] the run page on a question that got no answer", () => {
  it.each([["en", en], ["ko", ko]] as const)("[TC-PDAUTO-282] says which question in %s and that its cost is not known", (_locale, catalog) => {
    const view = judgeVotes(output, catalog.workflows.runView.judge);
    expect(view?.unanswered).toBe(catalog.workflows.runView.judge.unanswered.replace("{question}", "2"));
    expect(view?.unanswered).not.toContain("{");
    expect(view?.unanswered).not.toContain("unanswered");
  });

  it("[TC-PDAUTO-282] says nothing more when every question was answered", () => {
    expect(judgeVotes({ votes: output.votes }, en.workflows.runView.judge)?.unanswered).toBeNull();
  });
});
