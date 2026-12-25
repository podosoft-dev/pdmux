import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContext, loadContext, loadRules, ROOT, select } from "./affected-tests.mjs";
import { canRunIn, choose, clearLeftovers, distances, execStep, LONGEST_GATE, memoryFolder, NEAREST, runAll, WHOLE } from "./changed-checks.mjs";
import { YAML } from "bun";

const rules = loadRules();
const many = (count, make) => Object.fromEntries(Array.from({ length: count }, (_, at) => make(at)));
/** A small repository with the product's workspaces: `far` API tests reach the change through the core package only. */
const TREE = {
  "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"], scripts: { "test:tools": "bun test tools/a.test.mjs" } }),
  "apps/api/package.json": JSON.stringify({ name: "pdmux-api", scripts: { lint: "l", test: "bun test src" }, dependencies: { "@pdmux/core": "workspace:*" } }),
  "apps/api/src/hosts/hosts.ts": "export const hosts = 1;",
  "apps/api/src/hosts/list.ts": 'import { hosts } from "./hosts";',
  "apps/api/src/hosts/hosts.spec.ts": 'import { hosts } from "./hosts";',
  "apps/api/src/hosts/list.spec.ts": 'import "./list";',
  "apps/api/src/hosts/source.spec.ts": 'readFileSync(join(__dirname, "./hosts.ts"))',
  "apps/api/integration/upgrade.spec.ts": 'import "../src/hosts/hosts";',
  "apps/api/src/other/shared.ts": 'import "@pdmux/core";',
  // Three imports from a file of the core package.
  ...many(WHOLE, (at) => [`apps/api/src/other/o${at}.spec.ts`, 'import "./shared";']),
  "apps/web/package.json": JSON.stringify({ name: "pdmux-web", scripts: { lint: "l", test: "bunx --bun vitest run" }, dependencies: { "@pdmux/core": "workspace:*" } }),
  "apps/web/src/lib/a.ts": "",
  "apps/web/test/a.test.ts": 'import "$lib/a";',
  "packages/core/package.json": JSON.stringify({ name: "@pdmux/core", scripts: { lint: "l", test: "bunx --bun vitest run" } }),
  "packages/core/src/index.ts": 'export * from "./time";',
  "packages/core/src/time.ts": "",
  "packages/core/test/time.test.ts": 'import "../src/time";',
  "agent/go.mod": "module x",
  "agent/internal/git/git.go": "package git",
  "agent/internal/agent/run.go": "package agent",
  "agent/internal/agent/run_test.go": "func TestRun(t *testing.T) {}\nfunc TestRunTwice(t *testing.T) {}\nfunc helper(t *testing.T) {}",
  "agent/internal/agent/other_test.go": "func TestOther(t *testing.T) {}",
  "bun.lock": "",
  "docs/A.md": "",
};
const GO = [{ dir: "internal/git", imports: [] }, { dir: "internal/agent", imports: ["internal/git"] }];
const world = (goPackages = GO) => buildContext({ files: Object.keys(TREE), read: (path) => TREE[path] ?? null, goPackages, rules: structuredClone(rules) });
const chosen = (changed, goPackages) => {
  const ctx = world(goPackages);
  return choose(select(changed, ctx), ctx);
};
const names = ({ run }) => run.map((step) => step.name);
const command = ({ run }, name) => run.find((step) => step.name.startsWith(name))?.cmd.join(" ");
const made = [];
afterAll(() => { for (const folder of made) rmSync(folder, { recursive: true, force: true }); });
function folder() {
  const at = mkdtempSync(join(tmpdir(), "changed-checks-"));
  made.push(at);
  return at;
}
const script = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };

describe("what is chosen for a change", () => {
  test("[TC-PDCI-006] an API change: its lint, the test files that reach it, the nearest first, and the audit", () => {
    const { run, left } = chosen(["apps/api/src/hosts/hosts.ts"]);
    expect(names({ run })).toEqual(["generalization audit", "build packages", "lint pdmux-api", "lint the API's integration specs", `unit tests of pdmux-api, 3 of ${WHOLE + 3} files`, "tools tests"]);
    expect(command({ run }, "unit tests")).toBe("bun test --parallel=4 --timeout=20000 ./src/hosts/hosts.spec.ts ./src/hosts/source.spec.ts ./src/hosts/list.spec.ts");
    expect(run.find((step) => step.name.startsWith("unit tests")).cwd).toBe("apps/api");
    expect(left).toContain(`unit tests of pdmux-api: ${WHOLE} of ${WHOLE + 3} files: CI's "API unit tests"`);
  });

  test("[TC-PDCI-006] a package change: its own suite whole, and of a big dependent the nearest files, with the rest named", () => {
    const { run, left } = chosen(["packages/core/src/time.ts"]);
    expect(names({ run })).toEqual(expect.arrayContaining(["lint @pdmux/core", "lint pdmux-api", "lint pdmux-web", "unit tests of @pdmux/core", "unit tests of pdmux-web", `unit tests of pdmux-api, ${NEAREST} of ${WHOLE + 3} files`]));
    expect(left).toContain(`unit tests of pdmux-api: ${WHOLE + 3 - NEAREST} of ${WHOLE + 3} files, ${WHOLE - NEAREST} of which can reach the change: CI's "API unit tests"`);
  });

  test("[TC-PDCI-006] a slow test file runs when it changed itself and is left to CI otherwise", () => {
    const slow = "apps/api/src/hosts/list.spec.ts";
    const ctx = world();
    ctx.rules.slowTests = [slow];
    const unit = (changed) => command(choose(select([changed], ctx), ctx), "unit tests");
    expect(unit("apps/api/src/hosts/hosts.ts")).toBe("bun test --parallel=4 --timeout=20000 ./src/hosts/hosts.spec.ts ./src/hosts/source.spec.ts");
    expect(unit(slow)).toBe("bun test --parallel=4 --timeout=20000 ./src/hosts/list.spec.ts");
    for (const file of rules.slowTests) expect(existsSync(join(ROOT, file)), file).toBe(true);
  });

  test("[TC-PDCI-006] distances count imports, through a package too", () => {
    const far = distances(["packages/core/src/time.ts"], world());
    expect(far.get("packages/core/test/time.test.ts")).toBe(1);
    expect(far.get("apps/api/src/other/shared.ts")).toBe(2);
    expect(far.get("apps/api/src/other/o1.spec.ts")).toBe(3);
    expect(far.has("apps/api/src/hosts/hosts.spec.ts")).toBe(false);
  });

  test("[TC-PDCI-006] Go: the packages that import the change, and of the slow one only the tests of the changed files", () => {
    const git = chosen(["agent/internal/git/git.go"]);
    expect(command(git, "go build")).toBe("bash -c go build ./... && go vet ./internal/agent ./internal/git");
    expect(command(git, "go test")).toBe("bash -c go test -count=1 ./internal/git");
    expect(git.left).toContain(`go test ./internal/agent, which takes minutes: CI's "agent go suite"`);
    const agent = chosen(["agent/internal/agent/run.go"]);
    expect(command(agent, "go test ./internal/agent")).toBe("bash -c go test -count=1 -run '^(TestRun|TestRunTwice)$' ./internal/agent");
    expect(agent.left).toContain(`go test ./internal/agent, its other tests: CI's "agent go suite"`);
  });

  test("[TC-PDCI-006] documentation: the audit and the tools tests; a contract change: the generated files too", () => {
    expect(names(chosen(["docs/A.md"]))).toEqual(["generalization audit", "build packages", "tools tests"]);
    expect(names(chosen(["packages/protocol/src/index.ts"]))).toContain("generated artifacts");
  });

  test("[TC-PDCI-006] every gate says how long it takes and which CI job runs it, and that job has the step", () => {
    const { jobs } = YAML.parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
    for (const gate of rules.gates) {
      if (gate.ci === null) continue;
      expect(gate.seconds, gate.name).toBeGreaterThan(0);
      const job = Object.values(jobs).find((one) => one.name === gate.ci);
      expect(job, gate.ci).toBeDefined();
      if (job.name !== gate.name) expect(job.steps.map((step) => step.name), gate.name).toContain(gate.name);
    }
    expect(rules.gates.filter((gate) => gate.ci === null).map((gate) => gate.name)).toEqual(["ui geometry"]);
  });

  test("[TC-PDCI-006] the hook calls it from any folder and passes its exit code on", () => {
    for (const code of [0, 1]) {
      const at = folder();
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
      spawnSync("git", ["init", "-q", at], { env });
      mkdirSync(join(at, "tools"));
      mkdirSync(join(at, "deep"));
      script(join(at, "tools/preflight.sh"), `#!/bin/sh\necho "asked: $*"\nexit ${code}\n`);
      const ran = spawnSync(join(ROOT, ".githooks/pre-push"), ["origin", "url"], { cwd: join(at, "deep"), env, encoding: "utf8" });
      expect([ran.stdout.trim(), ran.status]).toEqual(["asked: --changed", code]);
    }
  });
});

describe("the API's tests near a change", () => {
  const many2 = NEAREST + 5;
  const tree = {
    ...TREE,
    "apps/api/src/near/hub.ts": 'import "../hosts/hosts";',
    // Two imports from hosts.ts, more of them than NEAREST.
    ...many(many2, (at) => [`apps/api/src/near/n${at}.spec.ts`, 'import "./hub";']),
    "apps/api/src/near/further.ts": 'import "./hub";',
    "apps/api/src/near/three.spec.ts": 'import "./further";',
  };
  const ran = (files, changed) => {
    const ctx = buildContext({ files: Object.keys(files), read: (path) => files[path] ?? null, goPackages: GO, rules: structuredClone(rules) });
    return choose(select(changed, ctx), ctx).run.find((step) => step.name.startsWith("unit tests of pdmux-api"));
  };

  test("[TC-PDCI-015] every one within two imports runs, more than the nearest forty, and divided over processes", () => {
    const step = ran(tree, ["apps/api/src/hosts/hosts.ts"]);
    expect(step.cmd.slice(0, 3)).toEqual(["bun", "test", "--parallel=4"]);
    expect(step.cmd.filter((arg) => arg.startsWith("./src/near/n")).length).toBe(many2);
    expect(step.cmd).not.toContain("./src/near/three.spec.ts");
  });

  test("[TC-PDCI-015] farther ones only fill up to the nearest forty", () => {
    const few = Object.fromEntries(Object.entries(tree).filter(([path]) => !/near\/n\d/.test(path)));
    expect(ran(few, ["apps/api/src/hosts/hosts.ts"]).cmd).toContain("./src/near/three.spec.ts");
  });
});

describe("where the API's tests keep their files", () => {
  test("[TC-PDCI-015] in a folder in memory that is gone afterwards, and in the usual one where there is no memory folder", async () => {
    const [root, memory] = [folder(), folder()];
    const where = async (at, step = {}) => {
      const file = join(root, "where");
      expect(await execStep({ cmd: ["bash", "-c", 'printf %s "$TMPDIR" > where; exit 3'], inMemory: true, ...step }, root, at)).toBe(3);
      return readFileSync(file, "utf8");
    };
    const used = await where(memory);
    expect(used.startsWith(join(memory, `pdmux-checks-${process.pid}-`))).toBe(true);
    expect(existsSync(used)).toBe(false);
    expect(await where(join(memory, "none"))).toBe(tmpdir());
    expect(await where(memory, { inMemory: false })).toBe(tmpdir());
    expect(chosen(["apps/api/src/hosts/hosts.ts"]).run.filter((step) => step.inMemory).map((step) => step.cwd)).toEqual(["apps/api"]);
  });
});

describe("a run that is killed", () => {
  const until = async (what) => {
    for (let tries = 0; tries < 200 && !what(); tries += 1) await Bun.sleep(25);
    return what();
  };
  const runs = (pid) => {
    try {
      process.kill(pid, 0);
      // One that has ended and that nobody has asked about yet is still listed.
      return !/^State:\s+Z/m.test(existsSync(`/proc/${pid}/status`) ? readFileSync(`/proc/${pid}/status`, "utf8") : "");
    } catch {
      return false;
    }
  };

  test.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]])("[TC-PDCI-019] %s ends the step with all it started, and its folder goes", async (signal, code) => {
    const [root, memory] = [folder(), folder()];
    const step = { cmd: ["bash", "-c", 'sleep 60 & echo "$$ $!" > pids.part; mv pids.part pids; wait'], inMemory: true };
    const parent = Bun.spawn(["bun", "-e", `const { execStep } = await import(${JSON.stringify(join(ROOT, "tools/changed-checks.mjs"))}); await execStep(${JSON.stringify(step)}, ${JSON.stringify(root)}, ${JSON.stringify(memory)}); console.log("went on");`], { stdout: "pipe" });
    expect(await until(() => existsSync(join(root, "pids")))).toBe(true);
    const pids = readFileSync(join(root, "pids"), "utf8").trim().split(" ").map(Number);
    expect(readdirSync(memory)).toHaveLength(1);
    parent.kill(signal);
    expect(await parent.exited).toBe(code);
    expect(await new Response(parent.stdout).text()).toBe("");
    expect(await until(() => !pids.some(runs))).toBe(true);
    expect(readdirSync(memory)).toEqual([]);
  }, 20_000);

  test("[TC-PDCI-019] what a killed run could not remove goes at the next start, and nothing else does", () => {
    const memory = folder();
    const dead = spawnSync("true").pid;
    const stay = [`pdmux-checks-${process.pid}-abc`, `pdmux-checks-${dead}`, `other-${dead}-abc`, "pdmux-checks-x-abc"];
    for (const name of [`pdmux-checks-${dead}-abc`, ...stay]) mkdirSync(join(memory, name, "deep"), { recursive: true });
    writeFileSync(join(memory, `pdmux-checks-${dead}-file`), "");
    clearLeftovers(memory, process.getuid() + 1);
    expect(readdirSync(memory)).toHaveLength(6);
    clearLeftovers(memory);
    expect(readdirSync(memory).sort()).toEqual([...stay, `pdmux-checks-${dead}-file`].sort());
    clearLeftovers(join(memory, "none"));
  });

  test("[TC-PDCI-019] the disk is used where memory has no room or runs no file, and nothing is left there", () => {
    const memory = folder();
    expect(canRunIn(memory)).toBe(true);
    expect(memoryFolder(memory, { room: Number.MAX_SAFE_INTEGER })).toBeUndefined();
    expect(memoryFolder(memory, { canRun: () => false })).toBeUndefined();
    expect(readdirSync(memory)).toEqual([]);
    // A mount that runs nothing, where this machine has one that anybody may write to.
    const [, sealed] = (existsSync("/proc/mounts") ? readFileSync("/proc/mounts", "utf8") : "").split("\n").map((line) => line.split(" ")).find(([, at, , how]) => at === "/run/lock" && how.split(",").includes("noexec")) ?? [];
    if (sealed) {
      expect(memoryFolder(sealed, { room: 0 })).toBeUndefined();
      expect(readdirSync(sealed).filter((name) => name.startsWith(`pdmux-checks-${process.pid}-`))).toEqual([]);
    }
  });

  test("[TC-PDCI-019] a slow test that an import leads to is named when it is left out", () => {
    const slow = "apps/api/src/hosts/list.spec.ts";
    const ctx = world();
    ctx.rules.slowTests = [slow];
    const line = (changed) => choose(select([changed], ctx), ctx).left.find((one) => one.startsWith("slow tests"));
    expect(line("apps/api/src/hosts/hosts.ts")).toBe(`slow tests that reach the change or walk the tree, ${slow}: CI's "API unit tests"`);
    expect(line(slow)).toBeUndefined();
  });
});

describe("tests that walk the tree", () => {
  // The real tree of this repository, so that a test which finds its files by walking is really found.
  const real = loadContext();
  // `deleted: []`: the component that failed CI is one the change adds.
  const checks = (changed) => choose(select([changed], real, { deleted: [] }), real);
  const files = (plan, workspace) => plan.run.find((step) => step.name.startsWith(`unit tests of ${workspace},`))?.cmd ?? [];
  const component = "apps/web/src/lib/settings/key-permissions.svelte";

  test("[TC-PDCI-011] they run for a change in what they walk, though they import nothing of it", () => {
    const engine = "apps/api/src/workflows/cli-output.ts";
    expect(existsSync(join(ROOT, engine)), engine).toBe(true);
    expect(files(checks(component), "pdmux-web")).toContain("test/select-names.test.ts");
    // The web test that reads the API's sources, with no web file changed.
    expect(files(checks(engine), "pdmux-web")).toContain("test/workflow-engine-keys.test.ts");
    expect(files(checks(engine), "pdmux-api")).toContain("./src/common/audit-text-guard.spec.ts");
    // And for an API spec, from a change outside the API.
    expect(files(checks(component), "pdmux-api")).toContain("./src/common/outside-text-guard.spec.ts");
  });

  test("[TC-PDCI-011] a slow one is left to CI by name, unless it changed itself", () => {
    const slow = "apps/api/src/workflows/workflow-engine.spec.ts";
    const other = checks(component);
    expect(files(other, "pdmux-api")).not.toContain("./src/workflows/workflow-engine.spec.ts");
    expect(other.left.find((line) => line.startsWith("slow tests that reach the change or walk the tree"))).toContain(slow);
    expect(files(checks(slow), "pdmux-api")).toContain("./src/workflows/workflow-engine.spec.ts");
  });
});

describe("what is not run is said", () => {
  test("[TC-PDCI-007] a category widened to everything is left to CI by name, with the file that did it", () => {
    const { run, left } = chosen(["bun.lock"]);
    expect(names({ run }).filter((name) => /^(unit|go|web|release|migration|database|redis)/.test(name))).toEqual([]);
    expect(names({ run })).toEqual(expect.arrayContaining(["generalization audit", "lint pdmux-api", "lint pdmux-web", "lint @pdmux/core", "generated artifacts"]));
    expect(left).toContain(`the unit tests of every workspace, because of bun.lock, other than the ones that walk the tree: CI's "API unit tests" and "lint and unit tests"`);
    expect(left.some((line) => line.startsWith("the gates of preflight") && line.includes("because of bun.lock"))).toBe(true);
    // One that no CI job runs is named by itself, or the line above would credit CI with it.
    expect(left.find((line) => line.startsWith("ui geometry"))).toContain("CI does not run it either");
    expect(chosen(["agent/go.mod"]).left).toContain(`the whole Go suite, because of agent/go.mod: CI's "agent go suite"`);
  });

  test("[TC-PDCI-007] a long gate is left to its CI job, and one CI does not run says so", () => {
    const plan = { changed: ["x"], unmapped: [], full: {}, lint: [], unit: { workspaces: [] }, go: { packages: [] }, e2e: { files: [] }, gates: rules.gates.map(({ name, command: line, needs = [] }) => ({ name, command: line, needs })) };
    const { run, left } = choose(plan, world());
    for (const gate of rules.gates) expect([gate.name, names({ run }).includes(gate.name)]).toEqual([gate.name, gate.ci !== null && gate.seconds <= LONGEST_GATE]);
    expect(left).toContain(`migration upgrade compatibility: CI's "migrations and recovery"`);
    expect(left.find((line) => line.startsWith("ui geometry"))).toContain("CI does not run it either");
    expect(names({ run }).indexOf("build apps")).toBeLessThan(names({ run }).indexOf("web production smoke"));
  });

  test("[TC-PDCI-007] without a Go toolchain it says that nothing of the agent was checked", () => {
    const { run, left } = chosen(["agent/internal/git/git.go"], null);
    expect(names({ run }).filter((name) => /^(go |tools tests)/.test(name))).toEqual([]);
    expect(left.some((line) => line.includes("there is no Go toolchain here"))).toBe(true);
    expect(left.some((line) => line.startsWith("the tools tests, which need Go"))).toBe(true);
  });

  test("[TC-PDCI-007] a pass counts what ran, lists what did not, and never claims to be everything", async () => {
    const said = [];
    expect(await runAll({ run: [{ name: "a" }, { name: "agent version bump", version: true }], left: ["b: CI"] }, { say: (line) => said.push(line), exec: () => 0, version: () => false })).toBe(0);
    const text = said.join("\n");
    expect(text).toContain("Not run here:\n  - b: CI\n  - agent version bump: the version is not raised yet");
    expect(text).toContain("1 chosen check passed. That is not all of them");
    expect(text).toContain("NOT RAISED - agent version bump");
    expect(text).not.toContain("ok - agent version bump");
  });

  test("[TC-PDCI-007] when the choice fails, the check fails and says that nothing was checked", () => {
    for (const args of [["--base", "no-such-revision"], ["--bse", "HEAD"]]) {
      const ran = spawnSync(join(ROOT, "tools/preflight.sh"), ["--changed", ...args], { encoding: "utf8" });
      expect(ran.status).toBe(2);
      expect(ran.stderr).toContain("nothing was checked");
      expect(ran.stdout).not.toContain("passed");
    }
  });
});

describe("a failure stops the push", () => {
  const steps = [{ name: "a" }, { name: "build packages", first: true }, { name: "b" }, { name: "c" }];
  const outcome = async (bad) => {
    const ran = [];
    const said = [];
    const code = await runAll({ run: steps, left: [] }, { say: (line) => said.push(line), exec: ({ name }) => { ran.push(name); return bad.includes(name) ? 1 : 0; }, version: () => true });
    return { code, ran, last: said.at(-1).trim() };
  };
  test("[TC-PDCI-008] any one failed check is the exit code, and the others still run", async () => {
    expect(await outcome([])).toMatchObject({ code: 0, ran: ["a", "build packages", "b", "c"] });
    for (const name of ["a", "b", "c"]) expect(await outcome([name])).toEqual({ code: 1, ran: ["a", "build packages", "b", "c"], last: `✗ failed: ${name}` });
    expect(await outcome(["build packages"])).toEqual({ code: 1, ran: ["a", "build packages"], last: "✗ failed: build packages" });
  });
  test("[TC-PDCI-008] a command that never started is a failure", async () => {
    expect(await execStep({ cmd: [join(folder(), "none")] }, folder())).toBe(null);
    expect(await runAll({ run: [{ name: "a" }], left: [] }, { say: () => {}, exec: () => null, version: () => true })).toBe(1);
  });
});

describe("the whole preflight", () => {
  test("[TC-PDCI-009] without an argument it still runs every step, and --quick leaves out Go alone", () => {
    const ran = (...args) => {
      const at = folder();
      for (const name of ["tools", "bin", "agent"]) mkdirSync(join(at, name));
      copyFileSync(join(ROOT, "tools/preflight.sh"), join(at, "tools/preflight.sh"));
      const log = join(at, "log");
      for (const name of ["bun", "bunx", "go"]) script(join(at, "bin", name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
      script(join(at, "bin/git"), "#!/bin/sh\nexit 1\n");
      script(join(at, "tools/vet-agent-targets.sh"), `#!/bin/sh\necho vet-agent-targets >> "${log}"\n`);
      const { status } = spawnSync("bash", [join(at, "tools/preflight.sh"), ...args], { encoding: "utf8", env: { ...process.env, PATH: `${join(at, "bin")}:/usr/bin:/bin` } });
      expect(status).toBe(0);
      return readFileSync(log, "utf8").trim().split("\n");
    };
    const quick = [
      ...["desktop-protocol", "protocol", "core", "ui", "mcp"].map((name) => `bun run --filter @pdmux/${name} build`),
      "bun run --filter pdmux-api build",
      "bun run --filter pdmux-web build",
      "bun run test:web-build",
      "bun run --workspaces --if-present lint",
      "bunx --bun tsc -p apps/api/integration/tsconfig.json",
      "bun run --workspaces --if-present test",
      "bun run test:release-workflow",
      "bun run test:migrations",
      "bun run test:database-recovery",
      "bun run test:redis-recovery",
      "bun run --cwd packages/protocol schema:check",
      "bun run --cwd packages/protocol expect:check",
      "bun tools/build-file-icons.mjs --check",
      "bun run audit:generic",
      "bun run test:tools",
    ];
    expect(ran("--quick")).toEqual(quick);
    expect(ran()).toEqual([...quick, "go build ./...", "go vet ./...", "go test -count=1 ./...", "vet-agent-targets"]);
  });
});
