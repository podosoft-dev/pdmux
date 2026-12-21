import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { failureWords } from "#lib/workflows/error-words.js";

describe("a step that waits for a session to pick", () => {
  it("[TC-PDWEB-539] says while it waits, and not only when the time is over, that it takes a session a person switched on", () => {
    for (const [texts, byHand] of [[en, "switched automated input on"], [ko, "자동 입력을 직접 켠"]] as const) {
      expect(texts.workflows.runView.waitingFor.pick).toContain(byHand);
      expect(texts.workflows.runView.codes.NO_SESSION).toContain(byHand);
    }
  });

  it("[TC-PDWEB-547] says wherever it tells who is picked that an empty shell left alone for ten minutes is one too, and not with an older agent", () => {
    for (const [texts, shell, minutes, older] of [[en, "empty shell", "ten minutes", "older agent"], [ko, "빈 셸", "10분", "에이전트가 오래된"]] as const) {
      const { runView, nodeRules, fieldHints } = texts.workflows;
      const told = [runView.codes.NO_SESSION, nodeRules["session.pick"], runView.waitingFor.pick, fieldHints.keepFree, texts.pdmux.pane.automation.byDefault];
      for (const text of told) expect([text, text.includes(shell) && text.includes(minutes)]).toEqual([text, true]);
      for (const text of [runView.codes.NO_SESSION, nodeRules["session.pick"]]) expect(text).toContain(older);
    }
  });
});

describe("input that was refused because another session has the place", () => {
  it("[TC-PDWEB-547] is a sentence on the run's page in both languages, and not the server's English words", () => {
    for (const [texts, typed] of [[en, "Nothing was typed"], [ko, "아무것도 입력하지 않았습니다"]] as const) {
      const codes: Record<string, string> = texts.workflows.runView.codes;
      const said = failureWords({ code: "SESSION_MAY_BE_ANOTHER", message: "Nothing shows that w1 is still the session this run held" }, texts.workflows.runView.noReason, texts.workflows.runView.cleanup.codes, codes);
      expect(said.text).toBe(codes.SESSION_MAY_BE_ANOTHER!);
      expect(said.text).toContain(typed);
    }
    expect(ko.notes.nudge.said.another).toContain("아무것도 보내지 않았습니다");
  });

  it("[TC-PDWEB-547] tells a start that was refused over a line nobody could see to be empty from a text that may have been sent", () => {
    for (const [texts, refused, unsure] of [[en, "was not started", "nothing shows that it was sent"], [ko, "시작하지 않았습니다", "보내졌는지 확인하지 못했습니다"]] as const) {
      expect(texts.workflows.runView.codes.NOT_SHELL).toContain(refused);
      expect(texts.workflows.runView.codes.SUBMIT_UNCONFIRMED).toContain(unsure);
    }
  });
});
