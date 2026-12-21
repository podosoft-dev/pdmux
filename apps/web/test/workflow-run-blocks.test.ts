import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { blockRows } from "../src/lib/workflows/run-blocks";
import { timelineEvents } from "../src/lib/workflows/run-changes";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const position = { x: 0, y: 0 };
const source: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA, name: "Run", inputs: [], edges: [],
  nodes: [
    { id: "write", type: "block.call", config: { block: "report" }, position },
    { id: "write__older", type: "notify", config: {}, position },
  ],
  blocks: [{
    id: "report", name: "Report", inputs: [], entry: "begin", edges: [], exits: [{ from: "end", when: "success", result: "done" }],
    nodes: ["begin", "end"].map((id) => ({ id, type: "notify", config: {}, position })),
  }],
};

function step(id: string, nodeId: string, pass: number): WorkflowStepView {
  const at = "2026-12-21T00:00:00Z";
  return {
    id, nodeId, nodeType: "notify", status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, pass, createdAt: at, startedAt: at, finishedAt: at,
  };
}
const steps = [
  step("a", "write__begin", 1), step("b", "write__end", 1), step("c", "write__begin", 2), step("d", "write__end", 2), step("e", "write__older", 0),
];

it("[TC-PDAUTO-704] counts only retained, declared steps of a call, separately for each repeat pass", () => {
  const { entries } = timelineEvents(steps, [], 4);
  expect(blockRows(null, entries).size).toBe(0);
  const blocks = blockRows(source, entries);
  expect(blocks.get("b")).toMatchObject({ first: "b", pass: 1, count: 1 });
  expect(blocks.get("c")).toMatchObject({ first: "c", pass: 2, count: 2 });
  expect(blocks.get("d")).toBe(blocks.get("c"));
  expect(blocks.has("e")).toBe(false);
});

it("[TC-PDAUTO-704] names each pass once and keeps all the original step lines under it", () => {
  for (const [locale, messages] of [["en", english], ["ko", korean]] as const) {
    page.data = { locale, messages };
    const { body } = render(RunTimeline, { props: { steps, definition: null, original: source, selected: null, now: 0, onSelect: () => undefined } });
    expect(body.match(/data-testid="workflow-timeline-block"/g)).toHaveLength(2);
    expect(body.match(/data-testid="workflow-timeline-entry"/g)).toHaveLength(5);
    expect(body).toContain(messages.workflows.runView.blockCall.replace("{number}", "1").replace("{name}", "Report"));
    expect(body).toContain(messages.workflows.runView.blockSteps.replace("{count}", "2"));
  }
});
