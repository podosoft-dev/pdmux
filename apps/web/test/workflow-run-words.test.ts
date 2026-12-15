/**
 * [TC-PDWEB-396] What the new-workflow dialog says about each issue template and each way it runs is
 * read against the definition that choice makes, not against another text: whether a step pushes and
 * opens a pull request, whether an approval comes before the CLI starts or before the push, who answers
 * the CLI, what closes the issue and on whose word, and whether an issue is taken again.
 *
 * The facts are read off the English catalogue (the public repository holds no Korean prose); the
 * Korean is held to the same facts by what both languages write alike: `PR`, `auto` and the numbers.
 */
import { TASK_TYPE, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { runWords, type IssueTemplateId } from "../src/lib/workflows/run-words";
import { TEMPLATE_RUNS, workflowTemplate, type TemplateRuns } from "../src/lib/workflows/templates";

const TEMPLATES: IssueTemplateId[] = ["issueEndToEnd", "githubIssues", "jiraIssues"];

function made(id: IssueTemplateId, runs: TemplateRuns): WorkflowDefinition {
  const project = id === "jiraIssues" ? "OPS" : "octo/app";
  return workflowTemplate(id, english.workflows.templates, "en", { connection: "tracker", project, label: "", author: "reporter", runs, progress: null });
}

/** What the definition does, read from its nodes and edges only. */
function factsOf(definition: WorkflowDefinition) {
  const reach = (from: string): Set<string> => {
    const seen = new Set<string>();
    const next = [from];
    while (next.length > 0) {
      const at = next.pop() ?? "";
      for (const edge of definition.edges) if (edge.from === at && !seen.has(edge.to)) (seen.add(edge.to), next.push(edge.to));
    }
    return seen;
  };
  const ids = (test: (node: WorkflowDefinition["nodes"][number]) => boolean): string[] => definition.nodes.filter(test).map((node) => node.id);
  const approvals = ids((node) => node.type === "approval");
  const starts = ids((node) => node.type === "agent.start");
  const pushes = ids((node) => node.type === TASK_TYPE && ((node.config.outcomes as Array<{ name: string }> | undefined) ?? []).some((outcome) => outcome.name === "pushed"));
  const closing = definition.nodes.filter((node) => node.type === "issue.update" && typeof node.config.status === "string");
  const leadsTo = (from: string, targets: string[]): boolean => targets.some((target) => reach(from).has(target));
  const afterStart = new Set(starts.flatMap((start) => [...reach(start)]));
  const find = definition.nodes.find((node) => node.type === "issue.find");
  return {
    pushes: pushes.length > 0,
    approvalBeforeStart: approvals.some((approval) => leadsTo(approval, starts)),
    approvalBeforePush: approvals.some((approval) => leadsTo(approval, pushes)),
    closesOnWord: approvals.some((approval) => afterStart.has(approval) && leadsTo(approval, closing.map((node) => node.id))),
    closesTo: closing[0]?.config.status as string | undefined,
    aiAnswers: definition.nodes.some((node) => (node.config.questions as { by?: string } | undefined)?.by === "ai"),
    auto: definition.nodes.some((node) => node.type === "agent.start" && node.config.permissionMode === "auto"),
    scheduled: definition.nodes.some((node) => node.type === "trigger.schedule"),
    triedOnce: (find?.config.skip as { maxAttempts?: number } | undefined)?.maxAttempts === 1,
    jira: closing.some((node) => node.config.status === "Done") || find?.config.project === "OPS",
  };
}

const numbers = (text: string): string[] => [...new Set(text.match(/\d+/g) ?? [])].sort();

describe("[TC-PDWEB-396] each choice of each issue template says what its definition does", () => {
  for (const id of TEMPLATES) {
    for (const runs of TEMPLATE_RUNS) {
      it(`${id}, ${runs}`, () => {
        const facts = factsOf(made(id, runs));
        const words = runWords(english.workflows, id, runs);
        const said = `${words.what} ${words.risk}`;
        // A pull request only where a step pushes and opens one; otherwise the line at the top says nothing is pushed.
        if (facts.pushes) expect(words.what).toMatch(/pull request/);
        else {
          expect(`${said} ${words.description}`).not.toMatch(/pull request/i);
          expect(words.description).toMatch(/never pushes/);
        }
        // An approval is said where it stands, and nowhere else.
        if (facts.approvalBeforeStart) expect(words.what).toMatch(/before each issue starts/);
        else expect(said).not.toMatch(/before (the work|it|each issue) starts|before starting/);
        if (facts.approvalBeforePush) expect(words.what).toMatch(/before the push/);
        else expect(said).not.toMatch(/before the push/);
        if (facts.approvalBeforeStart || facts.approvalBeforePush || facts.closesOnWord) expect(said).not.toMatch(/without an approval|nothing waits for an approval/i);
        // Who answers the CLI.
        if (facts.aiAnswers) expect(words.what).toMatch(/an AI answers/);
        else expect(words.what).toMatch(/host account’s own mode/);
        if (facts.aiAnswers) expect(words.what).toMatch(/waits 30 minutes/);
        expect(said.includes("auto mode")).toBe(facts.auto);
        // What closes the issue, and on whose word.
        if (facts.closesTo === "closed") expect(words.what).toMatch(/closes the issue/);
        if (facts.closesTo === "Done") expect(words.what).toMatch(/moves the issue to Done/);
        if (facts.closesTo === undefined) expect(said).not.toMatch(/closes the issue|to Done/);
        if (facts.closesTo !== undefined) expect(words.what).toMatch(facts.closesOnWord ? /you say/ : /commits/);
        expect(words.what).toMatch(/Left for you/);
        // When an issue comes back.
        if (facts.triedOnce) expect(words.again).toMatch(/once/);
        else expect(words.again).toMatch(/30 minutes.*three runs/);
        if (!facts.scheduled) expect(`${words.again} ${words.description}`).not.toMatch(/comes back|every 30 minutes/i);
        else expect(words.description).toMatch(/every 30 minutes/i);
        // A Jira project is no public repository.
        if (facts.jira) expect(`${said} ${words.needsFilter}`).not.toMatch(/repository/);
        else if (facts.aiAnswers) expect(`${said} ${words.needsFilter}`).toMatch(/public repository/);
      });
    }

    it(`${id}: the Korean says the same facts, and each choice its own`, () => {
      for (const runs of TEMPLATE_RUNS) {
        const facts = factsOf(made(id, runs));
        const [en, ko] = [runWords(english.workflows, id, runs), runWords(korean.workflows, id, runs)];
        expect(ko.what.includes("PR")).toBe(facts.pushes);
        expect(`${ko.what} ${ko.risk}`.includes("auto")).toBe(facts.auto);
        for (const part of ["description", "what", "risk", "again", "needsFilter"] as const) expect([part, numbers(ko[part])]).toEqual([part, numbers(en[part])]);
      }
      const [alone, asks] = [runWords(korean.workflows, id, "alone"), runWords(korean.workflows, id, "asks")];
      expect(alone.what).not.toBe(asks.what);
      // The line at the top does not change with the choice: the dialog stays where it is.
      expect(alone.description).toBe(asks.description);
    });
  }
});
