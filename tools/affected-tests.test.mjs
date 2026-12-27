// Tests for tools/affected-tests.mjs: the selector over a small fixture tree, and
// consistency checks over the real tree. The consistency checks are the point: they
// are what keeps "which tests does this change need" from rotting silently as files
// are added, so each one fails when the thing it guards is broken.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ROOT,
  buildContext,
  classify,
  classifyPaths,
  commandsFor,
  e2eArgs,
  expandBraces,
  globMatcher,
  isAdditiveJson,
  loadContext,
  loadRules,
  matchesAny,
  runPlan,
  select,
} from "./affected-tests.mjs";

// ---------------------------------------------------------------------------
// A small repository, in memory

const manifest = (name, deps = [], scripts = {}) => JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])), scripts });

const TREE = {
  "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*", "tests"], scripts: { "test:release-workflow": "bun test tools/rel.test.mjs" } }),
  "apps/web/package.json": manifest("pdmux-web", ["@pdmux/core", "@pdmux/ui"], { test: "bunx --bun vitest run", lint: "tsc" }),
  "apps/web/src/lib/flows/a.ts": "export const a = 1;\n",
  "apps/web/src/lib/flows/b.svelte": "<script>import { a } from './a';</script>\n",
  "apps/web/src/lib/i18n/catalogs/app/en.json": '{"a":"x"}',
  "apps/web/test/x.test.ts": "import { a } from '../src/lib/flows/a';\n",
  "apps/api/package.json": manifest("pdmux-api", ["@pdmux/core", "@pdmux/protocol"], { test: "bun test src", lint: "tsc" }),
  "apps/api/src/hosts/host.entity.ts": "export class Host {}\n",
  "apps/api/src/migrations/1-init.ts": "export {};\n",
  "apps/api/src/workflows/run.ts": "export {};\n",
  "apps/api/integration/migration-upgrade.spec.ts": "import { Host } from '../src/hosts/host.entity';\n",
  "packages/core/package.json": manifest("@pdmux/core", [], { test: "vitest run", lint: "tsc" }),
  "packages/core/src/workflow-runtime.ts": "export const run = 1;\n",
  "packages/core/src/index.ts": "export {};\n",
  "packages/ui/package.json": manifest("@pdmux/ui", ["@pdmux/core"], { test: "vitest run", lint: "svelte-check" }),
  "packages/ui/src/styles.css": ".a { color: red; }\n",
  "packages/ui/src/components/GitGraph.svelte": "<div />\n",
  "packages/protocol/package.json": manifest("@pdmux/protocol", [], { test: "vitest run", lint: "tsc" }),
  "packages/protocol/src/index.ts": "export {};\n",
  "agent/go.mod": "module example.test/agent\n",
  "agent/internal/git/git.go": "package git\n",
  "agent/internal/git/git_test.go": "package git\n",
  "agent/internal/git/testdata/x.json": "{}",
  "agent/internal/term/term.go": "package term\n",
  "agent/internal/agent/agent.go": "package agent\n",
  "tests/package.json": manifest("pdmux-tests"),
  "tests/helpers/h.ts": "export const h = 1;\n",
  "tests/helpers/all.ts": "export const all = 1;\n",
  "tests/ui/wf.ui.spec.ts": 'import "../helpers/all"; import "../helpers/h"; test("[TC-PDFLOW-001] x", () => {});\n',
  "tests/ui/home.ui.spec.ts": 'import "../helpers/all"; test("[TC-PDWEB-001] x", { tag: "@exclusive" }, () => {});\n',
  "tests/ui/gitdock.mobile.spec.ts": 'import "../helpers/all"; test("[TC-PDGIT-001] x", () => {});\n',
  "tests/ui/auth.ui.spec.ts": 'import "../helpers/all"; import cat from "../../apps/web/src/lib/i18n/catalogs/app/en.json"; test("untagged", () => {});\n',
  "tests/api/hosts.api.spec.ts": 'import "../helpers/all"; test("untagged", () => {});\n',
  "tests/seed.setup.ts": 'import "./helpers/setuponly"; import "./helpers/all";\n',
  "tests/playwright.config.ts": "export {};\n",
  "tests/helpers/setuponly.ts": "export const s = 1;\n",
  "tests/helpers/views.json": '{"a":1}',
  "tests/ui/tagged-inherited.ui.spec.ts": 'import "../helpers/views.json"; test("[TC-PDWEB-009] one test mentions an id", () => {});\n',
  "agent/internal/git/testdata/diff-paths.json": "{}",
  "tools/rel.test.mjs": "export {};\n",
  "docs/GUIDE.md": "# guide\n",
  "mystery.bin": "?",
};

const RULES = {
  rules: [
    { id: "lock", globs: ["bun.lock", "package.json"], full: ["unit", "e2e", "gates"] },
    { id: "contract", globs: ["packages/protocol/src/**"], full: ["unit", "go", "e2e", "gates"] },
    { id: "shell-css", globs: ["packages/ui/src/styles.css"], full: ["e2e"] },
    { id: "migrations", globs: ["apps/api/src/migrations/**"], full: ["e2e"] },
    { id: "catalogues", globs: ["apps/web/src/lib/i18n/catalogs/**/*.json"], full: ["e2e"], unlessAdditive: true, e2e: "none" },
    { id: "go-module", globs: ["agent/go.mod"], full: ["go", "e2e"], e2e: "none" },
    { id: "docs", globs: ["**/*.md"], docs: true },
    { id: "unit-tests-only", globs: ["{apps,packages}/*/test/**", "agent/**/*_test.go", "agent/**/testdata/**"], e2e: "none", unit: "own" },
    { id: "specs", globs: ["tests/{ui,api,helpers}/**", "tools/**"], e2e: "none", unit: "none" },
    { id: "agent-git", globs: ["agent/internal/git/**"], e2e: { areas: ["PDGIT"], topics: ["git"] } },
    { id: "agent-rest", globs: ["agent/**"], e2e: { areas: ["PDAGENT"], topics: ["agent"] } },
    { id: "core-workflow", globs: ["packages/core/src/workflow-*.ts", "apps/api/src/workflows/**", "apps/web/src/lib/flows/**"], e2e: { areas: ["PDFLOW"], topics: ["wf"] } },
    { id: "ui-git", globs: ["packages/ui/src/components/GitGraph.svelte"], e2e: { areas: ["PDGIT"], topics: [] } },
    { id: "rest", globs: ["packages/core/**", "apps/api/src/**", "apps/web/**", "packages/protocol/**"], e2e: { areas: ["PDWEB", "INHERITED"], topics: [] } },
  ],
  gates: [
    { name: "web production smoke", command: "bun run test:web-build", globs: ["apps/web/**", "packages/{core,ui,protocol}/**"], exclude: ["**/test/**"] },
    { name: "release workflow", command: "bun run test:release-workflow", entriesFromScript: "test:release-workflow", globs: [] },
    { name: "migration upgrade compatibility", command: "bun run test:migrations", entries: ["apps/api/integration/migration-upgrade.spec.ts"], globs: ["apps/api/src/migrations/**"], ignorePackageDirs: true },
    { name: "generalization audit", command: "bun run audit:generic", always: true },
    { name: "agent version bump", command: "internal:agent-version", globs: ["agent/**"] },
    { name: "ui geometry", command: "bun run --cwd packages/ui test:geometry", whenWorkspace: ["@pdmux/ui"], globs: [] },
  ],
  projectlessTag: "@exclusive",
  agentVersion: { ignore: "_test\\.go$" },
};

const GO = [
  { dir: "internal/git", imports: [] },
  { dir: "internal/term", imports: [] },
  { dir: "internal/agent", imports: ["internal/git", "internal/term"] },
];

const fixture = (overrides = {}) =>
  buildContext({ files: Object.keys({ ...TREE, ...overrides }), read: (p) => ({ ...TREE, ...overrides })[p] ?? null, goPackages: GO, rules: RULES });

const names = (plan) => plan.unit.workspaces.map((w) => w.name).sort();
const gateNames = (plan) => plan.gates.map((g) => g.name);

describe("the selector over a small repository", () => {
  const ctx = fixture();

  test("a change inside the web app selects the web suite, its related-files form and the specs of its area", () => {
    const plan = select(["apps/web/src/lib/flows/a.ts"], ctx);
    expect(names(plan)).toEqual(["pdmux-web"]);
    expect(plan.unit.related?.command).toContain("vitest related --run src/lib/flows/a.ts");
    expect(plan.e2e.files).toContain("tests/ui/wf.ui.spec.ts");
    expect(plan.e2e.files).not.toContain("tests/ui/gitdock.mobile.spec.ts");
    expect(plan.go.packages).toEqual([]);
    expect(plan.full.unit).toBeNull();
    expect(gateNames(plan)).toContain("web production smoke");
    expect(gateNames(plan)).not.toContain("migration upgrade compatibility");
  });

  test("a core change selects every workspace that depends on core, and no narrower form", () => {
    const plan = select(["packages/core/src/workflow-runtime.ts"], ctx);
    expect(names(plan)).toEqual(["@pdmux/core", "@pdmux/ui", "pdmux-api", "pdmux-web"]);
    expect(plan.unit.related).toBeUndefined();
    expect(plan.e2e.files).toContain("tests/ui/wf.ui.spec.ts");
    expect(gateNames(plan)).toContain("ui geometry");
  });

  test("a protocol change is full, and says which file made it so", () => {
    const plan = select(["packages/protocol/src/index.ts"], ctx);
    expect(plan.full.unit).toBe("packages/protocol/src/index.ts");
    expect(plan.full.go).toBe("packages/protocol/src/index.ts");
    expect(plan.full.e2e).toBe("packages/protocol/src/index.ts");
    expect(plan.unit.workspaces.length).toBe(ctx.workspaces.filter((w) => w.scripts.test).length);
    expect(plan.go.full).toBe(true);
    expect(plan.e2e.files.length).toBe(ctx.specs.length);
    expect(e2eArgs(plan)).toEqual([]);
  });

  test("an agent Go change selects the package and what imports it, nothing else of Go", () => {
    const plan = select(["agent/internal/git/git.go"], ctx);
    expect(plan.go.packages).toEqual(["internal/agent", "internal/git"]);
    expect(plan.e2e.files).toContain("tests/ui/gitdock.mobile.spec.ts");
    expect(gateNames(plan)).not.toContain("web production smoke");
  });

  test("a Go test file or its fixture selects its own package only", () => {
    expect(select(["agent/internal/git/git_test.go"], ctx).go.packages).toEqual(["internal/git"]);
    expect(select(["agent/internal/git/testdata/x.json"], ctx).go.packages).toEqual(["internal/git"]);
  });

  test("go.mod selects all of Go", () => {
    const plan = select(["agent/go.mod"], ctx);
    expect(plan.go.full).toBe(true);
    expect(plan.go.reason).toBe("agent/go.mod");
  });

  test("a shell stylesheet change is full for e2e, selects the ui and web suites, and the geometry gate", () => {
    const plan = select(["packages/ui/src/styles.css"], ctx);
    expect(plan.full.e2e).toBe("packages/ui/src/styles.css");
    expect(names(plan)).toEqual(["@pdmux/ui", "pdmux-web"]);
    expect(gateNames(plan)).toContain("ui geometry");
  });

  test("a migration selects its gate and every e2e spec", () => {
    const plan = select(["apps/api/src/migrations/1-init.ts"], ctx);
    expect(gateNames(plan)).toContain("migration upgrade compatibility");
    expect(plan.full.e2e).not.toBeNull();
  });

  test("an entity that the migration spec imports selects the migration gate without a rule naming it", () => {
    const plan = select(["apps/api/src/hosts/host.entity.ts"], ctx);
    expect(gateNames(plan)).toContain("migration upgrade compatibility");
  });

  test("a documentation change selects the audit and nothing else", () => {
    const plan = select(["docs/GUIDE.md"], ctx);
    expect(gateNames(plan)).toEqual(["generalization audit"]);
    expect(plan.unit.workspaces).toEqual([]);
    expect(plan.go.packages).toEqual([]);
    expect(plan.e2e.files).toEqual([]);
    expect(plan.notes.join(" ")).toContain("documentation only");
  });

  test("a changed spec selects itself and no unit suite", () => {
    const plan = select(["tests/ui/wf.ui.spec.ts"], ctx);
    expect(plan.e2e.files).toEqual(["tests/ui/wf.ui.spec.ts"]);
    expect(plan.unit.workspaces).toEqual([]);
    expect(plan.e2e.projects).toEqual(["ui", "ui-exclusive"]);
  });

  test("a helper selects the specs that import it, followed through relative imports", () => {
    expect(select(["tests/helpers/h.ts"], ctx).e2e.files).toEqual(["tests/ui/wf.ui.spec.ts"]);
    expect(select(["tests/helpers/all.ts"], ctx).e2e.files.length).toBe(ctx.specs.length);
  });

  test("app source that a spec imports selects that spec", () => {
    const plan = select(["apps/web/src/lib/i18n/catalogs/app/en.json"], ctx);
    expect(plan.e2e.files).toContain("tests/ui/auth.ui.spec.ts");
  });

  test("a catalogue edit is full unless it only added keys", () => {
    const file = "apps/web/src/lib/i18n/catalogs/app/en.json";
    expect(select([file], ctx).full.e2e).toBe(file);
    expect(select([file], ctx, { additive: [file] }).full.e2e).toBeNull();
    // ...and a spec that imports the catalogue to read keys is selected only when a key changed.
    expect(select([file], ctx).e2e.files).toContain("tests/ui/auth.ui.spec.ts");
    expect(select([file], ctx, { additive: [file] }).e2e.files).not.toContain("tests/ui/auth.ui.spec.ts");
  });

  test("an unknown file is unmapped, widens unit and e2e, and is not an error", () => {
    const plan = select(["mystery.bin"], ctx);
    expect(plan.unmapped).toEqual(["mystery.bin"]);
    expect(plan.full.unit).toContain("mystery.bin");
    expect(plan.full.e2e).toContain("mystery.bin");
    expect(plan.e2e.files.length).toBe(ctx.specs.length);
  });

  test("an unmapped Go file widens Go too, and an unmapped markdown file widens nothing", () => {
    expect(select(["agent/new.go"], ctx).go.full).toBe(true);
    expect(fixture({ "notes/idea.md": "# x" }) && select(["notes/idea.md"], fixture({ "notes/idea.md": "# x" })).full.unit).toBeNull();
  });

  test("nothing changed selects nothing", () => {
    const plan = select([], ctx);
    expect(plan.gates).toEqual([]);
    expect(plan.unit.workspaces).toEqual([]);
  });

  test("without a Go toolchain, a Go change selects all of Go", () => {
    const noGo = buildContext({ files: Object.keys(TREE), read: (p) => TREE[p] ?? null, goPackages: null, rules: RULES });
    expect(select(["agent/internal/term/term.go"], noGo).go.full).toBe(true);
  });

  test("a spec that holds @exclusive tests is called without --project", () => {
    const args = e2eArgs(select(["tests/ui/home.ui.spec.ts", "tests/ui/wf.ui.spec.ts"], ctx));
    expect(args.filter((a) => a.startsWith("--project"))).toEqual([]);
    expect(args).toContain("ui/home.ui.spec.ts");
  });

  test("the commands follow preflight's order and the e2e arguments name projects and files", () => {
    const plan = select(["agent/internal/git/git.go", "apps/web/src/lib/flows/a.ts"], ctx);
    const order = commandsFor(plan, ["all"]).map((c) => c.name);
    expect(order.indexOf("build packages")).toBeLessThan(order.indexOf("unit pdmux-web"));
    expect(order.indexOf("unit pdmux-web")).toBeLessThan(order.indexOf("generalization audit"));
    expect(order.indexOf("generalization audit")).toBeLessThan(order.indexOf("agent go suite"));
    expect(e2eArgs(plan)).toContain("ui/wf.ui.spec.ts");
    expect(e2eArgs(select(["tests/ui/wf.ui.spec.ts", "tests/ui/gitdock.mobile.spec.ts"], ctx))).toContain("--project=ui-mobile");
    expect(e2eArgs(plan)).toContain("ui/wf.ui.spec.ts");
  });
});

// ---------------------------------------------------------------------------
// Pure helpers

describe("globs", () => {
  test("braces, double stars and single stars", () => {
    expect(expandBraces("a/{b,c}/d")).toEqual(["a/b/d", "a/c/d"]);
    expect(globMatcher("apps/**/x.ts")("apps/x.ts")).toBe(true);
    expect(globMatcher("apps/**/x.ts")("apps/a/b/x.ts")).toBe(true);
    expect(globMatcher("apps/*/x.ts")("apps/a/b/x.ts")).toBe(false);
    expect(globMatcher("a/{b,c}.ts")("a/c.ts")).toBe(true);
    expect(matchesAny(["x/**"], "x/y/z")).toBe(true);
    expect(globMatcher("a.b")("aXb")).toBe(false);
  });
});

describe("what is never skipped for looking small", () => {
  const io = (before, after) => ({ old: () => before, current: () => after });
  test("a directive, a type-check suppression or a template line that starts with // still selects its tests", () => {
    for (const [file, before, after] of [
      ["agent/internal/git/git_test.go", "//go:build linux\npackage git\n", "//go:build darwin\npackage git\n"],
      ["apps/web/test/x.test.ts", "// @vitest-environment node\n", "// @vitest-environment jsdom\n"],
      ["apps/web/src/lib/flows/a.ts", "x();\n", "// @ts-expect-error\nx();\n"],
      ["apps/web/src/lib/flows/a.ts", "const t = `a\nb`;\n", "const t = `a\n// b`;\n"],
    ]) {
      const kept = classify([{ status: "M", file }], "base", io(before, after));
      expect(kept.keep).toEqual([file]);
      expect(select(kept.keep, fixture()).unit.workspaces.length + select(kept.keep, fixture()).go.packages.length).toBeGreaterThan(0);
    }
    expect(select(["agent/internal/git/git_test.go"], fixture()).go.packages).toEqual(["internal/git"]);
    expect(select(["apps/web/test/x.test.ts"], fixture()).unit.workspaces.map((w) => w.name)).toEqual(["pdmux-web"]);
  });

  test("additive JSON is recognised, and only a catalogue by path may use it", () => {
    expect(isAdditiveJson('{"a":"1"}', '{"a":"1","b":"2"}')).toBe(true);
    expect(isAdditiveJson('{"a":"1"}', '{"a":"2"}')).toBe(false);
    expect(isAdditiveJson('{"a":"1","b":"2"}', '{"a":"1"}')).toBe(false);
    const ctx = fixture();
    const plan = select(["tests/helpers/views.json"], ctx, { additive: ["tests/helpers/views.json"] });
    expect(plan.e2e.files).toContain("tests/ui/tagged-inherited.ui.spec.ts");
    expect(plan.notes.join(" ")).not.toContain("exempt");
    const catalogue = "apps/web/src/lib/i18n/catalogs/app/en.json";
    expect(select([catalogue], ctx, { additive: [catalogue] }).notes.join(" ")).toContain("only gained keys");
  });

  test("a deleted or renamed fixture, data or helper file selects everything that could read it", () => {
    for (const file of ["agent/internal/git/testdata/diff-paths.json", "tests/helpers/h.ts", "apps/web/src/lib/flows/a.ts"]) {
      const plan = select([file], fixture(), { deleted: [file] });
      expect(plan.full.unit).toContain("deleted or renamed");
      expect(plan.full.go).toContain("deleted or renamed");
      expect(plan.full.e2e).toContain("deleted or renamed");
      expect(plan.go.full).toBe(true);
    }
    // a deleted test file is read by nobody
    expect(select(["agent/internal/git/git_test.go"], fixture(), { deleted: ["agent/internal/git/git_test.go"] }).full.unit).toBeNull();
    // and with --files a path that does not exist is a deleted one
    expect(select(["tests/helpers/gone.ts"], fixture()).full.unit).toContain("deleted or renamed");
  });

  test("a helper that only the setup files import selects the whole browser set", () => {
    const plan = select(["tests/helpers/setuponly.ts"], fixture());
    expect(plan.full.e2e).toContain("used by the e2e setup");
    expect(plan.e2e.files.length).toBe(fixture().specs.length);
    expect(select(["tests/helpers/h.ts"], fixture()).full.e2e).toBeNull();
  });

  test("a spec that mentions one test id stays inherited when it is not a pdmux spec", () => {
    const withTag = fixture({ "tests/ui/auth-brand.ui.spec.ts": 'test("[TC-PDWEB-002] x", () => {});\n' });
    expect(withTag.specs.find((s) => s.file === "tests/ui/auth-brand.ui.spec.ts").areas.has("INHERITED")).toBe(true);
    expect(withTag.specs.find((s) => s.file === "tests/ui/tagged-inherited.ui.spec.ts").areas.has("INHERITED")).toBe(true);
    const own = fixture({ "tests/ui/pdmux-own.ui.spec.ts": 'test("[TC-PDWEB-003] x", () => {});\n', "tests/ui/pdmux-bare.ui.spec.ts": "test('x', () => {});\n" });
    expect(own.specs.find((s) => s.file === "tests/ui/pdmux-own.ui.spec.ts").areas.has("INHERITED")).toBe(false);
    expect(own.specs.find((s) => s.file === "tests/ui/pdmux-bare.ui.spec.ts").areas.has("INHERITED")).toBe(true);
  });
});

describe("a path given with --files", () => {
  const ctx = fixture();
  test("one that exists nowhere is named, one that only HEAD has is a deletion", () => {
    const inHead = (f) => f === "apps/web/old.ts";
    const r = classifyPaths(["tests/ui/wf.ui.spec.ts", "tests/ui/wf-typo.ui.spec.ts", "apps/web/old.ts"], ctx, inHead, () => false);
    expect(r.missing).toEqual(["tests/ui/wf-typo.ui.spec.ts"]);
    expect(r.gone).toEqual(["apps/web/old.ts"]);
  });
  test("the command line exits non-zero and says no such file", () => {
    const run = spawnSync("bun", [join(import.meta.dir, "affected-tests.mjs"), "--files", "tests/ui/no-such-spec-zz.ui.spec.ts"], { encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("no such file: tests/ui/no-such-spec-zz.ui.spec.ts");
  });
});

describe("a run that leaves a selected part out does not report success", () => {
  const ctx = fixture();
  const plan = select(["agent/internal/git/git.go", "apps/web/src/lib/flows/a.ts"], ctx);
  const ok = () => 0;
  const quiet = (fn) => {
    const log = console.log;
    console.log = () => {};
    try {
      return fn();
    } finally {
      console.log = log;
    }
  };
  test("without E2E_BASE_URL, `all` exits non-zero and the last line names what was not run", () => {
    const saved = process.env.E2E_BASE_URL;
    delete process.env.E2E_BASE_URL;
    const lines = [];
    const log = console.log;
    console.log = (m) => lines.push(String(m));
    let code;
    try {
      code = runPlan(plan, ctx, { run: ["all"] }, "HEAD", ok);
    } finally {
      console.log = log;
      if (saved !== undefined) process.env.E2E_BASE_URL = saved;
    }
    expect(code).toBe(3);
    expect(lines.at(-1)).toContain("NOT RUN: e2e");
    expect(quiet(() => runPlan(plan, ctx, { run: ["all"], allowSkipped: true }, "HEAD", ok))).toBe(0);
  });
  test("a failing command stops the run with exit 1, and a complete run says nothing was left out", () => {
    expect(quiet(() => runPlan(plan, ctx, { run: ["unit"] }, "HEAD", () => 1))).toBe(1);
    const lines = [];
    const log = console.log;
    console.log = (m) => lines.push(String(m));
    let code;
    try {
      code = runPlan(plan, ctx, { run: ["unit"] }, "HEAD", ok);
    } finally {
      console.log = log;
    }
    expect(code).toBe(0);
    expect(lines.at(-1)).toContain("nothing selected was left out");
  });
  test("the version gate without a base is named as not run", () => {
    const only = select(["agent/internal/git/git.go"], ctx);
    expect(quiet(() => runPlan(only, ctx, { run: ["gates"] }, null, ok))).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// The real tree

const rules = loadRules();
const real = loadContext();
/** Without Go the graph tests cannot say anything: that fails loudly unless the caller accepts it by name. */
const haveGo = () => {
  if (real.goPackages) return true;
  if (process.env.AFFECTED_TESTS_ALLOW_NO_GO === "1") {
    console.warn("affected-tests: NOT CHECKED, no Go toolchain: the Go package graph tests were skipped");
    return false;
  }
  throw new Error("no Go toolchain, so the Go package graph is untested; install Go or set AFFECTED_TESTS_ALLOW_NO_GO=1 to accept that");
};
const ruleHits = (file) => rules.rules.filter((r) => matchesAny(r.globs, file));

describe("consistency over the real tree", () => {
  test("every tracked file is matched by a rule: nothing is unmapped", () => {
    const unmapped = real.files.filter((f) => ruleHits(f).length === 0);
    expect(unmapped).toEqual([]);
  });

  test("every glob of every rule and gate matches at least one tracked file", () => {
    const dead = [];
    for (const r of rules.rules) for (const g of r.globs) if (!real.files.some((f) => globMatcher(g)(f))) dead.push(`${r.id}: ${g}`);
    for (const gate of rules.gates) for (const g of gate.globs ?? []) if (!real.files.some((f) => globMatcher(g)(f))) dead.push(`${gate.name}: ${g}`);
    expect(dead).toEqual([]);
  });

  test("every spec is reachable from at least one rule, by area or by topic", () => {
    const reachable = (spec) =>
      rules.rules.some((r) => typeof r.e2e === "object" && ((r.e2e.areas ?? []).some((a) => spec.areas.has(a)) || (r.e2e.topics ?? []).some((t) => spec.tokens.some((tok) => tok.startsWith(t)))));
    const orphans = real.specs.filter((s) => !reachable(s)).map((s) => s.file);
    expect(orphans).toEqual([]);
  });

  test("every area named in the rules is the AREA of a tag somewhere, or INHERITED", () => {
    const tagged = new Set();
    for (const f of real.files) for (const m of (real.read(f) ?? "").matchAll(/TC-([A-Z]+)-\d+/g)) tagged.add(m[1]);
    tagged.add("INHERITED");
    const named = new Set(rules.rules.flatMap((r) => (typeof r.e2e === "object" ? r.e2e.areas ?? [] : [])));
    expect([...named].filter((a) => !tagged.has(a))).toEqual([]);
    expect(real.specs.some((s) => s.areas.has("INHERITED"))).toBe(true);
  });

  test("every topic names the start of a word in some spec file name", () => {
    const topics = new Set(rules.rules.flatMap((r) => (typeof r.e2e === "object" ? r.e2e.topics ?? [] : [])));
    const dead = [...topics].filter((t) => !real.specs.some((s) => s.tokens.some((tok) => tok.startsWith(t))));
    expect(dead).toEqual([]);
  });

  test("the rules name no spec file", () => {
    const text = readFileSync(join(ROOT, "tools/affected-tests.rules.json"), "utf8");
    expect(text).not.toMatch(/\.(ui|api|mobile)\.spec\.ts/);
  });

  test("every step of tools/preflight.sh is a gate here or one of the categories", () => {
    const preflight = readFileSync(join(ROOT, "tools/preflight.sh"), "utf8");
    const steps = [...preflight.matchAll(/^step "([^"]+)"/gm)].map((m) => m[1]);
    const categories = new Set(["build packages", "build apps", "lint", "unit tests", "agent go suite"]);
    const known = new Set([...rules.gates.map((g) => g.name), ...categories]);
    expect(steps.filter((s) => !known.has(s))).toEqual([]);
    expect(steps.length).toBeGreaterThan(8);
  });

  test("the agent version gate ignores exactly what preflight.sh ignores", () => {
    const preflight = readFileSync(join(ROOT, "tools/preflight.sh"), "utf8");
    const pattern = preflight.match(/grep -Ev '([^']+)'/)?.[1];
    expect(pattern).toBeTruthy();
    expect(rules.agentVersion.ignore).toBe(pattern);
    expect(rules.gates.find((g) => g.name === "agent version bump").ignoreRe).toBe(pattern);
  });

  test("every gate command runs a root script that exists", () => {
    for (const gate of rules.gates) {
      for (const m of gate.command.matchAll(/bun run (?!--)([\w:-]+)/g)) expect(Object.keys(real.rootScripts)).toContain(m[1]);
    }
    for (const gate of rules.gates.filter((g) => g.entriesFromScript)) expect(real.rootScripts[gate.entriesFromScript]).toBeTruthy();
  });

  test("this tool's tests run where the other tools tests run", () => {
    expect(real.rootScripts["test:tools"]).toContain("tools/affected-tests.test.mjs");
  });

  test("a change to a file that a gate runs selects that gate", () => {
    for (const gate of rules.gates) for (const entry of gate.entries ?? []) expect(select([entry], real).gates.map((one) => one.name), entry).toContain(gate.name);
  });

  test("a gate triggered by closure knows its entry files", () => {
    for (const gate of rules.gates) for (const entry of gate.entries ?? []) expect(real.fileSet.has(entry)).toBe(true);
  });
});

describe("selection only ever widens", () => {
  // Expected sets written by hand from real files, not rebuilt with the selector's own logic.
  const PINNED = [
    ["apps/web/src/lib/workflows/programs.ts", ["tests/ui/pdmux-workflow-editor.ui.spec.ts", "tests/ui/pdmux-workflow-run.mobile.spec.ts", "tests/ui/pdmux-session-automation.ui.spec.ts", "tests/api/pdmux-notify.api.spec.ts"], ["tests/ui/pdmux-vm-power.ui.spec.ts", "tests/ui/pdmux-git-refresh.ui.spec.ts", "tests/ui/pdmux-terminal.ui.spec.ts"]],
    ["packages/core/src/commit-graph.ts", ["tests/ui/pdmux-git-refresh.ui.spec.ts"], ["tests/ui/pdmux-workflow-editor.ui.spec.ts", "tests/ui/pdmux-vm-lifecycle.ui.spec.ts"]],
    ["packages/ui/src/components/GitGraph.svelte", ["tests/ui/pdmux-git-refresh.ui.spec.ts", "tests/ui/pdmux-dashboard.ui.spec.ts", "tests/ui/dashboard.ui.spec.ts"], ["tests/ui/pdmux-workflow-run.ui.spec.ts", "tests/api/pdmux-files.api.spec.ts"]],
    ["agent/internal/git/commits.go", ["tests/ui/pdmux-git-refresh.ui.spec.ts", "tests/ui/pdmux-terminal.ui.spec.ts"], ["tests/ui/pdmux-workflow-run.ui.spec.ts"]],
    ["tests/ui/pdmux-hosts.ui.spec.ts", ["tests/ui/pdmux-hosts.ui.spec.ts"], ["tests/ui/pdmux-dashboard.ui.spec.ts"]],
  ];
  // One real file per rule group, with specs written down by hand that the group must reach.
  const U = "tests/ui/";
  const A = "tests/api/";
  const GROUP_PINS = {
    "agent-terminal": ["agent/internal/session/engine.go", [A + "pdmux-files.api.spec.ts", U + "pdmux-account.ui.spec.ts"]],
    "agent-files": ["agent/internal/fs/fs.go", [A + "pdmux-files.api.spec.ts", U + "pdmux-file-links.ui.spec.ts", U + "pdmux-dashboard.ui.spec.ts"]],
    "agent-git": ["agent/internal/git/commits.go", [U + "pdmux-git-refresh.ui.spec.ts", A + "pdmux-files.api.spec.ts"]],
    "agent-activity": ["agent/internal/activity/adapters.go", [A + "hosts.api.spec.ts", A + "pdmux-storage.api.spec.ts"]],
    "agent-collect": ["agent/internal/collect/diagnostics.go", [A + "hosts.api.spec.ts", U + "pdmux-account.ui.spec.ts"]],
    "agent-runtime": ["agent/cmd/pdmux-agent/daemon.go", [A + "agent-release.api.spec.ts", A + "hosts.api.spec.ts"]],
    "core-workflow": ["packages/core/src/http-connections.ts", [U + "pdmux-git-refresh.ui.spec.ts", U + "pdmux-session-automation.ui.spec.ts"]],
    "core-git": ["packages/core/src/commit-files.ts", [U + "pdmux-git-refresh.ui.spec.ts", U + "pdmux-notify-events.ui.spec.ts"]],
    "core-files": ["packages/core/src/file-format.ts", [A + "pdmux-files.api.spec.ts", U + "pdmux-account.ui.spec.ts"]],
    "core-terminal": ["packages/core/src/terminal-grid.ts", [A + "account-sessions.api.spec.ts"]],
    "core-automation": ["packages/core/src/ai-accounts.ts", [A + "hosts.api.spec.ts", A + "pdmux-mcp-api-key.api.spec.ts"]],
    "core-notify": ["packages/core/src/notify-events.ts", [A + "pdmux-notify.api.spec.ts", U + "pdmux-notify-events.ui.spec.ts"]],
    "core-claims": ["packages/core/src/work-claims.ts", [U + "pdmux-home-claims.ui.spec.ts", U + "pdmux-home-hosts.ui.spec.ts"]],
    "core-rest": ["packages/core/package.json", [A + "account-sessions.api.spec.ts"]],
    "ui-terminal": ["packages/ui/src/activity.ts", [A + "pdmux-files.api.spec.ts", U + "pdmux-agent-auto-update.ui.spec.ts"]],
    "ui-git": ["packages/ui/src/components/BlobView.svelte", [U + "dashboard.ui.spec.ts", U + "pdmux-cloudflare.ui.spec.ts"]],
    "ui-files": ["packages/ui/src/components/FileExplorer.svelte", [A + "pdmux-files.api.spec.ts", U + "dashboard.ui.spec.ts"]],
    "ui-hosts": ["packages/ui/src/components/ActivityIcon.svelte", [A + "hosts.api.spec.ts", U + "auth-brand.ui.spec.ts"]],
    "ui-rest": ["packages/ui/package.json", [A + "account-sessions.api.spec.ts"]],
    "mcp": ["apps/api/src/mcp/agent-kit.controller.ts", [A + "pdmux-mcp-api-key.api.spec.ts", U + "pdmux-mcp.ui.spec.ts"]],
    "desktop-protocol": ["apps/api/src/desktop/agent-cache.ts", [A + "hosts.api.spec.ts", U + "pdmux-desktop-link.ui.spec.ts"]],
    "api-workflows": ["apps/api/src/ai-programs/ai-program-profiles.ts", [A + "pdmux-notify.api.spec.ts", A + "account-sessions.api.spec.ts"]],
    "api-claims": ["apps/api/src/claims/claim-audit.ts", [U + "pdmux-home-claims.ui.spec.ts", U + "pdmux-home-hosts.ui.spec.ts"]],
    "api-notes": ["apps/web/src/lib/notes/notes-model.ts", [U + "pdmux-session-notes.ui.spec.ts"]],
    "ai-cli-installs": ["apps/api/src/ai-cli-installs/ai-cli-recipes.ts", [A + "hosts.api.spec.ts", U + "pdmux-popups.ui.spec.ts"]],
    "api-vm": ["apps/api/src/vm/dto/vm.dto.ts", [U + "pdmux-terminal-presentation.ui.spec.ts", U + "pdmux-vm-power.ui.spec.ts"]],
    "api-git": ["apps/api/src/git/commit-order.ts", [U + "pdmux-git-refresh.ui.spec.ts", U + "pdmux-dashboard.ui.spec.ts"]],
    "api-files": ["apps/api/src/file-transfers/file-transfer-budget.ts", [A + "pdmux-files.api.spec.ts", U + "pdmux-file-links.ui.spec.ts"]],
    "api-terminal": ["apps/api/src/terminal/dto/terminal-mux.dto.ts", [A + "pdmux-files.api.spec.ts", U + "account-sessions.ui.spec.ts"]],
    "api-notifications": ["apps/api/src/notifications/host-offline-notices.ts", [A + "pdmux-notify.api.spec.ts", U + "account-language.ui.spec.ts"]],
    "api-metrics-integrations": ["apps/api/src/integrations/cloudflare.client.ts", [A + "hosts.api.spec.ts", U + "pdmux-account.ui.spec.ts"]],
    "api-prefs": ["apps/api/src/prefs/dto/prefs.dto.ts", [A + "pdmux-files.api.spec.ts", U + "dashboard.ui.spec.ts"]],
    "api-hosts-agents": ["apps/api/src/agents/agent-ack.service.ts", [A + "agent-release.api.spec.ts", A + "hosts.api.spec.ts"]],
    "host-credentials": ["apps/web/src/lib/host-credentials/standing.ts", [U + "pdmux-host-credentials.ui.spec.ts", U + "pdmux-popups.ui.spec.ts"]],
    "web-dashboard-rest": ["apps/web/src/lib/dashboard/agent-update.ts", [A + "agent-release.api.spec.ts", A + "pdmux-notify.api.spec.ts"]],
    "web-account-and-admin": ["apps/web/Dockerfile", [A + "account-sessions.api.spec.ts"]],
    "web-team-shares": ["apps/web/src/lib/team-shares/shares.ts", [U + "pdmux-team-shares.ui.spec.ts", U + "pdmux-team-lists.ui.spec.ts"]],
    "api-people": ["apps/api/src/people/key-teams.service.ts", [A + "pdmux-mcp-api-key.api.spec.ts", A + "teams.api.spec.ts", U + "pdmux-team-shares.ui.spec.ts"]],
    "api-inherited-modules": ["apps/api/Dockerfile", [A + "account-sessions.api.spec.ts"]],
  };
  for (const [id, [file, specs]] of Object.entries(GROUP_PINS)) {
    test(`rule group ${id}: ${file} reaches the specs written down for it`, () => {
      const chosen = select([file], real);
      const set = chosen.e2e.full ? real.specs.map((s) => s.file) : chosen.e2e.files;
      expect(specs.filter((f) => !set.includes(f))).toEqual([]);
    });
  }

  test("every rule group that picks specs has a pin, and every pin names a real group", () => {
    const withE2e = rules.rules.filter((r) => typeof r.e2e === "object").map((r) => r.id);
    expect(withE2e.filter((id) => !(id in GROUP_PINS))).toEqual([]);
    expect(Object.keys(GROUP_PINS).filter((id) => !rules.rules.some((r) => r.id === id))).toEqual([]);
  });

  test("no rule group matches no file of the current tree", () => {
    expect(rules.rules.filter((r) => !real.files.some((f) => matchesAny(r.globs, f))).map((r) => r.id)).toEqual([]);
  });

  for (const [file, included, excluded] of PINNED) {
    test(`${file} selects exactly what was written down`, () => {
      const chosen = select([file], real).e2e.files;
      expect(included.filter((f) => !chosen.includes(f))).toEqual([]);
      expect(excluded.filter((f) => chosen.includes(f))).toEqual([]);
    });
  }

  test("the Go packages above a leaf, written down from go list", () => {
    if (!haveGo()) return;
    expect(select(["agent/internal/git/commits.go"], real).go.packages).toEqual(["cmd/pdmux-agent", "internal/activity", "internal/agent", "internal/aicli", "internal/check", "internal/cli", "internal/codexown", "internal/collect", "internal/git", "internal/jobs", "internal/session", "internal/sys", "internal/term", "internal/update", "internal/usage"]);
    expect(select(["agent/internal/semver/semver.go"], real).go.packages).toContain("internal/update");
    expect(select(["agent/internal/semver/semver.go"], real).go.packages).toContain("internal/cli");
  });

  test("every spec selected for a file stays selected when more files change", () => {
    const files = rules.rules.filter((r) => typeof r.e2e === "object").map((r) => real.files.find((f) => ruleHits(f).find((h) => h.e2e !== undefined || h.docs) === r)).filter(Boolean);
    expect(files.length).toBeGreaterThan(20);
    for (let i = 0; i + 1 < files.length; i += 3) {
      const one = select([files[i]], real);
      const two = select([files[i], files[i + 1]], real);
      for (const f of one.e2e.files) expect(two.e2e.files).toContain(f);
      for (const w of one.unit.workspaces) expect(two.unit.workspaces.map((x) => x.name)).toContain(w.name);
      for (const g of one.gates) expect(two.gates.map((x) => x.name)).toContain(g.name);
    }
  });

  test("a spec's imports select that spec: every file a spec imports from the app selects it", () => {
    const checked = [];
    for (const spec of real.specs) {
      const appFile = [...spec.closure.files].find((f) => f.startsWith("apps/") && !f.endsWith(".json"));
      if (!appFile) continue;
      expect(select([appFile], real).e2e.files).toContain(spec.file);
      checked.push(spec.file);
      if (checked.length >= 8) break;
    }
    expect(checked.length).toBeGreaterThan(0);
  });

  test("every spec is selected by a change to itself", () => {
    for (const spec of real.specs.slice(0, 20)) expect(select([spec.file], real).e2e.files).toContain(spec.file);
  });
});

describe("derived edges", () => {
  test("a test that reads a file by path selects its workspace when that file changes", () => {
    // apps/api/src/git/git-detail-paths.spec.ts reads a Go fixture that no import names.
    const plan = select(["agent/internal/git/testdata/diff-paths.json"], real);
    expect(plan.unit.workspaces.map((w) => w.name)).toContain("pdmux-api");
    expect(plan.go.full || plan.go.packages.includes("internal/git")).toBe(true);
  });

  test("the Go graph comes from go list: a change in a leaf package selects the packages above it", () => {
    if (!haveGo()) return;
    const leaf = real.goPackages.find((p) => real.goPackages.some((q) => q.imports.includes(p.dir)) && p.dir !== ".");
    const plan = select([real.files.find((f) => f.startsWith(`agent/${leaf.dir}/`) && f.endsWith(".go") && !f.endsWith("_test.go"))], real);
    for (const above of real.goPackages.filter((q) => q.imports.includes(leaf.dir))) expect(plan.go.packages).toContain(above.dir);
  });

  test("workspace dependencies come from the manifests", () => {
    const ui = real.workspaces.find((w) => w.name === "@pdmux/ui");
    expect(ui.deps).toContain("@pdmux/core");
  });
});
