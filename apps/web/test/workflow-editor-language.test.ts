import { BUILTIN_PROGRAM_HINTS, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowEdges, toFlowNodes } from "../src/lib/workflows/canvas-model";
import { wouldSendOf, wouldSendRows } from "../src/lib/workflows/dry-run-view";
import { defaultConfig, indexIssues } from "../src/lib/workflows/graph";
import { edgeConditionLabel, fieldLabel, newNodeWords, nodeSummary, typeLabel } from "../src/lib/workflows/node-form";
import { valueLabel } from "../src/lib/workflows/value-label";

const copy = ko.workflows;
const position = { x: 0, y: 0 };

describe("[TC-PDWEB-580] Korean workflow editor", () => {
  it("covers every built-in node, field and effort without falling back to identifiers", () => {
    for (const [type, spec] of Object.entries(WORKFLOW_NODE_TYPES)) {
      expect(typeLabel(type, copy), type).not.toBe(type);
      for (const name of Object.keys(spec.fields)) {
        expect(fieldLabel(type, name, copy), `${type}.${name}`).not.toBe(name);
      }
    }
    for (const program of Object.values(BUILTIN_PROGRAM_HINTS)) {
      for (const effort of program.efforts ?? []) {
        expect(valueLabel("effort", effort, copy), effort).toMatch(/\p{Script=Hangul}/u);
      }
    }
  });

  it("shows the same effort on cards and in previews and preserves custom values", () => {
    const node = { id: "start", type: "agent.start", config: { effort: "high" }, position };
    const summary = nodeSummary(node, copy, "ko");
    expect(summary).not.toBe("high");
    expect(summary).toBe(copy.values.effort.high);
    expect(nodeSummary({ ...node, config: { effort: "custom" } }, copy, "ko")).toBe("custom");
    const view = wouldSendOf({ sent: false, wouldSend: { kind: "agent-run", effort: "high" } });
    expect(wouldSendRows(view!, copy, "ko").map((row) => row.text)).toContain(summary);
    expect(node.config.effort).toBe("high");
  });

  it("gives new task outcomes display names without changing branch identifiers", () => {
    const config = defaultConfig("agent.task", newNodeWords(copy, "ko-KR"));
    const node = { type: "agent.task", config };
    expect(edgeConditionLabel(node, "done", copy, "ko")).toBe(copy.templates.issueEndToEnd.outcomeDone);
    expect(edgeConditionLabel(node, "blocked", copy, "ko")).toBe(copy.templates.issueEndToEnd.outcomeBlocked);
    expect(edgeConditionLabel(node, "done", en.workflows, "en")).toBe("done");
    expect(edgeConditionLabel({ ...node, config: { ...config, outcomes: [{ name: "done", pattern: "^DONE" }] } }, "done", copy, "ko")).toBe("done");
  });

  it("localizes graph descriptions and the delay unit", () => {
    const definition: WorkflowDefinition = {
      schema: WORKFLOW_SCHEMA, name: "Delay", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position },
        { id: "wait", type: "delay", config: { ms: 60000 }, position: { x: 400, y: 0 } },
      ],
      edges: [{ id: "e", from: "start", to: "wait", when: "success" }],
    };
    const issues = indexIssues([]);
    const nodes = toFlowNodes(definition, issues, copy, [], undefined, "ko");
    expect(nodes[1]?.data.summary).toBe(copy.elapsed.seconds.replace("{s}", "60"));
    expect(nodes[0]?.domAttributes?.["aria-roledescription"]).toBe(copy.editor.canvasWords.nodeRole);
    const [edge] = toFlowEdges(definition, issues, copy);
    expect(edge?.ariaLabel).toBe(copy.editor.edgeMenu.replace("{from}", "start").replace("{to}", "wait"));
  });
});
