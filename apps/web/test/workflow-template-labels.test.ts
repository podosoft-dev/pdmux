import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { TEMPLATE_RUNS, WORKFLOW_TEMPLATE_IDS, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

/** Label-like names that are not labels: folders on the host, the ref a release is recorded in, the file a template is saved as, and the line a command reports its cost with. */
const NOT_LABELS = new Set(["pdmux-tasks", "pdmux-template", "pdmux-report", "pdmux-worktrees", "pdmux-run", "pdmux-base", "pdmux/released"]);

function strings(value: unknown, key = "", found: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof value === "string") found.push([key, value]);
  else if (Array.isArray(value)) for (const item of value) strings(item, key, found);
  else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) strings(item, /label/i.test(key) ? key : name, found);
  return found;
}

/** The steps and triggers that read or change an issue: elsewhere `labels` names the ways out of a step. */
const labelsOf = (node: { type: string; config: unknown }) => (/issue/i.test(node.type) ? strings(node.config).filter(([key, text]) => /label/i.test(key) && text.trim() !== "") : []);
const ours = (text: string) => (text.match(/\bpdmux[-:/][a-z][a-z-]*/g) ?? []).filter((name) => !NOT_LABELS.has(name));
const made = (answers: Partial<TemplateAnswers>) =>
  WORKFLOW_TEMPLATE_IDS.flatMap((id) =>
    TEMPLATE_RUNS.flatMap((runs) =>
      ([["en", english], ["ko", korean]] as const).map(([locale, copy]) => ({
        name: `${id} ${runs} ${locale}`,
        definition: workflowTemplate(id, copy.workflows.templates, locale, { connection: "github", project: "acme/practice", label: "", progress: null, runs, ...answers } as TemplateAnswers),
      })),
    ),
  );

describe("[TC-PDWEB-404] a new workflow names and uses only the labels a person typed", () => {
  it("no text of the workflows pages carries a label name of pdmux, in both languages", () => {
    for (const [locale, copy] of [["en", english], ["ko", korean]] as const) {
      for (const [key, text] of strings(copy.workflows)) expect(ours(text), `${locale} ${key}`).toEqual([]);
    }
  });

  it("a template whose label questions are left empty filters by, adds and removes no label", () => {
    for (const { name, definition } of made({})) {
      const labels = definition.nodes.flatMap(labelsOf);
      expect(labels, name).toEqual([]);
    }
  });

  it("a template uses the typed names and no other", () => {
    const typed = ["team-ready", "team-doing", "team-done", "team-held"];
    const progress = { started: "team-doing", done: "team-done", blocked: "team-held" };
    const used = new Set<string>();
    for (const { name, definition } of made({ label: "team-ready", progress })) {
      for (const node of definition.nodes) {
        for (const [key, text] of labelsOf(node)) {
          used.add(text);
          expect(typed, `${name} ${node.id} ${key}`).toContain(text);
        }
        for (const [key, text] of strings(node.config)) expect(ours(text), `${name} ${node.id} ${key}`).toEqual([]);
      }
    }
    // Every typed name is used somewhere: the check above cannot pass by finding no label at all.
    expect([...used].sort()).toEqual([...typed].sort());
  });
});
