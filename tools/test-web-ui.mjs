#!/usr/bin/env bun
/**
 * Runs the web app's component suites in a browser: every folder `apps/web/test/*-ui`, each with the Playwright
 * config and the Vite server it brings. CI runs all of them (`component-screens` in `.github/workflows/ci.yml`).
 *
 *   bun tools/test-web-ui.mjs                          all of them, one after another
 *   bun tools/test-web-ui.mjs --jobs 2                 two at a time
 *   bun tools/test-web-ui.mjs page-hints-ui file-copy-ui
 *   bun tools/test-web-ui.mjs --shard 2/3              the second of three shares, which together are all of them
 *   bun tools/test-web-ui.mjs --shard 2/3 --list       names that share and runs nothing
 *
 * A new folder needs nothing here: it is found. `apps/web/test/component-suites.test.ts` fails for a folder this
 * cannot run, for two folders with one port, and when CI no longer runs this file.
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { componentSuites, shardSuites, suiteSize } from "../apps/web/test/component-suites.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function run({ name, part }) {
  const started = performance.now();
  return new Promise((resolve) => {
    const args = ["playwright", "test", "--config", `test/${name}/playwright.config.ts`, "--workers=1", "--forbid-only", "--reporter=line", "--output", `test-results/${name}`, ...(part ? [`--shard=${part}`] : [])];
    const child = spawn("bunx", args, { cwd: join(ROOT, "apps/web"), stdio: ["ignore", "pipe", "pipe"] });
    const said = [];
    child.stdout.on("data", (chunk) => said.push(chunk));
    child.stderr.on("data", (chunk) => said.push(chunk));
    child.on("error", (error) => said.push(Buffer.from(`${error.message}\n`)));
    child.on("close", (code) => resolve({ name: part ? `${name} ${part}` : name, ok: code === 0, seconds: Math.round((performance.now() - started) / 1000), said: Buffer.concat(said).toString("utf8") }));
  });
}

async function main(argv) {
  const names = [];
  let jobs = 1;
  let shard = "1/1";
  let list = false;
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--jobs") jobs = Number(argv[(at += 1)]);
    else if (argv[at] === "--shard") shard = argv[(at += 1)];
    else if (argv[at] === "--list") list = true;
    else names.push(argv[at]);
  }
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs takes a whole number from 1");
  const [index, count] = (/^(\d+)\/(\d+)$/.exec(shard ?? "") ?? []).slice(1).map(Number);
  if (!(index >= 1 && index <= count)) throw new Error(`--shard takes <which>/<of how many>, got ${shard}`);
  const all = componentSuites();
  const unknown = names.filter((name) => !all.some((suite) => suite.name === name));
  if (unknown.length) throw new Error(`no such suite: ${unknown.join(", ")}. There are ${all.map((suite) => suite.name).join(", ")}`);
  // The longest first, so that the last one left does not run alone.
  const waiting = shardSuites(all.filter((suite) => !names.length || names.includes(suite.name)).map(({ name }) => ({ name, size: suiteSize(name) })), count)[index - 1].sort((a, b) => b.size - a.size);
  if (list) {
    for (const { name, part } of waiting) console.log(part ? `${name} ${part}` : name);
    return 0;
  }
  // `apps/web/tsconfig.json` extends a file that SvelteKit writes: without it no server here can read a TypeScript file.
  const sync = spawnSync("bunx", ["--bun", "svelte-kit", "sync"], { cwd: join(ROOT, "apps/web"), stdio: "inherit" });
  if (sync.status !== 0) throw new Error("svelte-kit sync failed");
  const done = [];
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let suite = waiting.shift(); suite; suite = waiting.shift()) {
        const result = await run(suite);
        done.push(result);
        // "12 passed", "1 failed", …: the numbers Playwright ends with. The whole of it only when something failed.
        const counts = [...result.said.matchAll(/^\s+(\d+ (?:passed|failed|flaky|skipped|did not run|interrupted))\b/gm)].map((match) => match[1]);
        console.log(`${result.ok ? "ok  " : "FAIL"} ${result.name}: ${counts.join(", ") || "no result"} in ${result.seconds} s`);
        if (!result.ok) console.log(result.said);
      }
    }),
  );
  const failed = done.filter((result) => !result.ok).map((result) => result.name);
  if (failed.length) console.error(`failed: ${failed.join(", ")}`);
  return failed.length ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
