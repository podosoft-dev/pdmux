/**
 * An issue template's "how it runs": without a person, the definition has no step that waits for
 * one (no approval, auto mode, an AI answers in every step that waits for a turn) and needs a label
 * or an author; asking a person makes exactly the definition the templates made before the choice.
 * The server's own check of the definitions without a person is `[TC-PDFLOW-645]` in
 * `apps/api/src/workflows/workflow-engine.spec.ts`, from the copy kept beside the other fixtures.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseWorkflow, TASK_TYPE, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { templateAnswerProblems, templateDescription, templateNeedsFilter, TEMPLATE_QUESTIONS, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

const ALONE_FIXTURE = fileURLToPath(new URL("../../api/src/workflows/fixtures/alone-templates.json", import.meta.url));
const BEFORE = {
  issueEndToEnd: fileURLToPath(new URL("../../api/src/workflows/fixtures/issue-template.json", import.meta.url)),
  githubIssues: fileURLToPath(new URL("../../api/src/workflows/fixtures/queue-template.json", import.meta.url)),
};
const ISSUE_TEMPLATES = ["issueEndToEnd", "githubIssues", "jiraIssues"] as const;
type IssueTemplate = (typeof ISSUE_TEMPLATES)[number];

const alone = (id: IssueTemplate, more: Partial<TemplateAnswers> = {}): TemplateAnswers => ({
  connection: "tracker",
  project: id === "jiraIssues" ? "OPS" : "octo/app",
  label: "",
  author: "reporter",
  runs: "alone",
  progress: null,
  ...more,
});
const next = (definition: WorkflowDefinition, from: string, when: string): string | undefined =>
  definition.edges.find((edge) => edge.from === from && edge.when === when)?.to;
const byId = (definition: WorkflowDefinition, id: string) => definition.nodes.find((node) => node.id === id);
const TURN_STEPS = new Set([TASK_TYPE, "agent.wait"]);

describe("[TC-PDFLOW-644] without a person, no step waits for one; asking a person is the template of before", () => {
  for (const id of ISSUE_TEMPLATES) {
    for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
      it(`${id} (${locale}): no approval, auto mode, an AI answers in every step that waits for a turn, and the definition saves`, () => {
        const definition = workflowTemplate(id, catalog.workflows.templates, locale, alone(id, { progress: { started: "doing", done: "", blocked: "stuck" } }));
        expect(parseWorkflow(definition).ok).toBe(true);
        expect(definition.allowBypass).toBeUndefined();
        expect(definition.nodes.filter((node) => node.type === "approval")).toEqual([]);
        const starts = definition.nodes.filter((node) => node.type === "agent.start");
        expect(starts.map((node) => node.config.permissionMode)).toEqual(["auto"]);
        const turns = definition.nodes.filter((node) => TURN_STEPS.has(node.type));
        expect(turns.length).toBeGreaterThan(0);
        for (const turn of turns) expect([turn.id, turn.config.questions]).toEqual([turn.id, { by: "ai" }]);
        const ids = new Set(definition.nodes.map((node) => node.id));
        expect(definition.edges.filter((edge) => !ids.has(edge.from) || !ids.has(edge.to))).toEqual([]);
        expect(byId(definition, "find")?.config.author).toBe("reporter");
      });
    }
  }

  it("issue to pull request: the checked work goes straight to the push, and a refused push says why to the person", () => {
    const words = english.workflows.templates.issueEndToEnd;
    const definition = workflowTemplate("issueEndToEnd", english.workflows.templates, "en", alone("issueEndToEnd"));
    expect(next(definition, "tries", "done")).toBe("ship");
    expect(next(definition, "ship", "failure")).toBe("unshipped");
    expect(byId(definition, "unshipped")?.config.message).toBe(words.unshippedAlone);
    expect(definition.description).toBe(words.aboutAlone);
    expect(byId(definition, "ship")?.config.questions).toEqual({ by: "ai" });
  });

  it("a queue: one task decides done or not; anything but DONE leaves the issue to a person", () => {
    const definition = workflowTemplate("githubIssues", english.workflows.templates, "en", alone("githubIssues"));
    expect(next(definition, "find", "found")).toBe("pick");
    expect(next(definition, "launch", "success")).toBe("work");
    expect(["done", "blocked", "no-result", "intervened"].map((when) => next(definition, "work", when))).toEqual(["finish", "hold", "hold", "hold"]);
    expect(byId(definition, "work")?.config.text).toBe(english.workflows.templates.issueQueue.task);
  });

  it("needs a label or an author without a person, and neither when a person is asked", () => {
    expect(templateNeedsFilter(alone("githubIssues", { author: "" }))).toBe(true);
    expect(templateNeedsFilter(alone("githubIssues", { author: "  ", label: " " }))).toBe(true);
    expect(templateNeedsFilter(alone("githubIssues", { author: "", label: "queue" }))).toBe(false);
    expect(templateNeedsFilter(alone("githubIssues"))).toBe(false);
    expect(templateNeedsFilter(alone("githubIssues", { author: "", runs: "asks" }))).toBe(false);
  });

  it("an author in another shape than the definition's is refused at its field", () => {
    const questions = TEMPLATE_QUESTIONS.githubIssues;
    if (!questions) throw new Error("githubIssues asks");
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "two words" }))).toEqual({ author: "author" });
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "a".repeat(129) }))).toEqual({ author: "author" });
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "557058:f1-a" }))).toEqual({});
  });

  it("the line at the top follows how it runs: without a person it never says it asks", () => {
    for (const catalogue of [english, korean]) {
      const copy = catalogue.workflows.templates;
      for (const id of ISSUE_TEMPLATES) {
        expect(templateDescription(copy, id, "alone")).toBe(copy[id].descriptionAlone);
        expect(templateDescription(copy, id, undefined)).toBe(copy[id].descriptionAlone);
        expect(templateDescription(copy, id, "asks")).toBe(copy[id].description);
        expect(copy[id].descriptionAlone).not.toBe(copy[id].description);
      }
      expect(templateDescription(copy, "blank", undefined)).toBe(copy.blank.description);
    }
  });

  it("both descriptions say an answer in the pdmux terminal keeps the run going, not that it hands the run over", () => {
    const words = english.workflows.templates.issueEndToEnd;
    for (const text of [words.about, words.aboutAlone]) {
      expect(text).not.toMatch(/hands the run over/);
      expect(text).toContain("keeps the run going; anything else typed there stops it");
    }
  });

  for (const [id, file] of Object.entries(BEFORE)) {
    it(`${id}: asking a person makes the definition kept from before the choice existed`, () => {
      const definition = workflowTemplate(id as IssueTemplate, english.workflows.templates, "en", { connection: "github", project: "acme/app", label: "", author: "", runs: "asks", progress: null });
      expect(JSON.parse(JSON.stringify(definition))).toEqual(JSON.parse(readFileSync(file, "utf8")));
    });
  }

  it("the server's copy is the three templates without a person, in English, picked by an author", () => {
    const made = Object.fromEntries(ISSUE_TEMPLATES.map((id) => [id, workflowTemplate(id, english.workflows.templates, "en", alone(id))]));
    if (process.env.UPDATE_TEMPLATE_FIXTURE === "1") writeFileSync(ALONE_FIXTURE, `${JSON.stringify(made, null, 2)}\n`);
    expect(JSON.parse(readFileSync(ALONE_FIXTURE, "utf8"))).toEqual(JSON.parse(JSON.stringify(made)));
  });
});
