import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The app expresses a state with the status tokens (`text-status-success`, `bg-attention`, …),
 * never with a Tailwind palette colour or a colour written into the markup. Before the 2026-12
 * redesign "online" was `text-green-600` in one place and `bg-green-500` in another, the waiting
 * count was `bg-amber-700`, and none of them followed a theme preset.
 *
 * Sizes and weights are on the way to the same rule: six text sizes (`text-2xs` 11, `text-xs` 12,
 * `text-ui` 13, `text-sm` 14, `text-base` 16, `text-xl` 20) and no `font-bold`. Later phases of the
 * redesign remove what is left, so those are counted against a checked-in baseline that may only
 * shrink: a file that gains one fails.
 *
 * ⚠ OWNERSHIP DECIDES WHAT IS CHECKED. shadcn's `ui/**` is upstream's, and a file PodoKit manages
 * (`.podokit/files.lock`) is fixed in PodoKit and arrives with its next release.
 */
const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = join(WEB, "..", "..");
const SRC = join(WEB, "src");
const BASELINE = join(WEB, "test/fixtures/design-scale-baseline.json");

const managed = new Set(
  Object.entries((JSON.parse(readFileSync(join(ROOT, ".podokit/files.lock"), "utf8")) as { files: Record<string, { tier: string }> }).files)
    .filter(([, entry]) => entry.tier === "managed")
    .map(([path]) => path),
);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return path.endsWith(join("lib", "components", "ui")) ? [] : walk(path);
    return /\.(svelte|ts)$/.test(name) ? [path] : [];
  });
}

const files = walk(SRC)
  .map((path) => relative(ROOT, path))
  .filter((path) => !managed.has(path))
  .sort();

const source = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** What the browser renders from a component: everything outside `<script>` and `<style>`. */
const markup = (text: string): string => text.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "");

const PALETTE =
  /(?<![\w-])(?:[a-z]+:)*(?:text|bg|border(?:-[trblxyse])?|ring|outline|fill|stroke|from|via|to|decoration|divide|accent|caret|shadow|placeholder)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}(?:\/\d+)?(?![\w-])/g;
const HEX = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?(?![\w-])/g;
/** Text sizes off the six steps: Tailwind's larger named sizes and any arbitrary size. */
const OFF_SCALE = /(?<![\w-])(?:[a-z0-9]+:)*text-(?:lg|[2-9]xl|\[[0-9.]+(?:px|rem|em)\])(?![\w-])/g;
const BOLD = /(?<![\w-])(?:[a-z0-9]+:)*font-(?:bold|extrabold|black)(?![\w-])/g;

type Counts = Record<string, { offScale?: number; bold?: number }>;

function count(): Counts {
  const counts: Counts = {};
  for (const path of files) {
    const text = path.endsWith(".svelte") ? source(path) : "";
    if (!text) continue;
    const offScale = text.match(OFF_SCALE)?.length ?? 0;
    const bold = text.match(BOLD)?.length ?? 0;
    if (offScale || bold) counts[path] = { ...(offScale ? { offScale } : {}), ...(bold ? { bold } : {}) };
  }
  return counts;
}

describe("[TC-PDWEB-073] app sources use status tokens and the type scale", () => {
  it("finds the sources it checks", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("apps/web/src/lib/dashboard/attention.ts");
    expect(files.some((path) => path.includes("/components/ui/"))).toBe(false);
  });

  it("names no Tailwind palette colour", () => {
    const found = files.flatMap((path) => (source(path).match(PALETTE) ?? []).map((name) => `${path}: ${name}`));
    expect(found, "use a status token: text-status-success|warning|danger|info|idle, bg-attention").toEqual([]);
  });

  it("writes no raw hex colour into markup", () => {
    const found = files
      .filter((path) => path.endsWith(".svelte"))
      .flatMap((path) => (markup(source(path)).match(HEX) ?? []).map((hex) => `${path}: ${hex}`));
    expect(found, "use a token; a colour the user picks belongs in the script as data").toEqual([]);
  });

  it("gains no text size off the scale and no font-bold (baseline may only shrink)", () => {
    const now = count();
    if (process.env.UPDATE_DESIGN_BASELINE === "1") {
      writeFileSync(BASELINE, `${JSON.stringify(now, null, 2)}\n`);
      return;
    }
    const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Counts;
    const grew: string[] = [];
    for (const [path, entry] of Object.entries(now)) {
      for (const key of ["offScale", "bold"] as const) {
        const was = baseline[path]?.[key] ?? 0;
        if ((entry[key] ?? 0) > was) grew.push(`${path}: ${key} ${was} -> ${entry[key]}`);
      }
    }
    expect(
      grew,
      "use text-2xs|xs|ui|sm|base|xl and font-medium/font-semibold. After REMOVING violations, refresh the baseline: " +
        "UPDATE_DESIGN_BASELINE=1 bun run --cwd apps/web test design-scale",
    ).toEqual([]);
  });
});
