#!/usr/bin/env bun
/**
 * The two decisions of `.github/workflows/ci.yml` that are not a check of their own.
 *
 *   bun tools/ci-parts.mjs already-tested   on a push to main: `skip=true` when a pull request's run passed on this
 *                                           very commit and tree. Any doubt writes `skip=false`, and everything runs.
 *   bun tools/ci-parts.mjs verdict          the job `verify`: exit 1 unless every part of it succeeded
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { YAML } from "bun";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const WORKFLOW = ".github/workflows/ci.yml";

/** The jobs `verify` does not answer for, and why. Every other job of the workflow has to be in its `needs`. */
export const APART = {
  verify: "the verdict itself",
  "already-tested": "decides whether the parts run; when it fails, they all do",
  "agent-version": "a pull request that leaves the agent version to a person fails it, and that alone is accepted",
  "agent-binaries": "fails with it: the committed checksums belong to the version",
  "native-inputs": "decides whether the native terminal matrix runs; when it fails, it does",
  "native-terminal": "Apple Silicon machines are not always to be had, so it is read as a check of its own",
};

/** What is wrong with the parts; empty when `verify` may pass. `needs` is the workflow's `toJSON(needs)`. */
export function verdict({ needs, jobs, event }) {
  const decision = needs["already-tested"];
  const skipped = event === "push" && decision?.result === "success" && decision.outputs?.skip === "true";
  const wrong = [];
  for (const job of jobs.filter((name) => !Object.hasOwn(APART, name))) {
    const result = needs[job]?.result;
    if (result === "success" || (result === "skipped" && skipped)) continue;
    wrong.push(`${job}: ${result ?? "not in the needs of verify"}`);
  }
  return wrong;
}

/**
 * Pull requests read the caches that `main` saves, so a push that changes what a cache is made from runs everything. So
 * does one that changes how this is decided.
 */
const CACHED = ["bun.lock", "agent/go.mod", "agent/go.sum", "apps/api/Dockerfile", WORKFLOW, "tools/ci-parts.mjs"];

/**
 * Whether this push needs its checks again. `io` is the outside: `git(...args)` gives the output and throws, and
 * `api(path)` gives the JSON of a GitHub API path under this repository and throws.
 */
export async function alreadyTested({ event, ref, sha, before, forced }, io) {
  const no = (why) => ({ skip: false, why });
  try {
    if (event !== "push" || ref !== "refs/heads/main") return no("this is not a push to main");
    if (forced === "true") return no("the push was forced");
    if (!/^[0-9a-f]{40}$/.test(sha ?? "") || io.git("rev-parse", "HEAD") !== sha) return no("the checkout is not the pushed commit");
    if (!/^[0-9a-f]{40}$/.test(before ?? "") || /^0+$/.test(before)) return no("the commit before the push is not known");
    io.git("fetch", "--quiet", "--depth=1", "origin", before);
    const cached = io.git("diff", "--name-only", "--no-renames", before, sha).split("\n").find((file) => CACHED.includes(file));
    if (cached) return no(`${cached} changed, and a push that changes it runs everything`);
    const tree = io.git("rev-parse", `${sha}^{tree}`);
    const { workflow_runs: runs } = await io.api(`actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${sha}&per_page=20`);
    for (const run of runs) {
      if (run.event !== "pull_request" || run.head_sha !== sha || run.path !== WORKFLOW || run.status !== "completed" || run.conclusion !== "success") continue;
      // The run tested the commit merged into its base. Only its own record says that this was the same tree.
      const name = `tested-tree-${tree}`;
      const { artifacts } = await io.api(`actions/runs/${run.id}/artifacts?name=${name}&per_page=20`);
      if (artifacts.some((artifact) => artifact.name === name && artifact.expired === false)) return { skip: true, why: `run ${run.id} passed on this commit and tree` };
    }
    return no("no pull request run passed on this commit and tree");
  } catch (error) {
    return no(`could not tell: ${error.message}`);
  }
}

function git(...args) {
  const done = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`git ${args[0]}: ${(done.stderr || done.error?.message || "failed").trim()}`);
  return done.stdout.trim();
}

async function api(path) {
  const url = `${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}/${path}`;
  const answer = await fetch(url, { headers: { accept: "application/vnd.github+json", authorization: `Bearer ${process.env.GITHUB_TOKEN}` }, signal: AbortSignal.timeout(20_000) });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status}`);
  return answer.json();
}

async function main([what]) {
  const env = process.env;
  if (what === "already-tested") {
    const { skip, why } = await alreadyTested({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, before: env.BEFORE, forced: env.FORCED }, { git, api });
    const said = skip ? `Not run again: ${why}.` : `Everything runs: ${why}.`;
    console.log(said);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `skip=${skip}\n`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${said}\n`);
    return 0;
  }
  if (what === "verdict") {
    const jobs = Object.keys(YAML.parse(readFileSync(join(ROOT, WORKFLOW), "utf8")).jobs);
    const wrong = verdict({ needs: JSON.parse(env.NEEDS), jobs, event: env.GITHUB_EVENT_NAME });
    for (const line of wrong) console.log(`::error::${line}`);
    if (!wrong.length) console.log("every part succeeded");
    return wrong.length ? 1 : 0;
  }
  console.error("usage: bun tools/ci-parts.mjs <already-tested | verdict>");
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
