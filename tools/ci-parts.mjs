#!/usr/bin/env bun
/**
 * The two decisions of `.github/workflows/ci.yml` that are not a check of their own.
 *
 *   bun tools/ci-parts.mjs already-tested   on a push to main: `skip=true` when a pull request's run passed on this
 *                                           very commit and tree, or lacks only the Apple Silicon job, which no
 *                                           machine took. Any doubt writes `skip=false`, and everything runs.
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

/** The one job that `main` does not wait for a second time when no machine took it. */
export const APPLE = "native-terminal / Native terminal (macos-26)";
/** Jobs outside the verdict that have to be there and green besides. The parts are in `verify`. */
export const BESIDE = ["verify", "agent version bump", "agent binaries", "native-terminal / Native terminal (ubuntu-24.04)", "native-terminal / Native terminal (windows-2025)"];
export const UNTESTED =
  "No machine took the Apple Silicon job of the pull request's run. Everything else passed on this commit and tree, so `main` does not wait for one again. This run did not test Apple Silicon; every release does.";

/** Whether no machine ever took this job: it still waits for one, or was cancelled waiting. */
const untaken = (job) => job.steps.length === 0 && (job.status === "queued" || (job.status === "completed" && job.conclusion === "cancelled"));

/** All jobs of a run, or an error: a list that is cut off says nothing about the rest. `filter`: `latest`, or `all` attempts. */
async function jobsOf(run, filter, io) {
  const { jobs, total_count: total } = await io.api(`actions/runs/${run.id}/jobs?filter=${filter}&per_page=100`);
  if (jobs.length !== total || jobs.some((job) => !Array.isArray(job.steps))) throw new Error(`the jobs of run ${run.id} are not all there`);
  return jobs;
}

/** Whether a run lacks nothing but the Apple Silicon job. */
function lacksOnlyApple(jobs) {
  const [apple, ...more] = jobs.filter((job) => job.name === APPLE);
  if (!apple || more.length > 0 || !untaken(apple)) return false;
  const rest = jobs.filter((job) => job !== apple);
  const green = (job) => job.status === "completed" && (job.conclusion === "success" || (job.conclusion === "skipped" && job.name === "already tested"));
  return rest.every(green) && BESIDE.every((name) => rest.some((job) => job.name === name));
}

/**
 * Whether this push needs its checks again. `io` is the outside: `git(...args)` gives the output and throws, and
 * `api(path)` gives the JSON of a GitHub API path under this repository and throws. `untested`: Apple Silicon was not
 * tested, and the run has to say so.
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
    const { workflow_runs: listed, total_count: total } = await io.api(`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`);
    const runs = listed.filter((run) => run.event === "pull_request" && run.head_sha === sha && run.path === WORKFLOW);
    // The run tested the commit merged into its base. Only its own record says that this was the same tree.
    const sameTree = async (run) => {
      const name = `tested-tree-${tree}`;
      const { artifacts } = await io.api(`actions/runs/${run.id}/artifacts?name=${name}&per_page=20`);
      return artifacts.some((artifact) => artifact.name === name && artifact.expired === false);
    };
    for (const run of runs.filter((one) => one.status === "completed" && one.conclusion === "success")) {
      if (await sameTree(run)) return { skip: true, why: `run ${run.id} passed on this commit and tree` };
    }
    // A step of the Apple Silicon job in any run or attempt is a result, or was about to be one.
    if (listed.length !== total) throw new Error("the runs of this commit are not all there");
    for (const run of runs) if ((await jobsOf(run, "all", io)).some((job) => job.name === APPLE && !untaken(job))) return no("no run passed on this commit and tree, and the Apple Silicon job had a machine");
    for (const run of runs) {
      if (lacksOnlyApple(await jobsOf(run, "latest", io)) && (await sameTree(run))) return { skip: true, untested: true, why: `run ${run.id} passed on this commit and tree but for the Apple Silicon job` };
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
    const { skip, why, untested } = await alreadyTested({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, before: env.BEFORE, forced: env.FORCED }, { git, api });
    if (untested) console.log(`::warning::${UNTESTED}`);
    const said = skip ? `Not run again: ${why}.` : `Everything runs: ${why}.`;
    console.log(said);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `skip=${skip}\n`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${said}\n${untested ? `\n${UNTESTED}\n` : ""}`);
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
