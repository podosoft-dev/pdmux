import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { queueReasonSentence } from "../src/lib/workflows/run-queue-reason";
import type { QueueReasonView } from "../src/lib/workflows/types";

/** A queued run's reason as a sentence, in both languages, and never as the API's code. */

const reasons: QueueReasonView[] = [
  { code: "OWNER_LIMIT", limit: 5, open: 5 },
  { code: "WORKFLOW_LIMIT", limit: 2, open: 2 },
  { code: "WORKFLOWS_OFF" },
  { code: "DRAINING" },
];

describe("[TC-PDAUTO-278] why a queued run waits, in words", () => {
  it.each([["en", en], ["ko", ko]] as const)("[TC-PDAUTO-278] is one sentence in %s with the numbers and no code", (_locale, catalog) => {
    const sentences = reasons.map((reason) => queueReasonSentence(reason, catalog.workflows as never));
    for (const sentence of sentences) {
      expect(sentence).toBeTruthy();
      expect(sentence).not.toMatch(/[{}]|OWNER_LIMIT|WORKFLOW_LIMIT|WORKFLOWS_OFF|DRAINING/);
    }
    expect(sentences[0]).toContain("5");
    expect(sentences[1]).toContain("2");
    expect(new Set(sentences).size).toBe(4);
  });

  it("[TC-PDAUTO-278] says nothing for no reason, and nothing for a code it does not know", () => {
    expect(queueReasonSentence(undefined, en.workflows as never)).toBeNull();
    expect(queueReasonSentence({ code: "SOMETHING_NEW" } as never, en.workflows as never)).toBeNull();
  });
});

describe("[TC-PDAUTO-289] a queued run's reason read through a team share", () => {
  it.each([["en", en], ["ko", ko]] as const)("[TC-PDAUTO-289] is a sentence in %s without the owner's numbers or a code", (_locale, catalog) => {
    const bare: QueueReasonView[] = [{ code: "OWNER_LIMIT" }, { code: "WORKFLOW_LIMIT" }];
    const sentences = bare.map((reason) => queueReasonSentence(reason, catalog.workflows as never));
    for (const sentence of sentences) {
      expect(sentence).toBeTruthy();
      expect(sentence).not.toMatch(/[{}]|\d|undefined|OWNER_LIMIT|WORKFLOW_LIMIT/);
    }
    expect(new Set(sentences).size).toBe(2);
  });
});
