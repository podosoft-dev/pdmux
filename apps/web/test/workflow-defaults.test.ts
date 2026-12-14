import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowEdge } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowEdges, toFlowNodes } from "../src/lib/workflows/canvas-model";
import { ANY_SCOPE, defaultBranches, defaultRows, defaultScopes, defaultTargets, inheritedByNode, newDefaultRow, takenDefaults, withDefaultRows } from "../src/lib/workflows/defaults";
import { autoLayout, indexIssues, NODE_HEIGHT, NODE_WIDTH } from "../src/lib/workflows/graph";
import { mainPath, roundedPath, routePoints } from "../src/lib/workflows/layout";
import { issueText } from "../src/lib/workflows/node-form";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };

/**
 * pick → prompt → wait → check ─(true)→ done. Nothing is drawn for a failure or a question:
 * every step fails to `blocked`, and a wait that ends on a question goes to `ask`.
 */
function drafted(defaults: WorkflowDefinition["defaults"] | null = { any: { failure: "blocked" }, kinds: { "agent.wait": { waiting: "ask" } } }): WorkflowDefinition {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA,
    name: "Issue",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
      { id: "prompt", type: "agent.prompt", config: { text: "Fix it" }, position: at },
      { id: "wait", type: "agent.wait", config: {}, position: at },
      { id: "check", type: "condition", config: { left: "{{ nodes.wait.output.state }}", op: "eq", right: "idle" }, position: at },
      { id: "done", type: "notify", config: { title: "Done" }, position: at },
      { id: "ask", type: "notify", name: "It asks", config: { title: "It asks" }, position: at },
      { id: "blocked", type: "handoff", name: "Blocked", config: { message: "Over to you" }, position: at },
    ],
    edges: [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "prompt", when: "success" },
      { id: "e3", from: "prompt", to: "wait", when: "success" },
      { id: "e4", from: "wait", to: "check", when: "success" },
      { id: "e5", from: "check", to: "done", when: "true" },
      ...(defaults ? [] : [{ id: "e6", from: "wait", to: "ask", when: "waiting" }, { id: "e7", from: "prompt", to: "blocked", when: "failure" }]),
    ],
    ...(defaults ? { defaults } : {}),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return autoLayout(parsed.definition);
}

const copy = english.workflows;

function step(nodeId: string, status: WorkflowStepView["status"], branch: string | null = null): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType: "x", status, attempt: 1, branch, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
    decision: null, started: true, cleanup: false, createdAt: "2026-12-14T00:00:00.000Z", startedAt: null, finishedAt: null,
  };
}

/** The segments of a line from its source card's bottom to its target card's top, as the canvas routes it. */
function linePoints(definition: WorkflowDefinition, edge: WorkflowEdge, route: NonNullable<ReturnType<typeof toFlowEdges>[number]["data"]>["route"]): Array<{ x: number; y: number }> {
  const from = definition.nodes.find((node) => node.id === edge.from)!.position;
  const to = definition.nodes.find((node) => node.id === edge.to)!.position;
  return routePoints(route!, { x: from.x + NODE_WIDTH / 2, y: from.y + NODE_HEIGHT }, { x: to.x + NODE_WIDTH / 2, y: to.y });
}

function throughCards(definition: WorkflowDefinition, edge: WorkflowEdge, points: ReadonlyArray<{ x: number; y: number }>): string[] {
  return definition.nodes
    .filter((node) => node.id !== edge.from && node.id !== edge.to)
    .filter((node) => points.some((point, i) => i > 0
      && Math.min(point.x, points[i - 1]!.x) < node.position.x + NODE_WIDTH && Math.max(point.x, points[i - 1]!.x) > node.position.x
      && Math.min(point.y, points[i - 1]!.y) < node.position.y + NODE_HEIGHT && Math.max(point.y, points[i - 1]!.y) > node.position.y))
    .map((node) => node.id);
}

describe("[TC-PDWEB-154] the editor marks inherited branches on the card, lists them in the panel and edits them as rows", () => {
  it("draws no line for an inherited branch, marks how many a step takes, and lists each with where it comes from", () => {
    const definition = drafted();
    const nodes = toFlowNodes(definition, indexIssues([]), copy);
    expect(Object.fromEntries(nodes.filter((node) => node.data.inherited).map((node) => [node.id, node.data.inherited]))).toEqual({ pick: 1, prompt: 1, wait: 2, check: 1, done: 1, ask: 1 });
    // The hand-over ends the path and the trigger starts it: neither inherits.
    expect(nodes.find((node) => node.id === "blocked")?.data.inherited).toBeUndefined();
    expect(toFlowEdges(definition, indexIssues([]), copy).map((edge) => edge.id)).toEqual(definition.edges.map((edge) => edge.id));
    expect(inheritedByNode(definition).get("wait")?.map(({ when, to, scope }) => [when, to, scope])).toEqual([["failure", "blocked", "any"], ["waiting", "ask", "kind"]]);
    // No defaults, no marks.
    expect(toFlowNodes(drafted(null), indexIssues([]), copy).some((node) => node.data.inherited)).toBe(false);
  });

  it("places a step only a default leads to below the steps that inherit it, not beside the trigger", () => {
    const definition = drafted();
    const y = (id: string) => definition.nodes.find((node) => node.id === id)!.position.y;
    expect(y("ask")).toBeGreaterThan(y("wait"));
    expect(y("blocked")).toBeGreaterThan(y("ask"));
    expect(mainPath(definition)).toEqual(["start", "pick", "prompt", "wait", "check", "done"]);
  });

  it("turns rows into defaults and back, offers only branches the steps have, and never success", () => {
    const definition = drafted();
    const rows = defaultRows(definition.defaults);
    expect(rows).toEqual([{ scope: ANY_SCOPE, branch: "failure", target: "blocked" }, { scope: "agent.wait", branch: "waiting", target: "ask" }]);
    expect(withDefaultRows(definition, rows).defaults).toEqual(definition.defaults);
    expect("defaults" in withDefaultRows(definition, [])).toBe(false);

    expect(defaultScopes(definition)).toEqual([ANY_SCOPE, "session.pick", "agent.prompt", "agent.wait", "condition", "notify"]);
    expect(defaultBranches(definition, "agent.wait")).toEqual(["failure", "idle", "waiting", "interrupted", "intervened"]);
    expect(defaultBranches(definition, ANY_SCOPE)).toEqual(["failure", "idle", "waiting", "interrupted", "intervened", "true", "false"]);
    expect(defaultTargets(definition).map((node) => node.id)).toEqual(["pick", "prompt", "wait", "check", "done", "ask", "blocked"]);
    // A new row takes the next branch nobody named, and waits for a person to pick its target.
    expect(newDefaultRow(definition)).toEqual({ scope: ANY_SCOPE, branch: "idle", target: "" });
    const added = withDefaultRows(definition, [...rows, newDefaultRow(definition)!]);
    const result = parseWorkflow(added);
    expect(result.ok ? [] : result.issues.map(({ path, code }) => [path, code])).toEqual([["defaults.any.idle", "FIELD_REQUIRED"]]);
  });

  it("says every default and layout problem in words, in English and Korean", () => {
    for (const code of ["DEFAULT_SUCCESS", "DEFAULT_UNKNOWN_KIND", "DEFAULT_UNKNOWN_BRANCH", "DEFAULT_UNKNOWN_NODE", "DEFAULT_BAD_TARGET", "DEFAULT_CROSSES_CLEANUP", "DEFAULT_CYCLE", "POSITION_MISSING", "EDGE_MAIN_ON_FAILURE", "EDGE_MAIN_TWICE"]) {
      expect(issueText({ code }, english.workflows), code).not.toBe(english.workflows.issues.other);
      expect(issueText({ code }, korean.workflows), code).not.toBe(korean.workflows.issues.other);
    }
  });
});

describe("[TC-PDWEB-155] a run's graph draws the default branch it took, dotted and named, around the cards", () => {
  it("adds only the default the run took, routed clear of every card, with its label off the cards", () => {
    const definition = drafted();
    const steps = [step("start", "succeeded"), step("pick", "succeeded"), step("prompt", "succeeded"), step("wait", "succeeded", "waiting"), step("ask", "succeeded"), step("blocked", "succeeded")];
    // The wait's question went to `ask` by its kind's default; `ask` then went on by its own line.
    const taken = takenDefaults(definition, steps);
    expect(taken.map((edge) => edge.id)).toEqual(["default:wait:waiting"]);
    const edges = toFlowEdges(definition, indexIssues([]), copy, [], "en", taken);
    const line = edges.find((edge) => edge.id === "default:wait:waiting");
    expect(line?.data).toMatchObject({ when: "waiting", inherited: true });
    expect(edges.filter((edge) => edge.data?.inherited)).toHaveLength(1);
    expect(line?.data?.route).toBeDefined();
    const points = linePoints(definition, taken[0]!, line?.data?.route);
    expect(throughCards(definition, taken[0]!, points)).toEqual([]);
    const { label } = roundedPath(points);
    const onCard = definition.nodes.filter((node) => label.x > node.position.x && label.x < node.position.x + NODE_WIDTH && label.y > node.position.y && label.y < node.position.y + NODE_HEIGHT);
    expect(onCard).toEqual([]);
  });

  it("draws a failure the run took by every step's default, and nothing for a run without defaults", () => {
    const definition = drafted();
    const failed = [step("start", "succeeded"), step("pick", "succeeded"), step("prompt", "failed"), step("blocked", "succeeded")];
    expect(takenDefaults(definition, failed).map((edge) => [edge.from, edge.to, edge.when])).toEqual([["prompt", "blocked", "failure"]]);
    expect(takenDefaults(drafted(null), failed)).toEqual([]);
  });
});
