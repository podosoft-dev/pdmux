import { describe, expect, it } from "vitest";
import { navColumns } from "./nav-columns";

// Widths measured on Chromium/Linux, 2026-12-10: padding 16 + icon 16 + gap 8 + the label.
const EN = [116, 106, 112, 101, 79, 97];
const KO = [96, 82, 96, 68, 82, 68];

describe("[TC-PDWEB-069] the menu's columns follow its labels", () => {
  it("keeps two columns for Korean in a 235px column (a 216px menu)", () => {
    expect(navColumns(KO, 216, 4)).toBe(2);
  });

  it("sizes each column by its own widest entry, not twice the widest", () => {
    // Left column 116 (Dashboard), right 106 (Terminals): 226 fits, 2 × 116 + 4 = 236 would not.
    expect(navColumns(EN, 226, 4)).toBe(2);
    expect(navColumns(EN, 225, 4)).toBe(1);
  });

  it("goes to one column only when a pair cannot fit whole", () => {
    expect(navColumns(KO, 181, 4)).toBe(1);
    expect(navColumns(KO, 182, 4)).toBe(2);
  });

  it("keeps two before the menu is measured, and one for a single entry", () => {
    expect(navColumns(EN, 0, 4)).toBe(2);
    expect(navColumns([116], 400, 4)).toBe(1);
  });
});
