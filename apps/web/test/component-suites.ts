import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TESTS = "apps/web/test";

/** One folder `*-ui` beside this file: the app's components in a real browser, with a Playwright config and a Vite server of its own. */
export interface ComponentSuite { name: string; port: number }

/** Every suite there is. Throws for a folder whose tests cannot run, or not beside the others'. `tools/test-web-ui.mjs` runs them. */
export function componentSuites(root = ROOT): ComponentSuite[] {
  const suites = readdirSync(join(root, TESTS), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith("-ui"))
    .map(({ name }) => {
      const config = join(TESTS, name, "playwright.config.ts");
      if (!existsSync(join(root, config))) throw new Error(`${TESTS}/${name} has no playwright.config.ts, so its tests run nowhere`);
      const port = Number(/\bport: (\d+), strictPort: true\b/.exec(readFileSync(join(root, TESTS, name, "vite.config.ts"), "utf8"))?.[1]);
      if (!port) throw new Error(`${TESTS}/${name}/vite.config.ts names no port of its own (port: <number>, strictPort: true)`);
      if (!readFileSync(join(root, config), "utf8").includes(`http://127.0.0.1:${port}`)) throw new Error(`${TESTS}/${name}/playwright.config.ts does not open port ${port}, where its server listens`);
      return { name, port };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const byPort = new Map<number, string>();
  for (const { name, port } of suites) {
    const other = byPort.get(port);
    if (other) throw new Error(`${other} and ${name} both listen on port ${port}`);
    byPort.set(port, name);
  }
  return suites;
}

/** How much there is to read in a suite's specs: what it takes, well enough to order and divide the suites by. */
export function suiteSize(name: string, root = ROOT): number {
  const folder = join(root, TESTS, name);
  return readdirSync(folder).filter((file) => file.endsWith(".spec.ts")).reduce((sum, file) => sum + statSync(join(folder, file)).size, 0);
}

/** A whole suite, or with `part` ("2/3") the files Playwright's own `--shard` gives to that part. */
export interface SuiteRun { name: string; size: number; part?: string }

/**
 * Divides the suites over `count` machines. A suite bigger than one machine's share is cut into `count` parts, one
 * for each; the others go whole, the biggest first, to the machine with the least on it.
 */
export function shardSuites(suites: { name: string; size: number }[], count: number): SuiteRun[][] {
  const share = suites.reduce((sum, suite) => sum + suite.size, 0) / count;
  const shards = Array.from({ length: count }, (): SuiteRun[] => []);
  const load = (shard: SuiteRun[]) => shard.reduce((sum, run) => sum + run.size, 0);
  for (const { name, size } of [...suites].sort((a, b) => b.size - a.size || a.name.localeCompare(b.name))) {
    if (count > 1 && size > share) shards.forEach((shard, at) => shard.push({ name, size: size / count, part: `${at + 1}/${count}` }));
    else shards.reduce((least, shard) => (load(shard) < load(least) ? shard : least)).push({ name, size });
  }
  return shards;
}
