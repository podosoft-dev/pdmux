import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowIssue } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { checkLines, ruleInputsOf, ruleIssues, ruleTakesInput, ruleWith, ruleWithInput, strayRuleIssues } from "../src/lib/workflows/node-form";

const en = english.workflows;
const ko = korean.workflows;

const review = { id: "review", kind: "ran", tool: "Skill", input: [{ field: "skill", pattern: "^code-review$" }, { field: "args", pattern: "^medium" }], afterLastChange: true };

/** The parser's problems with one rule, as the editor files them under it. */
function problems(rule: Record<string, unknown>): WorkflowIssue[] {
  const position = { x: 0, y: 0 };
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA,
    name: "Check",
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position },
      { id: "ask", type: "agent.prompt", config: { text: "Review it" }, position },
      { id: "check", type: "session.check", config: { since: "ask", rules: [rule] }, position },
      { id: "done", type: "lease.release", config: {}, position },
    ],
    edges: [["start", "pick", "success"], ["pick", "ask", "success"], ["ask", "check", "success"], ["check", "done", "pass"]].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  });
  return parsed.ok ? [] : parsed.issues;
}

describe("a check rule's input conditions in the editor", () => {
  it("[TC-PDWEB-445] are drawn for a call rule of a tool other than the shell only", () => {
    expect(ruleTakesInput(review)).toBe(true);
    expect(ruleTakesInput({ ...review, kind: "didNot" })).toBe(true);
    expect(ruleTakesInput({ ...review, tool: "Bash" })).toBe(false);
    expect(ruleTakesInput({ id: "g", kind: "git", test: "clean" })).toBe(false);
  });

  it("[TC-PDWEB-445] go when the tool becomes the shell or the rule becomes a git rule, and stay for another tool", () => {
    expect(ruleWith(review, "tool", "Bash")).toEqual({ id: "review", kind: "ran", tool: "Bash", afterLastChange: true });
    expect(ruleWith(review, "kind", "git")).toEqual({ id: "review", kind: "git", test: "clean" });
    expect(ruleWith(review, "kind", "didNot")).toEqual({ id: "review", kind: "didNot", tool: "Skill", input: review.input });
    // A name is typed one letter at a time: "Skil" must not lose what was entered for "Skill".
    expect(ruleWith(review, "tool", "Skil").input).toEqual(review.input);
    // And the shell's command goes when the tool is no longer the shell, as before.
    expect(ruleWith({ id: "a", kind: "ran", tool: "Bash", command: "x" }, "tool", "Skill")).toEqual({ id: "a", kind: "ran", tool: "Skill" });
  });

  it("[TC-PDWEB-445] change one at a time, and the last one removed leaves no empty list", () => {
    expect(ruleWithInput(review, 1, "pattern", "^high").input).toEqual([review.input[0], { field: "args", pattern: "^high" }]);
    expect(ruleWithInput(review, 0, "field", "").input).toEqual([{ pattern: "^code-review$" }, review.input[1]]);
    expect(ruleWith(review, "input", [])).not.toHaveProperty("input");
    expect(ruleInputsOf({ input: "nope" })).toEqual([]);
  });

  it("[TC-PDWEB-445] a problem is said at its own box, and under the rule only where the form draws none", () => {
    const bad = { ...review, input: [{ field: "skill", pattern: "(?=x)" }, { pattern: "x" }] };
    expect(ruleIssues(problems(bad), 0)).toEqual([{ field: "input[0].pattern", code: "CHECK_PATTERN_INVALID" }, { field: "input[1].field", code: "FIELD_REQUIRED" }]);
    expect(strayRuleIssues(problems(bad), 0, bad)).toEqual([]);
    const shell = { id: "sh", kind: "ran", tool: "Bash", input: review.input };
    expect(strayRuleIssues(problems(shell), 0, shell).map((issue) => issue.field)).toEqual(["input"]);
  });

  it("[TC-PDWEB-446] the words are there in both languages, and the run page says what it could not tell", () => {
    for (const key of ["input", "inputFormat", "inputField", "inputPattern", "inputAdd", "inputRemove"] as const) {
      expect(en.checkRule[key]).toBeTruthy();
      expect(ko.checkRule[key]).toMatch(/\p{Script=Hangul}/u);
    }
    const output = { verdicts: [{ id: "review", passed: false, reason: "input-not-recorded", count: 2 }] };
    const said = [en, ko].map((copy) => checkLines({ rules: [review] }, output, copy as never)[0]?.text ?? "");
    for (const text of said) {
      expect(text).toContain("Skill");
      expect(text).toContain("2");
      // The rule's patterns are the author's, not the session's, and still not repeated here.
      expect(text).not.toContain("code-review");
    }
  });
});
