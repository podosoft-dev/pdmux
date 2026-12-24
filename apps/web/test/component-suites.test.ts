import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { componentSuites, shardSuites, suiteSize } from "./component-suites.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const made: string[] = [];
afterEach(() => { for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true }); });

interface Given { port: number; opens?: number; config?: boolean }
/** A checkout with these folders under `apps/web/test`, each with a server and a config unless the test leaves one out. */
function checkout(folders: Record<string, Given>): string {
  const at = mkdtempSync(join(tmpdir(), "component-suites-"));
  made.push(at);
  for (const [name, { port, opens = port, config = true }] of Object.entries(folders)) {
    const folder = join(at, "apps/web/test", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "vite.config.ts"), port ? `server: { host: "127.0.0.1", port: ${port}, strictPort: true }` : "server: {}");
    if (config) writeFileSync(join(folder, "playwright.config.ts"), `url: "http://127.0.0.1:${opens}"`);
  }
  return at;
}

describe("the component suites in a browser", () => {
  it("[TC-PDWEB-520] every folder that ends in -ui or brings a browser config is a suite, each on its own port", () => {
    const entries = readdirSync(join(root, "apps/web/test"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
    const named = entries.filter((entry) => entry.name.endsWith("-ui")).map((entry) => entry.name).sort();
    const configured = entries.filter((entry) => readdirSync(join(root, "apps/web/test", entry.name)).some((file) => file.startsWith("playwright.config"))).map((entry) => entry.name).sort();
    const suites = componentSuites();
    expect(named.length).toBeGreaterThanOrEqual(10);
    expect(suites.map((suite) => suite.name).sort()).toEqual(named);
    expect(configured).toEqual(named);
    expect(new Set(suites.map((suite) => suite.port)).size).toBe(named.length);
  });

  it("[TC-PDWEB-520] CI runs all of them on every pull request, and a failure there fails CI", () => {
    const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const job = /\n {2}component-screens:\n([\s\S]*?)(?=\n {2}[a-z][a-z-]*:\n|$)/.exec(workflow)?.[1] ?? "";
    // No names after it: a list of names is a list to forget one in.
    expect(job).toMatch(/^ +run: bun tools\/test-web-ui\.mjs --jobs \d+ --shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}$/m);
    expect(job).not.toMatch(/continue-on-error/);
    // The one condition: `main` does not repeat what the pull request's run did (`tools/ci-parts.mjs`).
    expect(job.match(/^ {4}if:.*$/gm)).toEqual(["    if: ${{ !cancelled() && needs.already-tested.outputs.skip != 'true' }}"]);
    expect(workflow).toMatch(/\n {2}pull_request:\n/);
    expect(readFileSync(join(root, "tools/test-web-ui.mjs"), "utf8")).toContain("componentSuites()");
  });

  it("[TC-PDCI-002] the shares CI runs hold every suite once, whole or in all of its parts", () => {
    const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const job = /\n {2}component-screens:\n([\s\S]*?)(?=\n {2}[a-z][a-z-]*:\n|$)/.exec(workflow)?.[1] ?? "";
    const matrix = (/^ {8}shard: \[([\d, ]+)\]$/m.exec(job)?.[1] ?? "").split(",").map(Number);
    // The matrix has no other axis, so `strategy.job-total` is its length.
    expect(job.match(/^ {6}matrix:\n((?: {8}.*\n)+)/m)?.[1]?.trim().split("\n")).toHaveLength(1);
    expect(matrix).toEqual(matrix.map((_, at) => at + 1));
    expect(matrix.length).toBeGreaterThan(1);
    const suites = componentSuites().map(({ name }) => ({ name, size: suiteSize(name) }));
    const shards = shardSuites(suites, matrix.length);
    expect(shards).toHaveLength(matrix.length);
    for (const { name, size } of suites) {
      expect(size, name).toBeGreaterThan(0);
      const parts = shards.flat().filter((run) => run.name === name).map((run) => run.part);
      expect(parts, name).toEqual(parts.length === 1 ? [undefined] : matrix.map((at) => `${at}/${matrix.length}`));
    }
    // One run of a suite at a time on a machine: they share its port.
    for (const shard of shards) expect(new Set(shard.map((run) => run.name)).size).toBe(shard.length);
  });

  it("[TC-PDCI-002] a suite is cut only when it is more than one machine's share", () => {
    expect(shardSuites([{ name: "big", size: 60 }, { name: "a", size: 20 }, { name: "b", size: 15 }, { name: "c", size: 5 }], 2)).toEqual([
      [{ name: "big", size: 30, part: "1/2" }, { name: "a", size: 20 }],
      [{ name: "big", size: 30, part: "2/2" }, { name: "b", size: 15 }, { name: "c", size: 5 }],
    ]);
    expect(shardSuites([{ name: "big", size: 60 }, { name: "a", size: 1 }], 1)).toEqual([[{ name: "big", size: 60 }, { name: "a", size: 1 }]]);
  });

  it("[TC-PDWEB-520] a folder that cannot run says so instead of being passed over", () => {
    expect(() => componentSuites(checkout({ "one-ui": { port: 5301 }, "two-ui": { port: 5302, config: false } }))).toThrow("two-ui has no playwright.config.ts");
    expect(() => componentSuites(checkout({ "one-ui": { port: 0 } }))).toThrow("names no port of its own");
    expect(() => componentSuites(checkout({ "one-ui": { port: 5301, opens: 5300 } }))).toThrow("does not open port 5301");
    expect(() => componentSuites(checkout({ "one-ui": { port: 5301 }, "two-ui": { port: 5301 } }))).toThrow("one-ui and two-ui both listen on port 5301");
    expect(componentSuites(checkout({ "two-ui": { port: 5302 }, "one-ui": { port: 5301 } }))).toEqual([{ name: "one-ui", port: 5301 }, { name: "two-ui", port: 5302 }]);
  });
});
