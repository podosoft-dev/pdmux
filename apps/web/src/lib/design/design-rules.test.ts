import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { countByMatch, DESIGN_RULE_ADVICE, findDesignViolations, globToRegExp } from "./design-rules";

// The design-rules check (docs/DESIGN.md "Design-rules check").
//
// `apps/web/design-rules.json` is application-owned: it lists the files the
// rules cover and a baseline of violations that already existed. A violation
// fails the check only when it is not in the baseline, so an app can adopt the
// rules without fixing every old screen first. To record the current state as
// the new baseline:
//
//   DESIGN_RULES_UPDATE_BASELINE=1 bun run --cwd apps/web test -- design-rules
//
// By default the check covers only files PodoKit manages (their tier in
// `.podokit/files.lock`), so an update never starts failing on your own code.
// Add "owned" to "tiers" to check your screens too.

interface DesignRulesConfig {
  include: string[];
  exclude?: string[];
  tiers?: string[];
  baseline?: Record<string, Record<string, number>>;
}

const webRoot = new URL("../../../", import.meta.url).pathname;
const projectRoot = join(webRoot, "..", "..");
const configPath = join(webRoot, "design-rules.json");

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function lockTiers(): Record<string, string> | null {
  const lock = join(projectRoot, ".podokit", "files.lock");
  if (!existsSync(lock)) return null;
  const parsed = JSON.parse(readFileSync(lock, "utf8")) as { files?: Record<string, { tier?: string }> };
  return Object.fromEntries(Object.entries(parsed.files ?? {}).map(([path, entry]) => [path, entry.tier ?? ""]));
}

function coveredFiles(config: DesignRulesConfig): string[] {
  const include = config.include.map(globToRegExp);
  const exclude = (config.exclude ?? []).map(globToRegExp);
  const tiers = config.tiers ?? ["managed", "assembled"];
  const lock = lockTiers();
  return walk(join(webRoot, "src"))
    .map((file) => relative(webRoot, file).split("\\").join("/"))
    .filter((path) => include.some((re) => re.test(path)) && !exclude.some((re) => re.test(path)))
    .filter((path) => {
      // Without a lockfile (not a PodoKit project any more) every listed file is covered.
      if (!lock) return true;
      return tiers.includes(lock[`apps/web/${path}`] ?? "owned");
    })
    .sort();
}

describe("design rules", () => {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as DesignRulesConfig;
  const files = coveredFiles(config);

  it("finds no violation that is not in the baseline", () => {
    const current: Record<string, Record<string, number>> = {};
    const fresh: string[] = [];
    for (const path of files) {
      const violations = findDesignViolations(readFileSync(join(webRoot, path), "utf8"));
      if (!violations.length) continue;
      current[path] = countByMatch(violations);
      const allowed = config.baseline?.[path] ?? {};
      const seen: Record<string, number> = {};
      for (const v of violations) {
        seen[v.match] = (seen[v.match] ?? 0) + 1;
        if ((seen[v.match] ?? 0) > (allowed[v.match] ?? 0)) fresh.push(`${path}:${v.line} ${v.rule} "${v.match}": ${DESIGN_RULE_ADVICE[v.rule]}`);
      }
    }

    if (process.env.DESIGN_RULES_UPDATE_BASELINE === "1") {
      writeFileSync(configPath, `${JSON.stringify({ ...config, baseline: current }, null, 2)}\n`);
      return;
    }
    expect(
      fresh,
      "Fix each as its line says (docs/DESIGN.md), or record the current state with DESIGN_RULES_UPDATE_BASELINE=1",
    ).toEqual([]);
  });
});
