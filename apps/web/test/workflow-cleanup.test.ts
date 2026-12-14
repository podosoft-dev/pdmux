import { CLEANUP_STEP_TYPES, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowEdges, toFlowNodes } from "../src/lib/workflows/canvas-model";
import NodePalette from "../src/lib/workflows/components/node-palette.svelte";
import { addNode, autoLayout, canAddCleanup, cleanupEntryPosition, indexIssues, insertBetween, kindsAfter } from "../src/lib/workflows/graph";
import { COLUMN_GAP, NODE_HEIGHT, NODE_WIDTH, routeEdges, routePoints } from "../src/lib/workflows/layout";
import { paletteGroup } from "../src/lib/workflows/node-form";
import { recoverableStep } from "../src/lib/workflows/run-changes";
import { continueOffer, continueSummary } from "../src/lib/workflows/run-continue";
import { cleanupTone, splitCleanupSteps } from "../src/lib/workflows/run-model";
import type { WorkflowCleanupStatus, WorkflowStepView } from "../src/lib/workflows/types";
import { workflowError } from "../src/lib/workflows/wording";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };

/**
 * Build, then test; a branch from build skips past the tests on failure, so its line has to go
 * around them. The clean-up resets the host and says so.
 */
const definition: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "Build",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "build", type: "host.exec", name: "Build it", config: { hostId: "h1", command: "make" }, position: at },
    { id: "tests", type: "host.exec", name: "Run the tests", config: { hostId: "h1", command: "check" }, position: at },
    { id: "report", type: "notify", config: { title: "Done" }, position: at },
    { id: "clean", type: "cleanup.start", config: {}, position: at },
    { id: "reset", type: "host.exec", name: "Reset", config: { hostId: "h1", command: "git", args: ["reset"] }, position: at },
    { id: "said", type: "notify", config: { title: "Reset after {{ end.status }}" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "build", when: "success" },
    { id: "e2", from: "build", to: "tests", when: "success" },
    { id: "e3", from: "tests", to: "report", when: "success" },
    { id: "e4", from: "build", to: "report", when: "failure" },
    { id: "c1", from: "clean", to: "reset", when: "success" },
    { id: "c2", from: "reset", to: "said", when: "success" },
  ],
};
const CLEANUP = new Set(["clean", "reset", "said"]);

function step(nodeId: string, nodeType: string, status: WorkflowStepView["status"], cleanup = false): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 1, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
    decision: null, started: true, cleanup, createdAt: "2026-12-14T00:00:00.000Z", startedAt: null, finishedAt: null,
  };
}

const steps = [
  step("start", "trigger.manual", "succeeded"),
  step("build", "host.exec", "succeeded"),
  step("tests", "host.exec", "failed"),
  step("clean", "cleanup.start", "succeeded", true),
  step("reset", "host.exec", "running", true),
];
const ended = (cleanup: WorkflowCleanupStatus) => ({ status: "failed" as const, inputs: {}, steps, cleanup: { status: cleanup, deadlineAt: null } });
const titleOf = (nodeId: string): string => definition.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;

describe("[TC-PDWEB-145] the run view shows the clean-up apart, and offers only what the API allows around it", () => {
  it("lists the clean-up's steps in their own group, and colours its outcome only when it did not finish its work", () => {
    const split = splitCleanupSteps(steps);
    expect(split.main.map((entry) => entry.nodeId)).toEqual(["start", "build", "tests"]);
    expect(split.cleanup.map((entry) => entry.nodeId)).toEqual(["clean", "reset"]);
    const outcomes: WorkflowCleanupStatus[] = ["none", "running", "succeeded", "failed", "cancelled", "timed-out"];
    expect(outcomes.filter((status) => cleanupTone(status) === "bad")).toEqual(["failed", "timed-out"]);
    for (const catalog of [english, korean]) for (const status of outcomes) expect(catalog.workflows.runView.cleanup.outcomes[status]).toBeTruthy();
  });

  it("offers no continue while the clean-up runs nor from a clean-up step, and says the clean-up ran when it offers one", () => {
    expect(continueOffer(ended("running"), definition, "tests"), "a continue offered while the clean-up runs").toBeNull();
    expect(continueOffer(ended("succeeded"), definition, "reset"), "a continue offered from a clean-up step").toBeNull();
    const plan = continueOffer(ended("succeeded"), definition, "tests");
    expect(plan).toMatchObject({ ok: true, carried: ["build"], runs: ["tests", "report"] });
    if (!plan?.ok) throw new Error("no plan");
    expect(continueSummary(plan, titleOf, null, english.workflows, "succeeded").cleanup).toBe(english.workflows.runView.continueCleanupRan);
    expect(continueSummary(plan, titleOf, null, english.workflows, "none").cleanup).toBeNull();
  });

  it("does not offer to try the failed step again once the clean-up ran, and says why the API refuses", () => {
    const main = steps.filter((entry) => !entry.cleanup);
    expect(recoverableStep({ status: "failed", cleanup: { status: "none", deadlineAt: null } }, definition, main)?.nodeId).toBe("tests");
    expect(recoverableStep(ended("succeeded"), definition, steps), "a retry offered after the clean-up ran").toBeNull();
    expect(workflowError(new ApiError("CLEANUP_RAN", "refused", 409), english.workflows)).toBe(english.workflows.errors.CLEANUP_RAN);
    expect(workflowError(new ApiError("CLEANUP_RUNNING", "refused", 409), korean.workflows)).toBe(korean.workflows.errors.CLEANUP_RUNNING);
  });
});

describe("[TC-PDWEB-146] the editor adds the clean-up once, as its own group, and only the kinds it runs after it", () => {
  /** Every point of every route of `edges`, with the route's ids. */
  function routes(laid: WorkflowDefinition, ids: ReadonlySet<string>): Array<{ edge: string; points: Array<{ x: number; y: number }> }> {
    const placed = new Map(laid.nodes.map((node) => [node.id, node.position] as const));
    const routed = routeEdges(laid);
    return laid.edges.filter((edge) => ids.has(edge.from)).map((edge) => {
      const from = placed.get(edge.from)!;
      const to = placed.get(edge.to)!;
      const route = routed.get(edge.id) ?? { kind: "straight" as const };
      return { edge: edge.id, points: routePoints(route, { x: from.x + NODE_WIDTH / 2, y: from.y + NODE_HEIGHT }, { x: to.x + NODE_WIDTH / 2, y: to.y }) };
    });
  }

  it("lays the clean-up out as a column of its own right of the graph, and no line of either runs into the other's", () => {
    const laid = autoLayout(definition);
    const position = new Map(laid.nodes.map((node) => [node.id, node.position] as const));
    const main = laid.nodes.filter((node) => !CLEANUP.has(node.id));
    const mainRight = Math.max(...main.map((node) => node.position.x + NODE_WIDTH));
    // One column, starting at the top, two gaps past the main graph.
    expect([...CLEANUP].map((id) => position.get(id)?.x)).toEqual([mainRight + COLUMN_GAP * 2, mainRight + COLUMN_GAP * 2, mainRight + COLUMN_GAP * 2]);
    expect(position.get("clean")?.y).toBe(position.get("start")?.y);
    expect(position.get("reset")!.y).toBeGreaterThan(position.get("clean")!.y);
    // The main graph's detour around the tests stays left of the clean-up; the clean-up's lines stay right of the main graph.
    const cleanupLeft = mainRight + COLUMN_GAP * 2;
    for (const { edge, points } of routes(laid, new Set(main.map((node) => node.id)))) {
      expect(Math.max(...points.map((point) => point.x)), `${edge} runs into the clean-up`).toBeLessThan(cleanupLeft);
    }
    for (const { edge, points } of routes(laid, CLEANUP)) {
      expect(Math.min(...points.map((point) => point.x)), `${edge} runs into the main graph`).toBeGreaterThan(mainRight);
    }
  });

  it("offers the entry until there is one, puts it right of everything, and never joins it after a step", () => {
    const without: WorkflowDefinition = { ...definition, nodes: definition.nodes.filter((node) => !CLEANUP.has(node.id)), edges: definition.edges.filter((edge) => !CLEANUP.has(edge.from)) };
    expect(canAddCleanup(without)).toBe(true);
    expect(canAddCleanup(definition)).toBe(false);
    const laid = autoLayout(without);
    const spot = cleanupEntryPosition(laid);
    expect(spot.x).toBe(Math.max(...laid.nodes.map((node) => node.position.x + NODE_WIDTH)) + COLUMN_GAP * 2);
    const added = addNode(laid, "cleanup.start", { position: spot, after: "tests" });
    expect(added.definition.edges.filter((edge) => edge.to === added.id), "the entry was joined after a step").toEqual([]);
    expect(insertBetween(definition, "e2", "cleanup.start")).toBeNull();
    expect(paletteGroup("cleanup.start")).toBe("cleanup");
  });

  it("lists only a clean-up's kinds after a clean-up step or on a clean-up line, and the entry only where asked", () => {
    expect(kindsAfter(definition, "reset")).toEqual(CLEANUP_STEP_TYPES);
    expect(kindsAfter(definition, "clean")).toEqual(CLEANUP_STEP_TYPES);
    expect(kindsAfter(definition, "build")).toBeNull();
    expect(kindsAfter(definition, null)).toBeNull();
    const edges = toFlowEdges(definition, indexIssues([]), english.workflows);
    expect(edges.filter((edge) => edge.data?.cleanup).map((edge) => edge.id)).toEqual(["c1", "c2"]);
    const nodes = toFlowNodes(definition, indexIssues([]), english.workflows);
    expect(nodes.filter((node) => node.data.root).map((node) => node.id)).toEqual(["start", "clean"]);

    const offered = (props: Record<string, unknown>): string[] =>
      [...render(NodePalette, { props: { onPick: () => undefined, ...props } }).body.matchAll(/data-node-type="([^"]+)"/g)].map((match) => match[1]!);
    expect(offered({ only: CLEANUP_STEP_TYPES }).sort()).toEqual([...CLEANUP_STEP_TYPES].sort());
    expect(render(NodePalette, { props: { onPick: () => undefined, only: CLEANUP_STEP_TYPES } }).body).toContain(english.workflows.editor.cleanupOnly);
    expect(offered({})).not.toContain("cleanup.start");
    expect(offered({ cleanup: true })).toContain("cleanup.start");
    expect(offered({ triggers: false, cleanup: true }).filter((type) => type.startsWith("trigger."))).toEqual([]);
  });
});

describe("[TC-PDWEB-145] the clean-up's Korean says stop with the catalogue's word", () => {
  it("uses the stop word for stopping the clean-up, and has a sentence in both languages for each code the engine writes", () => {
    const cleanup = korean.workflows.runView.cleanup;
    for (const text of [cleanup.stop, cleanup.stopTitle, cleanup.stopWarning, cleanup.stopped, cleanup.outcomes.cancelled, cleanup.codes.CLEANUP_STOPPED]) {
      expect(text, text).toContain("\uC911\uC9C0");
      expect(text, text).not.toContain("\uBA48");
    }
    expect(Object.keys(cleanup.codes).sort()).toEqual(Object.keys(english.workflows.runView.cleanup.codes).sort());
    expect(Object.keys(cleanup.codes).sort()).toEqual(["CLEANUP_ENDED", "CLEANUP_STOPPED", "CLEANUP_TIMED_OUT"]);
  });
});
