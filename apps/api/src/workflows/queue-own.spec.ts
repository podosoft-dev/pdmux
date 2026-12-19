import { describe, expect, it } from "bun:test";
import { compareCondition, renderTemplate, type ConditionOperator, type TemplateContext } from "@pdmux/core";
import type { SessionCheckResult } from "@pdmux/protocol";

import aloneTemplates from "./fixtures/alone-templates.json";
import { checkOutcome } from "./session-check-step";

type Node = { id: string; type: string; config: Record<string, unknown> };
type Edge = { from: string; to: string; when: string };
type Verdicts = SessionCheckResult["verdicts"];

const RULES = [{ id: "work", kind: "git", test: "clean", scope: "run" }] as const;

/**
 * Where the queue without a person goes after its check, for an agent's verdicts: the check's own
 * answer (`checkOutcome`, as the engine keeps it), then each condition as the engine's condition
 * step decides it (an absent value fails every operator but `exists`), up to the first node that is
 * not a check of the answer: `namedDone` and `namedPushed` close the issue, `saidUnchecked` keeps it open.
 */
function after(template: { nodes: Node[]; edges: Edge[] }, verdicts: Verdicts): string {
  const outcome = checkOutcome(RULES, { commandId: "c", code: "ok", message: "", verdicts, sent: true });
  if (outcome.kind !== "branch") throw new Error("the check failed");
  const context: TemplateContext = { inputs: {}, trigger: {}, nodes: { check: { output: outcome.output } } };
  const next = (from: string, when: string): string => template.edges.find((edge) => edge.from === from && edge.to !== undefined && edge.when === when)?.to ?? `${from}:${when}?`;
  let at = next("check", outcome.branch);
  for (let hops = 0; hops < 8; hops++) {
    const node = template.nodes.find((each) => each.id === at);
    if (!node || node.type !== "condition" || at.startsWith("named") || at === "saidUnchecked") return at;
    const op = String(node.config.op) as ConditionOperator;
    const left = renderTemplate(String(node.config.left), context, { missing: op === "exists" ? "empty" : "error" });
    const compared = left.ok ? compareCondition(left.value, op, String(node.config.right ?? ""), (pattern, flags, subject) => new RegExp(pattern, flags).test(subject)) : null;
    at = next(at, compared?.ok ? String(compared.value) : "failure");
  }
  return at;
}

describe("[TC-PDFLOW-713] the queue without a person never closes an issue on work that was only put aside", () => {
  it("keeps the run's own commits on the check's output, and leaves them out when the agent does not say", () => {
    const told = checkOutcome(RULES, { commandId: "c", code: "ok", message: "", verdicts: [{ id: "work", passed: false, reason: "run-unpushed", count: 2, own: 1 }], sent: true });
    expect(told).toMatchObject({ kind: "branch", branch: "fail", output: { verdicts: [{ id: "work", reason: "run-unpushed", count: 2, own: 1 }] } });
    const old = checkOutcome(RULES, { commandId: "c", code: "ok", message: "", verdicts: [{ id: "work", passed: false, reason: "run-unpushed", count: 2 }], sent: true });
    expect(old.kind === "branch" ? old.output.verdicts : null).toEqual([{ id: "work", passed: false, reason: "run-unpushed", count: 2 }]);
  });

  for (const id of ["githubIssues", "jiraIssues"] as const) {
    it(`${id}: closes on commits of its own; a stash, an undecided file, a pull or an older agent goes to a person`, () => {
      const template = aloneTemplates[id] as unknown as { nodes: Node[]; edges: Edge[] };
      const cases: Array<[string, Verdicts, string]> = [
        ["committed, not pushed", [{ id: "work", passed: false, reason: "run-unpushed", count: 1, own: 1 }], "namedDone"],
        ["on a new branch", [{ id: "work", passed: false, reason: "run-no-upstream", count: 1, own: 1 }], "namedDone"],
        ["committed and pushed", [{ id: "work", passed: true, reason: "run-clean", count: 1, own: 2 }], "namedPushed"],
        // The agent leaves `own` out for work put aside in a stash, beside a commit or alone, and beside an undecided file.
        ["only stashed", [{ id: "work", passed: false, reason: "run-unpushed", count: 2 }], "saidUnchecked"],
        ["pulled somebody else's commits", [{ id: "work", passed: true, reason: "run-clean", count: 3, own: 0 }], "saidUnchecked"],
        ["reset to somebody else's commit", [{ id: "work", passed: false, reason: "run-unpushed", count: 1, own: 0 }], "saidUnchecked"],
        ["undecided, nothing else", [{ id: "work", passed: false, reason: "run-start-partial", count: 1 }], "saidUnchecked"],
        ["changed nothing", [{ id: "work", passed: true, reason: "run-clean", count: 0, own: 0 }], "saidUnchecked"],
        ["left changes uncommitted", [{ id: "work", passed: false, reason: "run-uncommitted", count: 1 }], "saidUnchecked"],
        // An agent before `own`: the same commit it would have closed on goes to a person.
        ["an older agent, committed", [{ id: "work", passed: false, reason: "run-unpushed", count: 1 }], "saidUnchecked"],
        ["an older agent, pushed", [{ id: "work", passed: true, reason: "run-clean", count: 1 }], "saidUnchecked"],
      ];
      expect(cases.map(([name, verdicts]) => [name, after(template, verdicts)])).toEqual(cases.map(([name, , to]) => [name, to]));
    });
  }
});

describe("[TC-PDFLOW-727] a run with only another worktree's commits goes to a person", () => {
  for (const id of ["githubIssues", "jiraIssues"] as const) {
    it(`${id}: the agent's verdict for a commit made in another worktree keeps the issue open`, () => {
      const template = aloneTemplates[id] as unknown as { nodes: Node[]; edges: Edge[] };
      // As the agent answers it (TC-PDAGENT-391): run-unpushed, one file, and own 0 for no commit of the run's.
      const verdicts: Verdicts = [{ id: "work", passed: false, reason: "run-unpushed", count: 1, own: 0 }];
      expect(after(template, verdicts)).toBe("saidUnchecked");
    });
  }
});
