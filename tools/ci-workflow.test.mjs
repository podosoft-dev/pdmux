import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { YAML } from "bun";
import { alreadyTested, APART, APPLE, BESIDE, UNTESTED, verdict, WORKFLOW } from "./ci-parts.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const { jobs, permissions } = YAML.parse(read(WORKFLOW));
const parts = Object.keys(jobs).filter((name) => !Object.hasOwn(APART, name));
const runs = (job) => (jobs[job].steps ?? []).map((step) => step.run ?? "").join("\n");
const UNLESS_TESTED = "${{ !cancelled() && needs.already-tested.outputs.skip != 'true' }}";

const made = [];
afterAll(() => { for (const folder of made) rmSync(folder, { recursive: true, force: true }); });

describe("CI runs every unit test file once", () => {
  test("[TC-PDCI-001] every workspace with tests is run by one job, and no job names the workspaces", () => {
    const testing = Object.keys(jobs).flatMap((job) => (jobs[job].steps ?? []).filter((step) => step.name === "unit tests").map((step) => [job, step.run]));
    expect(testing).toEqual([
      ["api-tests", "bun run --cwd apps/api test --shard=${{ matrix.shard }}/${{ strategy.job-total }}"],
      ["workspaces", "bun run --filter '!pdmux-api' test"],
    ]);
    expect(JSON.parse(read("apps/api/package.json"))).toMatchObject({ name: "pdmux-api", scripts: { test: "bun test src" } });
    // The other half of the filter: what bun runs for it, over workspaces that only say their name.
    const at = mkdtempSync(join(tmpdir(), "ci-filter-"));
    made.push(at);
    const globs = JSON.parse(read("package.json")).workspaces;
    const folders = globs.flatMap((glob) => (glob.endsWith("/*") ? readdirSync(join(ROOT, glob.slice(0, -2))).map((name) => `${glob.slice(0, -2)}/${name}`) : [glob]));
    const expected = [];
    writeFileSync(join(at, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: globs }));
    for (const folder of folders) {
      let own;
      try { own = JSON.parse(read(`${folder}/package.json`)); } catch { continue; }
      mkdirSync(join(at, folder), { recursive: true });
      writeFileSync(join(at, folder, "package.json"), JSON.stringify({ name: own.name, scripts: own.scripts?.test ? { test: `echo ran ${own.name}` } : {} }));
      if (own.scripts?.test && own.name !== "pdmux-api") expected.push(own.name);
    }
    expect(expected.length).toBeGreaterThan(5);
    const said = spawnSync("bash", ["-c", testing[1][1]], { cwd: at, encoding: "utf8" });
    expect(said.status).toBe(0);
    expect([...said.stdout.matchAll(/: ran (\S+)$/gm)].map((match) => match[1]).sort()).toEqual(expected.sort());
  }, 30_000);

  test("[TC-PDCI-001] the API's shards hold every test file, each in one of them", () => {
    // `strategy.job-total` is the length of the list only while the list is the whole matrix.
    expect(Object.keys(jobs["api-tests"].strategy.matrix)).toEqual(["shard"]);
    const { shard } = jobs["api-tests"].strategy.matrix;
    expect(shard).toEqual(shard.map((_, at) => at + 1));
    expect(shard.length).toBeGreaterThan(1);
    // The real file names over tests of one line, so that bun itself says which file it gives to which shard.
    const files = readdirSync(join(ROOT, "apps/api/src"), { recursive: true }).map((file) => `src/${file.replaceAll("\\", "/")}`).filter((file) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(file));
    expect(files.length).toBeGreaterThan(500);
    const at = mkdtempSync(join(tmpdir(), "ci-shards-"));
    made.push(at);
    for (const file of files) {
      mkdirSync(dirname(join(at, file)), { recursive: true });
      writeFileSync(join(at, file), `import { test } from "bun:test"; test("x", () => console.log("ran ${file}"));`);
    }
    const ran = shard.flatMap((which) => {
      const { status, stdout } = spawnSync("bun", ["test", "src", `--shard=${which}/${shard.length}`], { cwd: at, encoding: "utf8" });
      expect(status).toBe(0);
      return [...stdout.matchAll(/^ran (\S+)$/gm)].map((match) => match[1]);
    });
    expect(ran.sort()).toEqual(files.sort());
  }, 60_000);
});

describe("CI runs the whole Go suite", () => {
  test("[TC-PDCI-004] build, vet and every package's tests, as preflight does, and verify waits for it", () => {
    const step = jobs["agent-tests"].steps.find((one) => one.name === "agent go suite");
    expect(step).toEqual({ name: "agent go suite", "working-directory": "agent", run: "go build ./... && go vet ./... && go test -count=1 ./..." });
    expect(read("tools/preflight.sh")).toContain("cd agent && go build ./... && go vet ./... && go test -count=1 ./...");
    expect(jobs.verify.needs).toContain("agent-tests");
  });
});

describe("the verdict", () => {
  const green = Object.fromEntries([...parts.map((name) => [name, { result: "success", outputs: {} }]), ["already-tested", { result: "skipped", outputs: {} }]]);
  const names = Object.keys(jobs);
  const skippedOnMain = Object.fromEntries([...parts.map((name) => [name, { result: "skipped", outputs: {} }]), ["already-tested", { result: "success", outputs: { skip: "true" } }]]);

  test("[TC-PDCI-003] every job is a part of verify or on the short list of those that are not", () => {
    expect(jobs.verify.name).toBeUndefined();
    expect(jobs.verify.if).toBe("always()");
    expect([...jobs.verify.needs].sort()).toEqual([...parts, "already-tested"].sort());
    expect(Object.keys(APART).filter((name) => !names.includes(name))).toEqual([]);
    expect(Object.keys(APART)).toHaveLength(6);
    expect(jobs["agent-version"].name).toBe("agent version bump");
    expect(jobs["agent-binaries"].name).toBe("agent binaries");
    // A job or a step that may fail reads as a success in `needs`.
    for (const name of [...parts, "verify"]) expect(JSON.stringify(jobs[name]), name).not.toContain("continue-on-error");
    const step = jobs.verify.steps.find((one) => one.name === "every part succeeded");
    expect(step).toEqual({ name: "every part succeeded", env: { NEEDS: "${{ toJSON(needs) }}" }, run: "bun tools/ci-parts.mjs verdict" });
  });

  test("[TC-PDCI-003] passes when every part passed", () => {
    expect(verdict({ needs: green, jobs: names, event: "pull_request" })).toEqual([]);
    expect(verdict({ needs: green, jobs: names, event: "push" })).toEqual([]);
  });

  test.each(["failure", "cancelled", "skipped", undefined])("[TC-PDCI-003] fails for any one part that ended as %s", (result) => {
    for (const part of parts) {
      const needs = { ...green, [part]: { result, outputs: {} } };
      if (result === undefined) delete needs[part];
      for (const event of ["pull_request", "push"]) expect(verdict({ needs, jobs: names, event })).toEqual([`${part}: ${result ?? "not in the needs of verify"}`]);
    }
  });

  test("[TC-PDCI-003] a skipped part passes only where the rule for main skipped it", () => {
    expect(verdict({ needs: skippedOnMain, jobs: names, event: "push" })).toEqual([]);
    expect(verdict({ needs: skippedOnMain, jobs: names, event: "pull_request" })).toHaveLength(parts.length);
    for (const decision of [undefined, { result: "failure", outputs: { skip: "true" } }, { result: "success", outputs: { skip: "false" } }, { result: "success", outputs: {} }]) {
      expect(verdict({ needs: { ...skippedOnMain, "already-tested": decision }, jobs: names, event: "push" })).toHaveLength(parts.length);
    }
    expect(verdict({ needs: { ...skippedOnMain, database: { result: "failure" } }, jobs: names, event: "push" })).toEqual(["database: failure"]);
  });

  test("[TC-PDCI-003] the command ends with that verdict", () => {
    const run = (needs) => spawnSync("bun", [join(ROOT, "tools/ci-parts.mjs"), "verdict"], { encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", NEEDS: JSON.stringify(needs) } });
    expect(run(green).status).toBe(0);
    const red = run({ ...green, "agent-tests": { result: "cancelled" } });
    expect(red.status).toBe(1);
    expect(red.stdout).toContain("agent-tests: cancelled");
    expect(run({}).status).toBe(1);
  });
});

describe("a push to main does not repeat what the pull request's run did", () => {
  const sha = "a".repeat(40);
  const before = "b".repeat(40);
  const tree = "c".repeat(40);
  const push = { event: "push", ref: "refs/heads/main", sha, before, forced: "false" };
  const passed = { id: 7, event: "pull_request", head_sha: sha, path: WORKFLOW, status: "completed", conclusion: "success" };
  const record = { name: `tested-tree-${tree}`, expired: false };
  function outside({ runs: listed = [passed], artifacts = [record], changed = ["apps/web/src/a.ts"], head = sha, asked = [], broken = "", latest = [], attempts = latest, total } = {}) {
    return {
      asked,
      git: (...args) => {
        if (args[0] === broken) throw new Error(`git ${broken}`);
        if (args[0] === "diff") return changed.join("\n");
        if (args[0] === "rev-parse") return args[1] === "HEAD" ? head : tree;
        return "";
      },
      api: async (path) => {
        asked.push(path);
        if (path.includes(broken || " ")) throw new Error("GitHub answered 502");
        if (path.includes("/artifacts")) return { total_count: artifacts.length, artifacts };
        if (path.includes("/jobs?")) {
          const list = path.includes("filter=all") ? attempts : latest;
          return { total_count: total ?? list.length, jobs: list };
        }
        return { total_count: listed.length, workflow_runs: listed };
      },
    };
  }

  test("[TC-PDCI-005] skips when a pull request run passed on this commit and tree", async () => {
    const io = outside();
    expect(await alreadyTested(push, io)).toEqual({ skip: true, why: "run 7 passed on this commit and tree" });
    expect(io.asked[0]).toContain(`event=pull_request&head_sha=${sha}`);
    expect((await alreadyTested(push, outside({ runs: [{ ...passed, id: 6, conclusion: "failure" }, passed] }))).skip).toBe(true);
  });

  test.each([
    ["no run was found", {}, { runs: [] }],
    ["the run failed", {}, { runs: [{ ...passed, conclusion: "failure" }] }],
    ["the run has not ended", {}, { runs: [{ ...passed, status: "in_progress", conclusion: null }] }],
    ["the run was for a push", {}, { runs: [{ ...passed, event: "push" }] }],
    ["the run was for another commit", {}, { runs: [{ ...passed, head_sha: before }] }],
    ["the run was another workflow's", {}, { runs: [{ ...passed, path: ".github/workflows/readiness.yml" }] }],
    ["the run tested another tree", {}, { artifacts: [{ name: `tested-tree-${before}`, expired: false }] }],
    ["the run's record is gone", {}, { artifacts: [] }],
    ["the run's record has expired", {}, { artifacts: [{ ...record, expired: true }] }],
    ["the list of runs cannot be read", {}, { broken: "workflows" }],
    ["the run's record cannot be read", {}, { broken: "artifacts" }],
    ["the commit before cannot be fetched", {}, { broken: "fetch" }],
    ["the checkout is another commit", {}, { head: before }],
    ["the push changed what main's caches are made from", {}, { changed: ["docs/CI.md", "bun.lock"] }],
    ["the push changed this workflow", {}, { changed: [WORKFLOW] }],
    ["the push changed what decides this", {}, { changed: ["tools/ci-parts.mjs"] }],
    ["the push was forced", { forced: "true" }, {}],
    ["the branch is new", { before: "0".repeat(40) }, {}],
    ["it is another branch", { ref: "refs/heads/next" }, {}],
    ["it is a pull request", { event: "pull_request" }, {}],
  ])("[TC-PDCI-005] runs everything when %s", async (_, given, world) => {
    expect((await alreadyTested({ ...push, ...given }, outside(world))).skip).toBe(false);
  });

  test("[TC-PDCI-005] the workflow asks before each part and runs it on any other answer", () => {
    for (const name of parts) expect([name, jobs[name].if, [jobs[name].needs].flat()]).toEqual([name, UNLESS_TESTED, ["already-tested"]]);
    const decide = jobs["already-tested"];
    expect(decide.if).toBe("github.event_name == 'push'");
    expect(decide.outputs).toEqual({ skip: "${{ steps.decide.outputs.skip }}" });
    expect(decide.steps.find((step) => step.id === "decide").run).toBe("bun tools/ci-parts.mjs already-tested");
    expect(permissions).toEqual({ contents: "read" });
    expect(decide.permissions).toEqual({ contents: "read", actions: "read" });
    expect(Object.keys(jobs).filter((name) => jobs[name].permissions?.actions)).toEqual(["already-tested"]);
  });

  test("[TC-PDCI-005] verify leaves the record it is compared with, after its verdict and for a pull request only", () => {
    const { steps } = jobs.verify;
    const at = steps.findIndex((step) => step.id === "tree");
    expect(at).toBeGreaterThan(steps.findIndex((step) => step.name === "every part succeeded"));
    const left = (step, event, pullRequest) => new Function("github", `return (${step.if});`)({ event_name: event, event: { pull_request: pullRequest } });
    for (const step of steps.slice(at)) {
      expect(left(step, "pull_request", { draft: false, base: { ref: "main" } })).toBe(true);
      expect(left(step, "pull_request", { draft: true, base: { ref: "main" } })).toBe(false);
      expect(left(step, "push", { base: {} })).toBe(false);
    }
    expect(steps[at].run).toContain("git rev-parse 'HEAD^{tree}'");
    expect(steps[at + 1].with.name).toBe("tested-tree-${{ steps.tree.outputs.tree }}");
  });
});

describe("a pull request into another branch", () => {
  test("[TC-PDCI-016] leaves no record, so main skips nothing on its word", () => {
    const recording = jobs.verify.steps.filter((step) => step.id === "tree" || step.uses?.startsWith("actions/upload-artifact"));
    expect(recording).toHaveLength(2);
    for (const step of recording) {
      const records = (ref) => new Function("github", `return (${step.if});`)({ event_name: "pull_request", event: { pull_request: { draft: false, base: { ref } } } });
      expect([records("main"), records("feat/below"), records("main-2")]).toEqual([true, false, false]);
    }
  });
});

describe("a pull request whose Apple Silicon job no machine took", () => {
  const sha = "a".repeat(40);
  const push = { event: "push", ref: "refs/heads/main", sha, before: "b".repeat(40), forced: "false" };
  const tree = "c".repeat(40);
  // The jobs of run 51627718015 (2026-12-24), as GitHub listed them: https://github.com/podosoft-dev/pdmux/actions/runs/51627718015
  const ran = (name) => ({ name, status: "completed", conclusion: "success", runner_name: "GitHub Actions 1000009503", steps: [{ name: "Set up job", status: "completed", conclusion: "success", number: 1 }] });
  const waited = { name: APPLE, status: "completed", conclusion: "cancelled", runner_name: "", steps: [] };
  const decision = { name: "already tested", status: "completed", conclusion: "skipped", runner_name: null, steps: [] };
  const green = ["agent version bump", "native-inputs", "lint and unit tests", "migrations and recovery", "API unit tests (1)", "agent go suite", "component screens (1)", "agent binaries", "app builds and repository checks", "native-terminal / Native terminal (windows-2025)", "native-terminal / Native terminal (ubuntu-24.04)", "verify"].map(ran);
  const run = { id: 51627718015, event: "pull_request", head_sha: sha, path: WORKFLOW, status: "completed", conclusion: "cancelled", run_attempt: 1 };
  const queued = { ...waited, status: "queued", conclusion: null };
  const whole = [...green, decision, waited];
  const without = (name) => whole.filter((job) => job.name !== name);
  const instead = (job) => [...without(job.name), job];
  function outside({ runs: listed = [run], latest = whole, attempts = latest, total, artifacts = [{ name: `tested-tree-${tree}`, expired: false }] } = {}) {
    return {
      git: (...args) => (args[0] === "diff" ? "apps/web/src/a.ts" : args[0] !== "rev-parse" ? "" : args[1] === "HEAD" ? sha : tree),
      api: async (path) => {
        if (path.includes("/artifacts")) return { total_count: artifacts.length, artifacts };
        if (!path.includes("/jobs?")) return { total_count: listed.length, workflow_runs: listed };
        const list = path.includes("filter=all") ? attempts : latest;
        if (!list) throw new Error("GitHub answered 502");
        return { total_count: total ?? list.length, jobs: list };
      },
    };
  }

  test("[TC-PDCI-017] main does not wait for one again, cancelled or still queued, and says that it was not tested", async () => {
    expect(await alreadyTested(push, outside())).toEqual({ skip: true, untested: true, why: `run ${run.id} passed on this commit and tree but for the Apple Silicon job` });
    expect(await alreadyTested(push, outside({ runs: [{ ...run, status: "queued", conclusion: null }], latest: instead(queued) }))).toMatchObject({ skip: true, untested: true });
    // Twice without a machine: the list of all attempts has every job twice.
    expect(await alreadyTested(push, outside({ latest: instead(queued), attempts: [...whole, ...instead(queued)] }))).toMatchObject({ skip: true, untested: true });
    // A run that passed whole needs no warning.
    expect((await alreadyTested(push, outside({ runs: [run, { ...run, id: 8, conclusion: "success" }] }))).untested).toBeUndefined();
  });

  const step = [{ name: "Set up job", status: "completed", conclusion: "success", number: 1 }];
  test.each([
    ["the job ran a step and was cancelled", { latest: instead({ ...waited, steps: step }) }],
    ["the job failed", { latest: instead({ ...waited, conclusion: "failure", steps: step }) }],
    ["a machine has just taken the job", { latest: instead({ ...waited, status: "in_progress", conclusion: null }) }],
    ["the job ran a step in an earlier attempt", { attempts: [...instead({ ...waited, conclusion: "failure", steps: step }), ...whole] }],
    ["the job was skipped", { latest: instead({ ...waited, conclusion: "skipped" }) }],
    ["the job is not listed", { latest: without(APPLE) }],
    ["the job's steps cannot be read", { latest: instead({ ...waited, steps: undefined }) }],
    ["no jobs can be read", { latest: null }],
    ["the list of jobs is cut off", { total: 200 }],
    ["there is no record of the tree", { artifacts: [] }],
    ["the record has expired", { artifacts: [{ name: `tested-tree-${tree}`, expired: true }] }],
    ["the run was another workflow's", { runs: [{ ...run, path: ".github/workflows/readiness.yml" }] }],
    ["another job failed", { latest: instead({ ...ran("lint and unit tests"), conclusion: "failure" }) }],
    ["another job was cancelled", { latest: instead({ ...ran("agent go suite"), conclusion: "cancelled", steps: [] }) }],
    ["another job still runs", { latest: instead({ ...ran("agent binaries"), status: "in_progress", conclusion: null }) }],
    ["the agent jobs were skipped", { latest: instead({ ...ran("agent binaries"), conclusion: "skipped", steps: [] }) }],
    ["another machine did not come either", { latest: instead({ ...waited, name: "native-terminal / Native terminal (windows-2025)" }) }],
    ...BESIDE.map((name) => [`there is no job ${name}`, { latest: without(name) }]),
  ])("[TC-PDCI-017] main runs everything when %s", async (_, world) => {
    expect((await alreadyTested(push, outside(world))).skip).toBe(false);
  });

  test("[TC-PDCI-017] a step of the job in any other run of the commit counts too", async () => {
    const io = outside({ runs: [run, { ...run, id: 9 }] });
    const { api } = io;
    io.api = async (path) => (path.includes("runs/9/jobs") ? { total_count: 1, jobs: [{ ...waited, conclusion: "failure", steps: step }] } : api(path));
    expect((await alreadyTested(push, io)).skip).toBe(false);
  });

  test("[TC-PDCI-017] the names it goes by are the workflow's, and every release tests Apple Silicon", () => {
    const native = YAML.parse(read(".github/workflows/native-terminal.yml")).jobs["native-terminal"];
    expect(native.name).toBe("Native terminal (${{ matrix.runner }})");
    const names = native.strategy.matrix.runner.map((runner) => `native-terminal / Native terminal (${runner})`);
    const named = Object.entries(jobs).map(([id, job]) => job.name ?? id);
    expect([APPLE, ...BESIDE].filter((name) => name.startsWith("native-terminal")).sort()).toEqual(names.sort());
    for (const name of BESIDE.filter((one) => !one.startsWith("native-terminal"))) expect(named).toContain(name);
    expect(read(".github/workflows/release.yml")).toContain("uses: ./.github/workflows/desktop.yml");
    expect(read(".github/workflows/desktop.yml")).toContain("uses: ./.github/workflows/native-terminal.yml");
  });

  test("[TC-PDCI-017] the command warns on the run and in its summary", async () => {
    const at = mkdtempSync(join(tmpdir(), "ci-untested-"));
    made.push(at);
    // A real push of one commit, asked of a server that answers as GitHub does.
    const bare = join(at, "origin");
    const clone = join(at, "clone");
    const git = (cwd, ...args) => {
      const done = spawnSync("git", ["-c", "user.name=n", "-c", "user.email=n@x", "-C", cwd, ...args], { encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });
      expect([args[0], done.status, done.stderr]).toEqual([args[0], 0, expect.anything()]);
      return done.stdout.trim();
    };
    git(at, "init", "-q", "--bare", "-b", "main", bare);
    git(at, "clone", "-q", bare, clone);
    mkdirSync(join(clone, "tools"));
    writeFileSync(join(clone, "tools/ci-parts.mjs"), read("tools/ci-parts.mjs"));
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "one");
    const before = git(clone, "rev-parse", "HEAD");
    writeFileSync(join(clone, "a.md"), "a");
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "two");
    git(clone, "push", "-q", "origin", "HEAD:main");
    const head = git(clone, "rev-parse", "HEAD");
    const name = `tested-tree-${git(clone, "rev-parse", "HEAD^{tree}")}`;
    const server = Bun.serve({
      port: 0,
      fetch: ({ url }) =>
        Response.json(url.includes("/artifacts") ? { total_count: 1, artifacts: [{ name, expired: false }] } : url.includes("/jobs?") ? { total_count: whole.length, jobs: whole } : { total_count: 1, workflow_runs: [{ ...run, head_sha: head }] }),
    });
    try {
      const child = Bun.spawn(["bun", join(clone, "tools/ci-parts.mjs"), "already-tested"], {
        stdout: "pipe",
        env: { ...process.env, GITHUB_API_URL: `http://localhost:${server.port}`, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "x", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", GITHUB_SHA: head, BEFORE: before, FORCED: "false", GITHUB_OUTPUT: join(at, "out"), GITHUB_STEP_SUMMARY: join(at, "summary") },
      });
      const said = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(readFileSync(join(at, "out"), "utf8")).toBe("skip=true\n");
      expect(said.split("\n")).toContain(`::warning::${UNTESTED}`);
      expect(readFileSync(join(at, "summary"), "utf8")).toContain(UNTESTED);
      expect(UNTESTED).toBe("No machine took the Apple Silicon job of the pull request's run. Everything else passed on this commit and tree, so `main` does not wait for one again. This run did not test Apple Silicon; every release does.");
    } finally {
      server.stop(true);
    }
  });
});

/** A job's `if`, decided as GitHub decides these: what is not there is unequal to `true`. */
function starts(name, { event = "pull_request", draft = false, skip, inputs = "success", unchanged } = {}) {
  const expression = jobs[name].if.replace(/^\$\{\{|\}\}$/g, "").replace(/needs\.([\w-]+)/g, 'needs["$1"]');
  const needs = { "already-tested": { outputs: { skip } }, "native-inputs": { result: event === "push" ? "skipped" : inputs, outputs: { unchanged } } };
  const github = { event_name: event, event: { pull_request: event === "push" ? {} : { draft } } };
  return new Function("needs", "github", "cancelled", `return (${expression});`)(needs, github, () => false);
}

describe("what a run leaves out", () => {
  test("[TC-PDCI-012] main skips the native terminal matrix only when a pull request's run passed on the commit", () => {
    expect([jobs["native-terminal"].needs].flat()).toEqual(["already-tested", "native-inputs"]);
    expect(starts("native-terminal", { event: "push", skip: "true" })).toBe(false);
    for (const skip of ["false", "", undefined]) expect(starts("native-terminal", { event: "push", skip })).toBe(true);
    // On a pull request the inputs decide, as before, and any doubt about them runs it.
    expect(starts("native-terminal", { unchanged: "true" })).toBe(false);
    for (const world of [{}, { unchanged: "false" }, { inputs: "failure", unchanged: "true" }, { draft: true }]) expect(starts("native-terminal", world)).toBe(true);
    // The release does not go through this condition: it calls the matrix itself.
    expect(read(".github/workflows/desktop.yml")).toContain("uses: ./.github/workflows/native-terminal.yml");
  });

  test("[TC-PDCI-013] only a draft leaves out the two agent jobs, and becoming ready runs them", () => {
    for (const name of ["agent-version", "agent-binaries"]) {
      expect([name, starts(name, { draft: true })]).toEqual([name, false]);
      expect([name, starts(name)]).toEqual([name, true]);
      expect([name, starts(name, { event: "push", skip: "false" })]).toEqual([name, true]);
    }
    expect(starts("agent-version", { event: "push", skip: "true" })).toBe(true);
    expect(starts("agent-binaries", { event: "push", skip: "true" })).toBe(false);
    expect(YAML.parse(read(WORKFLOW)).on.pull_request.types).toEqual(["opened", "synchronize", "reopened", "ready_for_review"]);
  });
});

describe("the type checks of lint", () => {
  test("[TC-PDCI-020] the web app and the API check their types through the runner, which passes a failure on", () => {
    const lint = (app) => JSON.parse(read(`apps/${app}/package.json`)).scripts.lint;
    expect(lint("api")).toBe("bun ../../scripts/type-check.mjs tsc -p tsconfig.json --noEmit");
    expect(lint("web")).toBe("bunx --bun svelte-kit sync && bun ../../scripts/type-check.mjs svelte-check --tsconfig ./tsconfig.json");

    const folder = mkdtempSync(join(tmpdir(), "pdmux-type-check-"));
    made.push(folder);
    writeFileSync(join(folder, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [] }, files: ["a.ts"] }));
    const check = (source) => {
      writeFileSync(join(folder, "a.ts"), source);
      return spawnSync("bun", [join(ROOT, "scripts/type-check.mjs"), "tsc", "-p", folder, "--noEmit"], { cwd: join(ROOT, "apps/api"), encoding: "utf8" });
    };
    expect(check("export const n: number = 1;\n").status).toBe(0);
    const wrong = check('export const n: number = "1";\n');
    expect(wrong.stdout).toContain("TS2322");
    expect(wrong.status).not.toBe(0);
  }, 30_000);
});
