import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { APP_TEXT_SIZES } from "./cn.extensions";
import { cn } from "./utils";

/** The names a stylesheet adds to each Tailwind scale in its `@theme` blocks, such as `ui` for `--text-ui`. */
function themeScales(stylesheet = "app.css"): Map<string, string[]> {
  const css = readFileSync(new URL(`../${stylesheet}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const scales = new Map<string, string[]>();
  for (const [, block = ""] of css.matchAll(/@theme[^{]*\{([^}]*)\}/g)) {
    // `--text-ui--line-height` belongs to the size, so a name has no double dash.
    for (const [, scale = "", name = ""] of block.matchAll(/(?<=^|[\s;])--([a-z]+)-([a-z0-9]+(?:-[a-z0-9]+)*):/g)) {
      scales.set(scale, [...(scales.get(scale) ?? []), name]);
    }
  }
  return scales;
}

// What cn must do with a name of each scale: replace a class of the same scale
// before it, and leave the classes it does not conflict with.
const CHECKS: Record<string, (name: string) => void> = {
  text(name) {
    expect(cn("text-sm", `text-${name}`)).toBe(`text-${name}`);
    expect(cn(`text-${name}`, "text-sm")).toBe("text-sm");
    expect(cn("text-muted-foreground", `text-${name}`)).toBe(`text-muted-foreground text-${name}`);
    expect(cn(`text-${name}`, "text-muted-foreground")).toBe(`text-${name} text-muted-foreground`);
  },
  color(name) {
    expect(cn("text-red-500", `text-${name}`)).toBe(`text-${name}`);
    expect(cn("bg-red-500", `bg-${name}`)).toBe(`bg-${name}`);
    expect(cn("text-sm text-center", `text-${name}`)).toBe(`text-sm text-center text-${name}`);
    expect(cn("border-2", `border-${name}`)).toBe(`border-2 border-${name}`);
  },
  radius(name) {
    expect(cn("rounded-full", `rounded-${name}`)).toBe(`rounded-${name}`);
    expect(cn(`rounded-${name}`, "rounded-full")).toBe("rounded-full");
  },
};

describe("cn", () => {
  it("merges the classes of every scale the theme adds", () => {
    const scales = themeScales();
    expect(scales.get("text")).toContain("ui");
    for (const [scale, names] of scales) {
      const check = CHECKS[scale];
      // A scale without a check here may need teaching to cn in utils.ts too.
      expect(check, `app.css adds names to --${scale}-*; say here what cn must do with them`).toBeDefined();
      for (const name of names) check?.(name);
    }
  });

  it("takes the application's text sizes from cn.extensions.ts", async () => {
    vi.resetModules();
    vi.doMock("./cn.extensions", () => ({ APP_TEXT_SIZES: ["huge"] }));
    const extended = await import("./utils");
    vi.doUnmock("./cn.extensions");
    expect(extended.cn("text-muted-foreground", "text-sm", "text-huge")).toBe("text-muted-foreground text-huge");
    expect(extended.cn("text-sm", "text-ui")).toBe("text-ui");
  });

  it("knows every text size of app.extensions.css", () => {
    // `--text-shadow-*` is a scale of its own.
    const sizes = (themeScales("app.extensions.css").get("text") ?? []).filter((name) => !name.startsWith("shadow-"));
    for (const name of sizes) {
      expect(APP_TEXT_SIZES, `add "${name}" to APP_TEXT_SIZES in src/lib/cn.extensions.ts, or cn() drops the colour next to text-${name}`)
        .toContain(name);
    }
  });
});
