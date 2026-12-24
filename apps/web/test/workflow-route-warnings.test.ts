import { execRouteWarnings, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { editorWarnings, warningName, type SaveWarning } from "../src/lib/workflows/save-warnings";
import { workflowTemplate, WORKFLOW_TEMPLATE_IDS, type TemplateAnswers } from "../src/lib/workflows/templates";

const release = { folder: "/srv/app", deployTest: "true", checkTest: "true", deployProduction: "true", checkProduction: "true", host: "" };
const ANSWERS: Array<TemplateAnswers | undefined> = [
  undefined,
  ...(["alone", "asks"] as const).flatMap((runs) => ["github", "jira"].map((connection): TemplateAnswers => (
    { connection, project: connection === "jira" ? "PRAC" : "acme/practice", label: "queue", progress: null, runs, release: { ...release, approval: "person" } }
  ))),
];

describe("[TC-PDAUTO-883] no built-in template is saved with a warning about its own lines", () => {
  it("says nothing of any template, in both languages, however its questions are answered", () => {
    const told: string[] = [];
    let commands = 0;
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      for (const [locale, copy] of [["en", english], ["ko", korean]] as const) {
        for (const answers of ANSWERS) {
          const made = workflowTemplate(id, copy.workflows.templates, locale, answers);
          const parsed = parseWorkflow(made);
          const graph = parsed.ok ? parsed.definition : made;
          commands += graph.nodes.filter((node) => node.type === "host.exec" && node.config.outcomes !== undefined).length;
          told.push(...execRouteWarnings(graph).map((warning) => `${id} ${warning.nodeId} ${warning.code}`));
        }
      }
    }
    expect(commands).toBeGreaterThan(0);
    expect([...new Set(told)]).toEqual([]);
  });
});

const node = (id: string, type: string, config: Record<string, unknown> = {}): WorkflowNode => ({ id, type, config, position: { x: 0, y: 0 } });
/** A command with the outcome `gone`, which has an English label and no line, and a success line. */
const draft: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "Routes",
  inputs: [],
  nodes: [
    node("start", "trigger.manual"),
    node("probe", "host.exec", { command: "probe", outcomes: [{ name: "gone", when: { exit: 0, match: "^GONE$" }, labels: { en: "missing" } }] }),
    node("yes", "delay", { ms: 1_000 }),
  ],
  edges: [{ id: "e1", from: "start", to: "probe", when: "success" }, { id: "e2", from: "probe", to: "yes", when: "success" }],
};
const gone: SaveWarning = { nodeId: "probe", name: "gone", code: "OUTCOME_FOLLOWS_SUCCESS" };
const lost: SaveWarning = { nodeId: "pick", name: "lost", code: "AI_UNKNOWN" };

describe("[TC-PDAUTO-886] what the editor warns of", () => {
  it("reads the draft's lines whether or not the AIs are known, and takes only the AI's warnings from the saved answer", () => {
    expect(editorWarnings(draft, draft, null, [gone, lost])).toEqual([gone, lost]);
    expect(editorWarnings(draft, draft, [], [gone, lost])).toEqual([gone]);
    const drawn = { ...draft, edges: [...draft.edges, { id: "e3", from: "probe", to: "yes", when: "gone" }] };
    expect(editorWarnings(drawn, drawn, null, [gone])).toEqual([]);
  });

  it("says an outcome's name in the screen's language, and an AI's as written", () => {
    expect([warningName(gone, draft, "en"), warningName(gone, draft, "ko"), warningName(lost, draft, "en")]).toEqual(["missing", "gone", "lost"]);
  });
});

describe("[TC-PDAUTO-887] both warnings have their sentence", () => {
  it.each([["en", english], ["ko", korean]] as const)("in %s", (_, { workflows }) => {
    const words: Record<string, string> = workflows.editor.warningText;
    expect(words.OUTCOME_FOLLOWS_SUCCESS).toContain("{name}");
    expect(words.OUTCOME_OTHERS_END?.length).toBeGreaterThan(20);
  });
});
