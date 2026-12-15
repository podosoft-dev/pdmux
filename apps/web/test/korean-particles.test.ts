import { describe, expect, it } from "vitest";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/**
 * The app's own Korean catalogue (PodoKit manages the admin one) writes a particle joined to the Latin word before it, and names the permission mode one way.
 * The particles and the refused mode name are written as escapes: this repository keeps Korean in the catalogues only.
 */
const PARTICLES = [
  "\uac00", "\uc774", "\uc740", "\ub294", "\uc744", "\ub97c", "\uc758", "\uc5d0", "\uc5d0\uac8c", "\uc5d0\uc11c", "\uc640", "\uacfc",
  "\ub85c", "\uc73c\ub85c", "\ub3c4", "\ub9cc", "\ubd80\ud130", "\uae4c\uc9c0", "\uc774\ub098", "\ub098",
];
const APART = new RegExp(`[A-Za-z][A-Za-z0-9]*\\)? (?:${PARTICLES.join("|")})(?=[ .,)?!"\u300d]|$)`, "u");
/** "automatic mode" in Korean words; the product's one name keeps the CLI's own word, "auto". */
const OTHER_MODE_NAME = "\uc790\ub3d9 \ubaa8\ub4dc";

function texts(value: unknown, path: string): Array<[string, string]> {
  if (typeof value === "string") return [[path, value]];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => texts(child, `${path}.${key}`));
}

describe("[TC-PDWEB-405] the Korean catalogue spells one way", () => {
  const all = texts(korean, "app");

  it("joins a particle to the Latin word before it", () => {
    expect(all.length).toBeGreaterThan(1000);
    expect(all.filter(([, text]) => APART.test(text)).map(([path, text]) => `${path}: ${APART.exec(text)?.[0]}`)).toEqual([]);
  });

  it("calls the permission mode by one name", () => {
    expect(all.filter(([, text]) => text.includes(OTHER_MODE_NAME)).map(([path]) => path)).toEqual([]);
  });
});
