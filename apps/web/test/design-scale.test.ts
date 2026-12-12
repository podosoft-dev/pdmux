import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { globToRegExp } from "../src/lib/design/design-rules";

/**
 * pdmux's screens are held to PodoKit's design-rules check (`src/lib/design/design-rules.test.ts`,
 * managed): no Tailwind palette colour, no raw colour in styling, six type sizes, no weight above
 * 600. The rules live there, and the app-owned `design-rules.json` says which files they cover and
 * which old violations are tolerated (its baseline). This spec keeps that scope from narrowing: a
 * pdmux screen dropped from it would stop being checked without anything failing.
 *
 * Until 2026-12 this file carried pdmux's own copy of those rules and its own baseline; two rule
 * sets drift, so pdmux now uses PodoKit's.
 */
interface DesignRulesConfig {
  include: string[];
  exclude?: string[];
  tiers?: string[];
}

const config = JSON.parse(readFileSync(fileURLToPath(new URL("../design-rules.json", import.meta.url)), "utf8")) as DesignRulesConfig;
const covered = (path: string): boolean =>
  config.include.some((glob) => globToRegExp(glob).test(path)) &&
  !(config.exclude ?? []).some((glob) => globToRegExp(glob).test(path));

describe("[TC-PDWEB-073] the design-rules check covers pdmux's own screens", () => {
  it("checks app-owned files as well as PodoKit's", () => {
    expect([...(config.tiers ?? [])].sort()).toEqual(["assembled", "managed", "owned"]);
  });

  it("covers every component and script outside shadcn's primitives, tests and the check itself", () => {
    for (const path of [
      "src/lib/dashboard/attention.ts",
      "src/lib/dashboard/components/attention-count.svelte",
      "src/lib/workflows/components/run-timeline.svelte",
      "src/routes/(shell)/terminals/+page.svelte",
      "src/routes/(admin)/admin/users/+page.svelte",
      "src/lib/components/page-header.svelte",
    ]) {
      expect(covered(path), path).toBe(true);
    }
    expect([...(config.exclude ?? [])].sort()).toEqual([
      "src/**/*.spec.ts",
      "src/**/*.test.ts",
      "src/lib/components/ui/**",
      "src/lib/design/**",
    ]);
  });
});
