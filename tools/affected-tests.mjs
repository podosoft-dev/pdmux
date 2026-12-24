#!/usr/bin/env bun
// Says which tests to run for a change, so a change is verified by the tests that
// cover it instead of the whole suite. See "Run what a change touches" in
// tests/README.md.
//
// ⚠ THE CONTRACT IS "NEVER SKIP SILENTLY". Wherever this tool does not know, it
// selects more: a file no rule knows ("unmapped") widens every category, and a path
// with global reach selects the whole category and names the file that caused it.
// Everything that can be read from the repository is read from it (workspace
// dependencies, Go imports, spec tags, spec imports, the files a test reads), and
// `tools/affected-tests.rules.json` holds only the judgement that cannot be: which
// source belongs to which e2e area.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RULES_PATH = join(ROOT, "tools/affected-tests.rules.json");

// ---------------------------------------------------------------------------
// Globs

/** Expands one level of `{a,b}` (nested braces are expanded recursively). */
export function expandBraces(glob) {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i += 1) {
    if (glob[i] === "{") depth += 1;
    if (glob[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [glob];
  const parts = [];
  let current = "";
  depth = 0;
  for (const c of glob.slice(open + 1, close)) {
    if (c === "{") depth += 1;
    if (c === "}") depth -= 1;
    if (c === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += c;
  }
  parts.push(current);
  return parts.flatMap((part) => expandBraces(glob.slice(0, open) + part + glob.slice(close + 1)));
}

const globCache = new Map();
/** A matcher for a glob with `**`, `*`, `?` and `{a,b}`. A leading `**` / matches nothing-or-more directories. */
export function globMatcher(glob) {
  const cached = globCache.get(glob);
  if (cached) return cached;
  const alternatives = expandBraces(glob).map((g) => {
    let re = "";
    for (let i = 0; i < g.length; i += 1) {
      const c = g[i];
      if (c === "*") {
        if (g[i + 1] === "*") {
          if (g[i + 2] === "/") {
            re += "(?:.*/)?";
            i += 2;
          } else {
            re += ".*";
            i += 1;
          }
        } else re += "[^/]*";
      } else if (c === "?") re += "[^/]";
      else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
  });
  const matcher = (path) => alternatives.some((re) => re.test(path));
  globCache.set(glob, matcher);
  return matcher;
}

export const matchesAny = (globs, path) => globs.some((g) => globMatcher(g)(path));

// ---------------------------------------------------------------------------
// Reading the tree

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".svelte", ".json", ".svelte.ts", "/index.ts", "/index.js"];

/** Resolves a relative import to a tracked file, trying TypeScript's `.js` -> `.ts` convention. */
function resolveRelative(fromFile, spec, fileSet, base = dirname(fromFile)) {
  const target = posix.normalize(posix.join(base, spec));
  const stripped = target.replace(/\.(js|mjs)$/, "");
  for (const candidate of [target, stripped]) {
    for (const ext of EXTENSIONS) if (fileSet.has(candidate + ext)) return candidate + ext;
  }
  return null;
}

/** What one file imports itself: tracked `files`, and the `workspaces` whose package it names. */
export function importsOf(file, ctx) {
  const files = new Set();
  const workspaces = new Set();
  const text = /\.(ts|tsx|mts|js|mjs|cjs|svelte)$/.test(file) ? ctx.read(file) : null;
  for (const match of (text ?? "").matchAll(IMPORT_RE)) {
    const spec = match[1];
    let resolved = null;
    if (spec.startsWith(".")) resolved = resolveRelative(file, spec, ctx.fileSet);
    else if (spec.startsWith("$lib/") && file.startsWith("apps/web/")) resolved = resolveRelative(file, spec.slice(5), ctx.fileSet, "apps/web/src/lib");
    else {
      const workspace = ctx.workspaces.find((w) => spec === w.name || spec.startsWith(`${w.name}/`));
      if (workspace) workspaces.add(workspace);
    }
    if (resolved) files.add(resolved);
  }
  return { files, workspaces };
}

/**
 * Everything a file imports, transitively: `files` are tracked files, `dirs` are
 * workspace package directories (an import of `@pdmux/core` depends on all of
 * `packages/core`, because the app consumes the built package, not one file).
 */
export function importClosure(entries, ctx) {
  const files = new Set();
  const dirs = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (files.has(file) || !ctx.fileSet.has(file)) continue;
    files.add(file);
    const imports = importsOf(file, ctx);
    queue.push(...imports.files);
    for (const workspace of imports.workspaces) dirs.add(`${workspace.dir}/`);
  }
  return { files, dirs };
}

const LITERAL_RE = /["'`]([^"'`\n]{3,200})["'`]/g;
const TEST_FILE_RE = /(^|\/)(test|testdata)\/|\.(test|spec)\.(ts|mjs|js|cjs)$|_test\.go$/;

/**
 * The repository paths a file names in a string literal, outside its own workspace.
 * ⚠ A test that reads `../../agent/internal/git/testdata/x.json` depends on that file
 * without importing it, and only its path literal says so. This over-selects (any
 * string that resolves to a tracked file counts) and never under-selects a path that
 * is written out whole.
 */
export function readEdges(file, ctx, ownDir) {
  const text = ctx.read(file);
  if (text === null) return new Set();
  const found = new Set();
  const bases = [dirname(file), ownDir, "."];
  for (const match of text.matchAll(LITERAL_RE)) {
    const literal = match[1];
    if (/^[a-z]+:\/\//.test(literal) || /\s/.test(literal) || literal.startsWith("@") || literal.startsWith("node:")) continue;
    if (!literal.includes("/") && !/\.[a-z]{2,5}$/.test(literal)) continue;
    for (const [index, base] of bases.entries()) {
      // A bare multi-segment string is only a repository path when read from the repository root.
      if (!literal.startsWith(".") && index < 2 && !literal.includes("/")) continue;
      if (!literal.startsWith(".") && index === 2 && !literal.includes("/")) continue;
      const target = posix.normalize(posix.join(base, literal.replace(/\/+$/, "")));
      if (target.startsWith("..") || target === "." || target === "") continue;
      if (ctx.fileSet.has(target)) found.add(target);
      else if (ctx.dirSet.has(target)) {
        // A bare top-level directory name ("apps/") is noise, a workspace root ("apps/web")
        // is usually read for its manifest, so only its own files count; deeper
        // directories count with everything under them.
        const depth = target.split("/").length;
        if (depth >= 3) found.add(`${target}/`);
        else if (depth === 2) found.add(`${target}/*`);
      }
    }
  }
  const own = ownDir ? `${ownDir}/` : "";
  return new Set([...found].filter((p) => !(own && (p === own || p.startsWith(own)))));
}

// ---------------------------------------------------------------------------
// Context: everything read from the tree, built once

/**
 * @param {{ files: string[], read: (path: string) => string | null, goPackages?: GoPackage[] | null, rules: object }} input
 * `goPackages` is `go list` output reduced to `{ dir, imports }` (module-relative, with
 * test imports merged in); null means the toolchain was not there, which selects all of Go.
 */
export function buildContext({ files, read, goPackages = null, rules }) {
  const fileSet = new Set(files);
  const dirSet = new Set();
  for (const file of files) {
    let dir = posix.dirname(file);
    while (dir !== "." && !dirSet.has(dir)) {
      dirSet.add(dir);
      dir = posix.dirname(dir);
    }
  }
  const cache = new Map();
  const cachedRead = (path) => {
    if (!cache.has(path)) cache.set(path, fileSet.has(path) ? read(path) : null);
    return cache.get(path);
  };
  const ctx = { fileSet, dirSet, read: cachedRead, rules, goPackages, files };

  // Workspaces and their dependencies, read from the package.json files.
  const rootPackage = JSON.parse(cachedRead("package.json") ?? "{}");
  const workspaceGlobs = rootPackage.workspaces ?? [];
  const workspaces = [];
  for (const file of files) {
    if (!file.endsWith("/package.json")) continue;
    const dir = posix.dirname(file);
    if (!matchesAny(workspaceGlobs, dir)) continue;
    const pkg = JSON.parse(cachedRead(file) ?? "{}");
    workspaces.push({ dir, name: pkg.name, scripts: pkg.scripts ?? {}, deps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }) });
  }
  ctx.workspaces = workspaces;
  for (const w of workspaces) w.deps = w.deps.filter((d) => workspaces.some((x) => x.name === d));
  ctx.rootScripts = rootPackage.scripts ?? {};

  // Specs: the e2e files `tests/playwright.config.ts` and `playwright.projects.cjs` would run.
  ctx.specs = files
    .filter((f) => /^tests\/(?!readiness\/).*\.(ui|api|mobile)\.spec\.ts$/.test(f))
    .map((file) => {
      const text = cachedRead(file) ?? "";
      const areas = new Set([...text.matchAll(/TC-([A-Z]+)-\d+/g)].map((m) => m[1]));
      const stem = posix.basename(file).replace(/\.(ui|api|mobile)\.spec\.ts$/, "");
      const project = file.endsWith(".api.spec.ts") ? "api" : file.endsWith(".mobile.spec.ts") ? "ui-mobile" : "ui";
      // Specs PodoKit ships carry no `pdmux-` prefix; they are inherited even when one test mentions an id.
      if (areas.size === 0 || !stem.startsWith("pdmux-")) areas.add("INHERITED");
      return { file, project, exclusive: ctx.rules.projectlessTag ? text.includes(ctx.rules.projectlessTag) : false, areas, tokens: stem.split(/[-.]/), closure: null };
    });
  for (const spec of ctx.specs) spec.closure = importClosure([spec.file], ctx);
  ctx.setupClosure = importClosure(files.filter((f) => /^tests\/(?!readiness\/)[^/]*(\.setup\.ts|\.teardown\.ts|playwright\.(config|extensions)\.ts)$/.test(f)), ctx);
  return ctx;
}

/** Workspaces that are selected when `names` change: themselves and everything that depends on them. */
export function dependentClosure(names, ctx) {
  const selected = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const w of ctx.workspaces) {
      if (!selected.has(w.name) && w.deps.some((d) => selected.has(d))) {
        selected.add(w.name);
        grew = true;
      }
    }
  }
  return selected;
}

export const workspaceOf = (file, ctx) => ctx.workspaces.find((w) => file.startsWith(`${w.dir}/`)) ?? null;

/** The tests of a workspace read these paths from outside it (see readEdges). */
function workspaceReadEdges(ctx) {
  if (ctx.wsEdges) return ctx.wsEdges;
  ctx.wsEdges = new Map();
  for (const w of ctx.workspaces) {
    const edges = new Set();
    for (const file of ctx.files) {
      if (!file.startsWith(`${w.dir}/`) || !TEST_FILE_RE.test(file)) continue;
      for (const edge of readEdges(file, ctx, w.dir)) edges.add(edge);
    }
    ctx.wsEdges.set(w.name, edges);
  }
  return ctx.wsEdges;
}

/** `dir/` covers everything under it, `dir/*` only its own files, anything else is one file. */
export const underAny = (file, paths) =>
  [...paths].some((p) => {
    if (p.endsWith("/*")) return file.startsWith(p.slice(0, -1)) && !file.slice(p.length - 1).includes("/");
    return p.endsWith("/") ? file.startsWith(p) : file === p;
  });

// ---------------------------------------------------------------------------
// Go

function goPackageOf(file, ctx) {
  if (!ctx.goPackages) return null;
  let dir = posix.dirname(file);
  while (dir.startsWith("agent")) {
    const rel = dir === "agent" ? "." : dir.slice("agent/".length);
    const found = ctx.goPackages.find((p) => p.dir === rel);
    if (found) return found;
    dir = posix.dirname(dir);
  }
  return null;
}

/** Packages that contain a changed file, plus every package that imports one of them. */
function selectGo(changed, ctx, full) {
  if (full || !ctx.goPackages) return { full: true, packages: [], reason: full ?? "no Go toolchain here, so the package graph is unknown" };
  const direct = new Set();
  const own = new Set();
  const goEdges = ctx.goEdges ?? (ctx.goEdges = goReadEdges(ctx));
  for (const file of changed) {
    if (file === "agent/go.mod" || file === "agent/go.sum") return { full: true, packages: [], reason: file };
    if (file.startsWith("agent/")) {
      const pkg = goPackageOf(file, ctx);
      if (!pkg) return { full: true, packages: [], reason: `${file} is outside every Go package` };
      // A test file or its fixtures cannot be imported by another package.
      (/_test\.go$|\/testdata\//.test(file) ? own : direct).add(pkg.dir);
    }
    for (const [dir, edges] of goEdges) if (underAny(file, edges)) own.add(dir);
  }
  const selected = new Set(direct);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of ctx.goPackages) {
      if (!selected.has(p.dir) && p.imports.some((i) => selected.has(i))) {
        selected.add(p.dir);
        grew = true;
      }
    }
  }
  for (const dir of own) selected.add(dir);
  return { full: false, packages: [...selected].sort(), direct: [...direct, ...own].sort() };
}

function goReadEdges(ctx) {
  const edges = new Map();
  for (const file of ctx.files) {
    if (!file.startsWith("agent/") || !file.endsWith(".go")) continue;
    const found = readEdges(file, ctx, "agent");
    if (found.size === 0) continue;
    const pkg = goPackageOf(file, ctx);
    if (!pkg) continue;
    const set = edges.get(pkg.dir) ?? new Set();
    for (const e of found) set.add(e);
    edges.set(pkg.dir, set);
  }
  // `//go:embed` paths are literal in the source, so the scan above sees them.
  return edges;
}

// ---------------------------------------------------------------------------
// Gates

/** Test files named by a root script, such as `test:release-workflow`. */
export function scriptFiles(script, ctx) {
  return (ctx.rootScripts[script] ?? "").split(/\s+/).filter((t) => /\.(ts|mjs)$/.test(t) && ctx.fileSet.has(t));
}

function gateTriggers(gate, ctx) {
  if (gate.triggers) return gate.triggers;
  const entries = [...(gate.entries ?? []), ...(gate.entriesFromScript ? scriptFiles(gate.entriesFromScript, ctx) : [])].filter((e) => ctx.fileSet.has(e));
  const closure = importClosure(entries, ctx);
  const files = new Set(closure.files);
  const dirs = new Set(closure.dirs);
  if (gate.ignorePackageDirs) dirs.clear();
  for (const file of closure.files) {
    if (!TEST_FILE_RE.test(file) && !entries.includes(file)) continue;
    for (const edge of readEdges(file, ctx, "")) (edge.endsWith("/") || edge.endsWith("/*") ? dirs : files).add(edge);
  }
  gate.triggers = { files, dirs, globs: gate.globs ?? [] };
  return gate.triggers;
}

const gateHit = (gate, file, ctx) => {
  const t = gateTriggers(gate, ctx);
  // What the gate itself runs is never excluded, a spec included.
  if (gate.entries?.includes(file)) return true;
  if (gate.exclude && matchesAny(gate.exclude, file)) return false;
  if (gate.ignoreRe && new RegExp(gate.ignoreRe).test(file)) return false;
  return t.files.has(file) || underAny(file, t.dirs) || matchesAny(t.globs, file);
};

// ---------------------------------------------------------------------------
// Additive catalogues (the one exemption, and only by path)

function flatten(value, prefix = "", out = new Map()) {
  if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  else out.set(prefix, JSON.stringify(value));
  return out;
}

/** True when a JSON file only gained keys: every old key is still there with the same value. */
export function isAdditiveJson(oldText, newText) {
  try {
    const before = flatten(JSON.parse(oldText));
    const after = flatten(JSON.parse(newText));
    for (const [k, v] of before) if (after.get(k) !== v) return false;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The selector: a pure function of the changed files and the context

const tokenMatches = (tokens, topic) => tokens.some((t) => t.startsWith(topic));

/**
 * @param {string[]} changed  repository-relative paths (deleted files included)
 * @param {object} ctx        from buildContext
 * @param {{ additive?: string[], deleted?: string[] }} [options]  catalogues that only gained keys; files that no longer exist
 */
export function select(changed, ctx, options = {}) {
  const rules = ctx.rules;
  const plan = {
    changed: [...changed],
    
    unmapped: [],
    full: { unit: null, go: null, e2e: null, gates: null },
    lint: [],
    unit: { workspaces: [], full: null },
    go: { full: false, packages: [], reason: null },
    gates: [],
    e2e: { files: [], total: ctx.specs.length, full: null },
    notes: [],
  };
  if (changed.length === 0) return plan;

  const e2eAreas = new Set();
  const e2eTopics = new Set();
  const e2eWhy = new Map();
  const directWorkspaces = new Set();
  const ownWorkspaces = new Set();
  // Only a file that a rule marks `unlessAdditive` (the i18n catalogues) can be exempt for adding keys.
  const additive = new Set((options.additive ?? []).filter((f) => rules.rules.some((r) => r.unlessAdditive && matchesAny(r.globs, f))));
  for (const f of additive) plan.notes.push(`${f} only gained keys, and a spec reads a catalogue by key: exempt (catalogues only)`);
  // A file that is gone cannot be found by a literal that still names it, so a deleted file widens.
  const deleted = options.deleted ?? changed.filter((f) => !ctx.fileSet.has(f));
  const docsOnly = [];
  let widen = null; // the file that made an unmapped widening

  for (const file of changed) {
    const matched = rules.rules.filter((r) => matchesAny(r.globs, file));
    if (matched.length === 0) {
      plan.unmapped.push(file);
      if (!/\.(md|txt)$/.test(file)) widen ??= file;
      continue;
    }
    const isTestFile = /(\.(test|spec)\.[a-z]+$|_test\.go$)/.test(file);
    if (deleted.includes(file) && !isTestFile) {
      for (const category of ["unit", "go", "e2e", "gates"]) plan.full[category] ??= `${file} (deleted or renamed: anything that read it by path)`;
    }
    // A catalogue edit that only adds keys cannot change what an existing spec reads.
    for (const rule of matched) if (!(rule.unlessAdditive && additive.has(file))) for (const category of rule.full ?? []) plan.full[category] ??= file;
    // The first rule that settles the file's e2e effect (or says it is documentation) is its primary rule.
    const primary = matched.find((r) => r.e2e !== undefined || r.docs);
    if (primary?.docs) {
      docsOnly.push(file);
      continue;
    }
    if (primary && typeof primary.e2e === "object") {
      for (const a of primary.e2e.areas ?? []) {
        e2eAreas.add(a);
        if (!e2eWhy.has(a)) e2eWhy.set(a, file);
      }
      for (const t of primary.e2e.topics ?? []) {
        e2eTopics.add(t);
        if (!e2eWhy.has(`topic:${t}`)) e2eWhy.set(`topic:${t}`, file);
      }
    }
    const unitRule = matched.find((r) => r.unit !== undefined);
    const ws = workspaceOf(file, ctx);
    if (ws && unitRule?.unit !== "none") (unitRule?.unit === "own" ? ownWorkspaces : directWorkspaces).add(ws.name);
  }

  // Files whose path literals tests read select those tests' workspaces, even from a docs rule.
  const edges = workspaceReadEdges(ctx);
  for (const file of changed) for (const [name, set] of edges) if (underAny(file, set)) directWorkspaces.add(name);

  if (widen) {
    for (const category of ["unit", "e2e"]) plan.full[category] ??= `${widen} (unmapped)`;
    if (/\.go$|^agent\//.test(widen)) plan.full.go ??= `${widen} (unmapped)`;
    plan.notes.push(`unmapped file ${widen} widens unit and e2e to everything`);
  }

  // Unit and lint: the workspaces, then everything that depends on them.
  const testable = ctx.workspaces.filter((w) => w.scripts.test);
  const unitNames = plan.full.unit ? new Set(testable.map((w) => w.name)) : new Set([...dependentClosure(directWorkspaces, ctx), ...ownWorkspaces]);
  plan.unit.full = plan.full.unit;
  plan.unit.workspaces = testable.filter((w) => unitNames.has(w.name)).map((w) => ({ name: w.name, dir: w.dir, command: `bun run --cwd ${w.dir} test`, direct: directWorkspaces.has(w.name) || ownWorkspaces.has(w.name) }));
  const lintNames = plan.full.unit ? new Set(ctx.workspaces.map((w) => w.name)) : unitNames;
  plan.lint = ctx.workspaces.filter((w) => w.scripts.lint && lintNames.has(w.name)).map((w) => ({ name: w.name, dir: w.dir, command: `bun run --cwd ${w.dir} lint` }));
  // The narrower form for Vitest: only when every change is inside the app and none is a test-read file.
  const web = ctx.workspaces.find((w) => w.scripts.test?.includes("vitest") && w.dir.startsWith("apps/"));
  if (web && !plan.full.unit && directWorkspaces.size + ownWorkspaces.size === 1 && (directWorkspaces.has(web.name) || ownWorkspaces.has(web.name)) && changed.every((f) => f.startsWith(`${web.dir}/`) && !f.endsWith(".json") && !/\.(css|md)$/.test(f))) {
    const sources = changed.filter((f) => /\.(ts|svelte)$/.test(f) && ctx.fileSet.has(f)).map((f) => f.slice(web.dir.length + 1));
    if (sources.length > 0) plan.unit.related = { workspace: web.name, command: `bunx --bun vitest related --run ${sources.join(" ")}`, cwd: web.dir };
  }

  // Go
  plan.go = selectGo(changed, ctx, plan.full.go);

  // e2e
  const chosen = new Map();
  const pick = (spec, why) => chosen.has(spec.file) || chosen.set(spec.file, why);
  // Setup, teardown and the config run for every browser project, so what they import reaches every spec.
  if (!plan.full.e2e) {
    const hit = changed.find((f) => ctx.setupClosure.files.has(f) || underAny(f, ctx.setupClosure.dirs));
    if (hit) plan.full.e2e = `${hit} (used by the e2e setup)`;
  }
  if (plan.full.e2e) for (const spec of ctx.specs) pick(spec, `full: ${plan.full.e2e}`);
  else {
    for (const spec of ctx.specs) {
      for (const file of changed) {
        // A spec reads a catalogue by key, so a key that was only added cannot change what it reads.
        if (additive.has(file) && spec.file !== file) continue;
        if (spec.file === file) pick(spec, `the spec itself changed`);
        else if (spec.closure.files.has(file)) pick(spec, `imports ${file}`);
        else if (underAny(file, spec.closure.dirs)) pick(spec, `imports a package that contains ${file}`);
      }
      for (const area of e2eAreas) if (spec.areas.has(area)) pick(spec, `area ${area} (${e2eWhy.get(area)})`);
      for (const topic of e2eTopics) if (tokenMatches(spec.tokens, topic)) pick(spec, `topic "${topic}" (${e2eWhy.get(`topic:${topic}`)})`);
    }
  }
  plan.e2e.files = [...chosen.keys()].sort();
  plan.e2e.why = Object.fromEntries([...chosen.entries()].sort());
  plan.e2e.full = plan.full.e2e ?? (plan.e2e.files.length === ctx.specs.length ? "every spec was selected" : null);
  plan.e2e.projectless = plan.e2e.files.some((f) => ctx.specs.find((x) => x.file === f).exclusive);
  plan.e2e.projects = [...new Set(plan.e2e.files.flatMap((f) => { const p = ctx.specs.find((s) => s.file === f).project; return [p, `${p}-exclusive`]; }))].sort();

  // Gates
  const unitSelected = new Set(plan.unit.workspaces.map((w) => w.name));
  const anyCode = changed.length > 0 && (plan.unit.workspaces.length > 0 || plan.go.packages.length > 0 || plan.go.full || plan.e2e.files.length > 0 || widen);
  for (const gate of rules.gates) {
    let reason = null;
    if (gate.always) reason = "always (the audit reads every tracked file)";
    else if (plan.full.gates) reason = `full: ${plan.full.gates}`;
    else {
      const hit = changed.find((f) => gateHit(gate, f, ctx));
      if (hit) reason = hit;
      else if (gate.whenWorkspace && gate.whenWorkspace.some((n) => unitSelected.has(n))) reason = `workspace ${gate.whenWorkspace.find((n) => unitSelected.has(n))} is selected`;
      else if (widen && !gate.always && !gate.docsSafe) reason = `${widen} (unmapped)`;
    }
    if (reason) plan.gates.push({ name: gate.name, command: gate.command, reason, needs: gate.needs ?? [], slow: Boolean(gate.slow) });
  }
  if (!anyCode && docsOnly.length === changed.length && changed.length > 0) plan.notes.push("documentation only: the audit and nothing else");
  return plan;
}

// ---------------------------------------------------------------------------
// Real tree

/**
 * Splits the paths given with --files: `gone` existed in HEAD and not in the tree (a deletion),
 * `missing` exists nowhere, which is a misspelling and must not select anything quietly.
 */
export function classifyPaths(files, ctx, inHead = (f) => spawnSync("git", ["cat-file", "-e", `HEAD:${f}`], { cwd: ROOT }).status === 0, onDisk = (f) => existsSync(join(ROOT, f))) {
  const missing = [];
  const gone = [];
  for (const f of files) {
    if (ctx.fileSet.has(f) || onDisk(f)) continue;
    (inHead(f) ? gone : missing).push(f);
  }
  return { missing, gone };
}

function git(args, input) {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export function loadRules(path = RULES_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** `go list` reduced to module-relative directories; null without a toolchain. */
export function listGoPackages() {
  const r = spawnSync("go", ["list", "-json", "./..."], { cwd: join(ROOT, "agent"), encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.error || r.status !== 0) return null;
  const objects = r.stdout.replace(/}\s*{/g, "}\n{").split("\n{").map((s, i) => (i === 0 ? s : `{${s}`)).filter((s) => s.trim());
  const parsed = objects.map((s) => JSON.parse(s));
  const module = parsed[0]?.Module?.Path;
  const toDir = (importPath) => (importPath === module ? "." : importPath.startsWith(`${module}/`) ? importPath.slice(module.length + 1) : null);
  return parsed.map((p) => ({
    dir: toDir(p.ImportPath),
    imports: [...new Set([...(p.Imports ?? []), ...(p.TestImports ?? []), ...(p.XTestImports ?? [])].map(toDir).filter(Boolean))],
  }));
}

export function trackedFiles() {
  const tracked = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  return [...new Set(tracked)].filter((f) => existsSync(join(ROOT, f)));
}

export function loadContext({ withGo = true } = {}) {
  const files = trackedFiles();
  return buildContext({ files, read: (p) => { try { return readFileSync(join(ROOT, p), "utf8"); } catch { return null; } }, goPackages: withGo ? listGoPackages() : null, rules: loadRules() });
}

/** Files changed since the merge base with `base`, plus uncommitted and untracked ones. */
export function changedSince(base) {
  const mergeBase = git(["merge-base", base, "HEAD"]).trim();
  const status = git(["diff", "--name-status", "--no-renames", "-z", mergeBase]).split("\0").filter(Boolean);
  const entries = [];
  for (let i = 0; i + 1 < status.length; i += 2) entries.push({ status: status[i], file: status[i + 1] });
  for (const f of git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean)) entries.push({ status: "A", file: f });
  return { mergeBase, entries };
}

/**
 * Splits the entries into changed files and what the exemptions need to know.
 * ⚠ A comment is not "nothing": `//go:build`, `// @vitest-environment`, `// @ts-expect-error`
 * and a line of a template literal all start like one, so no code file is ever skipped for
 * being comment-only. Only a catalogue that gained keys is exempt, and `select` checks its path.
 */
export function classify(entries, mergeBase, io = { old: (f) => git(["show", `${mergeBase}:${f}`]), current: (f) => readFileSync(join(ROOT, f), "utf8") }) {
  const keep = [];
  const deleted = [];
  const additive = [];
  for (const { status, file } of entries) {
    keep.push(file);
    if (status === "D") deleted.push(file);
    if (status === "M" && file.endsWith(".json")) {
      try {
        if (isAdditiveJson(io.old(file), io.current(file))) additive.push(file);
      } catch {
        // an unreadable side is not additive
      }
    }
  }
  return { keep, deleted, additive };
}

// ---------------------------------------------------------------------------
// Output

export function e2eArgs(plan) {
  if (plan.e2e.full) return [];
  // ⚠ A file that holds `@exclusive` tests runs under its `-exclusive` twin project too, and `--project` would hide one of the two.
  const flags = plan.e2e.projectless ? [] : plan.e2e.projects.map((p) => `--project=${p}`);
  return [...flags, ...plan.e2e.files.map((f) => f.replace(/^tests\//, ""))];
}

/** The commands, in the order `tools/preflight.sh` runs them. */
export function commandsFor(plan, which) {
  const cmds = [];
  const has = (w) => which.includes("all") || which.includes(w);
  const needs = new Set(plan.gates.flatMap((g) => g.needs));
  const anyApp = plan.unit.workspaces.length > 0 || plan.lint.length > 0;
  if ((has("unit") || has("gates")) && (anyApp || needs.size > 0)) cmds.push({ name: "build packages", cmd: ["bash", "-c", 'for p in @pdmux/desktop-protocol @pdmux/protocol @pdmux/core @pdmux/ui @pdmux/mcp; do bun run --filter "$p" build >/dev/null || exit 1; done'] });
  if (has("gates") && needs.has("build apps")) cmds.push({ name: "build apps", cmd: ["bash", "-c", "bun run --filter pdmux-api build >/dev/null && bun run --filter pdmux-web build >/dev/null"] });
  if (has("unit")) {
    for (const w of plan.lint) cmds.push({ name: `lint ${w.name}`, cmd: ["bun", "run", "--cwd", w.dir, "lint"] });
    for (const w of plan.unit.workspaces) cmds.push({ name: `unit ${w.name}`, cmd: ["bun", "run", "--cwd", w.dir, "test"] });
  }
  if (has("gates")) for (const g of plan.gates) cmds.push(g.command.startsWith("internal:") ? { name: g.name, internal: true } : { name: g.name, cmd: ["bash", "-c", g.command], slow: g.slow });
  if (has("go")) {
    const pkgs = plan.go.full ? ["./..."] : plan.go.packages.map((p) => (p === "." ? "." : `./${p}`));
    if (pkgs.length > 0) cmds.push({ name: "agent go suite", cmd: ["bash", "-c", `cd agent && go build ./... && go vet ${pkgs.join(" ")} && go test ${pkgs.join(" ")}`] });
  }
  if (has("e2e") && plan.e2e.files.length > 0) cmds.push({ name: "e2e", cmd: ["bash", "-c", `cd tests && bun run-e2e.ts ${e2eArgs(plan).map((a) => JSON.stringify(a)).join(" ")}`], e2e: true });
  return cmds;
}

export function formatPlan(plan, ctx) {
  const lines = [];
  const say = (s = "") => lines.push(s);
  say(`changed files: ${plan.changed.length}`);
  if (plan.unmapped.length) {
    say(`unmapped (no rule knows these, so the selection is widened):`);
    for (const f of plan.unmapped) say(`  ${f}`);
  }
  for (const note of plan.notes) say(`note: ${note}`);
  say();
  say(`unit    ${plan.unit.full ? `FULL (${plan.unit.full})` : `${plan.unit.workspaces.length} of ${ctx.workspaces.filter((w) => w.scripts.test).length} workspaces`}`);
  for (const w of plan.unit.workspaces) say(`  ${w.name}${w.direct ? "" : "  (depends on a changed workspace)"}`);
  if (plan.unit.related) say(`  narrower, app only (misses tests that read files by path): cd ${plan.unit.related.cwd} && ${plan.unit.related.command}`);
  say(`lint    ${plan.lint.length} workspaces`);
  say(`go      ${plan.go.full ? `FULL (${plan.go.reason})` : `${plan.go.packages.length} packages`}`);
  if (!plan.go.full) for (const p of plan.go.packages) say(`  ./${p}`);
  say(`gates   ${plan.gates.length}`);
  for (const g of plan.gates) say(`  ${g.name}  [${g.reason}]${g.slow ? "  (slow)" : ""}`);
  say(`e2e     ${plan.e2e.full ? `FULL (${plan.e2e.full})` : `${plan.e2e.files.length} of ${plan.e2e.total} spec files`}`);
  if (!plan.e2e.full) for (const f of plan.e2e.files) say(`  ${f}  [${plan.e2e.why[f]}]`);
  else say("  run the whole suite: cd tests && bun run-e2e.ts");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const opts = { base: null, files: null, json: false, run: [], e2eArgs: false, narrow: false, noGo: false, allowSkipped: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base") opts.base = argv[(i += 1)];
    else if (a === "--files") {
      opts.files = [];
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) opts.files.push(argv[(i += 1)]);
    } else if (a === "--json") opts.json = true;
    else if (a === "--run") opts.run.push(argv[(i += 1)]);
    else if (a === "--e2e-args") opts.e2eArgs = true;
    else if (a === "--narrow") opts.narrow = true;
    else if (a === "--allow-skipped") opts.allowSkipped = true;
    else if (a === "--no-go") opts.noGo = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

const USAGE = `usage: bun tools/affected-tests.mjs (--base <ref> | --files <path...>) [--json | --e2e-args | --run <unit|go|e2e|gates|all>] [--narrow]
  --base <ref>   files changed against the merge base with <ref>, plus uncommitted and untracked files
  --files ...    explicit paths (no comment-only detection)
  --json         the plan as data
  --e2e-args     only the Playwright arguments (projects and spec files); empty means the whole suite
  --run <what>   run the selected commands in preflight's order and stop at the first failure
  --allow-skipped  exit 0 even when a selected part could not run (it is still named on the last line)
  --narrow       with --run unit: use \`vitest related\` for the web app when the change is inside it only`;

export async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help || (!opts.base && !opts.files)) {
    console.log(USAGE);
    return opts.help ? 0 : 2;
  }
  const ctx = loadContext({ withGo: !opts.noGo });
  let changed;
  let deleted;
  let additive = [];
  let mergeBase = null;
  if (opts.base) {
    const since = changedSince(opts.base);
    mergeBase = since.mergeBase;
    const split = classify(since.entries, since.mergeBase);
    changed = split.keep;
    additive = split.additive;
    deleted = split.deleted;
  } else {
    changed = opts.files;
    const { missing, gone } = classifyPaths(opts.files, ctx);
    if (missing.length > 0) {
      for (const f of missing) console.error(`affected-tests: no such file: ${f} (not in the tree, not in HEAD)`);
      return 2;
    }
    deleted = gone;
  }
  const plan = select(changed, ctx, { additive, deleted });
  plan.base = mergeBase;
  if (opts.e2eArgs) {
    if (plan.e2e.full) console.error(`affected-tests: e2e is FULL (${plan.e2e.full}); no arguments means the whole suite`);
    console.log(e2eArgs(plan).join(" "));
    return 0;
  }
  if (opts.json) {
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }
  console.log(formatPlan(plan, ctx));
  if (opts.run.length === 0) return 0;
  return runPlan(plan, ctx, opts, mergeBase);
}

export function agentVersionGate(mergeBase, rules) {
  if (!mergeBase) {
    console.log("  (agent version bump needs --base; CI still checks it)");
    return true;
  }
  const filter = new RegExp(rules.agentVersion.ignore);
  const names = git(["diff", "--name-only", mergeBase, "HEAD", "--", "agent", "packages/protocol"]).split("\n").filter(Boolean).filter((f) => !filter.test(f));
  const schemaChanged = git(["diff", "--name-only", mergeBase, "HEAD", "--", "packages/protocol/schema"]).trim() !== "";
  const relevant = schemaChanged ? names : names.filter((f) => !/^packages\/protocol\/(src|scripts)\//.test(f));
  if (relevant.length === 0) {
    console.log("  no agent or contract source changed");
    return true;
  }
  const read = (ref) => (git(["show", `${ref}:agent/internal/cli/version.go`]).match(/(?:var|const)\s+AgentVersion\s*=\s*"([^"]*)"/) ?? [])[1];
  const before = read(mergeBase);
  const after = read("HEAD");
  if (before === after) {
    console.log(`  AgentVersion is still ${after}: a release nobody downloads`);
    return false;
  }
  console.log(`  AgentVersion ${before} -> ${after}`);
  return true;
}

/**
 * Runs the selected commands in order and stops at the first failure. A selected part that
 * did not run (no stack for e2e, no base for the version gate) makes the exit code 3 unless
 * `--allow-skipped` was given, and the last line says what was not run.
 */
export function runPlan(plan, ctx, opts, mergeBase, exec = (c) => spawnSync(c.cmd[0], c.cmd.slice(1), { cwd: ROOT, stdio: "inherit" }).status) {
  const which = opts.run;
  for (const w of which) if (!["unit", "go", "e2e", "gates", "all"].includes(w)) throw new Error(`--run takes unit, go, e2e, gates or all, got ${w}`);
  const commands = commandsFor(plan, which);
  if (opts.narrow && plan.unit.related) {
    const index = commands.findIndex((c) => c.name === `unit ${plan.unit.related.workspace}`);
    if (index >= 0) commands[index] = { name: `unit ${plan.unit.related.workspace} (related files only)`, cmd: ["bash", "-c", `cd ${plan.unit.related.cwd} && ${plan.unit.related.command}`] };
  }
  const notRun = [];
  if ((which.includes("all") || which.includes("e2e")) && plan.e2e.files.length > 0 && !process.env.E2E_BASE_URL) {
    notRun.push(`e2e (${plan.e2e.full ? "the whole suite" : `${plan.e2e.files.length} spec files`}): set E2E_BASE_URL, it is never defaulted because a run signs people out of a stack somebody may be using`);
    const index = commands.findIndex((c) => c.e2e);
    if (index >= 0) commands.splice(index, 1);
  }
  const results = [];
  for (const c of commands) {
    console.log(`\n→ ${c.name}`);
    let ok;
    if (c.internal) {
      if (!mergeBase) {
        notRun.push("agent version bump: needs --base");
        continue;
      }
      ok = agentVersionGate(mergeBase, ctx.rules);
    } else ok = exec(c) === 0;
    results.push({ name: c.name, ok });
    if (!ok) {
      console.log(`  FAILED - ${c.name}`);
      return 1;
    }
    console.log(`  ok - ${c.name}`);
  }
  if (notRun.length > 0) {
    console.log(`\naffected-tests: ${results.length} commands passed; NOT RUN: ${notRun.join("; ")}`);
    return opts.allowSkipped ? 0 : 3;
  }
  console.log(`\naffected-tests: ${results.length} commands passed, nothing selected was left out`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(`affected-tests: ${error.message}`);
    process.exit(2);
  });
}
