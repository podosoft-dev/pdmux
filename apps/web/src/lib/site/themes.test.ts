import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastFailures, readCustomProperties } from "../design/contrast";
import { themePresets, type ThemeTokens } from "./themes";

// The preset values land on the same CSS variables apply-theme.ts sets.
function asVariables(tokens: ThemeTokens | null): Record<string, string> {
  if (!tokens) return {};
  return {
    background: tokens.background,
    card: tokens.card,
    foreground: tokens.foreground,
    "muted-foreground": tokens.mutedForeground,
    primary: tokens.primary,
    "primary-foreground": tokens.primaryForeground,
  };
}

const css = readFileSync(new URL("../../app.css", import.meta.url), "utf8");
const base = { light: readCustomProperties(css, ":root"), dark: { ...readCustomProperties(css, ":root"), ...readCustomProperties(css, ".dark") } };

describe("theme presets", () => {
  it.each(themePresets.flatMap((preset) => (["light", "dark"] as const).map((mode) => [preset.key, mode] as const)))(
    "%s (%s) keeps text, status colours and badges at 4.5:1",
    (key, mode) => {
      const preset = themePresets.find((p) => p.key === key);
      expect(contrastFailures({ ...base[mode], ...asVariables(preset?.[mode] ?? null) })).toEqual([]);
    },
  );
});
