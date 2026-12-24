/**
 * What the new-workflow dialog asks before it makes an issue template, and what the answers
 * make: a label appears in the definition only when the person wrote it, a step that would
 * change nothing is left out with its neighbours joined, and an answer the definition's own
 * check would refuse is refused here first, at its field.
 */
import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GALLERY_ISSUE_SKIP, TEMPLATE_QUESTIONS, WORKFLOW_TEMPLATE_IDS, templateAnswerProblems, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

const ISSUE_TEMPLATES = ["issueEndToEnd", "githubIssues", "jiraIssues"] as const;
const LABEL_KEYS = ["labels", "addLabels", "removeLabels"] as const;

const required = (id: (typeof ISSUE_TEMPLATES)[number]): TemplateAnswers => ({ connection: "tracker", project: id === "jiraIssues" ? "OPS" : "octo/app", label: "", progress: null });
const labelsOf = (definition: WorkflowDefinition): string[] =>
  definition.nodes.flatMap((node) => LABEL_KEYS.flatMap((key) => (Array.isArray(node.config[key]) ? (node.config[key] as string[]) : [])));
const dangling = (definition: WorkflowDefinition): string[] => {
  const ids = new Set(definition.nodes.map((node) => node.id));
  return definition.edges.filter((edge) => !ids.has(edge.from) || !ids.has(edge.to)).map((edge) => edge.id);
};

describe("[TC-PDFLOW-617] an issue template holds only the labels the person wrote", () => {
  it("asks for the issue templates only, by the tracker each one reads", () => {
    expect(Object.keys(TEMPLATE_QUESTIONS).sort()).toEqual([...ISSUE_TEMPLATES, "issueDelivery", "release"].sort());
    expect(WORKFLOW_TEMPLATE_IDS.filter((id) => TEMPLATE_QUESTIONS[id]).map((id) => [id, TEMPLATE_QUESTIONS[id]?.tracker, TEMPLATE_QUESTIONS[id]?.progress])).toEqual([
      ["issueEndToEnd", "github", false],
      ["issueDelivery", "github", false],
      ["release", null, false],
      ["githubIssues", "github", true],
      ["jiraIssues", "jira", true],
    ]);
  });

  for (const id of ISSUE_TEMPLATES) {
    for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
      it(`${id} (${locale}): with only the required answers, no label at all, the queue's skip, and no step left without a neighbour`, () => {
        const definition = workflowTemplate(id, catalog.workflows.templates, locale, required(id));
        expect(parseWorkflow(definition).ok).toBe(true);
        expect(labelsOf(definition)).toEqual([]);
        const find = definition.nodes.find((node) => node.id === "find");
        expect(find?.config).toMatchObject({ connection: "tracker", project: required(id).project, skip: GALLERY_ISSUE_SKIP });
        // Any workflow's open run holds the issue: two queues on one repository never share one.
        expect(GALLERY_ISSUE_SKIP.held).toBe("any");
        expect(dangling(definition)).toEqual([]);
        if (id !== "issueEndToEnd") {
          expect(definition.nodes.some((node) => node.id === "claim")).toBe(false);
          expect(definition.edges.find((edge) => edge.from === "find" && edge.when === "found")?.to).toBe("gate");
          expect(definition.edges.some((edge) => edge.from === "gate" && edge.when === "skip")).toBe(false);
        } else {
          expect(definition.nodes.find((node) => node.id === "claim")?.config.repo).toBe("github.com/octo/app");
        }
      });
    }

    it(`${id}: with labels, exactly those, and the edges still meet their nodes`, () => {
      const answers: TemplateAnswers = { ...required(id), label: " queue ", progress: { started: "doing", done: "", blocked: "needs-person" } };
      const definition = workflowTemplate(id, english.workflows.templates, "en", answers);
      expect(parseWorkflow(definition).ok).toBe(true);
      const written = id === "issueEndToEnd" ? ["queue"] : ["queue", "doing", "doing", "doing", "needs-person", "doing"];
      expect(labelsOf(definition)).toEqual(written);
      expect(dangling(definition)).toEqual([]);
    });
  }

  it("the switch off writes no progress label even when its fields hold some", () => {
    const definition = workflowTemplate("githubIssues", english.workflows.templates, "en", { ...required("githubIssues"), progress: null });
    expect(labelsOf(definition)).toEqual([]);
    const ignored = workflowTemplate("issueEndToEnd", english.workflows.templates, "en", { ...required("issueEndToEnd"), progress: { started: "a", done: "b", blocked: "c" } });
    expect(labelsOf(ignored)).toEqual([]);
  });

  it("with no connection chosen, names the tracker's kind, which the editor shows as one to choose", () => {
    const definition = workflowTemplate("jiraIssues", english.workflows.templates, "en", { ...required("jiraIssues"), connection: "" });
    expect(new Set(definition.nodes.filter((node) => node.type.startsWith("issue.")).map((node) => node.config.connection))).toEqual(new Set(["jira"]));
    expect(parseWorkflow(definition).ok).toBe(true);
  });
});

describe("[TC-PDFLOW-618] an answer the definition would refuse is refused at its field", () => {
  const github = TEMPLATE_QUESTIONS.githubIssues;
  const jira = TEMPLATE_QUESTIONS.jiraIssues;
  const answers = (patch: Partial<TemplateAnswers>): TemplateAnswers => ({ connection: "", project: "octo/app", label: "", progress: null, ...patch });

  it("needs the repository or the project key, in the tracker's own shape", () => {
    if (!github || !jira) throw new Error("the queue templates ask");
    expect(templateAnswerProblems(github, answers({ project: "  " }))).toEqual({ project: "required" });
    expect(templateAnswerProblems(github, answers({ project: "octo" }))).toEqual({ project: "repo" });
    expect(templateAnswerProblems(github, answers({ project: "octo/.." }))).toEqual({ project: "repo" });
    expect(templateAnswerProblems(github, answers({ project: " octo/app " }))).toEqual({});
    expect(templateAnswerProblems(jira, answers({ project: "" }))).toEqual({ project: "required" });
    expect(templateAnswerProblems(jira, answers({ project: "ops" }))).toEqual({ project: "key" });
    expect(templateAnswerProblems(jira, answers({ project: "octo/app" }))).toEqual({ project: "key" });
    expect(templateAnswerProblems(jira, answers({ project: "OPS_2" }))).toEqual({});
  });

  it("checks every label written, and a label written twice", () => {
    if (!github || !jira) throw new Error("the queue templates ask");
    expect(templateAnswerProblems(github, answers({ label: "a,b" }))).toEqual({ label: "label" });
    expect(templateAnswerProblems(github, answers({ label: "good first 🐛" }))).toEqual({});
    expect(templateAnswerProblems(jira, answers({ project: "OPS", label: "two words" }))).toEqual({ label: "labelSpace" });
    const progress = { started: "Queue", done: 'say "done"', blocked: "" };
    expect(templateAnswerProblems(github, answers({ label: "queue", progress }))).toEqual({ started: "duplicate", done: "label" });
    // The switch's fields are read only when the template offers it.
    expect(templateAnswerProblems({ tracker: "github", progress: false }, answers({ label: "queue", progress }))).toEqual({});
  });

  it("[TC-PDFLOW-618] a connection is chosen when the dialog lists one or more, and only then", () => {
    if (!github) throw new Error("the queue templates ask");
    expect(templateAnswerProblems(github, answers({}), 2)).toEqual({ connection: "required" });
    expect(templateAnswerProblems(github, answers({ connection: "tracker" }), 2)).toEqual({});
    expect(templateAnswerProblems(github, answers({}), 0)).toEqual({});
  });

  it("[TC-PDFLOW-618] a label too long says so, by the definition's own bound; twice is without letter case on GitHub only", () => {
    if (!github || !jira) throw new Error("the queue templates ask");
    expect(templateAnswerProblems(github, answers({ label: "a".repeat(100) }))).toEqual({});
    expect(templateAnswerProblems(github, answers({ label: "a".repeat(101) }))).toEqual({ label: "tooLong" });
    // The definition's check counts code points, as a person does: 100 emoji are 100 characters.
    expect(templateAnswerProblems(github, answers({ label: "🐛".repeat(100) }))).toEqual({});
    // 101 are past the check's 100: too long, not wrongly written.
    expect(templateAnswerProblems(github, answers({ label: "🐛".repeat(101) }))).toEqual({ label: "tooLong" });
    expect(templateAnswerProblems(github, answers({ label: `${"a".repeat(120)},` }))).toEqual({ label: "label" });
    const jiraAnswers = (progress: { started: string; done: string; blocked: string }) => answers({ project: "OPS", label: "queue", progress });
    expect(templateAnswerProblems(jira, jiraAnswers({ started: "Queue", done: "", blocked: "" }))).toEqual({});
    expect(templateAnswerProblems(jira, jiraAnswers({ started: "queue", done: "", blocked: "" }))).toEqual({ started: "duplicate" });
  });

  it("a template made from refused answers would not save, which is why the dialog stops first", () => {
    const definition = workflowTemplate("githubIssues", english.workflows.templates, "en", answers({ project: "octo", label: "a,b" }));
    expect(parseWorkflow(definition).ok).toBe(false);
  });
});

describe("[TC-PDFLOW-640] no label of ours is in the words, the docs or what the gallery makes", () => {
  const ours = /pdmux-(auto|working|done|blocked)/;
  const docs = fileURLToPath(new URL("../../../docs/", import.meta.url));

  it("the catalogues and the product docs name none", () => {
    for (const catalog of [english, korean]) expect(JSON.stringify(catalog).match(ours)?.[0] ?? null).toBeNull();
    const files = readdirSync(docs, { recursive: true }).map(String).filter((name) => name.endsWith(".md"));
    expect(files.length).toBeGreaterThan(5);
    expect(files.filter((name) => ours.test(readFileSync(`${docs}${name}`, "utf8")))).toEqual([]);
  });

  it("no template holds one, asked or not", () => {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
        const asked = TEMPLATE_QUESTIONS[id] ? [undefined, { connection: "tracker", project: id === "jiraIssues" ? "OPS" : "octo/app", label: "", progress: { started: "", done: "", blocked: "" } }] : [undefined];
        for (const answers of asked) expect(JSON.stringify(workflowTemplate(id, catalog.workflows.templates, locale, answers)).match(ours)?.[0] ?? null).toBeNull();
      }
    }
  });
});
