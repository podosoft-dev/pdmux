import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { YAML } from "bun";
import { alreadyTested, APART, verdict, WORKFLOW } from "./ci-parts.mjs";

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
  function outside({ runs: listed = [passed], artifacts = [record], changed = ["apps/web/src/a.ts"], head = sha, asked = [], broken = "" } = {}) {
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
        return path.includes("/artifacts") ? { artifacts } : { workflow_runs: listed };
      },
    };
  }

  test("[TC-PDCI-005] skips when a pull request run passed on this commit and tree", async () => {
    const io = outside();
    expect(await alreadyTested(push, io)).toEqual({ skip: true, why: "run 7 passed on this commit and tree" });
    expect(io.asked[0]).toContain(`event=pull_request&status=success&head_sha=${sha}`);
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

  test("[TC-PDCI-005] the workflow asks before each part, runs it on any other answer, and keeps the native matrix", () => {
    for (const name of [...parts, "agent-binaries"]) expect([name, jobs[name].if, [jobs[name].needs].flat()]).toEqual([name, UNLESS_TESTED, ["already-tested"]]);
    expect([jobs["native-terminal"].needs].flat()).toEqual(["native-inputs"]);
    expect(jobs["agent-version"].if).toBeUndefined();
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
    for (const step of steps.slice(at)) expect(step.if).toBe("github.event_name == 'pull_request'");
    expect(steps[at].run).toContain("git rev-parse 'HEAD^{tree}'");
    expect(steps[at + 1].with.name).toBe("tested-tree-${{ steps.tree.outputs.tree }}");
  });
});
