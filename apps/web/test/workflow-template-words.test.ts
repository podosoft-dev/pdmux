import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { workflowTemplate, type TemplateAnswers, type WorkflowTemplateId } from "../src/lib/workflows/templates";

const WORDS = "{{ nodes.work.output.words }}";
const answers = (runs: "alone" | "asks"): TemplateAnswers => ({ connection: "github", project: "acme/practice", label: "pdmux-queue", progress: null, runs });

/** Every template that comments, run without a person, in both languages. A person who answers reads the session (TC-PDFLOW-644 keeps that template as it was). */
const MADE: Array<[string, WorkflowDefinition]> = (["githubIssues", "jiraIssues", "issueEndToEnd"] as WorkflowTemplateId[]).flatMap((id) =>
  (["alone"] as const).flatMap((runs) =>
    ([["en", english], ["ko", korean]] as const).map(([locale, copy]): [string, WorkflowDefinition] => [`${id} ${runs} ${locale}`, workflowTemplate(id, copy.workflows.templates, locale, answers(runs))]),
  ),
);

const comments = (definition: WorkflowDefinition) => definition.nodes.filter((node) => node.type === "issue.update" && typeof node.config.comment === "string");
const into = (definition: WorkflowDefinition, id: string) => definition.edges.filter((edge) => edge.to === id);

describe("[TC-PDWEB-393] an issue's comment quotes the CLI's own words when it wrote some", () => {
  it("each comment that quotes them is reached only on a condition's true branch that asks whether there are any, and its plain twin on the other", () => {
    for (const [name, definition] of MADE) {
      expect(parseWorkflow(definition).ok, name).toBe(true);
      const quoting = comments(definition).filter((node) => String(node.config.comment).includes(WORDS));
      expect(quoting.length, name).toBeGreaterThan(0);
      for (const node of quoting) {
        const ways = into(definition, node.id);
        expect(ways.length, `${name} ${node.id}`).toBe(1);
        const gate = definition.nodes.find((candidate) => candidate.id === ways[0]?.from);
        expect([gate?.type, gate?.config.op, gate?.config.left, ways[0]?.when], `${name} ${node.id}`).toEqual(["condition", "exists", WORDS, "true"]);
        const plain = definition.edges.filter((edge) => edge.from === gate?.id && edge.when !== "true").map((edge) => definition.nodes.find((candidate) => candidate.id === edge.to));
        expect(plain.map((other) => other?.type), `${name} ${node.id}`).toEqual(["issue.update", "issue.update"]);
        // The general sentence stays the one it was, and does not quote.
        expect(String(plain[0]?.config.comment), `${name} ${node.id}`).not.toContain(WORDS);
        // Every other way into the plain comment goes through the same question.
        expect(into(definition, plain[0]?.id ?? "").every((edge) => edge.from === gate?.id), `${name} ${node.id}`).toBe(true);
      }
    }
  });

  it("[TC-PDFLOW-718] a comment that names the pull request says the quoted words were written before the push", () => {
    // The work step may not push, so its words say "not pushed yet" beside a pull request that is open.
    const opened = MADE.flatMap(([name, definition]) => comments(definition).map((node) => [name, String(node.config.comment)] as const)).filter(([, text]) => text.includes("{{ nodes.ship.output.value }}") && text.includes(WORDS));
    expect(opened.map(([name]) => name)).toEqual(["issueEndToEnd alone en", "issueEndToEnd alone ko"]);
    for (const [name, text] of opened) {
      const lead = text.slice(text.indexOf("{{ nodes.ship.output.value }}"), text.indexOf(WORDS));
      expect(lead, name).toContain(name.endsWith("en") ? "Before the push" : "푸시하기 전에");
    }
  });

  it("the comments that quote say the state in pdmux's own words, show no DONE line and name no tool word", () => {
    for (const [name, definition] of MADE) {
      for (const node of comments(definition).filter((entry) => String(entry.config.comment).includes(WORDS))) {
        const text = String(node.config.comment);
        expect(text.includes("{{ nodes.work.output.value }}"), `${name} ${node.id}`).toBe(false);
        expect(text, `${name} ${node.id}`).toMatch(/“\{\{ nodes\.work\.output\.words \}\}”/);
        expect(text, `${name} ${node.id}`).not.toMatch(/\brun\b/);
        expect(text, `${name} ${node.id}`).not.toContain(korean.workflows.runView.title);
      }
    }
  });

  it("the CLI is asked for its words to the issue's writer, in the issue's language, apart from its first line", () => {
    for (const [name, definition] of MADE) {
      const task = definition.nodes.find((node) => node.id === "work");
      const text = String(task?.config.text);
      if (name.endsWith("en")) {
        expect(text, name).toMatch(/On the lines after that first line, write one to three sentences for the person who wrote the issue, in the language of the issue/);
        continue;
      }
      // In Korean, the catalogue's own text of the same key: all of it between its placeholders is in the task.
      const copy = korean.workflows.templates;
      const asked = name.startsWith("issueEndToEnd") ? copy.issueEndToEnd.taskWords : copy.issueQueue.task;
      for (const piece of asked.split(/\{[^{}]*\}+/).map((part) => part.replace(/^\{+|\{+$/g, "").trim()).filter(Boolean)) expect(text, name).toContain(piece);
    }
  });
});
