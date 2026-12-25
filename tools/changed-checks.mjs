#!/usr/bin/env bun
/**
 * The check before a push: what the change can break and a few minutes can tell. `tools/preflight.sh --changed` runs
 * it, and so does the hook `.githooks/pre-push`. Everything else is left to CI, which runs all of it on the pull request
 * before `main` moves, and this names what it left.
 *
 *   tools/preflight.sh --changed                 against the merge base with origin/main, uncommitted files included
 *   tools/preflight.sh --changed --base <rev>    against the merge base with <rev>
 *   tools/preflight.sh --changed --list          says what it would run and runs nothing
 *
 * `tools/affected-tests.mjs` chooses. A test that walks the source tree imports nothing of what it reads, so those run
 * for any change. Two rules keep a choice from reading as more than it is: a category the chooser
 * widens to everything is not run here at all but named, and when the chooser fails, so does this.
 */
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { agentVersionGate, changedSince, classify, importsOf, loadContext, readEdges, ROOT, select, underAny, workspaceOf } from "./affected-tests.mjs";

/** A workspace with at most this many test files runs whole: the longest such suite takes half a minute. */
export const WHOLE = 120;
/** Of a bigger one, the test files nearest to the change. The API's take about a second each; the few that take ten (`slowTests` in the rules) only when they changed. */
export const NEAREST = 40;
/**
 * The API's test files within this many imports of a change all run, however many they are, and farther ones only fill up
 * to NEAREST. A test two imports away was left out on 2026-12-25 and failed in CI.
 */
export const WITHIN = 2;
/**
 * How the API's files run here: divided over processes, with their temporary files (SQLite databases mostly) in memory
 * where the machine has /dev/shm. 331 files on 8 CPUs, 2026-12-25: 759 s in one process, 337 s in four on a disk, 122 s
 * in four in memory. The time limit of a test is CI's to hold: four at once on a busy machine went past 5 seconds.
 */
export const PROCESSES = 4;
const DIVIDED = [`--parallel=${PROCESSES}`, "--timeout=20000"];
/** A test run leaves far less than this; with less room the disk takes them. */
const ROOM = 1024 ** 3;
/** A gate that takes longer than this, in seconds on a hosted runner (`seconds` in the rules), is left to CI. */
export const LONGEST_GATE = 60;

const PACKAGES = ["bash", "-c", 'for p in @pdmux/desktop-protocol @pdmux/protocol @pdmux/core @pdmux/ui @pdmux/mcp; do bun run --filter "$p" build >/dev/null || exit 1; done'];
const APPS = ["bash", "-c", "bun run --filter pdmux-api build >/dev/null && bun run --filter pdmux-web build >/dev/null"];

/** The test files a workspace's own `test` script runs. */
export function testFiles(workspace, ctx) {
  const own = ctx.workspaces.find((w) => w.name === workspace.name);
  const vitest = own.scripts.test.includes("vitest");
  return ctx.files.filter((file) => file.startsWith(`${own.dir}/${vitest ? "" : "src/"}`) && (vitest ? /\.test\.ts$/ : /\.(test|spec)\.ts$/).test(file));
}

// A call that lists a folder. Which folder is often put together at run time, so none is guessed from the text.
const WALKS = /\b(readdir|opendir|glob)(Sync)?\s*(<[^()]*>)?\(|\bBun\.Glob\b|import\.meta\.glob|ls-files/;

/** The test files of a workspace that find what they read by walking a folder, so no import leads to them. */
export const walkers = (workspace, ctx) => testFiles(workspace, ctx).filter((file) => WALKS.test(ctx.read(file) ?? ""));

/**
 * How many imports lie between a change and each file that depends on it; a changed file is 0. An import of a package
 * reaches every file of it, because the importer gets the built package. A path written in a test counts as an import.
 */
export function distances(changed, ctx) {
  const importers = new Map();
  const add = (to, from) => importers.set(to, [...(importers.get(to) ?? []), from]);
  for (const file of ctx.files) {
    const { files, workspaces } = importsOf(file, ctx);
    for (const to of files) add(to, file);
    for (const workspace of workspaces) add(`${workspace.dir}/`, file);
  }
  const found = new Map(changed.map((file) => [file, 0]));
  let edge = [...changed];
  const reach = (node, steps, next) => {
    if (found.has(node)) return;
    found.set(node, steps);
    next.push(node);
  };
  for (const file of ctx.files) {
    if (found.has(file) || !/\.(test|spec)\.ts$/.test(file)) continue;
    const named = [...readEdges(file, ctx, workspaceOf(file, ctx)?.dir ?? ""), ...readEdges(file, ctx, "")];
    if (changed.some((one) => underAny(one, named))) reach(file, 1, []);
  }
  for (let steps = 1; edge.length > 0; steps += 1) {
    const next = [];
    for (const node of edge) {
      for (const importer of importers.get(node) ?? []) reach(importer, steps, next);
      const workspace = node.endsWith("/") ? null : workspaceOf(node, ctx);
      if (workspace && !/(^|\/)test\/|\.(test|spec)\.ts$/.test(node)) reach(`${workspace.dir}/`, steps, next);
    }
    edge = next;
  }
  return found;
}

const shell = (command, cwd) => ({ cmd: ["bash", "-c", command], ...(cwd ? { cwd } : {}) });
const some = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function chooseUnit(plan, ctx, run, left) {
  const { full } = plan.unit;
  if (full) left.push(`the unit tests of every workspace, because of ${full}, other than the ones that walk the tree: CI's "API unit tests" and "lint and unit tests"`);
  if (plan.changed.length === 0) return;
  const chosen = new Set(full ? [] : plan.unit.workspaces.map((workspace) => workspace.name));
  const far = chosen.size > 0 ? distances(plan.changed, ctx) : new Map();
  for (const workspace of ctx.workspaces.filter((w) => w.scripts.test)) {
    const all = testFiles(workspace, ctx);
    if (chosen.has(workspace.name) && all.length <= WHOLE) {
      run.push({ name: `unit tests of ${workspace.name}`, cmd: ["bun", "run", "--cwd", workspace.dir, "test"] });
      continue;
    }
    const slow = (file) => ctx.rules.slowTests.includes(file) && !plan.changed.includes(file);
    const reached = chosen.has(workspace.name) ? all.filter((file) => far.has(file)).sort((a, b) => far.get(a) - far.get(b) || a.localeCompare(b)) : [];
    const quick = reached.filter((file) => !slow(file));
    const api = workspace.name === "pdmux-api";
    // Sorted by distance, so the ones within reach are the first of the list.
    const near = quick.slice(0, Math.max(NEAREST, api ? quick.filter((file) => far.get(file) <= WITHIN).length : 0));
    const walking = walkers(workspace, ctx);
    const files = [...near, ...walking.filter((file) => !slow(file) && !near.includes(file))];
    const job = workspace.name === "pdmux-api" ? "API unit tests" : "lint and unit tests";
    if (files.length > 0) {
      const runner = workspace.scripts.test.includes("vitest") ? ["bunx", "--bun", "vitest", "run"] : ["bun", "test", ...(api ? DIVIDED : [])];
      run.push({ name: `unit tests of ${workspace.name}, ${files.length} of ${all.length} files`, cmd: [...runner, ...files.map((file) => (runner[0] === "bun" ? "./" : "") + file.slice(workspace.dir.length + 1))], cwd: workspace.dir, ...(api ? { inMemory: true } : {}) });
    }
    const skipped = [...new Set([...reached, ...walking])].filter(slow);
    if (skipped.length > 0) left.push(`slow tests that reach the change or walk the tree, ${skipped.join(", ")}: CI's "${job}"`);
    if (!chosen.has(workspace.name) || all.length === files.length) continue;
    const missed = reached.filter((file) => !files.includes(file)).length;
    const cut = missed > 0 ? `, ${missed} of which can reach the change` : "";
    left.push(`unit tests of ${workspace.name}: ${all.length - files.length} of ${all.length} files${cut}: CI's "${job}"`);
  }
}

const TEST_FUNCTION = /^func (Test\w+)\(\w+ \*testing\.T\)/gm;

function chooseGo(plan, ctx, run, left) {
  if (!ctx.goPackages) {
    left.push(`Go: there is no Go toolchain here, so nothing of the agent was built, vetted or tested: CI's "agent go suite"`);
    return;
  }
  if (plan.go.full) {
    left.push(`the whole Go suite, because of ${plan.go.reason}: CI's "agent go suite"`);
    return;
  }
  if (plan.go.packages.length === 0) return;
  const paths = (packages) => packages.map((dir) => (dir === "." ? "." : `./${dir}`)).join(" ");
  const slow = plan.go.packages.filter((dir) => (ctx.rules.goSeconds?.[dir] ?? 0) > LONGEST_GATE);
  const quick = plan.go.packages.filter((dir) => !slow.includes(dir));
  run.push({ name: `go build and vet, ${some(plan.go.packages.length, "package")}`, ...shell(`go build ./... && go vet ${paths(plan.go.packages)}`, "agent") });
  if (quick.length > 0) run.push({ name: `go test, ${some(quick.length, "package")}`, ...shell(`go test -count=1 ${paths(quick)}`, "agent") });
  for (const dir of slow) {
    // Of a package that takes minutes, the tests that changed and those beside a changed file.
    const beside = plan.changed.filter((file) => posix.dirname(file) === posix.join("agent", dir)).map((file) => (file.endsWith("_test.go") ? file : file.replace(/\.go$/, "_test.go")));
    const names = [...new Set(beside)].flatMap((file) => [...(ctx.read(file) ?? "").matchAll(TEST_FUNCTION)].map((match) => match[1]));
    if (names.length > 0) run.push({ name: `go test ./${dir}, ${some(names.length, "test")} of the changed files`, ...shell(`go test -count=1 -run '^(${names.join("|")})$' ./${dir}`, "agent") });
    left.push(`go test ./${dir}, ${names.length > 0 ? "its other tests" : "which takes minutes"}: CI's "agent go suite"`);
  }
}

function chooseGates(plan, ctx, run, left) {
  const rules = new Map(ctx.rules.gates.map((gate) => [gate.name, gate]));
  const widened = plan.full.gates;
  if (widened) left.push(`the gates of preflight other than the ones run here, because of ${widened}: CI's "app builds and repository checks" and "migrations and recovery"`);
  for (const gate of plan.gates) {
    const { seconds, ci } = rules.get(gate.name);
    if (gate.name === "generalization audit") {
      run.unshift({ name: "generalization audit", cmd: ["bun", "run", "audit:generic"] });
      // One of them compares the chooser's Go packages with `go list` and fails without it.
      if (ctx.goPackages) run.push({ name: "tools tests", cmd: ["bun", "run", "test:tools"] });
      else left.push(`the tools tests, which need Go: CI's "app builds and repository checks"`);
    } else if (gate.name === "agent version bump") run.push({ name: gate.name, version: true });
    else if (gate.name === "generated artifacts") run.push({ name: gate.name, ...shell(gate.command) });
    else if (widened && ci) continue;
    else if (ci && seconds <= LONGEST_GATE) run.push({ name: gate.name, ...shell(gate.command), apps: gate.needs.includes("build apps") });
    else left.push(`${gate.name}: ${ci ? `CI's "${ci}"` : `CI does not run it either, so run \`${gate.command}\` yourself`}`);
  }
}

/** What to run, in order, and what is left out, each with the reason and who runs it instead. */
export function choose(plan, ctx) {
  const run = [];
  const left = [];
  for (const { name, dir } of plan.lint) {
    run.push({ name: `lint ${name}`, cmd: ["bun", "run", "--cwd", dir, "lint"] });
    if (name === "pdmux-api") run.push({ name: "lint the API's integration specs", cmd: ["bunx", "--bun", "tsc", "-p", "apps/api/integration/tsconfig.json"] });
  }
  chooseUnit(plan, ctx, run, left);
  chooseGo(plan, ctx, run, left);
  chooseGates(plan, ctx, run, left);
  if (plan.lint.some(({ name }) => name === "pdmux-web")) left.push(`the components in a browser: CI's "component screens"`);
  if (plan.e2e.files.length > 0) left.push(`e2e, ${plan.e2e.full ? "every spec file" : some(plan.e2e.files.length, "spec file")}: it needs a running stack, and CI does not run it either`);
  const [audit, ...rest] = run;
  const builds = [];
  if (rest.length > 0) builds.push({ name: "build packages", cmd: PACKAGES, first: true });
  if (rest.some((step) => step.apps)) builds.push({ name: "build apps", cmd: APPS, first: true });
  return { run: [audit, ...builds, ...rest], left };
}

const OWN_FOLDER = /^pdmux-checks-(\d+)-[^/]+$/;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};

/** Removes the folders that runs of this user left under `memory` when they were killed: a folder's name holds the PID of its run. */
export function clearLeftovers(memory = "/dev/shm", uid = process.getuid?.()) {
  let names = [];
  try {
    names = readdirSync(memory);
  } catch {
    /* no such folder */
  }
  for (const name of names) {
    const pid = Number(OWN_FOLDER.exec(name)?.[1]);
    if (!pid || alive(pid)) continue;
    try {
      const is = lstatSync(join(memory, name));
      if (is.isDirectory() && is.uid === uid) rmSync(join(memory, name), { recursive: true, force: true });
    } catch {
      /* another run removed it first */
    }
  }
}

/** Whether a file in `folder` can be run. In a container /dev/shm is often mounted `noexec`, and some tests run what they write. */
export function canRunIn(folder) {
  const file = join(folder, "can-run");
  writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const ran = spawnSync(file).status === 0;
  rmSync(file);
  return ran;
}

/** A new folder in memory for one step, or undefined where the disk has to do: no such folder, no room, or nothing can be run there. */
export function memoryFolder(memory = "/dev/shm", { room = ROOM, canRun = canRunIn } = {}) {
  let made;
  try {
    const { bavail, bsize } = statfsSync(memory);
    if (bavail * bsize < room) return undefined;
    made = mkdtempSync(join(memory, `pdmux-checks-${process.pid}-`));
    if (canRun(made)) return made;
  } catch {
    /* as on macOS, which has no such folder */
  }
  if (made) rmSync(made, { recursive: true, force: true });
  return undefined;
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
/** What a step has after a signal to end by itself. */
const GRACE = 5000;

/**
 * Runs one step from `root` and gives its exit code. `inMemory`: its temporary files go to a folder of its own under
 * `memory`. A signal that ends this process ends the step first, with all it started, and the folder goes too. For
 * that the step is a process group of its own, which a signal of the terminal does not reach by itself.
 */
export async function execStep({ cmd, cwd = "", inMemory = false }, root = ROOT, memory = "/dev/shm") {
  const scratch = inMemory ? memoryFolder(memory) : undefined;
  let child;
  const group = (signal) => {
    try {
      if (child?.pid) process.kill(-child.pid, signal);
    } catch {
      /* all of it has ended */
    }
  };
  let ended;
  const stop = (signal) => {
    if (ended) return;
    ended = signal;
    group(signal);
    setTimeout(() => group("SIGKILL"), GRACE).unref();
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  try {
    child = spawn(cmd[0], cmd.slice(1), { cwd: posix.join(root, cwd), stdio: "inherit", detached: true, env: { ...process.env, TMPDIR: scratch ?? tmpdir() } });
    const code = await new Promise((done) => {
      child.on("error", () => done(null));
      child.on("exit", done);
    });
    if (ended) {
      group("SIGKILL"); // what outlived the one we waited for
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      process.exit(128 + constants.signals[ended]);
    }
    return code;
  } finally {
    for (const signal of SIGNALS) process.off(signal, stop);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs all of it, so that one push shows every failure; only a failed build stops the rest. Gives the exit code. */
export async function runAll({ run, left }, io) {
  const failed = [];
  let unraised = 0;
  for (const step of run) {
    io.say(`\n→ ${step.name}`);
    const started = Date.now();
    if (step.version && !io.version()) {
      // A person raises the version, often after the change is pushed: that does not stop the push, and is no pass either.
      io.say(`  NOT RAISED - ${step.name}`);
      left.push(`agent version bump: the version is not raised yet, and CI's "agent version bump" fails until it is`);
      unraised += 1;
      continue;
    }
    const ok = step.version || (await io.exec(step)) === 0;
    io.say(`  ${ok ? "ok" : "FAILED"} - ${step.name} (${Math.round((Date.now() - started) / 1000)} s)`);
    if (ok) continue;
    failed.push(step.name);
    if (step.first) {
      left.push("everything after the failed build");
      break;
    }
  }
  if (left.length > 0) io.say(`\nNot run here:\n${left.map((line) => `  - ${line}`).join("\n")}`);
  if (failed.length > 0) {
    io.say(`\n✗ failed: ${failed.join(", ")}`);
    return 1;
  }
  io.say(`\n✓ ${some(run.length - unraised, "chosen check")} passed. That is not all of them: CI runs everything on the pull request before main moves.`);
  return 0;
}

async function main(argv) {
  let base = "origin/main";
  let list = false;
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--base" && argv[at + 1]) base = argv[(at += 1)];
    else if (argv[at] === "--list") list = true;
    else throw new Error(`unknown argument ${argv[at]}. It takes --base <rev> and --list`);
  }
  // A hook hands its repository down, and a test that makes a repository of its own would write into this one.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete process.env[name];
  const { mergeBase, entries } = changedSince(base);
  const { keep, additive, deleted } = classify(entries, mergeBase);
  const ctx = loadContext();
  const plan = select(keep, ctx, { additive, deleted });
  // Nothing changed selects nothing at all, and the audit reads every file whatever changed.
  if (!plan.gates.some((gate) => gate.name === "generalization audit")) plan.gates.push({ name: "generalization audit", needs: [] });
  const chosen = choose(plan, ctx);
  console.log(`${some(keep.length, "changed file")} since ${mergeBase.slice(0, 9)} (${base})`);
  for (const file of plan.unmapped) console.log(`  no rule of affected-tests knows ${file}`);
  if (list) {
    for (const step of chosen.run) console.log(`run   ${step.name}`);
    for (const line of chosen.left) console.log(`left  ${line}`);
    return 0;
  }
  clearLeftovers();
  return runAll(chosen, {
    say: (line) => console.log(line),
    version: () => agentVersionGate(mergeBase, ctx.rules),
    exec: (step) => execStep(step),
  });
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`✗ could not choose what to check, so nothing was checked: ${error.message}`);
    process.exitCode = 2;
  }
}
