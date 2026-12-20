import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";

describe("a step that waits for a session to pick", () => {
  it("[TC-PDWEB-539] says while it waits, and not only when the time is over, that it takes a session a person switched on", () => {
    for (const [texts, byHand] of [[en, "switched automated input on"], [ko, "자동 입력을 직접 켠"]] as const) {
      expect(texts.workflows.runView.waitingFor.pick).toContain(byHand);
      expect(texts.workflows.runView.codes.NO_SESSION).toContain(byHand);
    }
  });
});
