import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appViteConfig, UI_ICONS } from "../vite.extensions";

/**
 * The dev server pre-bundles every icon `@pdmux/ui` imports.
 *
 * `@pdmux/ui` is excluded from pre-bundling, so Vite's dependency scan never reads it. An icon only that package
 * imports is found by the first page that draws it: the dev server bundles again and reloads every open page.
 * A test in the middle of a sign-in then lands on `/login`, and a page that was loading draws error 500
 * (`vite-dev-cache.md` in the workspace, 2026-12-13 and 2026-12-14). Nothing in the build sees it, because the
 * built app has no pre-bundling.
 */
const UI_SOURCE = join(__dirname, "../../../packages/ui/src");
const ICON = /@lucide\/svelte\/icons\/([a-z0-9-]+)/g;

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(svelte|ts)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

function importedIcons(folder: string): string[] {
  const found = new Set<string>();
  for (const file of sources(folder)) {
    for (const match of readFileSync(file, "utf8").matchAll(ICON)) found.add(match[1] ?? "");
  }
  return [...found].sort();
}

describe("[TC-PDWEB-302] the dev server pre-bundles every icon the UI package imports", () => {
  it("names each icon of @pdmux/ui in optimizeDeps.include, and no icon the package no longer imports", () => {
    const include = (appViteConfig as { optimizeDeps?: { include?: string[] } }).optimizeDeps?.include ?? [];
    const imported = importedIcons(UI_SOURCE);
    expect(imported.length, "no icon import found in packages/ui/src: the path or the pattern is wrong").toBeGreaterThan(10);
    const missing = imported.filter((icon) => !include.includes(`@lucide/svelte/icons/${icon}`));
    expect(missing, "add these to UI_ICONS in apps/web/vite.extensions.ts").toEqual([]);
    expect([...UI_ICONS].sort(), "UI_ICONS should list exactly what packages/ui/src imports").toEqual(imported);
  });
});
