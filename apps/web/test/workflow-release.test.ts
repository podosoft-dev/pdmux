/**
 * The template that releases: the definition as it is saved, every end it can reach as the trace follows it, and its
 * commands run by `sh` in real git repositories, in the order the graph gives them.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edgeConditions, effectiveEdges, execOutcomeWarnings, parseWorkflow, traceWorkflow, type TraceGiven, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { COMMITS, LOOK, RECORD, RELEASED_REF, RUN, TIDY } from "../src/lib/workflows/release-scripts";
import { RELEASE_APPROVALS, RELEASE_COMMAND_FIELDS, TEMPLATE_QUESTIONS, templateAnswerProblems, templateNeedsFilter, workflowTemplate, type ReleaseAnswers, type ReleaseApproval, type TemplateAnswers } from "../src/lib/workflows/templates";

const HOST = "3f0c7c1e-8d9b-4b5e-9c55-2f6a1d0b7a42";
const RELEASE: ReleaseAnswers = { hostId: HOST, folder: "~/work/app", deployTest: "deploy test", checkTest: "check test", deployProduction: "deploy production", checkProduction: "check production", approval: "person" };
const answers = (more: Partial<ReleaseAnswers> = {}): TemplateAnswers => ({ connection: "", project: "", label: "", progress: null, release: { ...RELEASE, ...more } });
const made = (approval: ReleaseApproval, more: Partial<ReleaseAnswers> = {}, copy: typeof english = english, locale = "en"): WorkflowDefinition => workflowTemplate("release", copy.workflows.templates, locale, answers({ approval, ...more }));
const step = (definition: WorkflowDefinition, id: string): WorkflowNode => {
  const node = definition.nodes.find((one) => one.id === id);
  if (!node) throw new Error(`no step ${id}`);
  return node;
};
const argsOf = (definition: WorkflowDefinition, id: string): string[] => step(definition, id).config.args as string[];
const MODES = RELEASE_APPROVALS.flatMap((approval) => ([["en", english], ["ko", korean]] as const).map(([locale, copy]) => ({ approval, locale, copy: copy as typeof english })));
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GOOD: Record<string, string> = { look: "new", checkTest: "success", approve: "release", checkProduction: "success" };
const PRODUCTION = ["deployProduction", "checkProduction", "record"];

/** Follows the template where every step goes well but the ones named. */
function follow(definition: WorkflowDefinition, other: Record<string, string> = {}) {
  const ways: Record<string, string> = { ...GOOD, ...other };
  const given = definition.nodes.flatMap((node): TraceGiven[] => {
    const branch = ways[node.id];
    return branch ? [{ nodeId: node.id, branch, ...(node.id === "look" ? { output: { stdout: COMMIT } } : {}) }] : [];
  });
  const result = traceWorkflow({ definition, given } as Parameters<typeof traceWorkflow>[0]);
  return { status: result.end.kind as string, nodes: result.followed.nodes, undecided: result.undecided };
}

describe("[TC-PDAUTO-853] nothing new ends without a deployment and without a word", () => {
  it.each(RELEASE_APPROVALS)("%s", (approval) => {
    const definition = made(approval);
    expect(follow(definition, { look: "nothing" })).toMatchObject({ status: "succeeded", nodes: ["schedule", "look", "quiet"] });
    // Both steps only look, so the run counts as one that only checked and the lists leave it out.
    expect(step(definition, "look").config.readOnly).toBe(true);
    expect(step(definition, "quiet").type).toBe("condition");
  });
});

describe("[TC-PDAUTO-854] every step takes the commit the first one chose", () => {
  it.each(MODES)("$approval $locale: parses, warns of nothing, and names one commit everywhere", ({ approval, locale, copy }) => {
    const definition = made(approval, {}, copy, locale);
    expect(parseWorkflow(definition)).toMatchObject({ ok: true });
    expect(execOutcomeWarnings(definition)).toEqual([]);
    expect(definition.nodes.filter((node) => node.type.startsWith("agent.") || node.type.startsWith("session."))).toEqual([]);
    for (const id of RELEASE_COMMAND_FIELDS) expect(argsOf(definition, id).slice(1), id).toEqual([RUN, id, "~/work/app", "{{ nodes.look.output.stdout }}", id.endsWith("Test") ? "test" : "production", "{{ run.workflowId }}", id.startsWith("deploy") ? "deploy" : "check", RELEASE[id], "{{ run.dryRun }}"]);
    expect(argsOf(definition, "record")).toEqual(["-c", RECORD, "record", "~/work/app", RELEASED_REF, "{{ nodes.look.output.stdout }}", "{{ run.dryRun }}"]);
  });

  it("puts what a person typed into arguments, and no script holds a template or is too long to be saved", () => {
    const typed = "echo '$(id)'; x=\"$HOME\"";
    const definition = made("person", { folder: "~/a b'\"; rm -rf $HOME", deployProduction: typed });
    expect(parseWorkflow(definition)).toMatchObject({ ok: true });
    expect([argsOf(definition, "deployProduction")[3], argsOf(definition, "deployProduction")[8]]).toEqual(["~/a b'\"; rm -rf $HOME", typed]);
    const scripts = [LOOK, COMMITS, RUN, RECORD, TIDY];
    for (const script of scripts) {
      expect(script).not.toContain("{{");
      expect(script.length).toBeLessThanOrEqual(4000);
    }
    for (const node of definition.nodes.filter((one) => one.type === "host.exec")) {
      expect(scripts, node.id).toContain((node.config.args as string[])[1]);
      expect(node.config.hostId, node.id).toBe(HOST);
    }
  });
});

describe("[TC-PDAUTO-855] [TC-PDAUTO-856] [TC-PDAUTO-857] where a release stops", () => {
  it.each(RELEASE_APPROVALS)("%s: a test environment that failed never reaches production", (approval) => {
    const definition = made(approval);
    for (const [id, end] of [["deployTest", "stuckTest"], ["checkTest", "stuckTestCheck"]] as const) {
      const { status, nodes } = follow(definition, { [id]: "failure" });
      expect([status, nodes.includes(end)], id).toEqual(["handed-over", true]);
      expect(nodes.filter((node) => [...PRODUCTION, "approve"].includes(node)), id).toEqual([]);
    }
    expect(follow(definition, { commits: "failure" }).nodes).not.toContain("deployTest");
    expect(follow(definition, { commits: "failure" }).nodes).not.toContain("deployTest");
  });

  it.each(MODES)("$approval $locale: a production that failed is told with its commit, not rolled back, and turns the workflow off", ({ approval, locale, copy }) => {
    const definition = made(approval, {}, copy, locale);
    for (const [id, end] of [["deployProduction", "stuckProduction"], ["checkProduction", "stuckProductionCheck"], ["record", "stuckRecord"]] as const) {
      const { status, nodes } = follow(definition, { [id]: "failure" });
      expect(status, id).toBe("handed-over");
      // Nothing runs on the host after the step that failed: only words follow.
      expect(nodes.slice(nodes.indexOf(id) + 1).map((node) => step(definition, node).type).filter((type) => !["handoff", "cleanup.start", "condition", "notify"].includes(type)), id).toEqual([]);
      expect(nodes, id).toEqual(expect.arrayContaining([end, "tellPerson"]));
      expect(String(step(definition, end).config.message), end).toContain("{{ nodes.look.output.stdout }}");
    }
    expect(String(step(definition, "tellPerson").config.message)).toBe("{{ end.message }}");
    expect(definition.pauseOn).toEqual(["failed", "cancelled", "handed-over"]);
    // A cancel names no step's words: the notice says how each of the four ended.
    for (const id of RELEASE_COMMAND_FIELDS) expect(String(step(definition, "tellStopped").config.message), id).toContain(`{{ nodes.${id}.output.exitCode }}`);
    expect(step(definition, "cleanup").config.when).toEqual(["failed", "cancelled", "handed-over"]);
  });

  it("asks a person with the commits before production, and no answer is no release", () => {
    const definition = made("person");
    expect(definition.edges.filter((edge) => edge.to === "deployProduction")).toMatchObject([{ from: "approve", when: "release" }]);
    expect(definition.edges.filter((edge) => edge.to === "approve")).toMatchObject([{ from: "checkTest", when: "success" }]);
    expect(String(step(definition, "approve").config.message)).toMatch(/look\.output\.stdout[\s\S]*commits\.output\.stdout/);
    for (const [branch, end] of [["stop", "declined"], ["timeout", "unanswered"], ["failure", "tellStopped"]] as const) {
      const { status, nodes } = follow(definition, { approve: branch });
      expect([status === "succeeded", nodes.includes(end), nodes.includes("deployProduction")], branch).toEqual([false, true, false]);
    }
    const alone = made("none");
    expect(alone.nodes.some((node) => node.type === "approval")).toBe(false);
    expect(alone.edges.filter((edge) => edge.to === "deployProduction")).toMatchObject([{ from: "checkTest", when: "success" }]);
  });
});

describe("[TC-PDAUTO-858] what counts as released", () => {
  it.each(RELEASE_APPROVALS)("%s: only a production that passed its check is recorded", (approval) => {
    const definition = made(approval);
    expect(effectiveEdges(definition).filter((edge) => edge.to === "record")).toMatchObject([{ from: "checkProduction", when: "success" }]);
    expect(definition.nodes.filter((node) => (node.config.args as string[] | undefined)?.[1] === RECORD).map((node) => node.id)).toEqual(["record"]);
    expect(follow(definition).nodes.slice(-3)).toEqual(["record", "tidy", "tellReleased"]);
  });
});

describe("[TC-PDAUTO-859] [TC-PDAUTO-860] one deployment, once", () => {
  it.each(RELEASE_APPROVALS)("%s: no command of the person's is sent again by itself, and one run goes at a time", (approval) => {
    const definition = made(approval);
    for (const id of RELEASE_COMMAND_FIELDS) {
      const node = step(definition, id);
      expect([node.retry, node.config.retryLost, node.onError], id).toEqual([undefined, undefined, undefined]);
      expect(node.config, id).toMatchObject({ detached: true, timeLimitMinutes: 120 });
    }
    expect(definition.concurrency).toEqual({ maxRuns: 1 });
  });
});

describe("every end says itself", () => {
  it.each(RELEASE_APPROVALS)("[TC-PDAUTO-873] %s: a run ends succeeded only after a notice, or with nothing new", (approval) => {
    const definition = made(approval);
    const all = definition.nodes
      .filter((node) => ["host.exec", "approval"].includes(node.type))
      .flatMap((node) => [...new Set([...edgeConditions(node, definition).filter((branch) => node.type !== "approval" || branch !== "success"), "failure"])].map((branch) => ({ id: node.id, branch, ...follow(definition, { [node.id]: branch }) })));
    expect(all.length).toBeGreaterThan(15);
    const silent = all.filter(({ status, nodes }) => status === "succeeded" && !nodes.some((id) => step(definition, id).type === "notify"));
    expect(silent.map(({ id, branch }) => `${id}:${branch}`)).toEqual(["look:nothing"]);
    expect(all.filter(({ undecided }) => (undecided as unknown[] | undefined)?.length)).toEqual([]);
    // An answer nobody knows is for a person.
    expect(all.find((one) => one.id === "look" && one.branch === "success")?.nodes).toContain("oddLook");
    expect(all.find((one) => one.id === "look" && one.branch === "failure")).toMatchObject({ status: "succeeded", nodes: ["schedule", "look", "tellLook"] });
    // [TC-PDAUTO-873] The host went away before anything was deployed: no failed run, so nothing turns the workflow off.
    expect(all.find((one) => one.id === "commits" && one.branch === "failure")).toMatchObject({ status: "succeeded", nodes: ["schedule", "look", "commits", "tellLook"] });
    expect(definition.pauseOn).not.toContain("succeeded");
    expect(step(definition, "tellLook")).toMatchObject({ onError: "continue", config: { key: "tellLook", minIntervalMinutes: 360 } });
    const seen = new Set(all.flatMap(({ nodes }) => nodes));
    // Unasked, every failure has a line of its own: that notice is a cancel's then, which no trace follows.
    expect(definition.nodes.map(({ id }) => id).filter((id) => !seen.has(id))).toEqual(approval === "none" ? ["tellStopped"] : []);
    for (const { name } of step(definition, "look").config.outcomes as Array<{ name: string }>) expect(definition.edges.some((edge) => edge.from === "look" && edge.when === name), name).toBe(true);
  });
});

describe("[TC-PDAUTO-876] the notice of a cancelled release", () => {
  it.each(MODES)("$approval $locale: says who ended it and names no empty step", ({ approval, locale, copy }) => {
    const text = JSON.stringify(made(approval, {}, copy, locale));
    expect(text).toContain("{{ end.message }}");
    expect(text).not.toContain("end.nodeId");
  });
});

describe("[TC-PDAUTO-862] a missing or wrong answer is named at its field", () => {
  const questions = TEMPLATE_QUESTIONS.release;
  if (!questions) throw new Error("no questions");
  const problems = (more: Partial<ReleaseAnswers>) => templateAnswerProblems(questions, answers(more));

  it("asks for the host, the folder and each command, and for no issue tracker", () => {
    expect(problems({ hostId: "", folder: " ", deployTest: "", checkTest: " ", deployProduction: "", checkProduction: "" })).toEqual({ host: "required", folder: "required", deployTest: "required", checkTest: "required", deployProduction: "required", checkProduction: "required" });
    expect(problems({})).toEqual({});
    expect(problems({ folder: "work/app", checkTest: "a\nb", deployProduction: "echo {{ run.id }}" })).toEqual({ folder: "folder", checkTest: "command", deployProduction: "command" });
    expect(templateNeedsFilter(answers())).toBe(false);
  });
});

describe("[TC-PDAUTO-863] the documentation", () => {
  const text = readFileSync(new URL("../../../docs/WORKFLOWS.md", import.meta.url), "utf8");
  const part = /#### 3\.22\.2 [\s\S]*?(?=\n## 4\. )/.exec(text)?.[0] ?? "";

  it("says how the two examples go together, where to see why nothing was released, and names what the definition has", () => {
    for (const heading of ["**With the issue example.**", "**Why was nothing released?**", "**A lost answer.**", "**The first release.**"]) expect(part, heading).toContain(heading);
    for (const name of [RELEASED_REF, "PDMUX_RELEASE_COMMIT", "release-<workflow>-test", "NOTHING:", "NOT READY:", "NOT STARTED:"]) expect(part, name).toContain(name);
    const steps = new Set(made("person").nodes.map((node) => node.id));
    for (const id of ["look", "commits", "deployTest", "checkTest", "approve", "deployProduction", "checkProduction", "record"]) expect([steps.has(id), part.includes(`\`${id}\``)], id).toEqual([true, true]);
  });
});

const root = realpathSync(mkdtempSync(join(tmpdir(), "release-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("the commands, in real repositories", () => {
  let base = "";
  let home = "";
  let checkout = "";
  let remote = "";
  let other = "";
  let count = 0;
  const env = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, OUT: join(base, "out"), LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig") });
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const NOTE = 'printf "%s %s\\n" "$PDMUX_RELEASE_COMMIT" "$(git rev-parse HEAD)" >> "$OUT/';
  const COMMANDS: Partial<ReleaseAnswers> = { deployTest: `${NOTE}test"; echo built > built.txt`, checkTest: "test -f built.txt", deployProduction: `test ! -e built.txt && ${NOTE}production"`, checkProduction: 'test ! -e "$OUT/broken"' };

  /** Runs one step of the definition with its arguments filled in as the engine fills them. */
  const run = (id: string, commit = "", dry = "false", more: Partial<ReleaseAnswers> = {}): { out: string; code: number | null } => {
    const definition = made("person", { ...COMMANDS, ...more });
    const values: Record<string, string> = { "{{ nodes.look.output.stdout }}": commit, "{{ run.workflowId }}": "wf-1", "{{ run.dryRun }}": dry };
    const { stdout, status } = spawnSync("sh", argsOf(definition, id).map((value) => values[value] ?? value), { cwd: home, env: env(), encoding: "utf8" });
    return { out: stdout, code: status };
  };
  const push = (file: string): string => {
    writeFileSync(join(other, file), file);
    git(other, "add", file);
    git(other, "commit", "-qm", `add ${file}`);
    git(other, "push", "-q", "origin", "main");
    return git(other, "rev-parse", "HEAD");
  };
  const deployed = (environment: string): string[] => (existsSync(join(base, "out", environment)) ? readFileSync(join(base, "out", environment), "utf8").trim().split("\n") : []);
  const released = (): string => git(remote, "for-each-ref", "--format=%(objectname)", RELEASED_REF);
  /** The whole way, as the lines of the graph go. */
  const release = (): string => {
    const commit = run("look").out;
    for (const id of [...RELEASE_COMMAND_FIELDS, "record", "tidy"]) expect(run(id, commit).code, id).toBe(0);
    return commit;
  };

  beforeEach(() => {
    base = join(root, String(++count));
    home = join(base, "home");
    remote = join(base, "remote.git");
    other = join(base, "other");
    checkout = join(home, "work/app");
    for (const folder of [join(home, "work"), join(base, "out"), remote]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Tester\n\temail = tester@example.com\n[init]\n\tdefaultBranch = main\n");
    git(remote, "init", "-q", "--bare");
    git(base, "clone", "-q", remote, "other");
    push("first");
    git(join(home, "work"), "clone", "-q", remote, "app");
  });

  it("[TC-PDAUTO-854] what the test environment got goes to production, whatever is pushed meanwhile", () => {
    const pinned = push("second");
    // The person is on another branch with a file half changed.
    git(checkout, "switch", "-qc", "mine");
    writeFileSync(join(checkout, "first"), "half done");
    const before = [git(checkout, "status", "--porcelain"), git(checkout, "rev-parse", "HEAD", "main")];
    const { out: commit } = run("look");
    expect(commit).toBe(pinned);
    expect(run("deployTest", commit).code).toBe(0);
    push("third");
    expect(run("checkTest", commit).code).toBe(0);
    git(checkout, "fetch", "-q");
    // The folder of production is another than the test's: what the test build left is not in it.
    expect(run("deployProduction", commit)).toEqual({ out: "", code: 0 });
    expect([deployed("test"), deployed("production")]).toEqual([[`${pinned} ${pinned}`], [`${pinned} ${pinned}`]]);
    expect([git(checkout, "status", "--porcelain"), git(checkout, "rev-parse", "HEAD", "main")]).toEqual(before);
    expect(git(checkout, "branch", "--show-current")).toBe("mine");
  });

  it("[TC-PDAUTO-853] [TC-PDAUTO-858] the released commit is kept on the remote, and the next release counts from it", () => {
    push("second");
    const first = run("look").out;
    expect(run("commits", first).out).toMatch(new RegExp(`^${english.workflows.templates.release.firstRelease}\n\\w+ add second\n\\w+ add first\n$`));
    run("deployProduction", first);
    writeFileSync(join(base, "out/broken"), "");
    expect(run("checkProduction", first).code).toBe(1);
    expect([released(), run("look").out]).toEqual(["", first]);
    rmSync(join(base, "out/broken"));
    expect(release()).toBe(first);
    expect(released()).toBe(first);
    expect(run("look").out).toBe(`NOTHING: the newest commit of main, ${first}, is released already\n`);
    // Another checkout, on another host, reads the same.
    git(join(home, "work"), "clone", "-q", remote, "app2");
    expect(run("look", "", "false", { folder: "~/work/app2" }).out).toMatch(/^NOTHING/);
    const next = push("third 🐛");
    expect(run("look").out).toBe(next);
    expect(run("commits", next).out).toBe(`${git(checkout, "rev-parse", "--short", next)} add third 🐛\n`);
    // The checkout's push hook is for work that is pushed: a record does not wait for it, or fail by it.
    writeFileSync(join(checkout, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Recorded twice is recorded; an older commit never replaces a newer one.
    expect(run("record", next)).toEqual({ out: `RECORDED ${next}\n`, code: 0 });
    expect(run("record", next).code).toBe(0);
    expect(run("record", first)).toEqual({ out: `NOT RECORDED: the remote did not take ${RELEASED_REF}\n`, code: 69 });
    expect(released()).toBe(next);
  });

  it("[TC-PDAUTO-858] lists thirty commits and says how many more there are", () => {
    release();
    let last = "";
    for (let index = 0; index < 32; index++) last = push(`n${index}`);
    expect(run("look").out).toBe(last);
    const lines = run("commits", last).out.trim().split("\n");
    expect([lines.length, lines[0], lines.at(-1)]).toEqual([31, `${git(checkout, "rev-parse", "--short", last)} add n31`, "... +2"]);
  });

  it("[TC-PDAUTO-856] a command's own end is the step's, and one that could not start says so", () => {
    const commit = run("look").out;
    expect(run("deployTest", commit, "false", { deployTest: "echo sk-1; exit 7" })).toEqual({ out: "sk-1\n", code: 7 });
    expect(run("checkProduction", commit)).toMatchObject({ code: 69, out: expect.stringMatching(/^NOT STARTED: there is no folder/) });
    expect(run("deployTest", "")).toEqual({ out: "NOT STARTED: no commit was chosen\n", code: 69 });
  });

  it("[TC-PDAUTO-874] a deployment that commits in its folder is told as that, and its check does not run", () => {
    const commit = run("look").out;
    const bump = "git commit -q --allow-empty -m 'raise the version'";
    for (const [environment, deploy, check] of [["test", "deployTest", "checkTest"], ["production", "deployProduction", "checkProduction"]] as const) {
      expect(run(deploy, commit, "false", { [deploy]: bump }).code).toBe(0);
      const { out, code } = run(check, commit, "false", { [check]: `touch ${join(home, "checked")}` });
      expect([out, code]).toEqual([expect.stringMatching(new RegExp(`^MOVED: the deployment left .*-${environment} at the commit (?!${commit})[0-9a-f]{40}\\n$`)), 69]);
      expect(existsSync(join(home, "checked"))).toBe(false);
      for (const { approval, locale, copy } of MODES) {
        const definition = made(approval, {}, copy, locale);
        const [moved] = step(definition, check).config.outcomes as Array<{ name: string; when: { exit: number; match: string } }>;
        expect(moved).toMatchObject({ name: "moved", when: { exit: 69 } });
        expect(new RegExp(moved?.when.match ?? "", "u").test(out)).toBe(true);
        const { status, nodes } = follow(definition, { [check]: "moved" });
        expect([status, nodes.includes("stuckMoved"), nodes.includes("record"), nodes.includes("deployProduction")]).toEqual(["handed-over", true, false, environment === "production"]);
      }
    }
  });

  it("[TC-PDAUTO-856] deploys into no folder through a link", () => {
    const commit = run("look").out;
    const outside = join(home, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(checkout, ".pdmux-worktrees"));
    expect(run("deployTest", commit)).toMatchObject({ code: 69, out: expect.stringMatching(/^NOT STARTED: .*\.pdmux-worktrees is a link/) });
    expect(readdirSync(outside)).toEqual([]);
  });

  it("[TC-PDAUTO-856] five failures leave one folder an environment, and a good release none", () => {
    const at = join(checkout, ".pdmux-worktrees");
    for (let index = 0; index < 5; index++) {
      const commit = push(`f${index}`);
      expect(run("look").out).toBe(commit);
      expect(run("deployTest", commit).code).toBe(0);
      expect(run("deployProduction", commit, "false", { deployProduction: "touch left; false" }).code).toBe(1);
    }
    expect(readdirSync(at).sort()).toEqual([".gitignore", "release-wf-1-production", "release-wf-1-test"]);
    // Taken away by hand, git still knows of it: the next deployment makes it anew.
    rmSync(join(at, "release-wf-1-test"), { recursive: true });
    release();
    expect(readdirSync(at)).toEqual([".gitignore"]);
    expect(git(checkout, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("[TC-PDAUTO-861] a dry run deploys, checks and records nothing", () => {
    const commit = push("second");
    const before = git(checkout, "for-each-ref");
    const { out: dry, code: end } = run("look", "", "true");
    expect([dry, end]).toEqual([`DRY: a run would release ${commit} of main\n`, 0]);
    // The first line of a real answer takes the line its outcome names.
    const outcomes = step(made("person"), "look").config.outcomes as Array<{ name: string; when: { match: string } }>;
    const taken = (line: string) => outcomes.find(({ when }) => new RegExp(when.match, "u").test(line.split("\n")[0] ?? ""))?.name;
    expect([taken(dry), taken("NOTHING: it is released"), taken(commit), taken("fatal: no")]).toEqual(["nothing", "nothing", "new", undefined]);
    for (const id of [...RELEASE_COMMAND_FIELDS, "record", "tidy"]) {
      const { out, code } = run(id, commit, "true", { checkTest: 'touch "$OUT/checked"', checkProduction: 'touch "$OUT/checked"' });
      expect([code, out === "" || out.startsWith("DRY: ")], id).toEqual([0, true]);
    }
    expect([readdirSync(join(base, "out")), released(), existsSync(join(checkout, ".pdmux-worktrees")), git(checkout, "for-each-ref")]).toEqual([[], "", false, before]);
    for (const approval of RELEASE_APPROVALS) expect(follow(made(approval), { look: "nothing" })).toMatchObject({ status: "succeeded", nodes: ["schedule", "look", "quiet"] });
  });

  it("says why nothing could be looked for, and leaves nothing behind", () => {
    const says = (more: Partial<ReleaseAnswers> = {}) => run("look", "", "false", more);
    expect(says({ folder: "~/nowhere" })).toEqual({ out: "NOT READY: there is no folder ~/nowhere on this host\n", code: 69 });
    expect(says({ folder: "~/work" }).out).toMatch(/^NOT READY: .*not a git checkout/);
    // The branch was rewritten after a release: going on could take released work out of production.
    const old = release();
    git(other, "commit", "-q", "--amend", "-m", "rewritten");
    git(other, "push", "-qf", "origin", "main");
    expect(says().out).toMatch(new RegExp(`^NOT READY: main no longer holds the commit that was released last, ${old}\\. .*remove ${RELEASED_REF}`));
    // What the notice says to do is enough, also in a checkout that still has the old record.
    git(remote, "update-ref", "-d", RELEASED_REF);
    const commit = says().out;
    expect(commit).toBe(git(other, "rev-parse", "HEAD"));
    expect(run("commits", commit).out).toContain(english.workflows.templates.release.firstRelease);
    rmSync(remote, { recursive: true });
    expect(says()).toEqual({ out: "NOT READY: the remote of ~/work/app did not answer, or refused this account\n", code: 69 });
  });
});
