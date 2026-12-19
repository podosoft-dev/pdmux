import { CHECK_REASONS, edgeConditions, parseWorkflow, SESSION_CHECK_BRANCHES, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { checkLines, checkRulesOf, edgeConditionLabel, fieldMessages, isRuleListIssue, newCheckRule, nodeFields, nodeSummary, paletteGroup, ruleIssues, ruleWith, sinceChoices, strayRuleIssues } from "../src/lib/workflows/node-form";
import { defaultConfig, nextCondition } from "../src/lib/workflows/graph";
import { engineOutputKey } from "../src/lib/workflows/engine-output-keys";
import { hiddenOutputKeys } from "../src/lib/workflows/run-model";
import { NODE_ICONS } from "../src/lib/workflows/node-icons";

const at = { x: 0, y: 0 };
const en = english.workflows;
const ko = korean.workflows;

/** pick → launch → ask → wait → check, and a second session with its own prompt. */
function graph(): WorkflowDefinition {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Check",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
      { id: "launch", type: "agent.start", config: { program: "claude", session: "pick" }, position: at },
      { id: "ask", type: "agent.prompt", config: { text: "Fix it", session: "pick" }, position: at },
      { id: "wait", type: "agent.wait", config: { session: "pick" }, position: at },
      { id: "other", type: "session.pick", config: { want: "shell" }, position: at },
      { id: "elsewhere", type: "agent.prompt", config: { text: "Other", session: "other" }, position: at },
      {
        id: "check",
        type: "session.check",
        config: { session: "pick", since: "ask", rules: [{ id: "tests", kind: "ran", tool: "Bash", command: "^bun test", afterLastChange: true }, { id: "clean", kind: "git", test: "clean" }] },
        position: at,
      },
      { id: "after", type: "agent.prompt", config: { text: "Then", session: "pick" }, position: at },
    ],
    edges: [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "launch", when: "success" },
      { id: "e3", from: "launch", to: "ask", when: "success" },
      { id: "e4", from: "ask", to: "wait", when: "success" },
      { id: "e5", from: "start", to: "other", when: "success" },
      { id: "e6", from: "other", to: "elsewhere", when: "success" },
      { id: "e7", from: "wait", to: "check", when: "idle" },
      { id: "e8", from: "elsewhere", to: "check", when: "success" },
      { id: "e9", from: "check", to: "after", when: "fail" },
    ],
  };
}

function node(definition: WorkflowDefinition, id: string): WorkflowNode {
  const found = definition.nodes.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no node ${id}`);
  return found;
}

describe("session.check in the editor", () => {
  it("[TC-PDWEB-207] the form draws a step to count from, the rule list and a time limit; the card lists the rule ids", () => {
    expect(parseWorkflow(graph()).ok).toBe(true);
    expect(nodeFields("session.check").map((spec) => [spec.name, spec.widget])).toEqual([
      ["session", "session"],
      ["since", "since"],
      ["rules", "checkRules"],
      ["timeoutSec", "number"],
    ]);
    expect(paletteGroup("session.check")).toBe("session");
    expect(NODE_ICONS["session.check"]).toBeDefined();
    expect(nodeSummary(node(graph(), "check"), en)).toBe("tests, clean");
    // A new check starts with one rule to fill in, and its first line is the passing branch.
    const fresh = { id: "c", type: "session.check", config: defaultConfig("session.check"), position: at };
    expect(fresh.config).toEqual({ rules: [{ id: "rule1", kind: "ran", tool: "Bash" }] });
    expect(nextCondition({ edges: [] }, fresh)).toBe("pass");
  });

  it("[TC-PDWEB-208] offers only the steps before it that start, prompt or answer the same session", () => {
    const definition = graph();
    // Not the wait (it sends nothing), not the other session's prompt, not the prompt after the check.
    expect(sinceChoices(definition, node(definition, "check"))).toEqual(["launch", "ask"]);
  });

  it("[TC-PDWEB-209] changing a rule's kind or test drops what the new shape does not read and fills its first answer", () => {
    const ran = { id: "tests", kind: "ran", tool: "Bash", command: "^bun test", atLeast: 2, afterLastChange: true };
    expect(ruleWith(ran, "kind", "didNot")).toEqual({ id: "tests", kind: "didNot", tool: "Bash", command: "^bun test" });
    expect(ruleWith(ran, "kind", "git")).toEqual({ id: "tests", kind: "git", test: "clean" });
    expect(ruleWith({ id: "g", kind: "git", test: "clean" }, "kind", "ran")).toEqual({ id: "g", kind: "ran", tool: "Bash" });
    const ahead = ruleWith(ruleWith({ id: "g", kind: "git", test: "branch", pattern: "^fix/" }, "test", "ahead"), "base", "origin/main");
    expect(ahead).toEqual({ id: "g", kind: "git", test: "ahead", base: "origin/main" });
    // Only the shell tool carries a command to match.
    expect(ruleWith(ran, "tool", "Edit")).toEqual({ id: "tests", kind: "ran", tool: "Edit", atLeast: 2, afterLastChange: true });
    // An emptied box removes its field rather than saving "".
    expect(ruleWith(ran, "command", "")).not.toHaveProperty("command");
    const rules = [newCheckRule([])];
    expect(rules[0]).toEqual({ id: "rule1", kind: "ran", tool: "Bash" });
    expect(newCheckRule([...rules, { id: "rule2" }]).id).toBe("rule3");
    expect(checkRulesOf("nope")).toEqual([]);
  });

  it("[TC-PDWEB-210] the parser's problems land on the rule and the field they name, and the list keeps only its own", () => {
    const definition = graph();
    (node(definition, "check").config.rules as Record<string, unknown>[])[0] = { id: "tests", kind: "ran", tool: "Bash", command: "(?=x)" };
    (node(definition, "check").config.rules as Record<string, unknown>[])[1] = { id: "clean", kind: "git", test: "ahead", base: "main" };
    const parsed = parseWorkflow(definition);
    const issues = parsed.ok ? [] : parsed.issues;
    expect(ruleIssues(issues, 0)).toEqual([{ field: "command", code: "CHECK_PATTERN_INVALID" }]);
    expect(ruleIssues(issues, 1)).toEqual([{ field: "min", code: "FIELD_REQUIRED" }]);
    expect(issues.filter(isRuleListIssue)).toEqual([]);
    // A problem on a box the rule's form draws is said by that box, not again under the rule.
    expect(strayRuleIssues(issues, 0, { id: "tests", kind: "ran", tool: "Bash", command: "(?=x)" })).toEqual([]);
    // Under the list box: nothing, as each problem is already on its rule.
    expect(fieldMessages(issues, node(definition, "check"), "rules", en)).toEqual([]);
    const empty = graph();
    node(empty, "check").config.rules = [];
    const listed = parseWorkflow(empty);
    expect((listed.ok ? [] : listed.issues).filter(isRuleListIssue).map((issue) => issue.code)).toEqual(["FIELD_INVALID"]);
    expect(fieldMessages(listed.ok ? [] : listed.issues, node(empty, "check"), "rules", en)).toHaveLength(1);
  });

  it("[TC-PDWEB-213] a problem on a field the rule's form has no box for is still said under that rule", () => {
    const definition = graph();
    const imported = { id: "edits", kind: "didNot", tool: "Edit", command: "x", atLeast: 2 };
    (node(definition, "check").config.rules as Record<string, unknown>[])[0] = imported;
    const parsed = parseWorkflow(definition);
    const issues = parsed.ok ? [] : parsed.issues;
    // A didNot rule has no count, and only the shell tool is matched on its command: neither has a box here.
    expect(strayRuleIssues(issues, 0, imported).map((issue) => issue.field).sort()).toEqual(["atLeast", "command"]);
    expect(strayRuleIssues(issues, 0, { ...imported, tool: "Bash" }).map((issue) => issue.field)).toEqual(["atLeast"]);
  });

  it("[TC-PDWEB-211] the run page says one sentence per rule in each language, from the rule's tool and the host's count", () => {
    const config = node(graph(), "check").config;
    const output = {
      branch: "fail",
      passed: 1,
      verdicts: [
        { id: "tests", passed: false, reason: "not-after-change", count: 2 },
        { id: "clean", passed: true, reason: "clean", count: 0 },
      ],
    };
    expect(checkLines(config, output, en)).toEqual([
      { id: "tests", passed: false, text: "Bash: matching calls succeeded, but none after the last file change." },
      { id: "clean", passed: true, text: "No uncommitted changes." },
    ]);
    expect(checkLines(config, output, ko).map((line) => line.text)).toEqual([ko.check.sentences["not-after-change"].replace("{tool}", "Bash"), ko.check.sentences.clean]);
    expect(ko.check.sentences.clean).not.toBe(en.check.sentences.clean);
    // The rule's pattern is the author's, and still not repeated as if the host had said it.
    expect(JSON.stringify(checkLines(config, output, en))).not.toContain("bun test");
    expect(checkLines(config, { verdicts: [{ id: "tests", passed: false, reason: "from-the-future" }] }, en)[0]?.text).toBe(en.check.sentences.unknown);
    expect(hiddenOutputKeys("session.check")).toEqual(["verdicts", "passed"]);
    expect(engineOutputKey("session.check", "check")).toBe(true);
  });

  it("[TC-PDFLOW-387] a run rule's answers, an older agent's stand-in, a dry run and the save problem have their words in both languages", () => {
    const keys = ["run-clean", "run-uncommitted", "run-unpushed", "run-no-upstream", "run-start-unknown", "run-start-unknown-dry-run", "run-start-partial", "clean-whole-folder", "dirty-whole-folder"];
    for (const key of keys) {
      for (const catalog of [en, ko]) expect((catalog.check.sentences as Record<string, string>)[key], key).toBeTruthy();
      expect((ko.check.sentences as Record<string, string>)[key]).not.toBe((en.check.sentences as Record<string, string>)[key]);
    }
    for (const catalog of [en, ko]) {
      expect(catalog.issues).toHaveProperty(["CHECK_START_REQUIRED"]);
      expect(Object.keys(catalog.checkRule.scopes)).toEqual(["folder", "run"]);
    }
    // The counts are filled in; the run screen says the stand-in and the dry run apart.
    const config = { rules: [{ id: "mine", kind: "git", test: "clean", scope: "run" }] };
    const said = (verdict: Record<string, unknown>, catalog = en) => checkLines(config, { verdicts: [verdict] }, catalog)[0]?.text;
    expect(said({ id: "mine", passed: false, reason: "run-unpushed", count: 3 })).toBe("Files not pushed: 3. This run committed them or put them aside (git stash), or pdmux cannot tell who did.");
    expect(said({ id: "mine", passed: false, reason: "run-uncommitted", count: 2 }, ko)).toBe(ko.check.sentences["run-uncommitted"].replace("{count}", "2"));
    expect(said({ id: "mine", passed: false, reason: "clean", count: 0, wholeFolder: true })).toBe(en.check.sentences["clean-whole-folder"]);
    expect(said({ id: "mine", passed: false, reason: "dirty", count: 4, wholeFolder: true })).toContain("4");
    expect(said({ id: "mine", passed: false, reason: "run-start-unknown", dryRun: true })).toBe(en.check.sentences["run-start-unknown-dry-run"]);
    expect(said({ id: "mine", passed: false, reason: "run-start-unknown" })).toBe(en.check.sentences["run-start-unknown"]);
  });

  it("[TC-PDFLOW-385] the scope is a clean rule's only, stored only when it is not the whole folder", () => {
    const clean = { id: "c", kind: "git", test: "clean" };
    expect(ruleWith(clean, "scope", "run")).toEqual({ ...clean, scope: "run" });
    expect(ruleWith({ ...clean, scope: "run" }, "scope", undefined)).toEqual(clean);
    // Another test does not read it, and changing to one drops it.
    expect(ruleWith({ ...clean, scope: "run" }, "test", "branch")).toEqual({ id: "c", kind: "git", test: "branch" });
    expect(ruleWith({ ...clean, scope: "run" }, "kind", "ran")).toEqual({ id: "c", kind: "ran", tool: "Bash" });
  });

  it("[TC-PDWEB-212] every reason, branch and problem has its words in both languages", () => {
    for (const reason of [...CHECK_REASONS, "unknown"]) {
      expect(en.check.sentences).toHaveProperty([reason]);
      expect(ko.check.sentences).toHaveProperty([reason]);
    }
    for (const branch of SESSION_CHECK_BRANCHES) {
      expect(edgeConditionLabel({ type: "session.check", config: {} }, branch, en)).not.toBe(branch);
      expect(edgeConditionLabel({ type: "session.check", config: {} }, branch, ko)).not.toBe(branch);
    }
    expect(edgeConditions({ type: "session.check", config: {} })).toEqual(["success", "failure", ...SESSION_CHECK_BRANCHES]);
    for (const code of ["CHECK_PATTERN_INVALID", "CHECK_SINCE_REQUIRED", "CHECK_SINCE_INVALID"]) {
      expect(en.issues).toHaveProperty([code]);
      expect(ko.issues).toHaveProperty([code]);
    }
    // The Korean words themselves are held to the plain-Korean glossary by [TC-PDWEB-071].
  });
});
