import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowEdges, toFlowNodes, type WorkflowCardNode, type WorkflowFrameNode } from "../src/lib/workflows/canvas-model";
import NodePalette from "../src/lib/workflows/components/node-palette.svelte";
import { defaultBranches, defaultScopes } from "../src/lib/workflows/defaults";
import { addNode, autoLayout, indexIssues, insertBetween, kindsAfter, layoutIfCrowded, moveNodes, nextCondition, positionAfter, removeNodes, REPEAT_STEP_TYPES } from "../src/lib/workflows/graph";
import { FRAME_HEADER, FRAME_PAD, frameBox, NODE_HEIGHT, NODE_WIDTH, routeEdges } from "../src/lib/workflows/layout";
import { latestSteps, repeatPassOf } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };

/**
 * The worked example: review a plan up to three times, then go on or hand over. Inside the
 * frame, the plan is written, a person reads it, and "revise" goes back to the start.
 */
const reviewFlow: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "Review a plan",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "review", type: "repeat", config: { max: 3 }, position: at },
    { id: "plan", type: "notify", group: "review", config: { title: "Plan" }, position: at },
    { id: "check", type: "approval", group: "review", config: { title: "Good?", options: [{ id: "approve", label: "Approve" }, { id: "revise", label: "Revise" }] }, position: at },
    { id: "build", type: "notify", config: { title: "Build" }, position: at },
    { id: "person", type: "handoff", config: { message: "Over to you" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "review", when: "success" },
    { id: "e2", from: "plan", to: "check", when: "success" },
    { id: "e3", from: "check", to: "review", when: "revise" },
    { id: "e4", from: "review", to: "build", when: "done" },
    { id: "e5", from: "review", to: "person", when: "exhausted" },
  ],
};
const node = (definition: WorkflowDefinition, id: string) => definition.nodes.find((candidate) => candidate.id === id)!;
const inside = (outer: { x: number; y: number; width: number; height: number }, card: { x: number; y: number }): boolean =>
  card.x >= outer.x && card.y >= outer.y && card.x + NODE_WIDTH <= outer.x + outer.width && card.y + NODE_HEIGHT <= outer.y + outer.height;

describe("[TC-PDWEB-173] the tidy-up frames a repeat group's steps and keeps the rest off the frame", () => {
  it("lays the steps out inside the frame and moves what follows below it", () => {
    const laid = autoLayout(reviewFlow);
    expect(parseWorkflow(laid).ok).toBe(true);
    const frame = frameBox(laid, node(laid, "review"));
    for (const id of ["plan", "check"]) expect(inside(frame, node(laid, id).position)).toBe(true);
    // The group's position is its frame's corner, and its first step is under its header.
    expect(node(laid, "review").position).toEqual({ x: frame.x, y: frame.y });
    expect(node(laid, "plan").position).toEqual({ x: frame.x + FRAME_PAD, y: frame.y + FRAME_HEADER });
    expect(node(laid, "check").position.y).toBeGreaterThan(node(laid, "plan").position.y);
    // Nothing outside lands on the frame: the build step is below it.
    expect(node(laid, "build").position.y).toBeGreaterThan(frame.y + frame.height);
    expect(node(laid, "person").position.x + NODE_WIDTH <= frame.x || node(laid, "person").position.x >= frame.x + frame.width || node(laid, "person").position.y >= frame.y + frame.height).toBe(true);
    // A frame and the cards in it are not crowding each other.
    expect(layoutIfCrowded(laid)).toBe(laid);
  });

  it("routes lines to and from the frame, and never the line back to it", () => {
    const laid = autoLayout(reviewFlow);
    const routes = routeEdges(laid);
    expect(routes.has("e3")).toBe(false);
    expect(routes.get("e4")).toMatchObject({ kind: "straight" });
    expect(routes.get("e2")).toEqual({ kind: "straight" });
  });
});

describe("[TC-PDWEB-174] the canvas draws a group as a frame its steps sit in, and \"again\" as a mark", () => {
  const laid = autoLayout(reviewFlow);
  const issues = indexIssues([]);
  const nodes = toFlowNodes(laid, issues, english.workflows);
  const edges = toFlowEdges(laid, issues, english.workflows);

  it("puts the frame first, as big as its steps, and its steps in it at positions from its corner", () => {
    const frame = nodes[0] as WorkflowFrameNode;
    expect(frame).toMatchObject({ id: "review", type: "repeat", zIndex: -1, data: { max: 3, empty: false } });
    const box = frameBox(laid, node(laid, "review"));
    expect([frame.width, frame.height]).toEqual([box.width, box.height]);
    const plan = nodes.find((candidate) => candidate.id === "plan") as WorkflowCardNode;
    expect(plan).toMatchObject({ parentId: "review", extent: "parent", position: { x: FRAME_PAD, y: FRAME_HEADER } });
    expect(nodes.find((candidate) => candidate.id === "build")?.parentId).toBeUndefined();
  });

  it("marks the step a pass goes back from, with the branches it may go back on, and draws no line for it", () => {
    expect(edges.map((edge) => edge.id)).not.toContain("e3");
    const check = nodes.find((candidate) => candidate.id === "check") as WorkflowCardNode;
    expect(check.data.again).toEqual([
      expect.objectContaining({ edgeId: "e3", when: "revise", label: "Revise", conditions: expect.arrayContaining([{ id: "revise", label: "Revise" }, { id: "approve", label: "Approve" }]) }),
    ]);
    expect(edges.find((edge) => edge.id === "e2")?.data?.inside).toBe(true);
    expect(edges.find((edge) => edge.id === "e4")?.data?.inside).toBeUndefined();
    // A line out of the group offers its own ends and what its steps leave open.
    expect(edges.find((edge) => edge.id === "e4")?.data?.conditions.map((option) => option.id)).toEqual(expect.arrayContaining(["done", "exhausted", "failure", "approve"]));
  });

  it("says the pass a run's group is on", () => {
    const marks = new Map([["review", { status: "waiting", elapsed: null, pass: { pass: 2, max: 3 } }]]);
    const frame = toFlowNodes(laid, issues, english.workflows, [], marks)[0] as WorkflowFrameNode;
    expect(frame.data).toMatchObject({ run: true, status: "waiting", pass: { pass: 2, max: 3 } });
  });
});

describe("[TC-PDWEB-175] steps go into a group and out of it the way its frame says", () => {
  const empty: WorkflowDefinition = { ...reviewFlow, nodes: [...reviewFlow.nodes.filter((candidate) => candidate.group === undefined), { id: "later", type: "repeat", config: { max: 2 }, position: { x: 400, y: 0 } }], edges: [{ id: "e1", from: "start", to: "review", when: "success" }] };

  it("adds after an empty group as its first step, after a step inside in the same group, after a group outside", () => {
    const first = addNode(empty, "notify", { position: positionAfter(empty, "later"), after: "later" });
    expect(node(first.definition, first.id)).toMatchObject({ group: "later", position: { x: 400 + FRAME_PAD, y: FRAME_HEADER } });
    expect(first.definition.edges).toHaveLength(1);
    const second = addNode(first.definition, "delay", { position: at, after: first.id });
    expect(node(second.definition, second.id).group).toBe("later");
    expect(second.definition.edges.at(-1)).toMatchObject({ from: first.id, to: second.id, when: "success" });
    const outside = addNode(second.definition, "notify", { position: at, after: "later" });
    expect(node(outside.definition, outside.id).group).toBeUndefined();
    expect(outside.definition.edges.at(-1)).toMatchObject({ from: "later", to: outside.id, when: "done" });
  });

  it("offers inside a group only what a group holds, and says so", () => {
    expect(kindsAfter(empty, "later")).toBe(REPEAT_STEP_TYPES);
    expect(kindsAfter(reviewFlow, "plan")).toBe(REPEAT_STEP_TYPES);
    expect(kindsAfter(reviewFlow, "review")).toBeNull();
    expect(REPEAT_STEP_TYPES).not.toContain("repeat");
    expect(REPEAT_STEP_TYPES).not.toContain("trigger.manual");
    expect(REPEAT_STEP_TYPES).not.toContain("cleanup.start");
    const { body } = render(NodePalette, { props: { only: REPEAT_STEP_TYPES, note: "repeat", ends: false, onPick: () => {} } });
    expect(body).toContain('data-testid="workflow-palette-repeat-note"');
    expect(body).toContain('data-node-type="delay"');
    expect(body).not.toContain('data-node-type="handoff"');
  });

  it("puts a step on a line inside in the group, and refuses one a group cannot hold", () => {
    const put = insertBetween(reviewFlow, "e2", "delay");
    expect(put && node(put.definition, put.id).group).toBe("review");
    expect(put && parseWorkflow(put.definition).ok).toBe(true);
    expect(insertBetween(reviewFlow, "e2", "repeat")).toBeNull();
  });

  it("removes the steps with their group, and moves them with their frame", () => {
    const gone = removeNodes(reviewFlow, ["review"]);
    expect(gone.nodes.map((candidate) => candidate.id)).toEqual(["start", "build", "person"]);
    const laid = autoLayout(reviewFlow);
    const frame = frameBox(laid, node(laid, "review"));
    const moved = moveNodes(laid, new Map([["review", { x: frame.x + 100, y: frame.y + 40 }]]));
    expect(node(moved, "plan").position).toEqual({ x: node(laid, "plan").position.x + 100, y: node(laid, "plan").position.y + 40 });
    expect(node(moved, "build").position).toEqual(node(laid, "build").position);
  });

  it("takes the step's next branch for a line back to the group, and done first for a line out of it", () => {
    const loose = { ...reviewFlow, edges: reviewFlow.edges.filter((edge) => edge.id !== "e3" && edge.id !== "e4") };
    expect(nextCondition(loose, node(loose, "check"))).toBe("approve");
    expect(nextCondition(loose, node(loose, "review"))).toBe("done");
  });
});

describe("[TC-PDWEB-176] a run's cards show a group's latest pass, and the frame its pass", () => {
  const step = (fields: Partial<WorkflowStepView>): WorkflowStepView =>
    ({ id: "s", nodeId: "plan", nodeType: "host.exec", status: "succeeded", attempt: 1, createdAt: "2026-12-14T00:00:00.000Z", output: null, ...fields }) as WorkflowStepView;

  it("takes the highest pass whatever order the rows come in", () => {
    const latest = latestSteps([step({ id: "b", pass: 2, status: "running" }), step({ id: "a", pass: 1 })]);
    expect(latest.get("plan")?.id).toBe("b");
  });

  it("reads a group's pass from its step and nothing from any other step", () => {
    expect(repeatPassOf(step({ nodeId: "review", nodeType: "repeat", output: { pass: 2, max: 3 } }))).toEqual({ pass: 2, max: 3 });
    expect(repeatPassOf(step({ output: { pass: 2, max: 3 } }))).toBeNull();
  });

  it("gives defaults to the group, not to the steps in it", () => {
    expect(defaultScopes(reviewFlow)).toContain("repeat");
    expect(defaultScopes(reviewFlow)).not.toContain("approval");
    expect(defaultBranches(reviewFlow, "repeat")).toEqual(expect.arrayContaining(["failure", "done", "exhausted", "approve", "revise"]));
  });
});

describe("[TC-PDWEB-177] every check on a repeat group is worded in both languages", () => {
  it("has words for each problem the parser can name and for the frame", () => {
    const codes = ["REPEAT_CROSSES_BORDER", "REPEAT_UNKNOWN_GROUP", "REPEAT_NESTED", "REPEAT_BAD_STEP", "REPEAT_EMPTY", "REPEAT_ENTRY", "REPEAT_IN_CLEANUP", "TEMPLATE_UNKNOWN_REPEAT"] as const;
    for (const catalogue of [english, korean]) {
      for (const code of codes) expect(catalogue.workflows.issues[code]).toBeTruthy();
      expect(catalogue.workflows.nodeTypes.repeat.label).toBeTruthy();
      expect(catalogue.workflows.conditions.exhausted).toBeTruthy();
      expect(catalogue.workflows.runView.passOf).toContain("{pass}");
    }
    const refused = parseWorkflow({ ...reviewFlow, edges: [...reviewFlow.edges, { id: "x", from: "check", to: "build", when: "approve" }] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) for (const issue of refused.issues) expect(english.workflows.issues[issue.code as keyof typeof english.workflows.issues]).toBeTruthy();
  });
});
