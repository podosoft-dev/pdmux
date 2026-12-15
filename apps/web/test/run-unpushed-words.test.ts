import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** Every text under a `run-unpushed` key, wherever the catalogue keeps it. */
function sentences(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => (key === "run-unpushed" && typeof child === "string" ? [child] : sentences(child)));
}

describe("[TC-PDWEB-412] work that was only put aside is not called committed", () => {
  it.each([["en", english], ["ko", korean]])("%s names the stash beside the commit", (_locale, catalogue) => {
    const found = sentences(catalogue);
    expect(found.length).toBeGreaterThan(0);
    for (const sentence of found) {
      expect(sentence).toContain("stash");
      expect(sentence).toContain("{count}");
    }
  });
});
