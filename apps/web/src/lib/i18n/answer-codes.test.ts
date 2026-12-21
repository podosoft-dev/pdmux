import { describe, expect, it } from "vitest";
import en from "./catalogs/app/en.json";
import ko from "./catalogs/app/ko.json";

// The agent answers these also when its Enter went in with another answer than the one sent.
describe("[TC-PDAUTO-690] a text about an answer that may be in does not say that nothing went in", () => {
  it.each([
    ["en", en, /not sent|nothing was|did not change anything|was not entered|still asks the same thing/i, /confirm/i],
    ["ko", ko, /보내지 않|누르지 않|아무것도|아직 같은 것을 묻고 있습니다/, /확인/],
  ] as const)("in %s", (_, catalog, claims, uncertainty) => {
    const { codes, task } = catalog.workflows.runView;
    const said = { ASK_CHANGED: codes.ASK_CHANGED, KEYS_NO_EFFECT: codes.KEYS_NO_EFFECT, moved: task.held.moved, "not-pressed": task.held["not-pressed"] };
    for (const [key, text] of Object.entries(said)) {
      expect(text, key).toBeTruthy();
      expect(text, key).not.toMatch(claims);
      expect(text, key).toMatch(uncertainty);
    }
  });
});
