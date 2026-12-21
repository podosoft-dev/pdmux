import { describe, expect, it } from "vitest";
import english from "./catalogs/admin-dashboard/en.json";
import { choosePlurals } from "./plural";

const locale = (code: string) => () => code;

/** Every message of a catalog, with its key. */
function messages(value: unknown, prefix = ""): [string, string][] {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => messages(child, prefix ? `${prefix}.${key}` : key));
}

describe("choosePlurals", () => {
  const teams = "{count, plural, =1 {# team} other {# teams}}";

  it("takes the text of the number, in any language", () => {
    for (const code of ["en", "ko"]) {
      expect(choosePlurals(teams, { count: 1 }, locale(code))).toBe("1 team");
      expect(choosePlurals(teams, { count: 0 }, locale(code))).toBe("0 teams");
      expect(choosePlurals(teams, { count: 21 }, locale(code))).toBe("21 teams");
    }
  });

  it("takes the text of the language's plural category", () => {
    const polish = "{count, plural, one {# zespół} few {# zespoły} other {# zespołów}}";
    expect([1, 3, 5].map((count) => choosePlurals(polish, { count }, locale("pl")))).toEqual([
      "1 zespół",
      "3 zespoły",
      "5 zespołów",
    ]);
  });

  it("leaves the rest of the message, and a count it was not given, as they are", () => {
    expect(choosePlurals("{name} has {count, plural, =1 {one team in {place}} other {# teams}}.", { count: 1 }, locale("en")))
      .toBe("{name} has one team in {place}.");
    expect(choosePlurals(teams, {}, locale("en"))).toBe(teams);
    expect(choosePlurals("{count} teams", { count: 1 }, locale("en"))).toBe("{count} teams");
  });

  it("finds a text for one in every English count", () => {
    const counts = messages(english).filter(([, text]) => /\{count\b/.test(text));
    expect(counts.length).toBeGreaterThan(0);
    for (const [key, text] of counts) {
      expect(choosePlurals(text, { count: 1 }, locale("en")), key).toMatch(/^1 (.*[^s])$/);
      expect(choosePlurals(text, { count: 2 }, locale("en")), key).toMatch(/^2 .*s$/);
    }
  });
});
