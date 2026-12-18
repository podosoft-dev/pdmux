/**
 * The words `@pdmux/ui` asks the app for on a pane reached through a team share: the read-only mark and the
 * cover over a terminal whose access ended. The package renders whatever `t` gives it (packages/ui
 * `pane-read-only.test.ts`); this locks that the app gives a sentence in each language, not a fallback or a key.
 */
import { describe, expect, it } from "vitest";
import { uiTranslate } from "./ui-i18n";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";

const FALLBACK = "FALLBACK";

function words(keys: string[]): Array<{ key: string; en: string; ko: string }> {
  const english = uiTranslate(en);
  const korean = uiTranslate(ko);
  return keys.map((key) => ({ key, en: english(`pdmux.pane.${key}`, FALLBACK), ko: korean(`pdmux.pane.${key}`, FALLBACK) }));
}

function sentences(keys: string[]): void {
  for (const word of words(keys)) {
    expect(word.en, word.key).not.toBe(FALLBACK);
    expect(word.ko, word.key).not.toBe(FALLBACK);
    expect(word.ko, word.key).toMatch(/[\uAC00-\uD7A3]/);
    expect(word.ko, word.key).not.toBe(word.en);
    // A sentence for a person, never an internal code.
    expect(`${word.en} ${word.ko}`, word.key).not.toMatch(/[A-Z]{2,}_[A-Z_]+|pdmux\.pane\./);
  }
}

describe("[TC-PDTEAM-095] the read-only mark of a view pane", () => {
  it("[TC-PDTEAM-095] is a sentence in English and in Korean, with its reopen line and button", () => {
    sentences(["readOnly", "readOnlyReopen", "readOnlyReopenButton"]);
  });
});

describe("[TC-PDTEAM-108] the cover over a terminal whose access ended", () => {
  it("[TC-PDTEAM-108] is a sentence in English and in Korean", () => {
    sentences(["accessEnded", "shareEnded"]);
  });
});
