import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastFailures, contrastRatio, mixOklab, parseColor, readCustomProperties, resolveColor } from "./contrast";

const css = readFileSync(new URL("../../app.css", import.meta.url), "utf8");

describe("contrast", () => {
  it("measures the WCAG ratio", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
    expect(contrastRatio("#fff", "#fff")).toBeCloseTo(1, 5);
  });

  it("reads oklch and mixes in oklab like color-mix()", () => {
    const white = parseColor("oklch(1 0 0)");
    expect(white.r).toBeCloseTo(1, 3);
    expect(mixOklab(parseColor("#000"), 0, white).r).toBeCloseTo(1, 3);
    // 50% black into white is oklab L 0.5, a mid grey well below white.
    expect(contrastRatio(mixOklab(parseColor("#000"), 50, white), "#fff")).toBeGreaterThan(4);
    expect(resolveColor("color-mix(in oklab, var(--a) 100%, var(--b))", { a: "#123456", b: "#fff" }).a).toBe(1);
  });
});

describe("app.css tokens", () => {
  const light = readCustomProperties(css, ":root");
  const dark = { ...light, ...readCustomProperties(css, ".dark") };

  it("declares the design tokens in both modes", () => {
    for (const name of ["surface", "surface-recess", "line-soft", "state-hover", "state-selected", "track", "scrim", "status-success", "status-warning", "status-danger", "status-info", "status-idle", "status-soft", "attention", "attention-foreground"]) {
      expect(light[name], name).toBeDefined();
      expect(dark[name], name).toBeDefined();
    }
  });

  it("keeps every text colour at 4.5:1 on its surface, light and dark", () => {
    expect(contrastFailures(light)).toEqual([]);
    expect(contrastFailures(dark)).toEqual([]);
  });
});
