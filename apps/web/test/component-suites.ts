import { existsSync, readdirSync, readFileSync } from "node:fs";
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
