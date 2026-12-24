import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { pullRequestPattern, workflowTemplate, WORKFLOW_TEMPLATE_IDS, type TemplateAnswers } from "../src/lib/workflows/templates";

/**
 * What a template may put in a text that leaves pdmux, and what made each fit for it. A text the
 * CLI, an issue or a screen wrote reaches such a text only through one of these.
 */
const ON_THE_TRACKER: Record<string, string> = {
  "subject.key": "the tracker's own key of the issue the comment is on",
  "nodes.find.output.key": "the tracker's own key of the issue the comment is on",
  "nodes.find.output.number": "the tracker's own number of that issue",
  "repeat.tries.pass": "a count",
  "repeat.tries.max": "a count",
  "nodes.work.output.words": "cliWords: masked, no path, host, mention, reference, image, HTML, link or hidden text",
  "nodes.work.output.detail": "taskDetail: commit hashes and nothing else",
  "nodes.ship.output.value": "the ship task's only outcome is the line that is a pull request address of the repository (asserted below)",
};

/** Told to the owner's own targets, whose senders call nobody (Discord `allowed_mentions`, Slack escaping). */
const TO_THE_OWNER: Record<string, string> = {
  ...ON_THE_TRACKER,
  "subject.url": "the tracker's address of the issue",
  "nodes.find.output.url": "the tracker's address of the issue",
  "nodes.find.output.title": "the issue's title, told only to the owner",
  "nodes.read.output.title": "the issue's title, told only to the owner",
  "inputs.reason": "what the person who started the run wrote",
  "nodes.check.output.stderr": "the owner's own command",
  "nodes.check.output.exitCode": "a number",
  "nodes.place.output.stdout": "a sentence of the template's own script, which prints no output of another program",
  "nodes.clear.output.stdout": "a sentence of the template's own script, which prints no output of another program",
  "nodes.swept.output.stdout": "a sentence of the template's own script, which prints no output of another program",
  "nodes.look.output.stdout": "a commit's hash, or a sentence of the template's own script, which prints no output of another program",
  "nodes.commits.output.stdout": "the subjects of the repository's own commits, asked of the owner and in no notification",
  "nodes.deployTest.output.exitCode": "a number",
  "nodes.checkTest.output.exitCode": "a number",
  "nodes.deployProduction.output.exitCode": "a number",
  "nodes.checkProduction.output.exitCode": "a number",
  "nodes.triage.output.reason": "the judge's reason, which its prompt asks to hold no secret, told only to the owner",
  "end.message": "the hand-over's own text ([TC-PDAUTO-846] holds what it names) or the engine's sentence of the step that failed",
  "end.nodeId": "the step's name",
  "end.status": "one of three words",
  "end.giveBack": "one of the engine's words for what became of the issue, or empty",
  "end.giveBackReason": "one of the engine's words for why there is none, or empty",
};

/** The texts of a node that leave pdmux: on the tracker, or told to people. */
const PUBLIC: Record<string, { fields: string[]; allowed: Record<string, string> }> = {
  "issue.update": { fields: ["comment"], allowed: ON_THE_TRACKER },
  "issue.create": { fields: ["title", "body", "comment"], allowed: ON_THE_TRACKER },
  notify: { fields: ["title", "message"], allowed: TO_THE_OWNER },
  approval: { fields: ["title", "message"], allowed: TO_THE_OWNER },
};

const ANSWERS: Array<[string, TemplateAnswers]> = (["alone", "asks"] as const).flatMap((runs): Array<[string, TemplateAnswers]> => [
  [`github ${runs}`, { connection: "github", project: "acme/practice", label: "pdmux-queue", progress: null, runs }],
  [`jira ${runs}`, { connection: "jira", project: "PRAC", label: "pdmux-queue", progress: null, runs }],
]);

/** Every template, in both languages, with every way of answering its questions. */
const MADE: Array<[string, WorkflowDefinition]> = WORKFLOW_TEMPLATE_IDS.flatMap((id) =>
  ([["en", english], ["ko", korean]] as const).flatMap(([locale, copy]) => [
    [`${id} ${locale}`, workflowTemplate(id, copy.workflows.templates, locale)] as [string, WorkflowDefinition],
    ...ANSWERS.map(([name, answers]): [string, WorkflowDefinition] => [`${id} ${locale} ${name}`, workflowTemplate(id, copy.workflows.templates, locale, answers)]),
  ]),
);

const placeholders = (text: string): string[] => [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((match) => match[1] ?? "");

describe("[TC-PDFLOW-701] a public text of a template holds only outputs that were made fit for it", () => {
  it("names only the cleaned outputs in every comment, notification and question it sends", () => {
    let seen = 0;
    for (const [name, definition] of MADE) {
      for (const node of definition.nodes) {
        const rule = PUBLIC[node.type];
        if (!rule) continue;
        for (const field of rule.fields) {
          const text = node.config[field];
          if (typeof text !== "string") continue;
          seen++;
          for (const path of placeholders(text)) expect(rule.allowed[path], `${name} ${node.id}.${field}: ${path}`).toBeDefined();
        }
      }
    }
    expect(seen).toBeGreaterThan(40);
  });

  it("quotes the ship task's line only where that line can be nothing but the repository's pull request address", () => {
    expect(new RegExp(pullRequestPattern("acme/practice"), "u").test("https://github.com/acme/practice/pull/12")).toBe(true);
    for (const line of ["https://github.com/acme/practice/pull/12 @everyone closes #1", "https://evil.example/acme/practice/pull/12", "https://github.com/acmeXpractice/pull/1"]) {
      expect(new RegExp(pullRequestPattern("acme/practice"), "u").test(line), line).toBe(false);
    }
    for (const [name, definition] of MADE) {
      const quoting = definition.nodes.some((node) => Object.values(node.config).some((value) => typeof value === "string" && value.includes("nodes.ship.output.value")));
      if (!quoting) continue;
      const ship = definition.nodes.find((node) => node.id === "ship");
      const repo = String(definition.nodes.find((node) => node.type === "claim.set")?.config.repo ?? definition.nodes.find((node) => node.id === "find")?.config.project ?? "").replace(/^github\.com\//, "");
      expect(parseWorkflow(definition).ok, name).toBe(true);
      expect(repo, name).not.toBe("");
      expect(ship?.config.outcomes, name).toEqual([expect.objectContaining({ pattern: pullRequestPattern(repo) })]);
    }
  });

  it("says so when the CLI named no commit, instead of quoting an empty list", () => {
    for (const [name, definition] of MADE.filter(([entry]) => /^(githubIssues|jiraIssues) .* alone$/.test(entry))) {
      for (const id of ["finish", "finishPushed", "finishSaid", "finishPushedSaid"]) {
        const ways = definition.edges.filter((edge) => edge.to === id).map((edge) => edge.from);
        const gate = (from: string) => definition.edges.filter((edge) => edge.to === from).map((edge) => edge.from);
        const named = [...ways, ...ways.flatMap(gate)].map((from) => definition.nodes.find((node) => node.id === from)).find((node) => node?.config.left === "{{ nodes.work.output.detail }}");
        expect(named?.config.op, `${name} ${id}`).toBe("exists");
        const without = definition.edges.filter((edge) => edge.from === named?.id && edge.when !== "true").map((edge) => definition.nodes.find((node) => node.id === edge.to));
        for (const plain of without) expect(String(plain?.config.comment), `${name} ${id}`).not.toContain("output.detail");
      }
    }
  });
});
